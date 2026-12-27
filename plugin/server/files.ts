import { closeSync, openSync, readSync, realpathSync, statSync, symlinkSync } from "node:fs";
import path from "node:path";

/** How the room compares paths, links files and reads a file within a bound on the platform it runs on. */

/** A path as platform `p` compares it: on Windows case aside, drive letter included, as its file systems do. */
const folded = (name: string, p: path.PlatformPath): string => (p.sep === "\\" ? name.toLowerCase() : name);

/** A path's real path: on Windows as the disk spells it, so a path in another case is the same path; elsewhere as given, as before. */
export function realPath(name: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? realpathSync.native(name) : realpathSync(name);
}

/** The real path of a folder, as its file system spells it, or its absolute path where it does not exist, resolving its nearest existing parent so a Windows short name or linked parent still matches. */
export function realOrSelf(name: string, platform: NodeJS.Platform = process.platform): string {
  const full = path.resolve(name);
  const tail: string[] = [];
  let current = full;
  for (;;) {
    try {
      const real = realPath(current, platform);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return full;
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/** Whether `child` is `parent` or lies inside it, on platform `p`. */
export function isInside(child: string, parent: string, p: path.PlatformPath = path): boolean {
  const rel = p.relative(folded(parent, p), folded(child, p));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
}

/** Whether two paths name one place on platform `p`, a closing separator aside; links are not resolved. */
export function samePath(a: string, b: string, p: path.PlatformPath = path): boolean {
  return p.relative(folded(a, p), folded(b, p)) === "";
}

/** Whether two names in a folder are one name on platform `p`. */
export function sameName(a: string, b: string, p: path.PlatformPath = path): boolean {
  return folded(a, p) === folded(b, p);
}

/** Makes `link` a symbolic link to `target`; on Windows typed as a folder's or a file's, and refused there it says to turn on Developer Mode, which lets a user make links without elevation. */
export function linkTo(target: string, link: string): void {
  if (process.platform !== "win32") return symlinkSync(target, link);
  try {
    symlinkSync(target, link, statSync(target).isDirectory() ? "dir" : "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    throw new Error(
      `Windows refused to link ${link} to ${target}: it lets a program make symbolic links only with Developer Mode on; turn on Windows Developer Mode (Settings > System > For developers), then try again`,
      { cause: error },
    );
  }
}

/** A file's text, read in one read of at most `limit` + 1 bytes; null where there is none; throws where it is no plain file or is longer than `limit` bytes. */
export function readBounded(file: string, limit: number): string | null {
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error("it is not a file");
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(limit + 1);
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    if (read > limit) throw new Error(`it is larger than ${limit} bytes`);
    return buffer.toString("utf8", 0, read);
  } finally {
    closeSync(fd);
  }
}
