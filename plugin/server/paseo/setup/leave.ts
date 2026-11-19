import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { PaseoApi } from "../api";
import { ensureRoomProject, removeRoomProject } from "../room-project";
import { holdsTools, removeWithSdk, type RoomSet } from "./paseo-config";
import { isSetUp, moveRoomHomeAside } from "./room-home";
import { toTrash } from "./trash";
import { HARNESSES, parseSeat } from "../../orchestration/seats";
import { PASEO_BACKUP } from "../../gc";
import { CLAUDE_HOME, PASEO_HOME, ROOM_HOME } from "../../paths";
import { HELD, parseJson, renameRetrying, renameWaiting, writeJson } from "../../persisted";

/** The room leaving Paseo and the disk: the daemon's switches put back, its seats' records and sessions set aside, and at an uninstall what is left put in the Trash. */

const SWITCHES_FILE = "daemon-before.json";
const SET_FILE = "daemon-set.json";
const PROVIDERS_FILE = "paseo-providers-before.json";
const LIST_PAGES = 50;
const DELETES_AT_ONCE = 4;
const SESSION_ID = /^[A-Za-z0-9-]{1,128}$/;
const MOVE_WAIT_MS = 10_000;
const HELD_LOOKS = 64;

/** The daemon-wide switches as they stood before the room first set them, null where the daemon named none: Paseo's tools for agents, browser tools, terminal hooks, dictation and voice mode; and for each agent CLI of the owner's, whether the daemon had an entry for it and the Paseo tools it gave its agents. */
interface Before {
  injectIntoAgents: boolean | null;
  browserTools: boolean | null;
  terminalHooks: boolean | null;
  dictation: boolean | null;
  voiceMode: boolean | null;
  ownTools: Record<string, { listed: boolean; paseoTools: Record<string, unknown> | null }>;
}

/** One of Paseo's own providers as it stood before the room turned it off, kept only while the room keeps it off: its entry's switch, null where it had no entry or the entry named none. */
interface ProviderBefore {
  enabled: boolean | null;
}

/** What taking the room out did: the providers it removed, where the room home went with every project's home, and what it could not do. */
interface Left {
  removed: string[];
  movedTo: string;
  notes: string[];
}

/** A JSON file of the room home, or null when it is missing or torn. */
function readRoomFile<T>(name: string): T | null {
  try {
    return parseJson(readFileSync(join(ROOM_HOME, name), "utf8")) as T;
  } catch {
    return null;
  }
}

/** Keeps the daemon's switches as they are, once, before setup first sets them. */
export async function keepSwitches(paseo: PaseoApi): Promise<void> {
  const file = join(ROOM_HOME, SWITCHES_FILE);
  if (existsSync(file)) return;
  const { config } = await paseo.config.get();
  const now = config as Record<string, any>;
  const providers = (now.providers ?? {}) as Record<string, any>;
  const before: Before = {
    injectIntoAgents: now.mcp?.injectIntoAgents ?? null,
    browserTools: now.browserTools?.enabled ?? null,
    terminalHooks: now.enableTerminalAgentHooks ?? null,
    dictation: now.features?.dictation?.enabled ?? null,
    voiceMode: now.features?.voiceMode?.enabled ?? null,
    ownTools: Object.fromEntries(
      HARNESSES.map((cli) => [cli, { listed: cli in providers, paseoTools: providers[cli]?.paseoTools ?? null }]),
    ),
  };
  mkdirSync(ROOM_HOME, { recursive: true, mode: 0o700 });
  writeJson(file, before, 0o600);
}

/** Keeps each of these providers of Paseo's own as it stands, before the room turns it off where no record of it is kept. */
export async function keepProviders(paseo: PaseoApi, ids: readonly string[]): Promise<void> {
  const kept = readRoomFile<Record<string, ProviderBefore>>(PROVIDERS_FILE) ?? {};
  const fresh = ids.filter((id) => !Object.hasOwn(kept, id));
  if (!fresh.length) return;
  const { config } = await paseo.config.get();
  const providers = (config.providers ?? {}) as Record<string, any>;
  for (const id of fresh) {
    const enabled = providers[id]?.enabled;
    kept[id] = { enabled: typeof enabled === "boolean" ? enabled : null };
  }
  mkdirSync(ROOM_HOME, { recursive: true, mode: 0o700 });
  writeJson(join(ROOM_HOME, PROVIDERS_FILE), kept, 0o600);
}

