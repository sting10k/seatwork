import { execFile } from "node:child_process";
import { existsSync, readdirSync, realpathSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { clip } from "../excerpt";
import { isInside } from "../files";
import { runGit } from "../git";
import type { Dropped } from "../host";
import { changeOf, landedAt } from "../landed";
import { WorkError, type WorkStore } from "../work/store";
import { ownedSeat, type RoomContext } from "./context";
import { DONE } from "../signals";

/** Whether a worktree stands: its folder still holds git's link, as one emptied while Windows kept its folder does not. */
const stands = (tree: string): boolean => existsSync(join(tree, ".git"));

/** A git worktree the room has the app make for a seat that must not share its maker's tree, by name; the app keeps it where it keeps its own, opens a workspace on it, and lets it go once its work is merged. */

const LEFT_SHOWN = 5;
const LEFT_LOOKED_AT = 60;
const LISTED = 20;
const LISTED_MOST = 50;
const SHOWN_CHARS = 200;
const NAME = /^(?![-.])(?!.*\.\.)[A-Za-z0-9._-]{1,60}(?<![.])$/;
const GIT = { timeoutMs: 30_000, maxBytes: 1 << 20 };
const HELD_SHOWN = 5;
const HELD_LOOKED_AT = 500;
const PROGRAMS_MS = 15_000;
const FINISHED_EACH = 5;
const CHANGE_READ = 200;
const BRANCH_STAYS = "the worktree's branch stays; delete it with git branch -d once you no longer need it";

/** A worktree made: its name, the folder, its branch, and the workspace to open the seat in. */
export interface Placed {
  name: string;
  worktree: string;
  branch: string | null;
  workspaceId: string;
  next: string;
}

/** A worktree let go: its name, the folder the app removed or the one it left on disk for the room to remove, and what to do next. */
export type Released = { name: string; next: string } & ({ removed: string } | { left: string });

const PLACED_NEXT =
  'seatwork_open with this worktree\'s name opens the seat in it; once its work is merged and its seat archived, seatwork_worktree do: "done" lets the worktree go';

/** What the room knows of the seat that calls: its id, its task key, and whether it opens seats. */
export interface WorktreeCaller {
  id: string;
  task: string;
  owner: boolean;
}

/** The name a call gives, trimmed; refused when it gives none. */
function nameOf(args: Record<string, unknown>, what: string): string {
  const name = typeof args.name === "string" ? args.name.trim() : "";
  if (!name) throw new WorkError("VALIDATION_FAILED", `give \`name\`, ${what}`);
  return name;
}

/** Has the app make a git worktree of the project on the new branch seatwork/<name>, with a workspace on it, made by the caller's task; refused to a seat that opens none. A name the caller's task made whose worktree stands gets it back. */
export async function placeInWorktree(
  room: Pick<RoomContext, "host">,
  store: WorkStore,
  caller: WorktreeCaller,
  root: string,
  args: Record<string, unknown>,
): Promise<Placed> {
  if (!caller.owner) throw new WorkError("POLICY_VIOLATION", "a worktree is for a seat you open, and you open none");
  const name = nameOf(args, "a short name for the worktree, which names its branch");
  if (!NAME.test(name))
    throw new WorkError(
      "VALIDATION_FAILED",
      "`name` is at most 60 letters, digits and . _ -, not starting with a dash or a dot: it names the branch seatwork/<name>",
    );
  const held = store.worktreeOf(name);
  if (held?.made_by === caller.task && held.workspace && stands(held.folder))
    return { name, worktree: held.folder, branch: held.branch, workspaceId: held.workspace, next: PLACED_NEXT };
  if (held)
    throw new WorkError(
      "VALIDATION_FAILED",
      held.made_by === null
        ? `the room is still removing ${clip(held.folder, SHOWN_CHARS)}, the worktree named ${name}: ask again once it is gone, or give another name`
        : `${name} names the worktree ${clip(held.folder, SHOWN_CHARS)} already: give another name`,
    );
  const branch = `seatwork/${name}`;
  const made = await room.host.makeWorktree(root, branch, name);
  store.placeWorktree({ folder: made.directory, name, branch, workspace: made.workspaceId, madeBy: caller.task });
  return { name, worktree: made.directory, branch, workspaceId: made.workspaceId, next: PLACED_NEXT };
}

/** The worktree `name` names among those the caller's task made that stand with their workspace, to open a seat in; else the names of all such, which a refusal lists. */
export function ownWorktree(
  store: WorkStore,
  task: string,
  name: string,
): { folder: string; workspaceId: string } | { own: string[] } {
  const usable = (tree: { made_by: string | null; workspace: string | null; folder: string }) =>
    tree.made_by === task && tree.workspace !== null && stands(tree.folder);
  const held = store.worktreeOf(name);
  if (held?.name === name && usable(held)) return { folder: held.folder, workspaceId: held.workspace! };
  return {
    own: store
      .listWorktrees(LISTED_MOST)
      .worktrees.filter(usable)
      .map((tree) => tree.name),
  };
}

/** The project's worktrees by name with the seat that started in each, at most `limit`. */
export function listWorktrees(store: WorkStore, args: Record<string, unknown>): unknown {
  const limit = Math.min(Number(args.limit) >= 1 ? Math.floor(Number(args.limit)) : LISTED, LISTED_MOST);
  const { worktrees, total } = store.listWorktrees(limit);
  return {
    worktrees: worktrees.map((one) => ({
      name: one.name,
      folder: one.folder,
      branch: one.branch,
      seat: one.seat,
      ...(one.made_by === null ? { leaving: true } : {}),
    })),
    total,
  };
}

/** Lets the worktree a name, a folder or its seat names go: the app archives its workspace and removes the folder, keeping the branch; a folder the app leaves on disk the room removes once nothing holds it, and asked again has the app try at once. Refused while a seat of the room still works in it, and, unless `discard` is true, while it holds work not committed or not in the project's checked-out branch. */
export async function releaseWorktree(
  room: Pick<RoomContext, "host" | "engine" | "taskKeys">,
  store: WorkStore,
  caller: WorktreeCaller,
  root: string,
  args: Record<string, unknown>,
): Promise<Released> {
  if (!caller.owner)
    throw new WorkError("POLICY_VIOLATION", "a worktree is let go by a seat that opens seats, and you open none");
  const named = nameOf(args, "the worktree's name, its folder, or the seat that works in it");
  const listed = store.worktreeOf(named);
  const seat = listed ? null : ownedSeat(room, caller.id, named);
  if (seat && "wrong" in seat && seat.wrong === "several")
    throw new WorkError("VALIDATION_FAILED", `\`name\`: ${seat.said}`);
  const found = listed ?? (seat && "seat" in seat ? store.worktreeOf(seat.seat) : null);
  if (!found)
    throw new WorkError("NOT_FOUND", `no worktree the room made is named by ${clip(named, SHOWN_CHARS)}`, {
      tool: "seatwork_worktree",
      args: { do: "list" },
    });
  const { folder: tree, name } = found;
  const shown = clip(tree, SHOWN_CHARS);
  if (found.workspace && found.made_by === null) {
    const dropped = await room.host.dropWorktree(found.workspace, tree, root);
    if (dropped === "gone") store.forgetWorktree(tree);
    return answer(name, tree, dropped);
  }
  if (!found.workspace)
    throw new WorkError(
      "VALIDATION_FAILED",
      `${shown} was made by hand, not by the room: remove it with \`git worktree remove\` once its work is merged`,
    );
  const listing = [...(await room.host.live()).values()].filter((seat) => seat.cwd !== "" && isInside(seat.cwd, tree));
  // a seat the room holds open that the app does not list, its provider out of the app's config, works there too
  const held = room.engine.allSeats().filter((seat) => !seat.archived && seat.cwd && isInside(seat.cwd, tree));
  const working = [...new Set([...listing.map((seat) => seat.id), ...held.map((seat) => seat.agentId)])];
  if (working.length)
    throw new WorkError("VALIDATION_FAILED", `${working.join(", ")} still works in ${shown}: archive it first`);
  if (args.discard !== true && stands(tree)) {
    const status = await runGit(tree, ["status", "--porcelain", "--untracked-files=all"], GIT);
    if (status.code !== 0) throw new WorkError("VALIDATION_FAILED", `git could not read ${shown}: try again`);
    if (status.out.trim())
      throw new WorkError(
        "VALIDATION_FAILED",
        `${shown} has changes not committed: commit and merge them, or pass discard: true to drop them`,
      );
    const merged = await mergedIn(tree, root);
    if (merged !== 0)
      throw new WorkError(
        "VALIDATION_FAILED",
        merged === 1
          ? `${shown} has commits the project's checked-out branch lacks: merge them first, or pass discard: true to leave them on the worktree's branch`
          : `git could not tell whether ${shown} is merged: try again`,
      );
  }
  const dropped = await room.host.dropWorktree(found.workspace, tree, root);
  if (dropped === "gone") store.releaseWorktree(tree);
  else store.leaveWorktree(tree);
  return answer(name, tree, dropped);
}

/** Whether the project's checked-out branch holds a worktree's commits: 0 when it holds them as commits or holds what they changed, as after a squash, a rebase or a copy; 1 when it does not; -1 when git cannot tell. */
async function mergedIn(tree: string, root: string): Promise<number> {
  const head = (await runGit(tree, ["rev-parse", "HEAD"], GIT)).out.trim();
  if (!head) return -1;
  const merged = (await runGit(root, ["merge-base", "--is-ancestor", head, "HEAD"], GIT)).code;
  if (merged !== 1) return merged;
  const base = (await runGit(root, ["merge-base", head, "HEAD"], GIT)).out.trim();
  const change = base ? await changeOf(root, base, head, CHANGE_READ) : null;
  if (!change) return -1;
  const landed = await landedAt(root, "HEAD", change, base);
  return landed === undefined ? -1 : landed ? 0 : 1;
}

/** What a seat is told of a worktree let go: removed, or left on disk with what holds it and that the room removes it. */
async function answer(name: string, tree: string, dropped: Dropped): Promise<Released> {
  if (dropped === "gone") return { name, removed: tree, next: BRANCH_STAYS };
  const why =
    dropped === "late"
      ? "the app is still removing this folder"
      : `the app archived the workspace but could not remove this folder; ${await heldBy(tree)}`;
  return {
    name,
    left: tree,
    next: `${why}; the room removes it once nothing holds it, so nothing more is needed from you. ${BRANCH_STAYS}`,
  };
}

/** What keeps a folder the app could not remove: on Windows the programs that run from it or name it, and the first files still in it, which a program has open; a folder with none left is some program's working folder. */
async function heldBy(tree: string): Promise<string> {
  const programs = process.platform === "win32" ? await programsAt(tree) : [];
  const { files, more } = filesIn(tree);
  return [
    ...(programs.length ? [`programs that run from it or name it: ${programs.join(", ")}`] : []),
    files.length
      ? `still in it: ${files.join(", ")}${more ? ", and more" : ""}`
      : "nothing is left in it, so a program has it as its working folder",
  ].join("; ");
}

/** The first files and emptied folders under a folder, by their path in it, looking at no more than HELD_LOOKED_AT entries; `more` where some were not shown or looked at. */
function filesIn(tree: string): { files: string[]; more: boolean } {
  const files: string[] = [];
  const folders = [tree];
  let looked = 0;
  for (let folder = folders.shift(); folder !== undefined; folder = folders.shift()) {
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    if (!entries.length && folder !== tree && files.length < HELD_SHOWN) files.push(relative(tree, folder) + sep);
    for (const entry of entries) {
      if ((looked += 1) > HELD_LOOKED_AT || files.length === HELD_SHOWN) return { files, more: true };
      const path = join(folder, entry.name);
      if (entry.isDirectory()) folders.push(path);
      else files.push(relative(tree, path));
    }
  }
  return { files, more: false };
}

/** The Windows programs, by name and process id, whose program file lies in a folder or whose command line names it, at most HELD_SHOWN; none when Windows does not say in time. */
function programsAt(tree: string): Promise<string[]> {
  let real = tree;
  try {
    real = realpathSync.native(tree);
  } catch {
    // the folder went meanwhile: its name as given
  }
  const script = [
    "$folders = @($env:SEATWORK_HELD, $env:SEATWORK_HELD_REAL) | ForEach-Object { $_.TrimEnd('\\') }",
    "Get-CimInstance Win32_Process | Where-Object { $p = $_; @($folders | Where-Object {",
    "  ($p.ExecutablePath -and $p.ExecutablePath.StartsWith($_ + '\\', [StringComparison]::OrdinalIgnoreCase)) -or",
    "  ($p.CommandLine -and $p.CommandLine.Replace('/', '\\').IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0) }).Count",
    `} | Select-Object -First ${HELD_SHOWN} | ForEach-Object { "$($_.Name) (pid $($_.ProcessId))" }`,
  ].join("\n");
  return new Promise((resolve) =>
    execFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      {
        env: { ...process.env, SEATWORK_HELD: tree, SEATWORK_HELD_REAL: real },
        timeout: PROGRAMS_MS,
        windowsHide: true,
        maxBuffer: 1 << 16,
      },
      (error, out) =>
        resolve(
          error
            ? []
            : String(out)
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean)
                .slice(0, HELD_SHOWN),
        ),
    ),
  );
}

