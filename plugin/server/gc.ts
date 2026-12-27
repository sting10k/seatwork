import settings from "../shared/settings.json";
import {
  existsSync,
  lstatSync,
  opendirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Host, LiveSeat } from "./host";
import type { MailEngine, SeatRecord } from "./coordination/engine";
import { timed } from "./operations/vitals";
import {
  ACCEPTANCE_DIR,
  ACP_DIR,
  PROJECT_FILES,
  PROJECTS_DIR,
  ROOM_HANDOFFS,
  ROOM_REVIEWS,
  RUNTIMES_DIR,
} from "./paths";
import { CORRUPT } from "./persisted";
import type { Scratch } from "./scratch";
import { stampedAt } from "./stamp";
import {
  asideOf,
  deleteTree,
  entriesOf,
  oneTree,
  placeIn,
  placeOf,
  removedFolder,
  removeFile,
  SET_ASIDE,
  setAside,
  type Place,
} from "./trees";
import { ACP_AGENTS } from "../shared/harness";
import { loggedBrief } from "./orchestration/brief";
import { parseSeat } from "./orchestration/seats";
import type { GcPolicy, RuntimeLeftovers } from "./policy";
import { routeOpen } from "../shared/workflow";
import { ROOM_SENDER } from "./coordination/address";

/** Garbage collection: idle seats, what gone seats left behind, and old files, each with a short keep. */

export const KEEP_LOG_DAYS: number = settings.keepLogDays;
export const KEEP_CLOSED_FOLLOWUPS_DAYS: number = settings.keepClosedFollowupsDays;
const KEEP_REMOVED_DAYS: number = settings.keepRemovedDays;
const DAY_MS = 86_400_000;
export const REVIEWS_SWEPT_MOST = 200;

/** How long a seat has been at rest, in ms; 0 while it works, starts, or waits on someone. */
function restMs(seat: LiveSeat): number {
  if (seat.status === "running" || seat.status === "initializing" || seat.waiting) return 0;
  return Date.now() - Date.parse(seat.updatedAt);
}

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** A district's records that age out with the room's logs (keepLogDays), or after `keepDays` of their own, or with `went` its leftovers that go once they can: `what` is how GC names them in its log, and `went` what it says of those gone. */
export interface DistrictRecords {
  what: string;
  went?: string;
  keepDays?: number;
  expire(before: Date): number | Promise<number>;
}

/** The room's garbage collection, a pass on a timer and a clean-up on each archive; a step that fails is logged and the others still run. `retained` gives the gone seats the room still needs, which stay known. */
export class Collector {
  private running = false;
  private heard: string[] | null = null;
  private opened: { seats: Set<string>; providers: Set<string> } | null = null;
  private passing: Promise<unknown> = Promise.resolve();
  private readonly ending = new AbortController();

  constructor(
    private readonly host: Host,
    private readonly engine: MailEngine,
    private readonly policy: GcPolicy,
    private readonly log: (message: string) => void,
    private readonly forgetAgent: (agentId: string) => void,
    private readonly retained: () => readonly string[],
    private readonly scratch: Pick<Scratch, "sweep">,
    private readonly keepMailDays: number = KEEP_LOG_DAYS,
    private readonly expireUnreadDays?: number,
    private readonly districts: readonly DistrictRecords[] = [],
  ) {}

  /** One full pass: idle seats, seat leftovers, finished mail past the mail's days, seats long gone and the districts' records past the logs' days, old handoffs and review reports; what it did, line by line, or null when a pass was already running or the room stopped. */
  run(): Promise<string[] | null> {
    if (this.running || this.ending.signal.aborted) return Promise.resolve(null);
    this.running = true;
    const pass = this.pass();
    this.passing = pass.catch(() => undefined);
    return pass;
  }

  /** The room stops: a pass under way ends before its next archive or call on the file system and runs no step after, and none starts; resolves once it has ended. A tree it was deleting stays set aside, for the next room's pass. */
  stop(): Promise<unknown> {
    this.ending.abort();
    return this.passing;
  }

