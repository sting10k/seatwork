import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { Awake } from "../server/awake";
import type { LiveSeat, NewSeat } from "../server/host";
import type { SeatFit } from "../server/orchestration/models";
import { keepOperator, operatorState } from "../server/orchestration/operator";

/** A key shaped as a secret, built from parts so that no scan reads it as one. */
const SECRET = ["sk", "ant", "a1B2c3D4e5F6g7H8i9J0kLmN"].join("-");

/** An open seat as the app lists it: its provider, and the title and error it shows. */
type Open = string | { provider: string; title?: string; error?: string };

/** An app whose open seats are `providers` by id, keeping every seat it was asked to start. */
function app(providers: Record<string, Open>) {
  const started: NewSeat[] = [];
  const opened: { directory: string; title: string }[] = [];
  const host = {
    openWorkspace: async (directory: string, title: string) => {
      opened.push({ directory, title });
      return "ws-room";
    },
    live: async () =>
      new Map(
        Object.entries(providers).map(([id, open]) => [
          id,
          { id, title: null, error: null, ...(typeof open === "string" ? { provider: open } : open) } as LiveSeat,
        ]),
      ),
    create: async (seat: NewSeat) => {
      started.push(seat);
      return `new-${started.length}`;
    },
  };
  return { host, started, opened };
}

const deps = (
  host: ReturnType<typeof app>["host"],
  provider: string | null = "claude-hq",
  stopped: readonly string[] = [],
  awake = new Awake(),
) => ({
  host,
  provider: () => provider ?? undefined,
  stopped: (id: string) => stopped.includes(id),
  fit: (cwd: string, role: string, on: string, model: string | undefined): SeatFit =>
    cwd === "/room-home/hq-seatwork" && role === "hq" && on === "claude-hq" && model === undefined
      ? { ok: true, model: "claude-opus-5-5", thinking: "high" }
      : { ok: false, listed: [] },
  folder: "/room-home/hq-seatwork",
  waited: (at: number) => awake.waited(at),
  log: () => {},
});

test("the room's own seat, when none is open, is started once on the provider set up for it and the model and thinking its table gives, in the room's folder", async () => {
  const gone = app({ "lead-1": "claude-lead" });
  const open = new Set<string>(["hq-old"]);
  const starting = { at: 0, failed: null };
  assert.equal(await keepOperator(deps(gone.host), open, starting), "new-1");
  assert.deepEqual(open, new Set(), "a seat the app no longer lists is no operator");
  assert.deepEqual(
    [gone.started[0].provider, gone.started[0].model, gone.started[0].thinking],
    ["claude-hq", "claude-opus-5-5", "high"],
    "the app refuses a start that names no model",
  );
  assert.equal(gone.started[0].cwd, "/room-home/hq-seatwork");
  assert.match(gone.started[0].title, /^\[HQ\] /);
  // started with no workspace, the app would make one more beside the room's own for the same folder
  assert.deepEqual(gone.opened, [{ directory: "/room-home/hq-seatwork", title: "HQ" }]);
  assert.equal(gone.started[0].workspaceId, "ws-room");
  assert.equal(await keepOperator(deps(gone.host), open, starting), null, "one start, then a wait");
  assert.equal(gone.started.length, 1);
});

test("an open seat of the room's role is the operator and nothing is started; with no provider set up, nothing is either", async () => {
  const there = app({ "hq-1": "claude-hq", "peer-1": "claude-peer" });
  const open = new Set<string>();
  assert.equal(await keepOperator(deps(there.host), open, { at: 0, failed: null }), null);
  assert.deepEqual(open, new Set(["hq-1"]));
  const never = app({});
  assert.equal(await keepOperator(deps(never.host, null), new Set(), { at: 0, failed: null }), null);
  assert.equal(never.started.length + there.started.length, 0);
});

test("a start of the room's own seat that fails is said on the person's screen with its reason, until a seat is open", async () => {
  const refused = app({});
  refused.host.create = async () => {
    throw new Error(`agent_create_failed: the provider claude-hq is not available\nAuthorization: Bearer ${SECRET}`);
  };
  const starting = { at: 0, failed: null };
  await assert.rejects(keepOperator(deps(refused.host), new Set(), starting));
  const said = await operatorState(deps(refused.host), starting);
  assert.equal(said?.ok, false);
  assert.match(
    said?.detail ?? "",
    /could not start it: agent_create_failed: the provider claude-hq is not available Authorization/,
  );
  assert.doesNotMatch(said?.detail ?? "", new RegExp(`${SECRET}|\\n`), "the reason is one line with its secret hidden");
  await keepOperator(deps(app({ "hq-2": "claude-hq" }).host), new Set(), starting);
  assert.equal(starting.failed, null, "an open seat clears the failure");
});

