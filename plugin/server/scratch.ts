import settings from "../shared/settings.json";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { statfs } from "node:fs/promises";
import { join } from "node:path";
import { realPath } from "./files";
import type { Host } from "./host";
import { SCRATCH_FILE, SEAT_TMP_DIR } from "./paths";
import { parseJson, setDamagedAside, writeJson } from "./persisted";
import { deleteTree, errnoOf, oneTree, SET_ASIDE, setAside } from "./trees";

/** The seats' temporary folders: one for each seat, made at its opening, and a record of those the room made itself, the only ones it deletes, some hours after their seat was archived or sooner while their volume is short of space. */

const KEEP_MS = settings.keepScratchHours * 3_600_000;
const GIB = 2 ** 30;
const ID = /^[0-9a-f]{16}$/;
const LEAF = /^[0-9a-z_][0-9a-z_-]{0,7}$/;

const SHARED = "two seats' ids share its name";
const REPLACED = "something else stands at its name";
const UNSURE = "a removal cut short left it in doubt";
const UNREAD = "a look at it gave no answer";
const NO_ANSWER = "the app gave no answer about its seat";
const NO_VERDICTS = "the record of hand-ins gave no answer";

/** The archive a seat is closed by: the app's own time of it, which names it, and when the room first saw it, in ms. */
interface Close {
  archivedAt: string;
  seen: number;
}

/** A directory's identity on its file system: its device, its file number, and its birth in ns, as a file number is given again once free. */
interface Identity {
  dev: string;
  ino: string;
  born: string;
}

/** A folder the room made for a seat: `kept`, `removing` from just before it is set aside under a name of its `id` until it is gone, or in `conflict`, left for good; `closed` while its seat is archived, and `stays` why it could not go, as last said. */
interface Allocation extends Identity {
  id: string;
  seat: string;
  state: "kept" | "removing" | "conflict";
  closed?: Close;
  stays?: string;
}

/** What a sweep goes by: the scratch root's real path, the open seats now, the room's stop, where its lines go, and `blind` once a reading of the free space did not come, after which none goes early. */
interface Pass {
  root: string;
  blind: boolean;
  open: () => readonly string[];
  signal: AbortSignal;
  say: (line: string) => void;
}

/** What the record needs of the room: the app's word on a seat's archive, whether a hand-in of a seat waits for a verdict one of the `open` seats may still bring, the machine's floor of free space as its policy has it, and the log. */
export interface ScratchDeps {
  host: Pick<Host, "archivedAt">;
  awaitsVerdict: (seat: string, open: readonly string[]) => boolean;
  floorGiB: unknown;
  log: (line: string) => void;
}

/** The name of a seat's folder where it is one plain name on every file system, else null. */
const leafOf = (seat: string): string | null => {
  const name = seat.slice(0, 8);
  return LEAF.test(name) ? name : null;
};

const codeOf = (error: unknown): string => errnoOf(error) || (error instanceof Error ? error.name : "unknown");

/** Whether the app's time of an archive is one, and not ahead of the clock. */
const past = (at: unknown): at is string => typeof at === "string" && Date.parse(at) <= Date.now();

/** The identity of the directory at `path` itself, null where something else is there; throws where nothing is. */
function identityAt(path: string): Identity | null {
  const found = lstatSync(path, { bigint: true });
  return found.isDirectory()
    ? { dev: String(found.dev), ino: String(found.ino), born: String(found.birthtimeNs) }
    : null;
}

/** What a look at `path` found: a directory by its identity, null for something else, nothing, or no answer. */
function foundAt(path: string): Identity | null | "absent" | "unread" {
  try {
    return identityAt(path);
  } catch (error) {
    return errnoOf(error) === "ENOENT" ? "absent" : "unread";
  }
}

/** What a look found against an allocation: its own directory, something else, nothing, or no answer. */
function heldAgainst(found: ReturnType<typeof foundAt>, own: Identity): "own" | "other" | "absent" | "unread" {
  if (found === "absent" || found === "unread") return found;
  return found && found.dev === own.dev && found.ino === own.ino && found.born === own.born ? "own" : "other";
}

const lookAt = (path: string, own: Identity) => heldAgainst(foundAt(path), own);

/** A row of the record as the room wrote it; null for one whose id or seat makes no plain name, or whose close is not one, as both decide what is deleted. */
function allocationOf(row: any): Allocation | null {
  const whole =
    ID.test(row?.id) &&
    typeof row.seat === "string" &&
    leafOf(row.seat) !== null &&
    (row.closed === undefined || (typeof row.closed?.archivedAt === "string" && Number.isFinite(row.closed.seen)));
  return whole ? (row as Allocation) : null;
}

