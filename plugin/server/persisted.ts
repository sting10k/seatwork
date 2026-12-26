import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const RENAME_TRIES = 5;
const RENAME_WAIT_MS = 20;
const WAIT_MOST_MS = 1000;
export const HELD = new Set(["EBUSY", "EPERM", "EACCES"]);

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

/** A JSON file the room keeps across restarts: unreadable or absent, it starts as `empty`. */
export function readJson<T>(file: string, empty: T): T {
  try {
    return parseJson(readFileSync(file, "utf8")) as T;
  } catch {
    return empty;
  }
}

/** Renames as renameSync does; on Windows, where an antivirus or indexer holding either path fails it for a moment, it tries again a few times with a short wait. */
export function renameRetrying(from: string, to: string, platform: NodeJS.Platform = process.platform): void {
  for (let tried = 1; ; tried += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (platform !== "win32" || tried === RENAME_TRIES || !HELD.has(code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_WAIT_MS * 2 ** tried);
    }
  }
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
  for (let pause = RENAME_WAIT_MS * 2; ; pause = Math.min(pause * 2, WAIT_MOST_MS)) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";
      if (process.platform !== "win32" || !HELD.has(code) || Date.now() >= until) throw error;
      await sleep(Math.min(pause, Math.max(0, until - Date.now())));
    }
  }
}
