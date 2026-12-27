import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { stamp } from "./stamp";

const HELD_TRIES = 5;
const HELD_WAIT_MS = 20;
const WAIT_MOST_MS = 1000;
export const HELD = new Set(["EBUSY", "EPERM", "EACCES"]);
export const CORRUPT = ".corrupt-";

/** JSON text as JSON.parse reads it, a leading byte order mark dropped: Windows PowerShell 5.1 and some editors save UTF-8 with one. */
export function parseJson(text: string): any {
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

/** Text as the room reads, keeps and hands it: no byte order mark, every line ending a \n, whatever a Windows editor or a checkout with core.autocrlf wrote. */
export const plainText = (raw: string): string => raw.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");

/** A text file's plain text (plainText). */
export function readText(file: string): string {
  return plainText(readFileSync(file, "utf8"));
}

/** A JSON file as it stands: unreadable or absent, it is `empty`. What the room keeps across restarts is read by readPersisted, which says so. */
export function readJson<T>(file: string, empty: T): T {
  try {
    return parseJson(readFileSync(file, "utf8")) as T;
  } catch {
    return empty;
  }
}

/** Where a store says what it could not read. */
type Log = (line: string) => void;

const onConsole: Log = (line) => console.error(`seatwork: ${line}`);

const codeOf = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? "";

/** Whether a value read from a file is an object, and no list. */
export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What the room keeps across restarts in `file`, an object or a list as `empty` is; `empty` where there is no file. A file that holds no JSON of that kind is set aside, where GC ends it, and one that cannot be read stays; `log` hears of either by the file's base name, as its folder may name a project. */
export function readPersisted<T extends object>(file: string, empty: T, log: Log = onConsole): T {
  const name = basename(file);
  let text: string;
  try {
    text = retrying(() => readFileSync(file, "utf8"));
  } catch (error) {
    const code = codeOf(error);
    const why = HELD.has(code)
      ? `is held by another program (${code}) and could not be read`
      : `could not be read (${code})`;
    if (code !== "ENOENT") log(`room: ${name} ${why}: the room goes on without what it keeps`);
    return empty;
  }
  try {
    const read: unknown = parseJson(text);
    if (Array.isArray(empty) ? Array.isArray(read) : isObject(read)) return read as T;
  } catch {
    // no JSON: set aside as one of the wrong kind is
  }
  const aside = setDamagedAside(file);
  log(
    `room: ${name} was damaged and ${aside ? `is set aside as ${aside}` : "could not be set aside"}: the room goes on without what it kept`,
  );
  return empty;
}

/** Moves a damaged file to `<file>.corrupt-<stamp>` beside it, so the next write leaves it to be looked at; its new base name, null where it could not be moved. */
export function setDamagedAside(file: string): string | null {
  const aside = `${file}${CORRUPT}${stamp()}`;
  try {
    renameRetrying(file, aside);
    return basename(aside);
  } catch {
    return null;
  }
}

/** The entries of a kept object (readPersisted) whose value `fits`; the others are left out and counted in `log`. */
export function readEntries<T>(file: string, fits: (value: unknown) => value is T, log?: Log): [string, T][] {
  const entries = Object.entries(readPersisted<Record<string, unknown>>(file, {}, log));
  return fitting(file, entries, (entry): entry is [string, T] => fits(entry[1]), log);
}

/** The items of a kept list (readPersisted) that `fits` takes; the others are left out and counted in `log`. */
export function readItems<T>(file: string, fits: (value: unknown) => value is T, log?: Log): T[] {
  return fitting(file, readPersisted<unknown[]>(file, [], log), fits, log);
}

/** Those of what `file` held that `fits` takes, the others counted in one line. */
function fitting<A, T extends A>(file: string, all: A[], fits: (one: A) => one is T, log: Log = onConsole): T[] {
  const whole = all.filter(fits);
  const lost = all.length - whole.length;
  if (lost > 0) log(`room: ${basename(file)} held damaged entries, which are left out: ${lost} of ${all.length}`);
  return whole;
}

/** Runs a call on a file; on Windows, where an antivirus or indexer that holds the file fails it for a moment, it tries again a few times with a short wait. */
function retrying<T>(call: () => T, platform: NodeJS.Platform = process.platform): T {
  for (let tried = 1; ; tried += 1) {
    try {
      return call();
    } catch (error) {
      if (platform !== "win32" || tried === HELD_TRIES || !HELD.has(codeOf(error))) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, HELD_WAIT_MS * 2 ** tried);
    }
  }
}

/** Renames as renameSync does, tried again while another program holds either path (retrying). */
export function renameRetrying(from: string, to: string, platform?: NodeJS.Platform): void {
  retrying(() => renameSync(from, to), platform);
}

/** Writes the whole file by a rename: a reader sees the old one or the new one. */
export function writeJson(file: string, value: unknown, mode?: number): void {
  writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 1)}\n`, mode === undefined ? {} : { mode });
  renameRetrying(`${file}.tmp`, file);
}

/** Takes a store's `file`, and those kept with it, for the instance of the room that asks, by a mark beside it; answers whether they are still its own: an instance stopped may write what ended as it stopped, until the next one takes them, and nothing after, which would put its own older state over that one's. A mark that cannot be read takes them from nobody. */
export function claimed(file: string): () => boolean {
  const mark = `${file}.owner`;
  const own: string = randomUUID();
  writeJson(mark, own);
  return () => [own, null].includes(readJson<string | null>(mark, null));
}

/** Renames as renameSync does; on Windows, where a program that holds a file under either path fails it, it tries again for up to `waitMs` without blocking. */
export async function renameWaiting(from: string, to: string, waitMs: number): Promise<void> {
  const until = Date.now() + waitMs;
  for (let pause = HELD_WAIT_MS * 2; ; pause = Math.min(pause * 2, WAIT_MOST_MS)) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (process.platform !== "win32" || !HELD.has(codeOf(error)) || Date.now() >= until) throw error;
      await sleep(Math.min(pause, Math.max(0, until - Date.now())));
    }
  }
}