/** Makes `path` a directory that was not there; false where it was, or could only be made as any folder is. */
function madeNew(path: string): boolean {
  try {
    mkdirSync(path, { mode: 0o700 });
    return true;
  } catch {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    return false;
  }
}

/** The seats' temporary folders and the record of them (SCRATCH_FILE), held in memory once read and written at each change. */
export class Scratch {
  private held: Map<string, Allocation> | null = null;
  private changed = false;
  private fault = "";
  private readonly floor: number;

  constructor(private readonly deps: ScratchDeps) {
    const { floorGiB } = deps;
    const sound = typeof floorGiB === "number" && Number.isFinite(floorGiB) && floorGiB >= 0;
    this.floor = sound ? floorGiB * GIB : 0;
    if (!sound)
      deps.log(
        `gc: gc.scratchFreeFloorGiB in policy.json is ${String(JSON.stringify(floorGiB)).slice(0, 40)}, which is no number of GiB from 0 up: it counts as 0, and closed seats' temporary folders go by their age alone`,
      );
  }

  /** The folder a seat opens with, made where it is not there; it goes on record only where the room made it, and a seat opens with it whatever becomes of the record. */
  folderFor(seat: string): string {
    const path = join(SEAT_TMP_DIR, seat.slice(0, 8));
    mkdirSync(SEAT_TMP_DIR, { recursive: true, mode: 0o700 });
    const made = madeNew(path);
    try {
      this.opened(seat, path, made);
    } catch (error) {
      this.trouble(`gc: the temporary folder of ${seat} is left out of its record (${codeOf(error)}), and stays`);
    }
    return path;
  }

  /** A seat was archived, at the app's own time of it. */
  archived(seat: string, archivedAt: unknown): void {
    const record = this.record();
    if (!record) return;
    for (const one of record.values()) if (one.seat === seat) this.stamp(one, archivedAt);
    this.save();
  }