/** What the room noted it set in the daemon at its last setup, or null where it noted nothing. */
export const lastSet = () => readRoomFile<RoomSet>(SET_FILE);

/** Notes what the room holds set in the daemon, once Paseo took it. */
export function noteSet(set: RoomSet): void {
  writeJson(join(ROOM_HOME, SET_FILE), set, 0o600);
}

/** Gives back what the room set last and sets no more where Paseo still holds the room's value, as it stood before the room first set it: `next` is what the room sets now, null at a removal, which gives back Paseo's tools for agents too, and `keptOff` Paseo's own providers it keeps off now. A line for the Owner when dictation or voice mode waits for the daemon's next start. */
export async function giveBack(
  paseo: PaseoApi,
  last: RoomSet | null,
  next: RoomSet | null,
  keptOff: readonly string[],
): Promise<string[]> {
  const before = readRoomFile<Before>(SWITCHES_FILE);
  if (!before) return [];
  const { config } = await paseo.config.get();
  const now = config as Record<string, any>;
  const wasOn = readRoomFile<Record<string, ProviderBefore>>(PROVIDERS_FILE) ?? {};
  const providers = providersBack(wasOn, (now.providers ?? {}) as Record<string, any>, keptOff);
  const kept = Object.fromEntries(Object.entries(wasOn).filter(([id]) => !providers.dropped.includes(id)));
  const patch: Record<string, unknown> = {};
  /** Whether a switch the daemon named before still holds what the room set and held something else then. */
  const ours = (was: boolean | null, is: unknown, set: unknown) =>
    typeof was === "boolean" && is === set && was !== set;
  if (!next && ours(before.injectIntoAgents, now.mcp?.injectIntoAgents, true))
    patch.mcp = { injectIntoAgents: before.injectIntoAgents };
  if (last && !next && ours(before.browserTools, now.browserTools?.enabled, last.browserTools))
    patch.browserTools = { enabled: before.browserTools };
  if (last && !next && ours(before.terminalHooks, now.enableTerminalAgentHooks, last.terminalHooks))
    patch.enableTerminalAgentHooks = before.terminalHooks;
  const voice = Object.fromEntries(
    (["dictation", "voiceMode"] as const)
      .filter((key) => last?.voiceOff && !next?.voiceOff && ours(before[key], now.features?.[key]?.enabled, false))
      .map((key) => [key, { enabled: before[key] }]),
  );
  if (Object.keys(voice).length) patch.features = voice;
  const dropped = Object.fromEntries(
    Object.entries(last?.ownTools ?? {}).filter(([cli]) => !next || !(cli in next.ownTools)),
  );
  const tools = ownToolsBack(before.ownTools ?? {}, (now.providers ?? {}) as Record<string, any>, dropped);
  const remove = [...tools.remove, ...providers.remove];
  if (remove.length) await paseo.config.patch({ removeProviders: remove } as never);
  const back = { ...tools.back, ...providers.back };
  if (Object.keys(back).length) patch.providers = back;
  if (Object.keys(patch).length > 0) await paseo.config.patch(patch as never);
  if (providers.dropped.length) writeJson(join(ROOM_HOME, PROVIDERS_FILE), kept, 0o600);
  return patch.features ? ["Dictation and voice mode are as they were from the daemon's next restart."] : [];
}

/** How the owner's agents get their Paseo tools back where the ones the room set last still stand: an entry the room added goes, another gets what it had, or Paseo's whole set where it named none. */
function ownToolsBack(
  was: Before["ownTools"],
  providers: Record<string, any>,
  set: RoomSet["ownTools"],
): { remove: string[]; back: Record<string, { paseoTools: unknown }> } {
  const remove: string[] = [];
  const back: Record<string, { paseoTools: unknown }> = {};
  for (const [cli, before] of Object.entries(was)) {
    const now = providers[cli];
    if (!(cli in set) || !holdsTools(now?.paseoTools, set[cli])) continue;
    if (!before.listed && Object.keys(now).length === 1) remove.push(cli);
    else back[cli] = { paseoTools: { enabled: true, disabledTools: [], ...before.paseoTools } };
  }
  return { remove, back };
}

