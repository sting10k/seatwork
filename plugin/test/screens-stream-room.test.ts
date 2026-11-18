import assert from "node:assert/strict";
import { mock, test } from "node:test";
import settings from "../shared/settings.json";
import { pluginRoom } from "./support/plugin";
import { projectFolder } from "./support/seats";
import { until } from "./support/until";

/** What an open Room screen is told of the daemon's own updates of its agents: a room seat's shown state that changed, with no hook of the room's, as one mark within the bound; nothing for an agent that is not a seat or an update that leaves what the screen shows as it was; nothing followed while no Room screen is open; and a stream the daemon refuses again is followed anew by the next Room screen. */

const { seat, call, context, subscribe, agents, shows, reconnect, streaming, followed, stop } = pluginRoom([
  "claude-supervisor",
  "claude-lead",
]);

const MARK_MS = settings.markSeconds * 1000;

/** What a screen is told at once at its opening comes after each mark pushed before it: a mark claimed not to have come by now is read once a screen opened now was told. */
async function markedBefore(): Promise<void> {
  const probe = subscribe("room.changes", { shows: ["waiting"] });
  await until("a screen's first mark", () => probe.events.length > 0);
  probe.release();
}

/** An open Room screen whose first mark came, over a stream an observer of the room's follows. */
async function roomScreen() {
  const screen = subscribe("room.changes", { shows: ["status"] });
  await until("the screen's first mark and the stream followed", () => screen.events.length > 0 && followed() === 1);
  return screen;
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
  const room = await roomScreen();
  try {
    assert.equal(streaming(), 1, "an open Room screen does not follow the agents' updates");
    const told = room.events.length;

    // the person's own agent works, and the Lead's tokens and title in the app move: nothing the screen shows
    becomes("own-stream", { status: "running" });
    becomes(lead.agent.id, { lastUsage: { contextWindowUsedTokens: 1200 }, title: "[Lead] stream, renamed" });
    mock.timers.tick(MARK_MS);
    await markedBefore();
    assert.equal(room.events.length, told, "an update that changed nothing the screen shows was marked");

    becomes(lead.agent.id, { status: "error", lastError: "Claude stopped unexpectedly (exit code 1)." });
    becomes(lead.agent.id, { lastUsage: { contextWindowUsedTokens: 1300 } });
    await markedBefore();
    assert.equal(room.events.length, told, "marked before the bound");
    mock.timers.tick(MARK_MS);
    await until("the mark of the seat in error", () => room.events.length > told);
    assert.equal(room.events.length, told + 1, "the seat in error was marked more than once in a bound");
    assert.equal((await shown()).find((one) => one.agentId === lead.agent.id)?.status, "error");
    mock.timers.tick(MARK_MS);
    await markedBefore();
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
  const room = await roomScreen();
  try {
    const told = room.events.length;
    agents["lead-set-2"] = { current: () => ({ status: "initializing", provider: "claude-lead", cwd: folder }) };
    shows("lead-set-2");
    mock.timers.tick(MARK_MS);
    await until("the mark of a seat new to the list", () => room.events.length > told);
    becomes(lead.agent.id, { archivedAt: new Date().toISOString() });
    mock.timers.tick(MARK_MS);
    await until("the mark of a seat gone from the list", () => room.events.length > told + 1);
    assert.equal(room.events.length, told + 2);
  } finally {
    room.release();
    mock.timers.reset();
  }
});

test("after the plugin's client reconnects, an open Room screen is told to read afresh, and a change after it still reaches it", async () => {
  const folder = projectFolder("stream-again");
  const sup = await seat("sup-again", "claude-supervisor", null, "[Supervisor] again", folder);
  mock.timers.enable({ apis: ["setTimeout"] });
  const room = await roomScreen();
  try {
    const told = room.events.length;
    reconnect();
    mock.timers.tick(MARK_MS);
    await until("the screen told to read afresh after the reconnect", () => room.events.length > told);
    becomes(sup.agent.id, { status: "error" });
    mock.timers.tick(MARK_MS);
    await until("a change after the reconnect", () => room.events.length > told + 1);
    assert.equal(room.events.length, told + 2);
  } finally {
    room.release();
    mock.timers.reset();
  }
});

test("a re-subscription the daemon refuses after a reconnect is not believed followed: the open Room screen is told once to read afresh, the next Room screen follows the agents' updates again, and a change after it reaches both", async () => {
  const folder = projectFolder("stream-refused");
  const sup = await seat("sup-refused", "claude-supervisor", null, "[Supervisor] refused", folder);
  mock.timers.enable({ apis: ["setTimeout"] });
  const open = await roomScreen();
  try {
    const told = open.events.length;
    reconnect(new Error("the daemon refused the subscription"));
    mock.timers.tick(MARK_MS);
    await until("the open screen told to read afresh after the stream was lost", () => open.events.length > told);
    const next = await roomScreen();
    try {
      assert.equal(streaming(), 1, "the plugin holds a subscription it does not follow");
      becomes(sup.agent.id, { status: "error" });
      mock.timers.tick(MARK_MS);
      await until("a change after it, to both screens", () => open.events.length > told + 1 && next.events.length > 1);
      assert.equal(open.events.length, told + 2, "the open screen was told of the lost stream more than once");
    } finally {
      next.release();
    }
  } finally {
    open.release();
    mock.timers.reset();
  }
  assert.equal(streaming(), 0, "the last Room screen gone, the stream stayed");
});

test("nothing follows the agents' updates while no Room screen is open: from the first Room screen to the last, one subscription, and none once the plugin stops", async () => {
  assert.equal(streaming(), 0, "the room follows the agents' updates with no screen open");
  const pill = subscribe("room.changes", { shows: ["waiting"] });
  await until("the pill's first mark", () => pill.events.length > 0);
  assert.equal(streaming(), 0, "a screen of no seats follows the agents' updates");
  const gone = subscribe("room.changes", { shows: ["status"] });
  gone.release();
  await until("the stream of a screen gone before it opened, released", () => streaming() === 0);
  const first = await roomScreen();
  const second = subscribe("room.changes", { shows: ["status"] });
  await until("the second screen's first mark", () => second.events.length > 0);
  assert.equal(streaming(), 1, "two Room screens open do not follow the agents' updates once");
  first.release();
  await markedBefore();
  assert.equal(followed(), 1, "the stream stopped while a Room screen was still open");
  second.release();
  await until("the stream stopped with the last Room screen gone", () => streaming() === 0);
  await roomScreen();
  await stop();
  await until("the stream stopped with the plugin", () => streaming() === 0);
  pill.release();
});
