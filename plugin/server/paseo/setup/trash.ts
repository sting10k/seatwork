import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { USER_HOME } from "../../paths";
import { renameRetrying } from "../../persisted";

/** The owner's Trash, where the room puts what it no longer keeps, never deleting it. */

/** A name free in `dir`: `name`, else `name 2`, `name 3` and on. */
function freeName(dir: string, name: string): string {
  let free = name;
  for (let n = 2; existsSync(join(dir, free)); n += 1) free = `${name} ${n}`;
  return free;
}

/** Moves a path into the user's Trash by a rename, never a delete: ~/.Trash on macOS, else the freedesktop Trash, on Windows too, whose Recycle Bin deletes what it cannot hold; false when there is none or the move fails. */
export function toTrash(path: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    if (platform === "darwin") {
      const trash = join(USER_HOME, ".Trash");
      if (!existsSync(trash)) return false;
      renameRetrying(path, join(trash, freeName(trash, basename(path))), platform);
      return true;
    }
    const trash = join(process.env.XDG_DATA_HOME?.trim() || join(USER_HOME, ".local", "share"), "Trash");
    mkdirSync(join(trash, "files"), { recursive: true });
    mkdirSync(join(trash, "info"), { recursive: true });
    const name = freeName(join(trash, "files"), basename(path));
    renameRetrying(path, join(trash, "files", name), platform);
    const deleted = new Date().toISOString().slice(0, 19);
    writeFileSync(
      join(trash, "info", `${name}.trashinfo`),
      `[Trash Info]\nPath=${encodeURI(path)}\nDeletionDate=${deleted}\n`,
    );
    return true;
  } catch {
    return false;
  }
}
