import assert from "node:assert/strict";
import { mock, test } from "node:test";
import settings from "../shared/settings.json";
import { pluginRoom } from "./support/plugin";
import { projectFolder, turnOf } from "./support/seats";

/** What the room's open screens are told of changes no hook of the room brings: a seat's state the app changed alone, read at the room's pass over the open seats, and a held mail the room's clean-up withdrew; one mark each, and none for what the screens already read. */

const { seat, call, context, subscribe, agents } = pluginRoom(["claude-supervisor", "claude-lead"], {
  // a turn left open names its seat to the one above after a silence: a true mark, of mail, that is not this file's
  policy: (policy) => void (policy.room.recovery.silentMinutes = 0),
  timers: "timeouts",
});

const MARK_MS = settings.markSeconds * 1000;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

/** Lets what a move of the room's clock set going run, over a few turns of the event loop. */
async function turned(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Moves the room's clock by `ms`, a minute at a time, so each minute's pass runs and settles before the next. */
async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= Math.min(left, MINUTE_MS)) {
    mock.timers.tick(Math.min(left, MINUTE_MS));
    await turned();
  }
}

/** What the Room screen reads at each mark: each open seat of the room as it shows it. */
const shown = async () =>
  (
    (await call("rpc room.status", {}, context)) as {
      projects: { seats: { agentId: string; title: string | null; status: string; held: number }[] }[];
    }
  ).projects.flatMap((project) => project.seats);

const marks = (events: unknown[]) => events.length;

test("a seat the app shows in error with no hook of the room reaches an open Room screen as one mark within the room's pass over the open seats; a pass that finds what the screen last read marks nothing", async () => {
  const folder = projectFolder("pass-error");
  const sup = await seat("sup-pass", "claude-supervisor", null, "[Supervisor] pass", folder);
  const lead = await seat("lead-pass", "claude-lead", sup.agent.id, "[Lead] pass", folder);
  const room = subscribe("room.changes", { shows: ["status"] });
  try {
    await turned();
    await shown();
    const told = marks(room.events);

    // nothing changed: the passes mark nothing
    await pass(6 * MINUTE_MS);
    assert.equal(marks(room.events), told, "a pass marked with nothing changed");

    // a change a hook brought and the screen read is not marked again by the pass
    await call("agent.turn.before", { agent: lead.agent, turnId: "t-pass", turn: turnOf("t-pass") }, context);
    await pass(MARK_MS);
    assert.equal(marks(room.events), told + 1, "the turn's start was not marked");
    await shown();
    await pass(6 * MINUTE_MS);
    assert.equal(marks(room.events), told + 1, "the pass marked again what the screen had read");

    // the app shows the Lead failed, and no hook of the room fires
    const handle = agents[lead.agent.id] as { current: () => Record<string, unknown> };
    const before = handle.current;
    handle.current = () => ({ ...before(), status: "error" });
    await pass(5 * MINUTE_MS + MARK_MS);
    assert.equal(marks(room.events), told + 2, "the seat in error never reached the open screen");
    assert.equal((await shown()).find((one) => one.agentId === lead.agent.id)?.status, "error");
    await pass(10 * MINUTE_MS);
    assert.equal(marks(room.events), told + 2, "one change was marked twice");
  } finally {
    room.release();
  }
});

test("a held mail the room's clean-up withdrew as expired reaches an open Room screen as one mark", async () => {
  const folder = projectFolder("pass-expired");
  const sup = await seat("sup-expired", "claude-supervisor", null, "[Supervisor] expired", folder);
  const lead = await seat("lead-expired", "claude-lead", sup.agent.id, "[Lead] expired", folder);
  await sup.mail({ to: lead.agent.id, signal: "NOTED", subject: "noted", body: "Noted." });
  const room = subscribe("room.changes", { shows: ["status"] });
  try {
    await pass(MARK_MS);
    const held = async () => (await shown()).find((one) => one.agentId === lead.agent.id)?.held;
    assert.equal(await held(), 1, "the NOTED is not held for the Lead");
    const told = marks(room.events);
    mock.timers.setTime(Date.now() + 3 * DAY_MS);
    await call("rpc room.clean", {}, context);
    await pass(MARK_MS);
    assert.equal(marks(room.events), told + 1, "the expired mail never reached the open screen");
    assert.equal(await held(), 0);
  } finally {
    room.release();
  }
});