/** How Paseo's own providers the room turned off and keeps off no more are given back where they are still off: an entry the room added goes, the owner's keeps what else it holds, and a switch the owner had set is set again; `dropped`, the records of each such provider, given back or found no longer off, since an off met later is the owner's. */
function providersBack(
  was: Record<string, ProviderBefore>,
  providers: Record<string, any>,
  keptOff: readonly string[],
): { remove: string[]; back: Record<string, Record<string, unknown>>; dropped: string[] } {
  const remove: string[] = [];
  const back: Record<string, Record<string, unknown>> = {};
  const dropped: string[] = [];
  for (const [id, before] of Object.entries(was)) {
    const now = providers[id];
    if (keptOff.includes(id)) continue;
    dropped.push(id);
    if (now?.enabled !== false) continue;
    if (before.enabled !== null) {
      if (before.enabled) back[id] = { enabled: true };
      continue;
    }
    // Paseo merges a patched provider into the one it has: the room's switch goes with the entry
    const { enabled: _, ...rest } = now as Record<string, unknown>;
    remove.push(id);
    if (Object.keys(rest).length) back[id] = rest;
  }
  return { remove, back, dropped };
}

/** The room's archived seats as Paseo keeps them, with the Claude session each wrote. */
async function archivedSeats(paseo: PaseoApi): Promise<{ id: string; cwd: string | null; session: string | null }[]> {
  const out: { id: string; cwd: string | null; session: string | null }[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < LIST_PAGES; page += 1) {
    const result = await paseo.agents.list({
      filter: { includeArchived: true, includeBackground: true },
      page: { limit: 200, ...(cursor ? { cursor } : {}) },
    });
    for (const entry of result.entries) {
      const agent = (entry as { agent: Record<string, any> }).agent;
      const seat = parseSeat(String(agent.provider ?? "").split("/")[0]);
      if (!seat || !agent.archivedAt) continue;
      const session =
        seat.harness === "claude" ? (agent.persistence?.sessionId ?? agent.runtimeInfo?.sessionId ?? null) : null;
      out.push({ id: agent.id, cwd: agent.cwd ?? null, session });
    }
    const info = (result as { pageInfo?: { nextCursor?: string | null; hasMore?: boolean } }).pageInfo;
    cursor = info?.hasMore && info.nextCursor ? info.nextCursor : undefined;
    if (!cursor) break;
  }
  return out;
}

/** Moves a Claude session a seat wrote, and the folder of its side chats, out of the user's Claude folder into `into`; false for a session id of another shape than Claude's, which could name a folder elsewhere. */
export function moveSession(cwd: string, session: string, into: string): boolean {
  if (!SESSION_ID.test(session)) return false;
  const folder = cwd.replace(/[^A-Za-z0-9]/g, "-");
  const from = join(CLAUDE_HOME, "projects", folder);
  const names = [`${session}.jsonl`, session].filter((name) => existsSync(join(from, name)));
  if (names.length === 0) return false;
  mkdirSync(join(into, folder), { recursive: true, mode: 0o700 });
  for (const name of names) renameRetrying(join(from, name), join(into, folder, name));
  if (readdirSync(from).length === 0) rmdirSync(from);
  return true;
}

/** Deletes Paseo's records of these seats, a call each; notes what it could not do. */
async function deleteRecords(paseo: PaseoApi, seats: readonly { id: string }[]): Promise<string[]> {
  const failed: string[] = [];
  for (let i = 0; i < seats.length; i += DELETES_AT_ONCE)
    await Promise.all(
      seats.slice(i, i + DELETES_AT_ONCE).map((seat) =>
        paseo.agents
          .ref(seat.id)
          .delete()
          .catch(() => failed.push(seat.id)),
      ),
    );
  return failed.length
    ? [
        `Paseo still lists ${failed.length} archived seat${failed.length === 1 ? "" : "s"} of the room: Paseo could not delete them.`,
      ]
    : [];
}

/** Moves the room home aside and back, so a file some program still holds open in it stops a removal before Paseo is changed; the name it moves to is one no sweep deletes, should it fail to come back. */
export async function checkMovable(roomHome: string): Promise<void> {
  const probe = `${roomHome}.move-check`;
  if (existsSync(probe))
    throw new Error(`${probe} is in the way of the room's removal; move it elsewhere, then remove again`);
  try {
    await renameWaiting(roomHome, probe, MOVE_WAIT_MS);
  } catch (error) {
    const held = heldIn(roomHome);
    if (!held.length && process.platform === "win32" && HELD.has((error as NodeJS.ErrnoException).code ?? ""))
      throw new Error(
        "the room home cannot move: a program watches a folder in it (Paseo, while it still lists a project there, or an editor or Explorer window); close it, then remove again",
        { cause: error },
      );
    if (!held.length) throw error;
    throw new Error(
      `the room home cannot move: a program holds ${held.join(", ")} open (a seat's process still ending, or a terminal, editor or Explorer window there); close it, then remove again`,
      { cause: error },
    );
  }
  try {
    await renameWaiting(probe, roomHome, MOVE_WAIT_MS);
  } catch (error) {
    throw new Error(`the room home could not move back from ${probe}; move it to ${roomHome}, then remove again`, {
      cause: error,
    });
  }
}

