import { mkdirSync } from "node:fs";
import type { PaseoApi } from "./api";
import { roomProjectDir } from "../orchestration/registry";
import { isInside, realOrSelf, samePath } from "../files";
import { ROOM_HOME } from "../paths";
import { ROOM_PROJECT, ROOM_ROLE, traits } from "../../shared/workflow";

/** A listed workspace's folder, its real path: its directory, else its project's root; null where it names neither, as a workspace with no project can. */
const dirOf = (workspace: { workspaceDirectory?: string | null; projectRootPath?: string | null }): string | null => {
  const named = workspace.workspaceDirectory || workspace.projectRootPath;
  return named ? realOrSelf(named) : null;
};
const WARNINGS_TOLD = 3;
let opening: Promise<void> = Promise.resolve();

/** Makes the room's own project in Paseo (its directory, project and workspace); safe to repeat. */
export function ensureRoomProject(paseo: PaseoApi, log: (message: string) => void): Promise<void> {
  const open = async () => {
    mkdirSync(roomProjectDir(), { recursive: true });
    const dir = roomProjectDir(); // read again: a symlinked path resolves only once the directory exists
    const { entries } = await paseo.workspaces.list();
    if (
      entries.some((workspace) => {
        const folder = dirOf(workspace);
        return folder !== null && samePath(folder, dir);
      })
    )
      return;
    const workspace = await paseo.workspaces.open({ cwd: dir });
    // named for the seat that opens there, so the person sees where to open it
    const title = ROOM_ROLE ? traits(ROOM_ROLE).label || ROOM_ROLE : null;
    if (title) await workspace.setTitle(title).catch(() => {});
    log(`opened the ${ROOM_PROJECT} project at ${dir}`);
  };
  // one at a time: two calls that both find no workspace would both make one
  opening = opening.then(open, open);
  return opening;
}

/** The workspaces Paseo kept a project back for, each with its warnings. */
type Blocked = Extract<Awaited<ReturnType<PaseoApi["projects"]["remove"]>>, { status: "blocked" }>["blocked"];

/** What Paseo says of a removal it kept back: how many workspaces hold it, and each warning once, WARNINGS_TOLD at most. */
function keptBack(dir: string, blocked: Blocked): string {
  const said = [...new Set(blocked.flatMap((one) => one.warnings.map((warning) => warning.message)))];
  const shown = said.slice(0, WARNINGS_TOLD).join("; ") + (said.length > WARNINGS_TOLD ? "; and more" : "");
  const held = `${blocked.length} workspace${blocked.length === 1 ? "" : "s"}`;
  return `The room's project ${dir} is still in Paseo's list: Paseo kept it back for ${held}${shown ? ` (${shown})` : ""}. Delete it there.`;
}

/** Takes the room's project out of Paseo, only where it lies in the room home, as projects.json may name any folder; null when it is gone, else what the owner should know: it was left alone, or Paseo kept it back. */
export async function removeRoomProject(paseo: PaseoApi): Promise<string | null> {
  const dir = roomProjectDir();
  const real = realOrSelf(dir);
  if (!isInside(real, realOrSelf(ROOM_HOME)) || samePath(real, realOrSelf(ROOM_HOME)))
    return `The room's project ${dir} lies outside the room home ${ROOM_HOME}, so the room left it in Paseo's list: delete it there if it is the room's.`;
  const { projects } = await paseo.projects.list();
  for (const project of projects)
    if (samePath(realOrSelf(project.projectRootPath), real)) {
      const result = await paseo.projects.remove(project.projectId);
      if (result.status === "blocked") return keptBack(dir, result.blocked);
    }
  return null;
}
