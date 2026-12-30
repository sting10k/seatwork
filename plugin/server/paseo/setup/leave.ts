import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { PaseoApi } from "../api";
import { ensureRoomProject, removeRoomProject } from "../room-project";
import { holdsTools, removeWithSdk, type RoomSet } from "./paseo-config";
import { isSetUp, moveRoomHomeAside } from "./room-home";
import { toTrash } from "./trash";
import { HARNESSES, parseSeat } from "../../orchestration/seats";
import { ACCEPTANCE_DIR, CLAUDE_HOME, ROOM_HOME } from "../../paths";
import { HELD, parseJson, renameRetrying, renameWaiting, writeJson } from "../../persisted";
import { readControls, unlinkShared } from "../../acceptance/copy";
import { isInside } from "../../files";
import { runGit } from "../../git";

/** The room leaving Paseo and the disk: the daemon's switches put back, its seats' records and sessions set aside, and at an uninstall what is left put in the Trash. */

const SWITCHES_FILE = "daemon-before.json";
const SET_FILE = "daemon-set.json";
const LIST_PAGES = 50;
const DELETES_AT_ONCE = 4;
const DELETE_MS = 10_000;
const SESSION_ID = /^[A-Za-z0-9-]{1,128}$/;
const MOVE_WAIT_MS = 10_000;
const HELD_LOOKS = 64;
const PRUNE_MS = 1500;

/** The daemon-wide switches as they stood before the room first set them, null where the daemon named none: Paseo's tools for agents, browser tools, terminal hooks, dictation and voice mode; and for each agent CLI of the owner's, whether the daemon had an entry for it and the Paseo tools it gave its agents. */
interface Before {
  injectIntoAgents: boolean | null;
  browserTools: boolean | null;
  terminalHooks: boolean | null;
  dictation: boolean | null;
  voiceMode: boolean | null;
  ownTools: Record<string, { listed: boolean; paseoTools: Record<string, unknown> | null }>;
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

/** What the room noted it set in the daemon at its last setup, or null where it noted nothing. */
export const lastSet = () => readRoomFile<RoomSet>(SET_FILE);

/** Notes what the room holds set in the daemon, once Paseo took it. */
export function noteSet(set: RoomSet): void {
  writeJson(join(ROOM_HOME, SET_FILE), set, 0o600);
}

/** Gives back what the room set last and sets no more where Paseo still holds the room's value, as it stood before the room first set it: `next` is what the room sets now, null at a removal, which gives back Paseo's tools for agents too. A line for the Owner when dictation or voice mode waits for the daemon's next start. */
export async function giveBack(paseo: PaseoApi, last: RoomSet | null, next: RoomSet | null): Promise<string[]> {
  const before = readRoomFile<Before>(SWITCHES_FILE);
  if (!before) return [];
  const { config } = await paseo.config.get();
  const now = config as Record<string, any>;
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
  if (tools.remove.length) await paseo.config.patch({ removeProviders: tools.remove } as never);
  if (Object.keys(tools.back).length) patch.providers = tools.back;
  if (Object.keys(patch).length > 0) await paseo.config.patch(patch as never);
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

/** Deletes Paseo's records of these seats, archived ones alone, since a delete ends an agent still running, DELETES_AT_ONCE at a time, each waited on for DELETE_MS; a seat whose delete Paseo refused or did not answer in time is looked for once more in Paseo's list, which alone tells whether its record went; notes the records Paseo still lists, or, where its list could not be read, those not confirmed deleted. */
async function deleteRecords(paseo: PaseoApi, seats: readonly { id: string }[]): Promise<string[]> {
  const unsure: string[] = [];
  for (let i = 0; i < seats.length; i += DELETES_AT_ONCE)
    await Promise.all(
      seats.slice(i, i + DELETES_AT_ONCE).map(({ id }) =>
        paseo.agents
          .ref(id)
          .delete({ timeoutMs: DELETE_MS })
          .catch(() => void unsure.push(id)),
      ),
    );
  const listed = await archivedSeats(paseo).then(
    (left) => new Set(left.map((seat) => seat.id)),
    () => null,
  );
  const counted = (count: number) => `${count} archived seat${count === 1 ? "" : "s"} of the room`;
  if (!listed)
    return unsure.length
      ? [`The records of ${counted(unsure.length)} were not confirmed deleted: Paseo's list could not be read.`]
      : [];
  const failed = unsure.filter((id) => listed.has(id));
  return failed.length ? [`Paseo still lists ${counted(failed.length)}: Paseo could not delete them.`] : [];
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

/** Takes the room out of Paseo and moves its files aside with its archived seats' Claude sessions, as Remove does; `records` also deletes those seats' records. The room's project leaves Paseo as the home's move is tried, since Paseo's watch of it holds the home on Windows; a home that cannot move stops it with that project opened again and nothing else changed. The project's removal is waited on only once the home has moved, and `finish` ends with its answer. */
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
    // a project Paseo still lists may be what holds the home: its reason is told with the home's
    const left = await projectLeft;
    await ensureRoomProject(paseo, () => {}).catch(() => {});
    throw left
      ? new Error(`${error instanceof Error ? error.message : String(error)}. ${left}`, { cause: error })
      : error;
  }
  const { removed } = await removeWithSdk(paseo);
  const notes = await giveBack(paseo, lastSet(), null);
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
  const repositories = controlsAside(notes);
  const movedTo = moveRoomHomeAside(ROOM_HOME);
  const finish = Promise.all([
    projectLeft.then((left) => void (left && notes.push(left))),
    pruneControls(repositories),
  ]).then(() => {});
  return { removed, movedTo, notes, finish };
}

/** Takes the room's acceptance control worktrees out before its home moves: their links to installed dependency folders removed, and those outside the room home, on a project's volume, put in the Trash, what no Trash takes named in `notes`; the git directories whose worktree lists then need pruning. */
function controlsAside(notes: string[]): string[] {
  const slots = readControls(ACCEPTANCE_DIR);
  for (const slot of slots) {
    unlinkShared(slot);
    if (isInside(slot.slotDir, ROOM_HOME) || !existsSync(slot.slotDir)) continue;
    if (!toTrash(slot.slotDir)) {
      notes.push(
        `The acceptance worktree ${slot.slotDir} stays: no Trash took it; delete it, then run git worktree prune in ${slot.commonDir}.`,
      );
      continue;
    }
    try {
      rmdirSync(dirname(slot.slotDir));
    } catch {
      // a folder that holds what is not the room's stays
    }
  }
  return [...new Set(slots.map((slot) => slot.commonDir))];
}

/** Prunes the worktree lists of the repositories the room's control worktrees came from, each git call within PRUNE_MS, so none lists a folder gone. */
async function pruneControls(repositories: readonly string[]): Promise<void> {
  await Promise.all(
    repositories.map((dir) => runGit(dir, ["worktree", "prune"], { timeoutMs: PRUNE_MS, maxBytes: 1 << 16 })),
  );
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
  const aside = readdirSync(dirname(ROOM_HOME))
    .filter((name) => name.startsWith(`${basename(ROOM_HOME)}.removed-`))
    .map((name) => join(dirname(ROOM_HOME), name));
  for (const path of aside) said.push(toTrash(path) ? `moved ${path} to the Trash` : `${path} stays: no Trash took it`);
  await finish;
  return [...said, ...notes];
}