  /** A seat opens: a pass under way keeps its temporary directory and its CLI's leftovers, as it keeps those of a seat open when it began. */
  seatOpens(agentId: string, provider: string): void {
    this.opened?.seats.add(agentId);
    this.opened?.providers.add(provider);
  }

  /** The pass `run` starts: its steps in order, none once the room stopped; what it did, line by line. */
  private async pass(): Promise<string[]> {
    const heard: string[] = [];
    this.heard = heard;
    this.opened = { seats: new Set(), providers: new Set() };
    try {
      // the app lists no closed seat of a provider out of its config: one out of it before or after the list holds its seats
      const before = await this.step("reading the configured providers", () => this.host.configuredProviders());
      const live = await this.step("listing the open seats", () => this.host.live());
      const after =
        live && before
          ? await this.step("confirming the configured providers", () => this.host.configuredProviders())
          : null;
      const configured = before && after ? new Set([...before].filter((provider) => after.has(provider))) : null;
      if (live) {
        await this.step("archiving idle seats", () => this.archiveIdleSeats(live));
        if (configured)
          await this.step("forgetting the seats long gone", () => {
            const gone = this.engine.forgetGone(
              new Set(live.keys()),
              KEEP_LOG_DAYS * DAY_MS,
              (id) => this.forgetAgent(id),
              { configured, retained: new Set(this.retained()) },
            );
            if (gone > 0) this.say(`gc: ${gone} seats gone more than ${KEEP_LOG_DAYS} days left the mail engine`);
          });
        await this.step("clearing closed seats' temporary folders", () =>
          this.scratch.sweep(
            () => this.openSeats(live),
            this.ending.signal,
            (line) => this.say(line),
          ),
        );
        await this.step("clearing what closed seats left", () => this.clearLeftovers(live));
      }
      const cutoff = new Date(Date.now() - this.keepMailDays * DAY_MS);
      await this.step("pruning mail", () => {
        const mails = this.engine.prune(cutoff.toISOString());
        if (mails > 0)
          this.say(`gc: ${mails} mails finished more than ${this.keepMailDays} days ago left the mail stores`);
        if (this.expireUnreadDays === undefined) return;
        const unread = this.engine.expire(new Date(Date.now() - this.expireUnreadDays * DAY_MS).toISOString());
        if (unread > 0) this.say(`gc: ${unread} mails sent only to be read went unread ${this.expireUnreadDays} days`);
      });
      const logCutoff = new Date(Date.now() - KEEP_LOG_DAYS * DAY_MS);
      for (const district of this.districts)
        await this.step(`expiring ${district.what}`, async () => {
          const gone = await district.expire(
            district.keepDays === undefined ? logCutoff : new Date(Date.now() - district.keepDays * DAY_MS),
          );
          if (gone > 0) this.say(`gc: ${gone} ${district.what} ${district.went ?? "past their keep left the room"}`);
        });
      await this.step("deleting old handoffs and review reports", () => this.dropCopies());
    } finally {
      this.running = false;
      this.heard = null;
      this.opened = null;
    }
    return heard;
  }

  /** Logs a line of the pass, and keeps it for whoever asked for the pass. */
  private say(line: string): void {
    this.log(line);
    this.heard?.push(line);
  }

  /** A seat was archived: forget what the room holds of it and bounce its mail, each a step said when it fails or holds the event loop. */
  async onArchived(agentId: string): Promise<void> {
    if (!this.engine.seat(agentId)) return;
    await this.attempt(`forgetting ${agentId}`, () => this.forgetAgent(agentId));
    await this.attempt(`bouncing the mail of ${agentId}`, () => this.engine.deliver(agentId));
  }

  /** Runs one step of the room's garbage collection; a failure is logged by name and ends that step only. */
  private async attempt<T>(step: string, work: () => T | Promise<T>): Promise<T | undefined> {
    try {
      return await timed("gc", step, (line) => this.say(line), work);
    } catch (error) {
      this.say(`gc: ${step} failed: ${reason(error)}`);
      return undefined;
    }
  }

