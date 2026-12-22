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

/** A folder a sweep deletes in: where it is reached, the real path it had as the sweep came to it, and, where given, whether its entries may still go. */
export interface Place {
  path: string;
  real: string;
  free?: () => boolean;
}

/** The place of a folder named by its path: real in its parent, so one that is itself a link does not stand there. */
export async function placeOf(path: string, free?: () => boolean): Promise<Place> {
  return { path, real: join(await realpath(dirname(path)), basename(path)), free };
}

/** The place of a folder's own folder `name`. */
export const placeIn = (folder: Place, name: string): Place => ({
  ...folder,
  path: join(folder.path, name),
  real: join(folder.real, name),
});

/** Whether a folder is still where the sweep came to it, no link put in its place or above it meanwhile. */
const stands = async (folder: Place): Promise<boolean> => samePath(await realpath(folder.path), folder.real);

/** Issues one call on an entry of `folder` just after a look that the folder still stands, in the run in which it is judged free; false where it is not, and an error where it left its tree. */
async function issued(folder: Place, call: () => Promise<unknown>, signal: AbortSignal): Promise<boolean> {
  if (!(await stands(folder))) throw new Error(`${folder.path} left its tree while it was swept`);
  signal.throwIfAborted();
  if (folder.free && !folder.free()) return false;
  await call();
  return true;
}

/** Deletes a file or a link of `folder`, never what a link leads to; a plain file Windows keeps read-only is made writable first, a link never, as that would reach what it leads to. False where the folder is not free. */
export async function removeFile(path: string, folder: Place, signal: AbortSignal): Promise<boolean> {
  const drop = () => issued(folder, () => unlink(path), signal);
  let free = true;
  await settled(async () => {
    free = await drop().catch(async (error) => {
      if (process.platform !== "win32" || errnoOf(error) !== "EPERM" || !(await lstat(path)).isFile()) throw error;
      return (await issued(folder, () => chmod(path, 0o666), signal)) && (await drop());
    });
  }, signal);
  return free;
}

/** Deletes an empty folder of `folder`; false where something is in it again or `folder` is not free. */
export async function removedFolder(path: string, folder: Place, signal: AbortSignal): Promise<boolean> {
  let free = true;
  try {
    await settled(async () => void (free = await issued(folder, () => rmdir(path), signal)), signal);
    return free;
  } catch (error) {
    if (errnoOf(error) === "ENOTEMPTY") return false;
    throw error;
  }
}

/** A folder's entries, read a few at a time so a large folder does not hold the event loop; null where it no longer stands. */
export async function entriesOf(folder: Place, signal: AbortSignal): Promise<Dirent[] | null> {
  if (!(await stands(folder))) return null;
  const found: Dirent[] = [];
  for await (const entry of await opendir(folder.path, { bufferSize: 32 })) {
    signal.throwIfAborted();
    found.push(entry);
  }
  return found;
}

/** Deletes a file or a folder's tree, one call on the file system at a time, so the event loop stays free and a scanner sees one file at a time; it follows no link, looks before each entry it deletes or enters that the entry's folder still stands in the tree, as a program may put a link in its place meanwhile, and stops before its next call once `signal` is aborted. */
export async function deleteTree(path: string, signal: AbortSignal, within?: Place): Promise<void> {
  const above = within ?? { path: dirname(path), real: await realpath(dirname(path)) };
  const found = await lstat(path).catch((error) => {
    if (errnoOf(error) === "ENOENT") return null;
    throw error;
  });
  if (!found) return;
  const here = placeIn(above, basename(path));
  const entries = found.isDirectory() ? await entriesOf(here, signal) : null;
  if (!entries) return void (await removeFile(path, above, signal));
  for (const entry of entries) {
    const inner = join(path, entry.name);
    const folder =
      entry.isDirectory() ||
      (!entry.isFile() && !entry.isSymbolicLink() && (await lstat(inner).catch(() => null))?.isDirectory());
    if (folder) await deleteTree(inner, signal, here);
    else await removeFile(inner, here, signal);
  }
  await settled(() => issued(above, () => rmdir(path), signal), signal);
}
