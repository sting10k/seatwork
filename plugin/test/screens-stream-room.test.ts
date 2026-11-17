import assert from "node:assert/strict";
import { mock, test } from "node:test";
import settings from "../shared/settings.json";
import { pluginRoom } from "./support/plugin";
import { projectFolder } from "./support/seats";

/** What an open Room screen is told of the daemon's own updates of its agents: a room seat's shown state that changed, with no hook of the room's, as one mark within the bound; nothing for an agent that is not a seat or an update that leaves what the screen shows as it was; and nothing followed while no Room screen is open. */

const { seat, call, context, subscribe, agents, shows, reconnect, streaming, stop } = pluginRoom([
  "claude-supervisor",
  "claude-lead",
]);

const MARK_MS = settings.markSeconds * 1000;

/** Lets what the last step set going run: the promises it queued, over a few turns of the event loop. */
async function turned(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** One bound of the marks passes on the test's clock. */
async function bound(): Promise<void> {
  mock.timers.tick(MARK_MS);
  await turned();
}

/** An agent of the stand-in app, whose state the test sets as the daemon would. */
type Handle = { current: () => Record<string, unknown> };

/** Sets what the app says of an agent, then has the daemon emit it, with no hook of the room's. */
function becomes(id: string, fields: Record<string, unknown>): void {
  const handle = agents[id] as Handle;
  const before = handle.current;
  handle.current = () => ({ ...before(), ...fields });
  shows(id);
}

/** Each open seat of the room as the Room screen reads it. */
const shown = async () =>
  (
    (await call("rpc room.status", {}, context)) as {
      projects: { seats: { agentId: string; status: string }[] }[];
    }
  ).projects.flatMap((project) => project.seats);

test("a seat the daemon reports in error between two turns, with no hook of the room's, reaches an open Room screen as one mark within the bound, however many updates; an update of an agent that is not a seat, or one that leaves what the screen shows as it was, marks nothing", async () => {
  const folder = projectFolder("stream-error");
  const sup = await seat("sup-stream", "claude-supervisor", null, "[Supervisor] stream", folder);
  const lead = await seat("lead-stream", "claude-lead", sup.agent.id, "[Lead] stream", folder);
  agents["own-stream"] = { current: () => ({ status: "idle", provider: "claude", cwd: folder, title: "my own" }) };
  mock.timers.enable({ apis: ["setTimeout"] });
  const room = subscribe("room.changes", { shows: ["status"] });
  try {
    await turned();
    assert.equal(streaming(), 1, "an open Room screen does not follow the agents' updates");
    await bound();
    const told = room.events.length;

    // the person's own agent works, and the Lead's tokens and title in the app move: nothing the screen shows
    becomes("own-stream", { status: "running" });
    becomes(lead.agent.id, { lastUsage: { contextWindowUsedTokens: 1200 }, title: "[Lead] stream, renamed" });
    await bound();
    assert.equal(room.events.length, told, "an update that changed nothing the screen shows was marked");

    becomes(lead.agent.id, { status: "error", lastError: "Claude stopped unexpectedly (exit code 1)." });
    becomes(lead.agent.id, { lastUsage: { contextWindowUsedTokens: 1300 } });
    await turned();
    assert.equal(room.events.length, told, "marked before the bound");
    await bound();
    assert.equal(room.events.length, told + 1, "the seat in error never reached the open screen");
    assert.equal((await shown()).find((one) => one.agentId === lead.agent.id)?.status, "error");
    await bound();
    assert.equal(room.events.length, told + 1, "one change was marked twice");
  } finally {
    room.release();
    mock.timers.reset();
  }
});

test("a seat the daemon lists anew, or no longer lists, with no hook of the room's, reaches an open Room screen as one mark", async () => {
  const folder = projectFolder("stream-set");
  const sup = await seat("sup-set", "claude-supervisor", null, "[Supervisor] set", folder);
  const lead = await seat("lead-set", "claude-lead", sup.agent.id, "[Lead] set", folder);
  mock.timers.enable({ apis: ["setTimeout"] });
  const room = subscribe("room.changes", { shows: ["status"] });
  try {
    await turned();
    await bound();
    const told = room.events.length;
    agents["lead-set-2"] = { current: () => ({ status: "initializing", provider: "claude-lead", cwd: folder }) };
    shows("lead-set-2");
    await bound();
    assert.equal(room.events.length, told + 1, "a seat new to the list never reached the open screen");
    becomes(lead.agent.id, { archivedAt: new Date().toISOString() });
    await bound();
    assert.equal(room.events.length, told + 2, "a seat gone from the list never reached the open screen");
  } finally {
    room.release();
    mock.timers.reset();
  }
});

test("after the plugin's client reconnects, an open Room screen is told to read afresh, and a change after it still reaches it", async () => {
  const folder = projectFolder("stream-again");
  const sup = await seat("sup-again", "claude-supervisor", null, "[Supervisor] again", folder);
  mock.timers.enable({ apis: ["setTimeout"] });
  const room = subscribe("room.changes", { shows: ["status"] });
  try {
    await turned();
    await bound();
    const told = room.events.length;
    reconnect();
    await bound();
    assert.equal(room.events.length, told + 1, "the screen was not told to read afresh after the reconnect");
    becomes(sup.agent.id, { status: "error" });
    await bound();
    assert.equal(room.events.length, told + 2, "a change after the reconnect never reached the open screen");
  } finally {
    room.release();
    mock.timers.reset();
  }
});

test("nothing follows the agents' updates while no Room screen is open: from the first Room screen to the last, one subscription, and none once the plugin stops", async () => {
  assert.equal(streaming(), 0, "the room follows the agents' updates with no screen open");
  const pill = subscribe("room.changes", { shows: ["waiting"] });
  const gone = subscribe("room.changes", { shows: ["status"] });
  gone.release();
  await turned();
  assert.equal(streaming(), 0, "a screen of no seats, or one gone before the stream opened, left it followed");
  const first = subscribe("room.changes", { shows: ["status"] });
  const second = subscribe("room.changes", { shows: ["status"] });
  await turned();
  assert.equal(streaming(), 1, "two Room screens open do not follow the agents' updates once");
  first.release();
  await turned();
  assert.equal(streaming(), 1, "the stream stopped while a Room screen was still open");
  second.release();
  await turned();
  assert.equal(streaming(), 0, "the last Room screen gone, the stream stayed");
  subscribe("room.changes", { shows: ["status"] });
  await turned();
  assert.equal(streaming(), 1);
  await stop();
  await turned();
  assert.equal(streaming(), 0, "the plugin stopped, the stream stayed");
  pill.release();
});
