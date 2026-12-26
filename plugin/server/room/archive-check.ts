import limits from "../../shared/host.json";
import { traits } from "../../shared/workflow";
import { clip } from "../excerpt";
import { appTitle } from "../orchestration/names";
import type { RoomContext } from "./context";

/** What the room tells a person about to archive a workspace of the app: the seats of the room open in it, from the app's list of open seats read once within one deadline for the whole check. */

const TITLE_CHARS = 120;

/** `read`'s answer, or null where it fails, has not answered within `ms`, or `signal` calls the check off first; its timer and listener released either way. */
function answerBy<T>(ms: number, signal: AbortSignal, read: () => Promise<T>): Promise<T | null> {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    const done = (value: T | null) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", off);
      resolve(value);
    };
    const off = () => done(null);
    const timer = setTimeout(off, ms);
    signal.addEventListener("abort", off, { once: true });
    read().then(done, off);
  });
}

/** One line for each seat of the room the app shows open in the workspace `workspaceId`, by its title as the room's screens show it and its role, at most archiveWarnedMost and then how many more; none for a workspace the room is letting go itself, where the app's list does not answer within archiveCheckSeconds or the check is called off, or once `stopping` says the room stops. */
export async function archiveWarnings(
  room: Pick<RoomContext, "host" | "engine">,
  workspaceId: string,
  signal: AbortSignal,
  stopping: () => boolean,
): Promise<string[]> {
  if (stopping() || room.host.archiving(workspaceId)) return [];
  const live = await answerBy(limits.archiveCheckSeconds * 1000, signal, () => room.host.live());
  if (!live || stopping() || signal.aborted) return [];
  const open = room.engine.allSeats().filter((seat) => live.get(seat.agentId)?.workspaceId === workspaceId);
  const lines = open.slice(0, limits.archiveWarnedMost).map((seat) => {
    const role = traits(seat.role).label || seat.role;
    const title = appTitle(seat);
    return title
      ? `${clip(title.replace(/\s+/g, " ").trim(), TITLE_CHARS)}, the room's ${role}, is open in this workspace.`
      : `The room's ${role} is open in this workspace.`;
  });
  const more = open.length - lines.length;
  if (more > 0)
    lines.push(`${more} more seat${more === 1 ? " of the room is" : "s of the room are"} open in this workspace.`);
  return lines;
}
