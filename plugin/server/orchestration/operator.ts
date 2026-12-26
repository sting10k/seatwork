import { ROOM_ROLE, traits } from "../../shared/workflow";
import type { Host } from "../host";
import type { SeatFit } from "./models";
import { parseSeat } from "./seats";
import { cleanError } from "../redact";

/** The room's own seat, kept: when none is open, one is started again on the provider set up for it. */

const WAIT_MS = 10 * 60_000;
const START =
  "The room started you because its own seat was gone. You run the room: read seatwork_room do=health and the incidents, and act only on what you measured.";

/** What keeping the seat needs: the app, the provider set up for the room's role, the table in force at a folder, the room's folder, how long a wait begun at a time (ms) has run with the room awake, a log. */
interface OperatorDeps {
  host: Pick<Host, "live" | "create" | "openWorkspace">;
  provider(): string | undefined;
  fit(cwd: string, role: string, provider: string, model: string | undefined): SeatFit;
  folder: string;
  waited(at: number): number;
  log(line: string): void;
}

/** What keeping the seat knows: when it last started one, and why that start failed. */
export interface Keeping {
  at: number;
  failed: string | null;
}

/** Whether a start of the room's own seat may still be on its way: one was made, and the room was not awake for its minutes since. */
function onItsWay(deps: Pick<OperatorDeps, "waited">, starting: Keeping): boolean {
  return starting.at > 0 && deps.waited(starting.at) < WAIT_MS;
}

/** Notes which of the room's own seats are open, and starts one when none is and none was started in the last minutes (a start can take minutes to show in the app's list). */
export async function keepOperator(deps: OperatorDeps, open: Set<string>, starting: Keeping): Promise<string | null> {
  if (!ROOM_ROLE) return null;
  const seats = [...(await deps.host.live()).values()].filter((seat) => parseSeat(seat.provider)?.role === ROOM_ROLE);
  open.clear();
  for (const seat of seats) open.add(seat.id);
  if (seats.length > 0) starting.failed = null;
  if (seats.length > 0 || onItsWay(deps, starting)) return null;
  const provider = deps.provider();
  if (!provider) return null;
  starting.at = Date.now();
  try {
    const fit = deps.fit(deps.folder, ROOM_ROLE, provider, undefined);
    if (!fit.ok || !fit.model) throw new Error(`the room's model table lists no ${ROOM_ROLE} model on ${provider}`);
    // started with no workspace, the app would make another beside the room's own for the same folder
    const workspaceId = await deps.host.openWorkspace(deps.folder, traits(ROOM_ROLE).label || ROOM_ROLE);
    const id = await deps.host.create({
      key: `operator:${starting.at}`,
      provider,
      model: fit.model,
      ...(fit.thinking && fit.thinking !== "default" ? { thinking: fit.thinking } : {}),
      cwd: deps.folder,
      workspaceId,
      title: `[${traits(ROOM_ROLE).label}] the room's operator`,
      prompt: START,
    });
    starting.failed = null;
    deps.log(`room: its own seat was gone, ${id} started on ${provider}`);
    return id;
  } catch (error) {
    starting.failed = error instanceof Error ? error.message : String(error);
    throw error;
  }
}

/** Whether the room's own seat runs, as the person's screen says it: yes, just started (null), or why not; `stopped` says whether a seat's last turn failed for good. */
export async function operatorState(
  deps: Pick<OperatorDeps, "host" | "provider" | "waited"> & { stopped(agentId: string): boolean },
  starting: Keeping,
): Promise<{ label: string; ok: boolean | null; detail: string } | null> {
  if (!ROOM_ROLE) return null;
  const label = traits(ROOM_ROLE).label || ROOM_ROLE;
  const seats = [...(await deps.host.live()).values()].filter((seat) => parseSeat(seat.provider)?.role === ROOM_ROLE);
  const running = seats.find((seat) => !deps.stopped(seat.id));
  if (running) return { label, ok: true, detail: `${running.title ?? running.id} runs the room.` };
  if (seats.length > 0) {
    const failed = seats[0];
    const why = cleanError(failed.error ?? "");
    return {
      label,
      ok: false,
      detail: `${failed.title ?? failed.id} stopped on a failed turn${why ? `: ${why}` : "."}`,
    };
  }
  if (!deps.provider())
    return { label, ok: false, detail: `No ${label} seat is set up, so nobody runs the room: Apply sets one up.` };
  if (starting.failed)
    return {
      label,
      ok: false,
      detail: `${label} is not running, and the room could not start it: ${cleanError(starting.failed)}`,
    };
  if (onItsWay(deps, starting))
    return { label, ok: null, detail: `${label} was started again and can take a few minutes to show.` };
  return {
    label,
    ok: false,
    detail: `${label} is not running; the room starts it again within minutes while the app is open.`,
  };
}