  /** Deletes the folders on record of seats the app says are archived and no hand-in of theirs waits for a verdict an open seat may still bring: those closed for the keep, then, while the volume has less free than the machine's floor, the others, the longest closed first; what a sweep cut short left is settled before. */
  async sweep(open: () => readonly string[], signal: AbortSignal, say: (line: string) => void): Promise<void> {
    const record = this.record();
    const root = this.root();
    if (!record || !root) return;
    const pass: Pass = { root, blind: false, open, signal, say };
    try {
      for (const one of [...record.values()]) if (one.state === "removing") await this.settle(one, pass);
      for (const one of [...record.values()])
        if (one.state !== "removing" && this.standing(one, root) === "absent" && this.setBeside(one, root) === "absent")
          this.end(one);
      await this.readCloses(pass);
      const closed = [...record.values()]
        .filter((one) => one.state === "kept" && one.closed)
        .sort((a, b) => a.closed!.seen - b.closed!.seen);
      const aged = closed.filter((one) => this.closedFor(one) >= KEEP_MS);
      for (const one of aged) await this.remove(one, pass, false);
      for (const one of closed) {
        if (aged.includes(one)) continue;
        if (!(await this.short(pass))) break;
        await this.remove(one, pass, true);
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      this.save();
    }
  }

  /** A seat opens at `path`: its close ends, its folder goes on record where the room just made it, and one whose name another seat's folder on record has is in conflict. */
  private opened(seat: string, path: string, made: boolean): void {
    const name = leafOf(seat);
    const record = this.record();
    if (!name || !record) return;
    let shared = false;
    for (const one of [...record.values()]) {
      if (leafOf(one.seat) !== name) continue;
      if (one.seat === seat) {
        this.stamp(one, null);
        if (made && one.state === "kept") this.end(one);
      } else if (one.state !== "removing" || lookAt(path, one) === "own") this.conflict(one, SHARED, this.deps.log);
      shared ||= one.state === "conflict";
    }
    const saved = this.save();
    if (!made || shared || !saved) return;
    if (record.size >= settings.scratchRecordMost)
      return this.trouble(
        `gc: the record of seats' temporary folders holds its most, ${settings.scratchRecordMost}: one made past it is left out, and stays`,
      );
    const identity = identityAt(path);
    if (!identity) return;
    const id = randomBytes(8).toString("hex");
    record.set(id, { id, seat, ...identity, state: "kept" });
    this.changed = true;
    if (!this.save()) record.delete(id);
  }

  /** Asks the app about the closed seats whose archive the room has not seen, a bounded number a pass, those asked longest ago first. */
  private async readCloses({ open, signal }: Pass): Promise<void> {
    const record = this.record()!;
    const unseen = [...record.values()].filter((one) => one.state === "kept" && !one.closed && !isOpen(one, open()));
    for (const one of unseen.slice(0, settings.scratchReadsMost)) {
      signal.throwIfAborted();
      // the record's order is the order of asking
      record.delete(one.id);
      record.set(one.id, one);
      try {
        this.stamp(one, await this.deps.host.archivedAt(one.seat));
      } catch {
        // asked again at a later pass
      }
    }
  }

  /** Takes one closed seat's folder: its removal is on record before it is set aside, and each condition is read again just before the rename; `early` for one that goes before its keep, while the volume is short. */
  private async remove(one: Allocation, pass: Pass, early: boolean): Promise<void> {
    const { signal, root } = pass;
    signal.throwIfAborted();
    let why = this.refusal(one, pass, early);
    if (why === null) {
      one.state = "removing";
      this.changed = true;
      let outcome: Awaited<ReturnType<typeof setAside>> = "refused";
      if (this.save())
        try {
          outcome = await setAside(
            this.path(one, root),
            this.aside(one, root),
            () => (why = this.refusal(one, pass, early)) === null,
            signal,
            async () => {
              why = await this.unconfirmed(one, pass, early);
              return why === null;
            },
          );
        } catch (error) {
          why = signal.aborted ? "" : `a program holds it (${codeOf(error)})`;
        }
      if (outcome === "done") return this.finish(one, pass);
      if (one.state === "removing") one.state = "kept";
      this.changed = true;
    }
    if (!signal.aborted) this.stays(one, why || undefined, pass.say);
    this.save();
  }

  /** Why a folder does not go now by what the room itself can read, in one run: null where it goes, empty where there is nothing to say of it. */
  private refusal(one: Allocation, { root, open }: Pass, early: boolean): string | null {
    if (!one.closed || this.closedFor(one) < (early ? 0 : KEEP_MS) || isOpen(one, open())) return "";
    const standing = this.standing(one, root);
    const beside = this.setBeside(one, root);
    if (standing === "absent") return "";
    if (standing === "unread" || beside === "unread") return UNREAD;
    if (standing !== "own" || beside !== "absent") return REPLACED;
    try {
      return this.deps.awaitsVerdict(one.seat, open()) ? "" : null;
    } catch {
      return NO_VERDICTS;
    }
  }

  /** Why a folder does not go now by what is asked just before its rename, the volume's free space for an early one and then the app's word on its seat, as `refusal` says it; another answer than the close on record ends or renews that close. */
  private async unconfirmed(one: Allocation, pass: Pass, early: boolean): Promise<string | null> {
    if (early && !(await this.short(pass))) return "";
    const { closed } = one;
    let archivedAt: string | null;
    try {
      archivedAt = await this.deps.host.archivedAt(one.seat);
    } catch {
      return NO_ANSWER;
    }
    this.stamp(one, archivedAt);
    return closed && one.closed === closed ? null : "";
  }

  /** Whether the scratch root's volume has less free for the room than the machine's floor; false where it has no floor or the reading does not come. */
  private async short(pass: Pass): Promise<boolean> {
    if (this.floor === 0 || pass.blind) return false;
    try {
      const { bavail, bsize } = await statfs(pass.root);
      return bavail * bsize < this.floor;
    } catch (error) {
      pass.blind = true;
      this.trouble(
        `gc: the free space of ${pass.root} is not known (${codeOf(error)}): no temporary folder goes early`,
      );
      return false;
    }
  }

  /** Settles a removal a sweep cut short, by what stands at both of its names: finished once set aside, back to kept where it never was, ended where it is gone, else a conflict; a look that gives no answer leaves it to the next pass. */
  private async settle(one: Allocation, pass: Pass): Promise<void> {
    const { root, say } = pass;
    const found = foundAt(this.path(one, root));
    const standing = heldAgainst(found, one);
    const beside = this.setBeside(one, root);
    if (standing === "unread" || beside === "unread") return this.stays(one, UNREAD, say);
    const vacated = standing === "absent" || this.anotherIs(one, found);
    if (beside !== "absent" && vacated) return this.finish(one, pass);
    if (beside === "absent" && vacated) this.end(one);
    else if (beside === "absent" && standing === "own") {
      one.state = "kept";
      this.changed = true;
      this.stays(one, undefined, say);
    } else this.conflict(one, UNSURE, say);
  }

  /** Deletes a folder set aside, in its turn among the sweeps' deletes, where it is still the one on record; its entry ends once it is gone, and one not there, or whose look gives no answer, is left to the next pass. */
  private async finish(one: Allocation, pass: Pass): Promise<void> {
    const { root, signal, say } = pass;
    const aside = this.aside(one, root);
    try {
      const beside = await oneTree(signal, async () => {
        const now = lookAt(aside, one);
        if (now === "own") await deleteTree(aside, signal);
        return now;
      });
      if (beside === "other") return this.conflict(one, UNSURE, say);
      if (beside !== "own") return this.stays(one, beside === "unread" ? UNREAD : undefined, say);
      this.end(one);
      this.save();
      say(`gc: deleted ${this.path(one, SEAT_TMP_DIR)}, a closed seat's`);
    } catch (error) {
      if (signal.aborted) throw error;
      this.stays(one, `what is left of it is held (${codeOf(error)})`, say);
      this.save();
    }
  }

  /** Whether what was found at the name of `one` is the folder of another allocation, made since. */
  private anotherIs(one: Allocation, found: ReturnType<typeof foundAt>): boolean {
    return [...this.record()!.values()].some(
      (other) => other !== one && leafOf(other.seat) === leafOf(one.seat) && heldAgainst(found, other) === "own",
    );
  }

  private standing = (one: Allocation, root: string) => lookAt(this.path(one, root), one);
  private setBeside = (one: Allocation, root: string) => lookAt(this.aside(one, root), one);
  private closedFor = (one: Allocation): number => (one.closed ? Date.now() - one.closed.seen : -1);

  /** The path of an allocation's folder: the scratch root and the one plain name of its seat's id. */
  private path(one: Allocation, root: string): string {
    const name = leafOf(one.seat);
    if (!name) throw new Error("a seat's id names no folder");
    return join(root, name);
  }

  /** The path an allocation is set aside under: the scratch root and a name of its own id. */
  private aside(one: Allocation, root: string): string {
    return join(root, `${SET_ASIDE}${one.id}`);
  }

  /** The scratch root's real path, null where it is not there. */
  private root(): string | null {
    try {
      return realPath(SEAT_TMP_DIR);
    } catch {
      return null;
    }
  }

  /** Holds the app's word on a seat's archive against its folder: a time of an archive new to the room is a close it first sees now, and anything else ends the close. */
  private stamp(one: Allocation, archivedAt: unknown): void {
    if (one.closed?.archivedAt === archivedAt && past(archivedAt)) return;
    if (!one.closed && !past(archivedAt)) return;
    if (past(archivedAt)) one.closed = { archivedAt, seen: Date.now() };
    else delete one.closed;
    this.changed = true;
  }

  private conflict(one: Allocation, why: string, say: (line: string) => void): void {
    one.state = "conflict";
    this.changed = true;
    this.stays(one, why, say);
  }

  /** Keeps why a folder stays, and says it once, when it begins or changes. */
  private stays(one: Allocation, why: string | undefined, say: (line: string) => void): void {
    if (one.stays === why) return;
    one.stays = why;
    this.changed = true;
    if (why) say(`gc: the temporary folder tmp/${leafOf(one.seat)} stays: ${why}`);
  }

  private end(one: Allocation): void {
    this.record()?.delete(one.id);
    this.changed = true;
  }

  /** The record, read at its first use; null while its file is there and cannot be read; one that holds no list is set aside, and a new one begun. */
  private record(): Map<string, Allocation> | null {
    if (this.held) return this.held;
    let rows: unknown;
    try {
      rows = parseJson(readFileSync(SCRATCH_FILE, "utf8"));
    } catch (error) {
      if (errnoOf(error) && errnoOf(error) !== "ENOENT") {
        this.trouble(`gc: the record of seats' temporary folders is held (${codeOf(error)}): those folders stay`);
        return null;
      }
      if (errnoOf(error)) rows = [];
    }
    if (!Array.isArray(rows)) {
      const aside = setDamagedAside(SCRATCH_FILE);
      this.trouble(
        `gc: scratch.json holds no record${aside ? ` and is set aside as ${aside}` : " and could not be set aside"}: the temporary folders it named stay`,
      );
      rows = [];
    }
    const whole = (rows as unknown[]).flatMap((row) => allocationOf(row) ?? []);
    this.held = new Map(whole.map((one) => [one.id, one]));
    return this.held;
  }

  /** Writes the record where it changed; false where it could not, and it is written at the next change or sweep. */
  private save(): boolean {
    if (!this.changed || !this.held) return true;
    try {
      writeJson(SCRATCH_FILE, [...this.held.values()], 0o600);
      this.changed = false;
      return true;
    } catch (error) {
      this.trouble(`gc: the record of seats' temporary folders is as it was (${codeOf(error)}): new folders stay`);
      return false;
    }
  }

  /** Says a fault of the record or of a reading once, until another comes. */
  private trouble(line: string): void {
    if (this.fault === line) return;
    this.fault = line;
    this.deps.log(line);
  }
}

/** Whether a seat that uses an allocation's folder is among the open ones: its own, or one whose id begins with the same name. */
function isOpen(one: Allocation, open: readonly string[]): boolean {
  return open.some((seat) => seat.slice(0, 8) === one.seat.slice(0, 8));
}
