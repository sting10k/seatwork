import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ROOM_HOME } from "./room";
import { databaseIn } from "../../server/acceptance/store";
import { ACCEPTANCE_DIR } from "../../server/paths";

/** Waits for the room to note where seats start, instead of a fixed sleep that a slow git can outrun. */

const POLL_MS = 10;
const WAIT_MS = 15_000;

/** The commit the acceptance store holds as a seat's start; null while it holds none. */
function startHeadOf(seat: string): string | null {
  const file = databaseIn(ACCEPTANCE_DIR);
  if (!existsSync(file)) return null;
  const store = new DatabaseSync(file, { readOnly: true });
  try {
    const row = store.prepare("SELECT start_head FROM seats WHERE agent_id = ?").get(seat) as
      { start_head: string | null } | undefined;
    return row?.start_head ?? null;
  } catch (error) {
    // the store is still being laid out; any other fault, such as a renamed column, is the test's to see
    if (error instanceof Error && /no such table/.test(error.message)) return null;
    throw error;
  } finally {
    store.close();
  }
}

/** Polls until the acceptance store holds each seat's start commit, on a clock a test's mocked Date does not stop; throws after WAIT_MS. */
export async function startsNoted(...seats: string[]): Promise<void> {
  const until = performance.now() + WAIT_MS;
  for (;;) {
    const missing = seats.filter((seat) => !startHeadOf(seat));
    if (!missing.length) return;
    if (performance.now() > until) throw new Error(`the room noted no start commit of ${missing.join(", ")}`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** The HEAD the acceptance store holds as where a seat's open turn began; null while it holds none. */
function turnHeadOf(seat: string): string | null {
  const store = new DatabaseSync(databaseIn(ACCEPTANCE_DIR), { readOnly: true });
  try {
    const row = store.prepare("SELECT turn_head FROM seats WHERE agent_id = ?").get(seat) as
      { turn_head: string | null } | undefined;
    return row?.turn_head ?? null;
  } finally {
    store.close();
  }
}

/** Polls until the acceptance store holds the HEAD a seat's open turn began on, so a commit made after it is the turn's; throws after WAIT_MS. */
export async function turnHeadNoted(seat: string): Promise<void> {
  const until = performance.now() + WAIT_MS;
  while (!turnHeadOf(seat)) {
    if (performance.now() > until) throw new Error(`the room noted no turn head of ${seat}`);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}