  /** Runs one step of a pass, as `attempt` does, unless the room stopped. */
  private step<T>(step: string, work: () => T | Promise<T>): Promise<T | undefined> {
    return this.ending.signal.aborted ? Promise.resolve(undefined) : this.attempt(step, work);
  }

  /** Archives each seat at rest past its role's hours, judged again on a fresh read because the list is old by the time a long pass gets here; its parent is told unless the route up is off. */
  private async archiveIdleSeats(live: Map<string, LiveSeat>): Promise<void> {
    const seats = this.engine.allSeats();
    const hasLiveDescendant = (id: string) =>
      seats.some((s) => s.agentId !== id && live.has(s.agentId) && this.engine.isAncestor(id, s.agentId));
    for (const seat of seats) {
      if (this.ending.signal.aborted) return;
      const agent = live.get(seat.agentId);
      if (!agent) continue;
      const hours = this.policy.idleHoursBeforeArchive[seat.role] ?? 0;
      if (hours <= 0) continue;
      if (!(restMs(agent) > hours * 3_600_000)) continue;
      if (hasLiveDescendant(seat.agentId)) continue;
      let fresh: LiveSeat | null;
      try {
        fresh = await this.host.seat(seat.agentId);
      } catch (error) {
        this.say(`gc: cannot read ${seat.agentId}, left alone: ${reason(error)}`);
        continue;
      }
      if (this.ending.signal.aborted) return;
      if (!fresh || !(restMs(fresh) > hours * 3_600_000)) continue;
      const idleHours = Math.round(restMs(fresh) / 3_600_000);
      try {
        await this.host.archive(seat.agentId);
      } catch (error) {
        this.say(`gc: archive ${seat.agentId} failed: ${reason(error)}`);
        continue;
      }
      live.delete(seat.agentId);
      this.say(`gc: archived ${seat.role} ${seat.agentId} (${seat.title ?? ""}) idle ${idleHours}h`);
      const parent = this.engine.parentOf(seat.agentId);
      const above = parent ? this.engine.seat(parent) : undefined;
      if (this.policy.tellParent && above && live.has(above.agentId) && routeOpen(seat.role, above.role)) {
        await this.attempt(`telling ${above.agentId} that ${seat.agentId} was archived`, () =>
          this.engine.post({
            from: ROOM_SENDER,
            to: above.agentId,
            priority: "fyi",
            signal: "GC",
            subject: `GC: archived ${seat.role} ${seat.title ?? seat.agentId} after ${idleHours}h idle`,
            body: `The room archived ${seat.role} ${seat.agentId} ("${seat.title ?? ""}"): idle for ${idleHours} hours with nothing alive below it. Nothing was waiting on it. If its work still matters, launch a new seat with the brief and what was tried.`,
            needs: "nothing",
            quiet: true,
          }),
        );
      }
    }
  }

  /** The seats the room holds open. */
  private held(): SeatRecord[] {
    return this.engine.allSeats().filter((seat) => this.engine.isOpen(seat.agentId));
  }

  /** The seats a pass holds open: those the app listed, those the room holds open though the app does not list them, their provider out of its config, and those opened since the pass began. */
  private openSeats(live: ReadonlyMap<string, LiveSeat>): string[] {
    return [...live.keys(), ...this.held().map((seat) => seat.agentId), ...(this.opened?.seats ?? [])];
  }

  /** The agent CLI leftovers of seats that are closed, a home's providers judged open or not again before each is deleted, one a seat opened on since the pass began counting as open; a seat the room holds open that the app does not list, its provider out of the app's config, keeps its own. */
  private async clearLeftovers(live: ReadonlyMap<string, LiveSeat>): Promise<void> {
    const providers = () =>
      new Set([
        ...[...live.values(), ...this.held()].flatMap((seat) => seat.provider || []),
        ...(this.opened?.providers ?? []),
      ]);
    const signal = this.ending.signal;
    for (const line of await sweepRuntimes(RUNTIMES_DIR, providers, this.policy.runtimes, signal))
      this.say(`gc: ${line}`);
    for (const line of await sweepAcpLogs(ACP_DIR, Date.now() - KEEP_LOG_DAYS * DAY_MS, providers, signal))
      this.say(`gc: ${line}`);
  }

