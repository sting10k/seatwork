import { ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mock, test } from "node:test";
import { Recovery, resumeDue, type Resumes } from "../server/orchestration/recovery";
import { Rounds } from "../server/orchestration/rounds";

const POLICY = { delaysSeconds: [30, 60, 120], limitedMinutes: 10, limitedMaxHours: 6 };
const T0 = Date.parse("2026-10-14T09:00:00");
let files = 0;
const CODEX_LIMIT = "You\u2019ve hit your usage limit. Try again later.";
const fresh = () => join(ROOM_HOME, `recovery-test-${(files += 1)}.json`);

test("a failure is read by what the service said: a quota with the time it lifts, an account problem, or anything else", () => {
  const recovery = new Recovery(fresh(), POLICY);
  let seats = 0;
  const read = (message: string): [string, number?] => {
    const outcome = recovery.failed(`s${(seats += 1)}`, message, T0);
    return "retry" in outcome ? [outcome.retry.kind, outcome.retry.lifts] : [outcome.kind];
  };
  assert.deepEqual(read("API Error: 529 Overloaded"), ["service", undefined]);
  assert.deepEqual(read("socket hang up"), ["service", undefined]);
  assert.deepEqual(read("Invalid API key · Please run /login"), ["fatal"]);
  assert.deepEqual(read("Prompt is too long"), ["fatal"]);
  assert.deepEqual(read("rate_limit_error: try again in 5 minutes"), ["limited", T0 + 300_000]);
  assert.deepEqual(read("HTTP status 429, retry-after: 20"), ["limited", T0 + 20_000]);
  // a retry-after that holds a time, not seconds: the time when it is near, else nothing the room can read
  assert.deepEqual(read(`HTTP status 429, retry-after: ${(T0 + 600_000) / 1000}`), ["limited", T0 + 600_000]);
  assert.deepEqual(read("HTTP status 429, retry-after: 99999999999"), ["limited", undefined]);
  assert.deepEqual(read("merge of 4f429ab failed"), ["service", undefined]);
});

test("a plan's limit is a quota in the words each harness sends: Claude Code's, lifting at the time it names in the zone it names, and Codex's, in the host's own", () => {
  const recovery = new Recovery(fresh(), POLICY);
  let seats = 0;
  const read = (message: string, now: number): [string, string?] => {
    const outcome = recovery.failed(`q${(seats += 1)}`, message, now);
    if (!("retry" in outcome)) return [outcome.kind];
    const lifts = outcome.retry.lifts;
    return [outcome.retry.kind, lifts === undefined ? undefined : new Date(lifts).toISOString()];
  };
  // Claude Code 2.1.310 on the PC; 16:00 in Ho Chi Minh City, whatever the host's zone
  const pc = Date.parse("2026-10-14T09:00:00Z");
  assert.deepEqual(read("You've hit your session limit · resets 10:10pm (Asia/Ho_Chi_Minh)", pc), [
    "limited",
    "2026-10-14T15:10:00.000Z",
  ]);
  // past 22:00 there, the same words name the next evening
  assert.deepEqual(read("You've hit your 5-hour limit · resets 10pm (Asia/Ho_Chi_Minh)", pc + 7 * 3_600_000), [
    "limited",
    "2026-10-15T15:00:00.000Z",
  ]);
  // a time more than a day away is written with its date
  assert.deepEqual(read("You've hit your weekly limit · resets Oct 17, 9am (Asia/Ho_Chi_Minh)", pc), [
    "limited",
    "2026-10-17T02:00:00.000Z",
  ]);
  assert.deepEqual(read("You've hit your Opus limit · resets Oct 17, 9:30am (UTC)", pc), [
    "limited",
    "2026-10-17T09:30:00.000Z",
  ]);
  // a zone the host cannot read leaves the time unknown: the room knocks every few minutes
  assert.deepEqual(read("You've hit your session limit · resets 10pm (Mars/Olympus)", pc), ["limited", undefined]);
  // Codex 0.167 names no zone: it writes the time of the machine it runs on, the room's own
  assert.deepEqual(
    read(
      "You\u2019ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at 2:30 PM.",
      T0,
    ),
    ["limited", new Date(Date.parse("2026-10-14T14:30:00")).toISOString()],
  );
  assert.deepEqual(
    read(
      "You\u2019ve hit your usage limit. To get more access now, send a request to your admin or try again at Oct 16th, 2026 2:30 PM.",
      T0,
    ),
    ["limited", new Date(Date.parse("2026-10-16T14:30:00")).toISOString()],
  );
  assert.deepEqual(read(CODEX_LIMIT, T0), ["limited", undefined]);
});

