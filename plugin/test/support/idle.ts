import assert from "node:assert/strict";
import { mock } from "node:test";

/** Waits for all a test set going to end, so that what has not come by then does not come: on what Node says is under way, not for a length of time, and on no timer or Date a test mocks. */

const NEVER_MS = 60_000;
const QUIET_TURNS = 3;
const HELD_TURNS = 2_000;

/** What stands open with nothing under way: the room's server, the connections a client of it keeps for its next request, and the terminal this process runs in. */
const STANDING = new Set(["TCPServerWrap", "TCPSocketWrap", "TTYWrap"]);

/** How many open pipes are this process's own input and output, by the descriptor and the kind of handle Node keeps on each, as a socket or a terminal may stand there too: read anew at each look, as Node opens one at its first use, and without asking for a stream, which would open it. Node's list of names does not tell them from a child process's. */
function ownPipes(): number {
  const { _getActiveHandles } = process as unknown as { _getActiveHandles(): { fd?: number; _handle?: object }[] };
  return _getActiveHandles().filter(
    ({ fd, _handle }) => [0, 1, 2].includes(fd ?? -1) && _handle?.constructor.name === "Pipe",
  ).length;
}

/** What is under way by Node's names: file requests, child processes and their pipes, immediates, and timers that hold the process, as the bound of each call to the app does until its answer, less `held` of those. */
function underWay(held: number): string[] {
  const standing: Record<string, number> = { PipeWrap: ownPipes(), Timeout: held };
  return process
    .getActiveResourcesInfo()
    .filter((name) => !STANDING.has(name) && !(name in standing && (standing[name] -= 1) >= 0));
}

/** One turn of the event loop that outlasts every 0 ms timer set before it: timers of one length fire in the order they were set, also those Node does not list as they do not hold the process, as the narrator's batch timer. It turns on immediates, as a loop at rest wakes for a timer only by the system's clock step, about 15 ms on Windows. */
async function turn(): Promise<void> {
  let fired = false;
  setTimeout(() => void (fired = true), 0);
  while (!fired) await new Promise((resolve) => setImmediate(resolve));
}

/** Turns the event loop until nothing is under way for QUIET_TURNS turns in a row, as a timer Node does not list may start the next step, but the `held` calls to the app the test itself keeps unanswered. A longer timer that does not hold the process is not waited for. The test fails, naming what is under way, past NEVER_MS, and once timers alone were for HELD_TURNS turns: a call held and not said, which would else run into the room's bound on it and change what the test shows. */
export async function idle(held = 0): Promise<void> {
  const end = performance.now() + NEVER_MS;
  for (let quiet = 0, waiting = 0; quiet < QUIET_TURNS;) {
    await turn();
    const left = underWay(held);
    quiet = left.length === 0 ? quiet + 1 : 0;
    waiting = left.length > 0 && left.every((name) => name === "Timeout") ? waiting + 1 : 0;
    if (waiting > HELD_TURNS || performance.now() > end)
      assert.fail(`the room never came to rest, under way: ${left.join(", ")}`);
  }
}

/** The room's minute passes `count` times on its mocked clock, each run to its end before the next, but the `held` calls to the app the test keeps unanswered. */
export async function minutes(count: number, held = 0): Promise<void> {
  for (let minute = 0; minute < count; minute += 1) {
    mock.timers.tick(60_000);
    await idle(held);
  }
}