  /** A successor holds its handoff in its prompt, and a reviewer's long report is read when its review comes in: the files are copies for people. */
  private dropCopies(): void {
    const before = Date.now() - KEEP_LOG_DAYS * DAY_MS;
    const homes = this.engine.swept().flatMap((root) => this.engine.homeOf(root) ?? []);
    const folders = [ROOM_HANDOFFS, ...homes.map((home) => join(home, PROJECT_FILES.handoffs))];
    for (const folder of folders)
      for (const file of dropOld(folder, ".md", before))
        this.say(`gc: deleted ${file}, a handoff older than ${KEEP_LOG_DAYS} days`);
    for (const reviews of [ROOM_REVIEWS, ...homes.map((home) => join(home, PROJECT_FILES.reviews))]) {
      try {
        const there = lstatSync(reviews, { throwIfNoEntry: false });
        const gone = there && !there.isSymbolicLink() ? dropUnwrittenAtTop(reviews, before) : 0;
        if (gone > 0) this.say(`gc: deleted ${gone} review files not written for ${KEEP_LOG_DAYS} days in ${reviews}`);
      } catch (error) {
        this.say(`gc: could not sweep ${reviews}: ${reason(error)}`);
      }
    }
  }
}

type Line = Record<string, unknown>;

const SEAT_RECORDS = "registry-log.jsonl";
/** Rewrites a log without the lines `keep` refuses, given its parsed lines in order (null where one is not JSON); returns how many went. */
function trimLog(file: string, keep: (lines: readonly (Line | null)[]) => boolean[]): number {
  if (!existsSync(file)) return 0;
  const texts = readFileSync(file, "utf8")
    .split("\n")
    .filter((text) => text.trim());
  const parsed = texts.map((text): Line | null => {
    try {
      return JSON.parse(text) as Line;
    } catch {
      return null;
    }
  });
  const kept = keep(parsed);
  const lines = texts.filter((_, index) => kept[index]);
  if (lines.length === texts.length) return 0;
  if (lines.length === 0) rmSync(file, { force: true });
  else {
    writeFileSync(`${file}.tmp`, `${lines.join("\n")}\n`, { mode: statSync(file).mode & 0o777 });
    renameSync(`${file}.tmp`, file);
  }
  return texts.length - lines.length;
}

/** The seat records still needed: recent or undated ones; of open seats and the seats above them, the last and the newest that logged the seat's brief, which are all a start reads of a seat; the newest of each folder; a seat whose last record is not archived and whose provider is out of the app's config, which the app does not list, is open. */
function seatRecordsNeeded(since: number, open: ReadonlySet<string>, configured: ReadonlySet<string>) {
  return (lines: readonly (Line | null)[]): boolean[] => {
    const byId = new Map<string, Line>();
    const briefed = new Map<string, Line>();
    const newest = new Map<string, Line>();
    for (const line of lines) {
      if (!line) continue;
      if (typeof line.agentId === "string") byId.set(line.agentId, line);
      if (typeof line.agentId === "string" && loggedBrief(line.brief)) briefed.set(line.agentId, line);
      if (typeof line.cwd === "string") newest.set(line.cwd, line);
    }
    const unlisted = [...byId].filter(
      ([, line]) => !line.archived && typeof line.provider === "string" && !configured.has(line.provider),
    );
    const needed = new Set<string>();
    for (const id of [...open, ...unlisted.map(([id]) => id)]) {
      let at: string | undefined = id;
      while (at && !needed.has(at)) {
        needed.add(at);
        const parent: unknown = byId.get(at)?.parentAgentId;
        at = typeof parent === "string" ? parent : undefined;
      }
    }
    return lines.map(
      (line) =>
        line !== null &&
        (!(Date.parse(String(line.at)) < since) ||
          (needed.has(String(line.agentId)) &&
            (byId.get(String(line.agentId)) === line || briefed.get(String(line.agentId)) === line)) ||
          (typeof line.cwd === "string" && newest.get(line.cwd) === line)),
    );
  };
}