test("the room's own seat whose last turn failed for good is said stopped, by its error as one line with its secrets hidden and cut to a bound, while one that runs beside it runs the room; a seat whose error is a turn the room still mends runs it", async () => {
  const long = `Your organization does not allow OAuth\nAuthorization: Bearer ${SECRET}\n${"at frame\u001b[0m ".repeat(100)}`;
  const failed = { provider: "claude-hq", title: "[HQ] room", error: long };
  const stopped = await operatorState(deps(app({ "hq-1": failed }).host, "claude-hq", ["hq-1"]), {
    at: 0,
    failed: null,
  });
  assert.equal(stopped?.ok, false);
  const detail = stopped?.detail ?? "";
  assert.match(detail, /^\[HQ\] room stopped on a failed turn: Your organization does not allow OAuth Authorization: /);
  assert.doesNotMatch(
    detail,
    new RegExp(`${SECRET}|[\\u0000-\\u001f\\u007f]`),
    "a secret or a control character on the screen",
  );
  const why = detail.slice(detail.indexOf(": ") + 2);
  assert.ok(why.length <= 200 && why.length > 150, `the error is cut to its bound: ${why.length}`);
  const bare = await operatorState(
    deps(app({ "hq-1": { provider: "claude-hq", title: "[HQ] room" } }).host, "claude-hq", ["hq-1"]),
    { at: 0, failed: null },
  );
  assert.equal(bare?.detail, "[HQ] room stopped on a failed turn.");

  const beside = app({ "hq-1": failed, "hq-2": { provider: "claude-hq", title: "[HQ] new" } });
  assert.deepEqual(await operatorState(deps(beside.host, "claude-hq", ["hq-1"]), { at: 0, failed: null }), {
    label: "HQ",
    ok: true,
    detail: "[HQ] new runs the room.",
  });
  // a turn the room tries again, or a process that ended between turns, leaves an error with no turn failed for good
  const mending = await operatorState(deps(app({ "hq-1": failed }).host), { at: 0, failed: null });
  assert.deepEqual([mending?.ok, mending?.detail], [true, "[HQ] room runs the room."]);
});

/** A room whose own seat is started and never shows: `keep` looks for it as the room does, `minute` passes one awake minute on the clock, and `untilNext` says how many of them pass before another is started. */
function neverShows() {
  const awake = new Awake();
  const gone = app({});
  const starting = { at: 0, failed: null };
  const on = deps(gone.host, "claude-hq", [], awake);
  const keep = () => keepOperator(on, new Set(), starting);
  const minute = () => {
    mock.timers.tick(60_000);
    awake.waited(0);
  };
  const untilNext = async () => {
    const before = gone.started.length;
    for (let minutes = 0; minutes < 24 * 60; minutes += 1) {
      await keep();
      if (gone.started.length > before) return minutes;
      minute();
    }
    return assert.fail("no other start came in a day");
  };
  return { keep, minute, untilNext, said: () => operatorState(on, starting) };
}

test("a clock set back leaves the wait for a start of the room's own seat its usual length, counted from there, whether the start came before or after and however far back it was set", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const plain = neverShows();
    await plain.keep();
    const usual = await plain.untilNext();
    assert.ok(usual > 0, "a start is waited for");
    for (const { ran, back, first } of [
      { ran: 0, back: 180, first: "start" },
      { ran: 120, back: 30, first: "start" },
      { ran: 0, back: 180, first: "set back" },
      { ran: 120, back: 30, first: "set back" },
    ]) {
      const room = neverShows();
      for (let minutes = 0; minutes < ran; minutes += 1) room.minute();
      if (first === "start") await room.keep();
      mock.timers.setTime(Date.now() - back * 60_000);
      if (first === "set back") await room.keep();
      assert.equal(await room.untilNext(), usual, `run ${ran} minutes, set back ${back}, ${first} first`);
    }
  } finally {
    mock.timers.reset();
  }
});

test("the person's screen says a start of the room's own seat is on its way, across a computer's sleep too, until the room would start another", async () => {
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const room = neverShows();
    assert.equal((await room.said())?.ok, false, "none was started");
    await room.keep();
    const usual = await room.untilNext();
    mock.timers.setTime(Date.now() + 8 * 3_600_000);
    for (let minutes = 0; minutes < usual; minutes += 1) {
      assert.equal((await room.said())?.ok, null, `${minutes} minutes after the wake`);
      room.minute();
    }
    assert.equal((await room.said())?.ok, false);
  } finally {
    mock.timers.reset();
  }
});