test("a service error is tried again after each delay, then given up; a finished turn starts the count again", () => {
  const recovery = new Recovery(fresh(), POLICY);
  const fail = (at: number) => recovery.failed("p1", "529 Overloaded", at);
  assert.deepEqual(fail(T0), {
    retry: { agentId: "p1", at: T0 + 30_000, attempt: 1, of: 3, kind: "service", message: "529 Overloaded" },
  });
  assert.equal((fail(T0) as { retry: { at: number } }).retry.at, T0 + 60_000);
  assert.equal((fail(T0) as { retry: { at: number } }).retry.at, T0 + 120_000);
  assert.deepEqual(fail(T0), { gaveUpAfter: 3, kind: "service" });
  assert.equal((fail(T0) as { retry: { attempt: number } }).retry.attempt, 1);
  recovery.forget("p1");
  assert.equal(recovery.pending("p1"), undefined);
  assert.deepEqual(recovery.failed("p1", "not logged in", T0), { gaveUpAfter: 0, kind: "fatal" });
});

test("a quota is knocked on every few minutes without using a try, sooner when its message names an earlier time, for so many hours at most", () => {
  const recovery = new Recovery(fresh(), POLICY);
  const T1 = Date.parse("2026-10-14T09:00:00Z");
  const first = recovery.failed("p1", "You've hit your session limit · resets 11am (UTC)", T1) as {
    retry: { at: number; attempt: number; since: number; lifts: number };
  };
  // a quota restored by hand is found at the next knock, not two hours on
  assert.deepEqual(
    [first.retry.at, first.retry.attempt, first.retry.since, first.retry.lifts],
    [T1 + 600_000, 0, T1, T1 + 2 * 3_600_000],
  );
  const soon = recovery.failed("p1", "You've hit your session limit · resets 9:15am (UTC)", T1 + 600_000) as {
    retry: { at: number; since: number };
  };
  assert.deepEqual([soon.retry.at, soon.retry.since], [T1 + 900_000, T1]);
  const late = recovery.failed("p1", "You've hit your session limit · resets 8pm (UTC)", T1 + 5.95 * 3_600_000) as {
    retry: { at: number };
  };
  assert.equal(late.retry.at, T1 + 6 * 3_600_000);
  assert.deepEqual(recovery.failed("p1", "You've hit your session limit · resets 8pm (UTC)", T1 + 6 * 3_600_000), {
    gaveUpAfter: 0,
    kind: "limited",
  });
});

test("a seat gone when its resume comes is forgotten: nothing is held or kept for it", async () => {
  const file = fresh();
  const recovery = new Recovery(file, POLICY);
  recovery.failed("p1", CODEX_LIMIT, T0);
  const mail: Resumes = { recipientStatus: async () => "gone", post: async () => {} };
  await resumeDue(recovery, mail, T0 + 600_000);
  assert.equal(recovery.holding("p1"), false);
  assert.equal(new Recovery(file, POLICY).holding("p1"), false, "the file kept the gone seat");
});

test("mail for a seat is held from its failure until a turn of it works: through the planned resume and the resume sent", () => {
  const recovery = new Recovery(fresh(), POLICY);
  assert.equal(recovery.holding("p1"), false, "a seat at work holds nothing");
  recovery.failed("p1", CODEX_LIMIT, T0);
  assert.equal(recovery.holding("p1"), true);
  assert.equal(recovery.due(T0 + 600_000).length, 1);
  assert.equal(recovery.holding("p1"), true, "the resume went out alone; no turn has worked yet");
  recovery.failed("p1", CODEX_LIMIT, T0 + 600_000);
  assert.equal(recovery.holding("p1"), true);
  recovery.forget("p1");
  assert.equal(recovery.holding("p1"), false);
});

test("a turn the app cut from under its seat is resumed like a passing fault and given up after the tries; one a new turn superseded is no loss", () => {
  const recovery = new Recovery(fresh(), POLICY);
  assert.equal(recovery.cut("p1", "superseded", T0), null, "the work goes on in the turn that took over");
  assert.deepEqual(recovery.cut("p1", "closed", T0), {
    retry: {
      agentId: "p1",
      at: T0 + 30_000,
      attempt: 1,
      of: 3,
      kind: "cut",
      message: "its session closed in the middle of the turn",
    },
  });
  for (const [attempt, cut] of [
    [2, "restarted"],
    [3, "reloaded"],
  ] as const) {
    recovery.due(T0 + 3_600_000);
    assert.equal((recovery.cut("p1", cut, T0) as { retry: { attempt: number } }).retry.attempt, attempt);
  }
  assert.deepEqual(recovery.cut("p1", "closed", T0), { gaveUpAfter: 3, kind: "cut" });
});

test("a model the provider says is not there is given up at once, not tried again (2.1.3: Codex reviewers' model_not_found took three resumes)", () => {
  const recovery = new Recovery(fresh(), POLICY);
  const codex =
    '{"type":"error","status":400,"error":{"type":"invalid_request_error","code":"model_not_found","message":"The \'gpt-6.1-sol\' model is not supported when using Codex with a ChatGPT account."}}';
  assert.deepEqual(recovery.failed("p1", codex, T0), { gaveUpAfter: 0, kind: "fatal" });
  assert.deepEqual(
    recovery.failed("p2", "The model `gpt-6-astra` does not exist or you do not have access to it.", T0),
    {
      gaveUpAfter: 0,
      kind: "fatal",
    },
  );
});