/** The seats the app lists open, read between two reads of the providers in its config, and the providers in it at both, so that one taken out or laid again meanwhile counts as out; undefined where a read fails or `signal` is aborted. */
export async function seatsListed(
  host: Pick<Host, "live" | "configuredProviders">,
  signal?: AbortSignal,
): Promise<{ open: ReadonlySet<string>; configured: ReadonlySet<string> } | undefined> {
  if (signal?.aborted) return undefined;
  const before = await host.configuredProviders();
  if (!before || signal?.aborted) return undefined;
  const live = await host.live().catch(() => undefined);
  if (!live || signal?.aborted) return undefined;
  const after = await host.configuredProviders();
  if (!after || signal?.aborted) return undefined;
  return { open: new Set(live.keys()), configured: new Set([...before].filter((provider) => after.has(provider))) };
}

/** Clears old log lines, retired files, set-aside folders, damaged files set aside and taken-out local skills; the seat records too once `seats` names the open seats and the providers in the app's config. A folder is deleted off the event loop and one that cannot be is named; nothing more once `signal` is aborted. */
export async function collectFiles(
  roomHome: string,
  now: Date,
  seats: { open: ReadonlySet<string>; configured: ReadonlySet<string> } | undefined,
  signal: AbortSignal,
): Promise<string[]> {
  const done: string[] = [];
  if (signal.aborted) return done;
  const since = now.getTime() - KEEP_LOG_DAYS * DAY_MS;
  if (seats) {
    const gone = trimLog(join(roomHome, SEAT_RECORDS), seatRecordsNeeded(since, seats.open, seats.configured));
    if (gone > 0) done.push(`${gone} seat records that no recent or open seat or folder needs left ${SEAT_RECORDS}`);
  }
  done.push(...(await sweepRemoved(roomHome, KEEP_REMOVED_DAYS, now, signal)));
  done.push(
    ...(await dropStamped(
      join(roomHome, "skills-local", "removed"),
      stampAfter(""),
      KEEP_REMOVED_DAYS,
      now,
      `local skills taken out more than ${KEEP_REMOVED_DAYS} days ago`,
      signal,
    )),
  );
  for (const folder of keptIn(roomHome))
    done.push(
      ...(await dropStamped(
        folder,
        (entry) => CORRUPT_FILE.exec(entry)?.[1] ?? "",
        KEEP_REMOVED_DAYS,
        now,
        `a damaged file set aside more than ${KEEP_REMOVED_DAYS} days ago`,
        signal,
      )),
    );
  return done;
}

const CORRUPT_FILE = new RegExp(`^[^.]+\\.json${CORRUPT.replace(".", "\\.")}(.+)$`);

/** The folders of a room home whose files the room keeps across restarts, where it sets a damaged one aside: its own, its mail's, its acceptance record's and each project's mail. */
function keptIn(roomHome: string): string[] {
  const projects = join(roomHome, basename(PROJECTS_DIR));
  const homes = existsSync(projects) ? readdirSync(projects).map((name) => join(projects, name)) : [];
  return [
    roomHome,
    join(roomHome, basename(ACCEPTANCE_DIR)),
    ...[roomHome, ...homes].map((home) => join(home, PROJECT_FILES.mail)),
  ];
}

/** What an entry's name holds after `prefix`; nothing where it does not begin with it. */
const stampAfter = (prefix: string) => (entry: string) => (entry.startsWith(prefix) ? entry.slice(prefix.length) : "");

