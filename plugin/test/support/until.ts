import assert from "node:assert/strict";

/** Waits for what a test claims comes, on the claim itself: the bound is only how long before the test says it never came, on a clock no mocked timer or Date stops, far past any machine's load. */

const NEVER_MS = 60_000;

/** Turns the event loop until `holds` does, or its promise does; past NEVER_MS the test fails, saying `what` never came. */
export async function until(what: string, holds: () => boolean | Promise<boolean>): Promise<void> {
  for (const end = performance.now() + NEVER_MS; !(await holds());) {
    if (performance.now() > end) assert.fail(`${what} never came`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}