test("a retry that has come due starts the seat again once, and only a seat still at rest; the list survives a restart", async () => {
  const file = fresh();
  new Recovery(file, POLICY).failed("p1", "529 Overloaded", T0);
  new Recovery(file, POLICY).failed("p2", "529 Overloaded", T0);
  const recovery = new Recovery(file, POLICY);
  recovery.failed("p3", "529 Overloaded", T0);
  const sent: { to: string; body: string }[] = [];
  const state: Record<string, "idle" | "running" | "unknown"> = { p1: "idle", p2: "running", p3: "unknown" };
  const mail: Resumes = {
    recipientStatus: async (id) => state[id],
    post: async (posted) => void sent.push({ to: posted.to, body: posted.body }),
  };
  await resumeDue(recovery, mail, T0 + 10_000);
  assert.equal(sent.length, 0);
  await resumeDue(recovery, mail, T0 + 30_000);
  assert.deepEqual(
    sent.map((one) => one.to),
    ["p1"],
  );
  assert.match(
    sent[0].body,
    /error of the model service, not on your work \("529 Overloaded"\).* This is try 1 of 3\.$/,
  );
  assert.equal(recovery.pending("p2"), undefined);
  assert.equal(recovery.pending("p3")?.at, T0 + 90_000);
  await resumeDue(recovery, mail, T0 + 30_000);
  assert.equal(sent.length, 1);
});

test("a retry whose post fails is tried again later; the ones after it are not lost", async () => {
  const file = join(ROOM_HOME, "recovery-batch.json");
  const recovery = new Recovery(file, POLICY);
  for (const seat of ["p1", "p2"]) recovery.failed(seat, "socket hang up", 0);
  const sent: string[] = [];
  const mail: Resumes = {
    recipientStatus: async () => "idle",
    post: async (input) => {
      if (input.to === "p1") throw new Error("store busy");
      sent.push(input.to);
    },
  };
  await resumeDue(recovery, mail, 60_000);
  assert.deepEqual(sent, ["p2"]);
  assert.ok(recovery.pending("p1"), "p1 waits for its next try");
});

test("the rounds ledger is kept on disk: a plugin that starts again knows the count", () => {
  const file = join(ROOM_HOME, "rounds-ledger.json");
  const rounds = new Rounds(file);
  rounds.handedIn("peer-1");
  rounds.answered("peer-1", "REJECT");
  assert.equal(new Rounds(file).rejected("peer-1"), 1);
});

/** A seat's retry missed `misses` times in a row: the waits the room set after each, in seconds, and what it logged. */
async function waitsAfter(mail: Resumes, misses: number) {
  const recovery = new Recovery(fresh(), POLICY);
  recovery.failed("p1", "socket hang up", T0);
  const lines: string[] = [];
  const waits: number[] = [];
  let now = T0 + 30_000;
  for (let miss = 0; miss < misses; miss += 1) {
    await resumeDue(recovery, mail, now, (line) => lines.push(line));
    const at = recovery.pending("p1")!.at;
    waits.push((at - now) / 1000);
    now = at;
  }
  return { waits, lines };
}

test("a retry that cannot be carried out waits twice as long each time, up to a ceiling, and is logged each time", async () => {
  const busy: Resumes = {
    recipientStatus: async () => "idle",
    post: async () => {
      throw new Error("store busy");
    },
  };
  const { waits, lines } = await waitsAfter(busy, 8);
  assert.deepEqual(waits, [60, 120, 240, 480, 960, 1800, 1800, 1800]);
  assert.equal(lines.length, 8);
  assert.match(lines[0], /p1.*store busy/);
});

test("a seat the daemon cannot place is asked about again at growing intervals", async () => {
  const { waits } = await waitsAfter({ recipientStatus: async () => "unknown", post: async () => {} }, 3);
  assert.deepEqual(waits, [60, 120, 240]);
});

test("the rounds of a task nobody finished age out with the other records; a task touched since stays", () => {
  const file = join(ROOM_HOME, "rounds-expire.json");
  mock.timers.enable({ apis: ["Date"], now: T0 });
  try {
    const rounds = new Rounds(file);
    rounds.handedIn("old-task");
    mock.timers.tick(4 * 86_400_000);
    rounds.handedIn("recent-task");
    mock.timers.tick(86_400_000);
    assert.equal(rounds.expire(new Date(Date.now() - 3 * 86_400_000)), 1);
    assert.equal(rounds.rejected("old-task"), 0);
    assert.equal(new Rounds(file).expire(new Date(Date.now() - 3 * 86_400_000)), 0, "the file was rewritten");
    rounds.answered("recent-task", "REJECT");
    mock.timers.tick(2 * 86_400_000);
    assert.equal(rounds.expire(new Date(Date.now() - 3 * 86_400_000)), 0);
    assert.equal(rounds.rejected("recent-task"), 1);
  } finally {
    mock.timers.reset();
  }
});
