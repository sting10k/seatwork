import { renameSync, type Dirent } from "node:fs";
import { chmod, lstat, opendir, realpath, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { samePath } from "./files";
import { HELD } from "./persisted";

/** How the room's sweeps set a folder aside and delete it: off the event loop, one tree at a time, following no link. */

export const SET_ASIDE = ".seatwork-gone-";
const HELD_WAITS_MS = [100, 400];

let deleting: Promise<unknown> = Promise.resolve();

export const errnoOf = (error: unknown): string => (error as NodeJS.ErrnoException)?.code ?? "";
const heldAWhile = (code: string): boolean => process.platform === "win32" && (HELD.has(code) || code === "ENOTEMPTY");

/** Runs `work` once the deletes queued before it end, so the sweeps delete one tree at a time; once `signal` is aborted it no longer waits, and runs nothing. */
export async function oneTree<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  const earlier = deleting;
  const run = until(earlier, signal).then(work);
  deleting = Promise.allSettled([earlier, run]).then(() => undefined);
  return run;
}

/** Waits for `work` to settle, or throws `signal`'s reason once it is aborted; it leaves no listener on the signal. */
async function until(work: Promise<unknown>, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  let release = () => {};
  const aborted = new Promise<never>((_, reject) => {
    const stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
    release = () => signal.removeEventListener("abort", stop);
  });
  try {
    await Promise.race([work.then(nothing, nothing), aborted]);
  } finally {
    release();
  }
}

const nothing = (): void => undefined;

/** A name beside `path` for setting it aside, which starts with SET_ASIDE, which no seat or CLI opens and a later pass finds again. */
export const asideOf = (path: string): string => join(dirname(path), `${SET_ASIDE}${basename(path)}-${Date.now()}`);

/** What became of a rename aside: `done`, `refused` by its judgment, or `gone`, nothing being there. */
export type SetAside = "done" | "refused" | "gone";

/** Renames `path` to `aside` in the same run in which `due` judges that it goes, so nothing of the room runs between the judgment and the rename; `ready`, where given, is asked first and may wait. A rename Windows refuses for a moment, as a file in the folder is held, is asked, judged and tried again after a wait. */
export async function setAside(
  path: string,
  aside: string,
  due: () => boolean,
  signal: AbortSignal,
  ready?: () => Promise<boolean>,
): Promise<SetAside> {
  for (let tried = 0; ; tried += 1) {
    signal.throwIfAborted();
    if (ready && !(await ready())) return "refused";
    signal.throwIfAborted();
    try {
      if (!due()) return "refused";
      renameSync(path, aside);
      return "done";
    } catch (error) {
      if (errnoOf(error) === "ENOENT") return "gone";
      if (tried === HELD_WAITS_MS.length || !heldAWhile(errnoOf(error))) throw error;
    }
    await sleep(HELD_WAITS_MS[tried], undefined, { signal });
  }
}

/** Runs one call on the file system; where Windows refuses it for a moment, as an antivirus or indexer holds the file or has not let go of a folder's deleted files, it is tried again after each of HELD_WAITS_MS; a path already gone counts as done. */
async function settled(call: () => Promise<unknown>, signal: AbortSignal): Promise<void> {
  for (let tried = 0; ; tried += 1) {
    signal.throwIfAborted();
    try {
      await call();
      return;
    } catch (error) {
      if (errnoOf(error) === "ENOENT") return;
      if (tried === HELD_WAITS_MS.length || !heldAWhile(errnoOf(error))) throw error;
    }
    await sleep(HELD_WAITS_MS[tried], undefined, { signal });
  }
}

/** Deletes a file or a link, never what a link leads to; a plain file Windows keeps read-only is made writable first, a link never, as that would reach what it leads to. */
export function removeFile(path: string, signal: AbortSignal): Promise<void> {
  return settled(
    () =>
      unlink(path).catch(async (error) => {
        if (process.platform !== "win32" || errnoOf(error) !== "EPERM" || !(await lstat(path)).isFile()) throw error;
        await chmod(path, 0o666);
        await unlink(path);
      }),
    signal,
  );
}

/** Deletes an empty folder; false where something is in it again. */
export function removedFolder(path: string, signal: AbortSignal): Promise<boolean> {
  return settled(() => rmdir(path), signal).then(
    () => true,
    (error) => {
      if (errnoOf(error) === "ENOTEMPTY") return false;
      throw error;
    },
  );
}

/** A folder's entries, read a few at a time so a large folder does not hold the event loop. */
export async function entriesOf(dir: string, signal: AbortSignal): Promise<Dirent[]> {
  const found: Dirent[] = [];
  for await (const entry of await opendir(dir, { bufferSize: 32 })) {
    signal.throwIfAborted();
    found.push(entry);
  }
  return found;
}

/** Deletes a file or a folder's tree, one call on the file system at a time, so the event loop stays free and a scanner sees one file at a time; it follows no link, enters a folder only where that still resolves in its parent's real path (`within`), as a program may put a link in its place meanwhile, and stops before its next call once `signal` is aborted. */
export async function deleteTree(path: string, signal: AbortSignal, within?: string): Promise<void> {
  const found = await lstat(path).catch((error) => {
    if (errnoOf(error) === "ENOENT") return null;
    throw error;
  });
  if (!found) return;
  if (!found.isDirectory()) return removeFile(path, signal);
  const here = join(within ?? (await realpath(dirname(path))), basename(path));
  if (!samePath(await realpath(path), here)) {
    if ((await lstat(path)).isDirectory()) throw new Error(`${path} left its tree while it was deleted`);
    return removeFile(path, signal);
  }
  for (const entry of await entriesOf(path, signal)) {
    const inner = join(path, entry.name);
    const folder =
      entry.isDirectory() ||
      (!entry.isFile() && !entry.isSymbolicLink() && (await lstat(inner).catch(() => null))?.isDirectory());
    if (folder) await deleteTree(inner, signal, here);
    else await removeFile(inner, signal);
  }
  await settled(() => rmdir(path), signal);
}