/** Deletes the entries of `dir` older than `days` by the stamp `stampOf` finds in their name, `what` naming them in its lines. */
async function dropStamped(
  dir: string,
  stampOf: (entry: string) => string,
  days: number,
  now: Date,
  what: string,
  signal: AbortSignal,
): Promise<string[]> {
  if (signal.aborted || !existsSync(dir)) return [];
  const dated: { path: string; at: number }[] = [];
  for (const entry of readdirSync(dir)) {
    const at = stampedAt(stampOf(entry));
    if (at !== null) dated.push({ path: join(dir, entry), at });
  }
  dated.sort((a, b) => b.at - a.at);
  const gone = dated.filter((entry) => now.getTime() - entry.at >= days * DAY_MS).map((entry) => entry.path);
  const done: string[] = [];
  for (const path of gone) {
    const line = await deleted(path, what, signal);
    if (line === null) break;
    done.push(line);
  }
  return done;
}

/** Deletes the `suffix` files of a folder not written since `before`; returns them. */
function dropOld(dir: string, suffix: string, before: number): string[] {
  if (!existsSync(dir)) return [];
  const gone = readdirSync(dir)
    .filter((name) => name.endsWith(suffix))
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).mtimeMs < before);
  for (const path of gone) rmSync(path, { force: true });
  return gone;
}

/** Deletes the log files an ACP agent's home under `acpDir` keeps (shared/acp-agents.json, `logs`) unwritten since `before`, and, while no seat of the agent is open (`open`, by provider, read again before each delete), the session files of its `sessions` folders unwritten since then, off the event loop; the home and its sign-in stay. */
export async function sweepAcpLogs(
  acpDir: string,
  before: number,
  open: () => ReadonlySet<string>,
  signal: AbortSignal,
): Promise<string[]> {
  const done: string[] = [];
  const inUse = (agent: string) => [...open()].some((provider) => parseSeat(provider)?.agent === agent);
  for (const [agent, { logs, sessions }] of Object.entries(ACP_AGENTS)) {
    const dir = logs ? join(acpDir, agent, logs) : null;
    if (dir && statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
      const gone = dropUnwrittenAtTop(dir, before);
      if (gone > 0) done.push(`deleted ${gone} log files not written for ${KEEP_LOG_DAYS} days in ${dir}`);
    }
    for (const folder of sessions ?? []) {
      if (signal.aborted || inUse(agent)) break;
      const path = join(acpDir, agent, folder);
      if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) continue;
      let gone: number;
      try {
        const free = () => !inUse(agent);
        gone = (await oneTree(signal, async () => dropUnwritten(await placeOf(path, free), before, signal))).gone;
      } catch (error) {
        if (signal.aborted) break;
        done.push(`could not clear ${path}: ${reason(error)}`);
        continue;
      }
      if (gone > 0) done.push(`deleted ${gone} session files not written for ${KEEP_LOG_DAYS} days in ${path}`);
    }
  }
  return done;
}

/** Deletes the plain files at the top of `dir` unwritten since `before`, of its first REVIEWS_SWEPT_MOST entries; returns how many went. */
function dropUnwrittenAtTop(dir: string, before: number): number {
  const names: string[] = [];
  const folder = opendirSync(dir);
  try {
    for (let seen = 0, entry; seen < REVIEWS_SWEPT_MOST && (entry = folder.readSync()); seen += 1)
      if (entry.isFile()) names.push(entry.name);
  } finally {
    folder.closeSync();
  }
  const gone = names.map((name) => join(dir, name)).filter((path) => statSync(path).mtimeMs < before);
  for (const path of gone) rmSync(path, { force: true });
  return gone.length;
}

/** Drops the files under `dir` unwritten since `before`, and emptied folders, one call at a time off the event loop while the place is free, judged in the run that issues each delete, and ends at the first no; each folder read once; follows no link, one put in a folder's place meanwhile neither. */
async function dropUnwritten(
  dir: Place,
  before: number,
  signal: AbortSignal,
): Promise<{ gone: number; empty: boolean }> {
  let gone = 0;
  const entries = await entriesOf(dir, signal);
  let kept = entries ? 0 : 1;
  for (const entry of entries ?? []) {
    const path = join(dir.path, entry.name);
    if (entry.isDirectory()) {
      const inner = await dropUnwritten(placeIn(dir, entry.name), before, signal);
      gone += inner.gone;
      if (dir.free && !dir.free()) return { gone, empty: false };
      if (!inner.empty || !(await removedFolder(path, dir, signal))) kept += 1;
    } else if (entry.isFile() && ((await lstat(path).catch(() => null))?.mtimeMs ?? before) < before) {
      if (!(await removeFile(path, dir, signal))) return { gone, empty: false };
      gone += 1;
    } else kept += 1;
  }
  return { gone, empty: kept === 0 };
}