/** The room's pass over worktrees let go whose folder the app left on disk: the app is asked again for each, at most FINISHED_EACH a project, and one whose folder is gone is forgotten; how many went. */
export async function finishWorktrees(room: Pick<RoomContext, "host" | "works" | "engine" | "log">): Promise<number> {
  let gone = 0;
  for (const root of room.engine.swept()) {
    const store = room.works.existing(root);
    for (const left of store?.worktreesOnDisk(FINISHED_EACH) ?? []) {
      if (!left.workspace) continue;
      const dropped = await room.host.dropWorktree(left.workspace, left.folder, root).catch((error: Error) => {
        // a folder gone by other hands leaves nothing to wait for; one the app refused it is asked for again next pass
        if (!existsSync(left.folder)) return "gone";
        room.log(`work: ${left.folder}, the worktree ${left.name}, is still on disk: ${error.message}`);
        return "left";
      });
      if (dropped !== "gone") continue;
      store!.forgetWorktree(left.folder);
      gone += 1;
    }
  }
  return gone;
}

/** The line under a seat's DONE naming the worktrees its task (`task`, its chain's key) made that still stand, and saying so where some were not looked at; null when none does. */
export function worktreesLine(store: WorkStore, task: string): string | null {
  const { left, unchecked } = store.worktreesLeft(task, existsSync, LEFT_SHOWN + 1, LEFT_LOOKED_AT);
  if (!left.length && !unchecked) return null;
  const named = left.slice(0, LEFT_SHOWN).map((one) => `${one.folder} (${one.name})`);
  const more = left.length > LEFT_SHOWN ? ", and more" : unchecked ? ", and more not looked at yet" : "";
  return `worktrees still there at ${DONE}: ${named.join(", ") || "none of the first ones looked at"}${more}; each accepted one is merged, then let go with seatwork_worktree do: \"done\"`;
}