/** The entries of the room home a program holds, each found by moving it aside and straight back; one that would not come back is named so. */
function heldIn(roomHome: string): string[] {
  const held: string[] = [];
  for (const name of readdirSync(roomHome).slice(0, HELD_LOOKS)) {
    const entry = join(roomHome, name);
    const aside = `${entry}.held-check`;
    if (existsSync(aside)) continue;
    try {
      renameSync(entry, aside);
    } catch (error) {
      if (HELD.has((error as NodeJS.ErrnoException).code ?? "")) held.push(entry);
      continue;
    }
    try {
      renameSync(aside, entry);
    } catch {
      held.push(`${entry} (moved to ${aside}: move it back)`);
    }
  }
  return held;
}

/** Takes the room out of Paseo and moves its files aside with its archived seats' Claude sessions, as Remove does; `records` also deletes those seats' records, a call each. The room's project leaves Paseo as the home's move is tried, since Paseo's watch of it holds the home on Windows; a home that cannot move stops it with that project opened again and nothing else changed. The project's removal is waited on only once the home has moved, and `finish` ends with its answer. */
async function leave(paseo: PaseoApi, records: boolean): Promise<Left & { finish: Promise<void> }> {
  // read before the room's project goes: deleting it drops the records of the seats it held
  const archived = await archivedSeats(paseo);
  // it reads where the room's project lies as it is called, while the room home is still in place
  const projectLeft = removeRoomProject(paseo).catch(
    (error) =>
      `The room's project could not be taken out of Paseo's list: ${error instanceof Error ? error.message : String(error)}`,
  );
  try {
    await checkMovable(ROOM_HOME);
  } catch (error) {
    await projectLeft;
    await ensureRoomProject(paseo, () => {}).catch(() => {});
    throw error;
  }
  const { removed } = await removeWithSdk(paseo);
  const notes = await giveBack(paseo, lastSet(), null, []);
  for (const seat of archived)
    if (seat.cwd && seat.session) moveSession(seat.cwd, seat.session, join(ROOM_HOME, "claude-sessions"));
  if (records) {
    await projectLeft;
    const listed = new Set((await archivedSeats(paseo)).map((seat) => seat.id));
    notes.push(
      ...(await deleteRecords(
        paseo,
        archived.filter((seat) => listed.has(seat.id)),
      )),
    );
  }
  const movedTo = moveRoomHomeAside(ROOM_HOME);
  const finish = projectLeft.then((left) => void (left && notes.push(left)));
  return { removed, movedTo, notes, finish };
}

/** Takes the room out of Paseo and moves its files aside, as the screen's Remove does: all of it, or nothing where its home cannot move. */
export async function takeRoomOut(paseo: PaseoApi, records: boolean): Promise<Left> {
  const { finish, ...left } = await leave(paseo, records);
  await finish;
  return left;
}

/** When Paseo removed the plugin, which it ends two seconds after asking it to stop: the room leaves Paseo, and its home and what earlier removals set aside go to the Trash before the room's project's removal is waited on; lines for the log. */
export async function leaveAtUninstall(paseo: PaseoApi): Promise<string[]> {
  const said: string[] = [];
  let finish: Promise<void> = Promise.resolve();
  let notes: string[] = [];
  if (isSetUp(ROOM_HOME)) {
    const left = await leave(paseo, false);
    said.push(`the room left Paseo as the plugin was removed: ${left.removed.length} seats`);
    ({ finish, notes } = left);
  }
  const aside = [
    ...readdirSync(dirname(ROOM_HOME))
      .filter((name) => name.startsWith(`${basename(ROOM_HOME)}.removed-`))
      .map((name) => join(dirname(ROOM_HOME), name)),
    ...(existsSync(PASEO_HOME) ? readdirSync(PASEO_HOME) : [])
      .filter((name) => name.startsWith(PASEO_BACKUP))
      .map((name) => join(PASEO_HOME, name)),
  ];
  for (const path of aside) said.push(toTrash(path) ? `moved ${path} to the Trash` : `${path} stays: no Trash took it`);
  await finish;
  return [...said, ...notes];
}