/** Clears what agent CLIs left in seats' homes, one home at a time, so a home that cannot be cleared is named and the rest still are; `open` gives the providers that have a seat, read again before each delete. An entry the CLI makes again is set aside in the run that judges its home closed, then deleted off the event loop, so a CLI that starts meanwhile makes its own; one a pass cut short left set aside goes once its home is closed. */
export async function sweepRuntimes(
  dir: string,
  open: () => ReadonlySet<string>,
  leftovers: Partial<Record<string, RuntimeLeftovers>>,
  signal: AbortSignal,
): Promise<string[]> {
  const done: string[] = [];
  const before = Date.now() - KEEP_LOG_DAYS * DAY_MS;
  /** An entry at the top of the home itself, by a plain name: nothing above it or under a folder of it, which may be a link, and nothing reached through a link. */
  const own = (home: string, name: string) => {
    if (!name || /[\\/]/.test(name) || name === "." || name === "..") return null;
    const path = join(home, name);
    const found = lstatSync(path, { throwIfNoEntry: false });
    return found && !found.isSymbolicLink() ? { path, folder: found.isDirectory() } : null;
  };
  for (const [harness, left] of Object.entries(leftovers)) {
    const homes = join(dir, harness);
    if (!left || !existsSync(homes)) continue;
    for (const role of readdirSync(homes).sort()) {
      if (signal.aborted) return done;
      const provider = `${harness}-${role}`;
      const free = () => !open().has(provider);
      if (!free()) continue;
      const home = join(homes, role);
      try {
        for (const name of (await readdir(home)).filter((one) => one.startsWith(SET_ASIDE))) {
          await oneTree(signal, () => deleteTree(join(home, name), signal));
          done.push(`deleted ${join(home, name)}, left set aside by a pass cut short`);
        }
        for (const name of left.rebuilt) {
          const entry = own(home, name);
          if (!entry) continue;
          const aside = asideOf(entry.path);
          if ((await setAside(entry.path, aside, () => free() && own(home, name) !== null, signal)) !== "done")
            continue;
          await oneTree(signal, () => deleteTree(aside, signal));
          done.push(`deleted ${entry.path}, which ${harness} makes again`);
        }
        for (const name of left.sessions) {
          const entry = own(home, name);
          if (!entry?.folder || !free()) continue;
          const { gone } = await oneTree(signal, async () =>
            dropUnwritten(await placeOf(entry.path, free), before, signal),
          );
          if (gone > 0)
            done.push(`deleted ${gone} session files not written for ${KEEP_LOG_DAYS} days in ${entry.path}`);
        }
      } catch (error) {
        if (signal.aborted) return done;
        done.push(`could not clear ${home}: ${reason(error)}`);
      }
    }
  }
  return done;
}

/** Deletes the folders set aside beside a room home after `days`. */
export function sweepRemoved(roomHome: string, days: number, now: Date, signal: AbortSignal): Promise<string[]> {
  return dropStamped(
    dirname(roomHome),
    stampAfter(`${basename(roomHome)}.removed-`),
    days,
    now,
    `set aside more than ${days} days ago`,
    signal,
  );
}

/** Deletes a file or a folder's tree in its turn among the sweeps' deletes, off the event loop; its line, `deleted <path>, <what>` or what stopped it; null once `signal` is aborted. */
async function deleted(path: string, what: string, signal: AbortSignal): Promise<string | null> {
  try {
    await oneTree(signal, () => deleteTree(path, signal));
    return `deleted ${path}, ${what}`;
  } catch (error) {
    return signal.aborted ? null : `could not delete ${path}, ${what}: ${reason(error)}`;
  }
}
