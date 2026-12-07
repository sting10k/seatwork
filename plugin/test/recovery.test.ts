import { ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import {
  Recovery,
  resumeDue,
  PERSON_CLOCKS,
  quotaWord,
  retryNote,
  SEAT_CLOCKS,
  type QuotaMarks,
  type QuotaReading,
  type Resumes,
} from "../server/orchestration/recovery";
import { Rounds } from "../server/orchestration/rounds";

/** The room's taking back of a quota word, for seats whose reader no word told. */
const untold = () => {};
const POLICY = { delaysSeconds: [30, 60, 120], readMinutes: [3, 10, 20, 30, 60], limitedMaxHours: 6 };
/** A seat on a CLI whose quota is read. */
const SEAT = "claude-peer";
const T0 = Date.parse("2026-10-14T09:00:00");
let files = 0;
const CODEX_LIMIT = "You\u2019ve hit your usage limit. Try again later.";
/** The room's side of a quota's marks, its reader answering `readings` in turn and then nothing; what it was told kept in `told`. */
function marks(readings: QuotaReading[] = [], told: string[] = []): QuotaMarks {
  return {
    quota: { read: async (seat) => (told.push(`read ${seat.agentId}`), readings.shift() ?? { state: "unknown" }) },
    gaveUp: async (agentId, why) => void told.push(`gave up ${agentId}: ${why}`),
    noted: (retry) => void told.push(`noted ${retry.agentId} ${retry.at}`),
  };
}
const fresh = () => join(ROOM_HOME, `recovery-test-${(files += 1)}.json`);

test("a failure is read by what the service said: a quota with the time it lifts, an account problem, or anything else", () => {
  const recovery = new Recovery(fresh(), POLICY, untold);
  let seats = 0;
  const read = (message: string): [string, number?] => {
    const outcome = recovery.failed(`s${(seats += 1)}`, SEAT, message, T0);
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
  // an outage long enough that no time named lies past its end
  const recovery = new Recovery(fresh(), POLICY, untold);
  let seats = 0;
  const read = (message: string, now: number): [string, string?] => {
    const outcome = recovery.failed(`q${(seats += 1)}`, SEAT, message, now);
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
  // a zone the host cannot read leaves the time unknown: the room reads the quota at its marks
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
  const recovery = new Recovery(fresh(), POLICY, untold);
  const fail = (at: number) => recovery.failed("p1", SEAT, "529 Overloaded", at);
  assert.deepEqual(fail(T0), {
    retry: { agentId: "p1", at: T0 + 30_000, attempt: 1, of: 3, kind: "service", message: "529 Overloaded" },
    began: false,
    told: false,
  });
  assert.equal((fail(T0) as { retry: { at: number } }).retry.at, T0 + 60_000);
  assert.equal((fail(T0) as { retry: { at: number } }).retry.at, T0 + 120_000);
  assert.deepEqual(fail(T0), { gaveUpAfter: 3, kind: "service" });
  assert.equal((fail(T0) as { retry: { attempt: number } }).retry.attempt, 1);
  recovery.forget("p1");
  assert.equal(recovery.pending("p1"), undefined);
  assert.deepEqual(recovery.failed("p1", SEAT, "not logged in", T0), { gaveUpAfter: 0, kind: "fatal" });
});

const MIN = 60_000;

/** The mail engine as a quota's marks use it: every seat on `provider`, at rest unless `status` says otherwise; the resumes posted, by seat. */
function engineFor(provider = SEAT, status: Record<string, "idle" | "running" | "gone" | "unknown"> = {}) {
  const sent: string[] = [];
  const mail: Resumes = {
    recipientStatus: async (id) => status[id] ?? "idle",
    seat: () => ({ role: "peer", provider }),
    post: async (posted) => void sent.push(posted.to),
  };
  return { mail, sent };
}

test("a seat out of quota is sent nothing while its quota reads as not back: a read at each mark of the list, sooner a minute after a reset a read named, and one resume when a read says its sign-in serves", async () => {
  const recovery = new Recovery(fresh(), POLICY, untold);
  const { mail, sent } = engineFor();
  const told: string[] = [];
  const readings: QuotaReading[] = [
    { state: "unknown" },
    { state: "shut", resetsAt: T0 + 20 * MIN, by: "the report" },
    { state: "open" },
  ];
  const outcome = recovery.failed("p1", SEAT, CODEX_LIMIT, T0);
  assert.equal("retry" in outcome && outcome.retry.at, T0 + 3 * MIN);
  await resumeDue(recovery, mail, T0 + 3 * MIN, () => {}, marks(readings, told));
  assert.deepEqual(sent, [], "a resume went out on a reading that said nothing");
  assert.equal(recovery.pending("p1")?.at, T0 + 13 * MIN, "the list's next wait");
  await resumeDue(recovery, mail, T0 + 13 * MIN, () => {}, marks(readings, told));
  assert.deepEqual(sent, [], "a resume went out on a reading that said the quota is not back");
  assert.equal(recovery.pending("p1")?.at, T0 + 21 * MIN, "a minute after the reset the reading named");
  assert.equal(recovery.holding("p1"), true);
  await resumeDue(recovery, mail, T0 + 21 * MIN, () => {}, marks(readings, told));
  assert.deepEqual(sent, ["p1"]);
  assert.equal(recovery.holding("p1"), true, "mail went to a seat whose resume has not worked yet");
  assert.deepEqual(
    told.filter((line) => line.startsWith("read")),
    ["read p1", "read p1", "read p1"],
  );
});

test("a seat whose reads tell nothing is resumed once at the time its failure named, as a seat with no read is", async () => {
  const recovery = new Recovery(fresh(), POLICY, untold);
  const { mail, sent } = engineFor();
  const told: string[] = [];
  recovery.failed("p1", SEAT, "rate_limit_error: try again in 30m", T0);
  for (let minute = 1; minute <= 30; minute += 1)
    await resumeDue(recovery, mail, T0 + minute * MIN, () => {}, marks([], told));
  assert.deepEqual(told, ["read p1", `noted p1 ${T0 + 13 * MIN}`, "read p1", `noted p1 ${T0 + 30 * MIN}`]);
  assert.deepEqual(sent, ["p1"], "the time the failure named came with nothing read, and no resume went");
});

test("a seat whose CLI has no read is resumed at the time its failure names; with no time named, it is given up at once", async () => {
  const recovery = new Recovery(fresh(), POLICY, untold);
  const { mail, sent } = engineFor("pi-peer");
  const told: string[] = [];
  const outcome = recovery.failed("p1", "pi-peer", "rate limit reached, try again in 30m", T0);
  assert.equal("retry" in outcome && outcome.retry.at, T0 + 30 * MIN);
  for (let minute = 1; minute <= 30; minute += 1)
    await resumeDue(recovery, mail, T0 + minute * MIN, () => {}, marks([], told));
  assert.deepEqual([sent, told], [["p1"], []]);
  assert.deepEqual(recovery.failed("p2", "pi-peer", "rate limit reached", T0), { gaveUpAfter: 0, kind: "limited" });
  assert.equal(recovery.holding("p2"), false);
});

test("a resume that fails again on the quota is followed by the next only past the list's next wait, whatever time the failure names", async () => {
  const recovery = new Recovery(fresh(), POLICY, untold);
  const { mail, sent } = engineFor();
  recovery.failed("p1", SEAT, CODEX_LIMIT, T0);
  await resumeDue(recovery, mail, T0 + 3 * MIN, () => {}, marks([{ state: "open" }]));
  assert.deepEqual(sent, ["p1"]);
  const again = recovery.failed("p1", SEAT, "rate_limit_error: try again in 1m", T0 + 4 * MIN);
  assert.equal(
    "retry" in again && again.retry.at,
    T0 + 13 * MIN,
    "two resumes of one outage closer than the list's wait",
  );
  assert.equal(recovery.wake("p1", T0 + 5 * MIN), false, "a like seat's turn woke it before the list's wait");
  assert.equal(recovery.wake("p1", T0 + 13 * MIN), true);
});

test("a seat that waits on a quota is given up at the outage's end, with no read at that mark", async () => {
  const recovery = new Recovery(fresh(), POLICY, untold);
  const { mail, sent } = engineFor();
  const told: string[] = [];
  recovery.failed("p1", SEAT, CODEX_LIMIT, T0);
  for (let minute = 1; minute <= 6 * 60; minute += 1)
    await resumeDue(recovery, mail, T0 + minute * MIN, () => {}, marks([], told));
  assert.deepEqual(sent, []);
  // reads at 3, 13, 33, 63, 123, 183, 243 and 303 minutes; the mark at 360 gives up
  assert.equal(told.filter((line) => line.startsWith("read")).length, 8);
  assert.deepEqual(told.at(-1), "gave up p1: its quota was not back after 6 h");
  assert.equal(recovery.holding("p1"), false);
});

test("a seat that is read is read at its marks whatever reset past the outage's end its failure or a read names, and resumed once a read says it serves; one nothing reads, its failure naming such a time, is given up at once", async () => {
  const recovery = new Recovery(fresh(), POLICY, untold);
  const { mail, sent } = engineFor();
  const told: string[] = [];
  const outcome = recovery.failed("p1", SEAT, "rate_limit_error: try again in 70h", T0);
  assert.equal("retry" in outcome && outcome.retry.at, T0 + 3 * MIN, "a reset days ahead gave the seat up");
  const readings: QuotaReading[] = [{ state: "shut", resetsAt: T0 + 7 * 3_600_000 }, { state: "open" }];
  for (let minute = 1; minute <= 13; minute += 1)
    await resumeDue(recovery, mail, T0 + minute * MIN, () => {}, marks(readings, told));
  assert.deepEqual(told, ["read p1", `noted p1 ${T0 + 13 * MIN}`, "read p1"]);
  assert.deepEqual(sent, ["p1"]);

  assert.deepEqual(recovery.failed("p2", "pi-peer", "rate limit reached, try again in 7h", T0), {
    gaveUpAfter: 0,
    kind: "limited",
  });
  assert.equal(recovery.holding("p2"), false);
});

test("a seat nothing reads, its failure naming the outage's very end, is given up at once; one naming a minute before it is resumed then", async () => {
  const recovery = new Recovery(fresh(), POLICY, untold);
  const { mail, sent } = engineFor("pi-peer");
  const end = POLICY.limitedMaxHours * 60;
  assert.deepEqual(recovery.failed("p1", "pi-peer", `rate limit reached, try again in ${end}m`, T0), {
    gaveUpAfter: 0,
    kind: "limited",
  });
  const before = recovery.failed("p2", "pi-peer", `rate limit reached, try again in ${end - 1}m`, T0);
  assert.equal("retry" in before && before.retry.at, T0 + (end - 1) * MIN);
  await resumeDue(recovery, mail, T0 + (end - 1) * MIN, () => {}, marks());
  assert.deepEqual(sent, ["p2"]);
});

test("an outage counts from its first failure: a seat whose resume fails again on the quota is given up at the end of the outage that failure began", async () => {
  const recovery = new Recovery(fresh(), POLICY, untold);
  const { mail, sent } = engineFor();
  const told: string[] = [];
  recovery.failed("p1", SEAT, CODEX_LIMIT, T0);
  await resumeDue(recovery, mail, T0 + 3 * MIN, () => {}, marks([{ state: "open" }]));
  assert.deepEqual(sent, ["p1"]);
  recovery.failed("p1", SEAT, CODEX_LIMIT, T0 + 4 * MIN);
  for (let minute = 5; minute <= POLICY.limitedMaxHours * 60; minute += 1)
    await resumeDue(recovery, mail, T0 + minute * MIN, () => {}, marks([], told));
  assert.equal(told.at(-1), `gave up p1: its quota was not back after ${POLICY.limitedMaxHours} h`);
  assert.equal(recovery.holding("p1"), false);
});

test("a quota's mark that finds its seat's state unknown to the daemon comes again later, not lost", async () => {
  const recovery = new Recovery(fresh(), POLICY, untold);
  const status: Record<string, "idle" | "unknown"> = { p1: "unknown" };
  const { mail } = engineFor(SEAT, status);
  const told: string[] = [];
  recovery.failed("p1", SEAT, CODEX_LIMIT, T0);
  await resumeDue(recovery, mail, T0 + 3 * MIN, () => {}, marks([], told));
  assert.equal(told.length, 0, "a seat the daemon cannot place was read");
  status.p1 = "idle";
  await resumeDue(recovery, mail, T0 + 5 * MIN, () => {}, marks([], told));
  assert.deepEqual(
    told.filter((line) => line.startsWith("read")),
    ["read p1"],
    "a mark that found its seat's state unknown never came again",
  );
});

test("a read in flight loses to a turn that worked meanwhile, and a mark that comes while the seat is in a turn is left to that turn", async () => {
  const recovery = new Recovery(fresh(), POLICY, untold);
  const { mail, sent } = engineFor(SEAT, { p2: "running" });
  recovery.failed("p1", SEAT, CODEX_LIMIT, T0);
  recovery.failed("p2", SEAT, CODEX_LIMIT, T0);
  const told: string[] = [];
  const working: QuotaMarks = {
    ...marks([], told),
    quota: {
      read: async (seat) => {
        told.push(`read ${seat.agentId}`);
        recovery.forget(seat.agentId);
        return { state: "open" };
      },
    },
  };
  await resumeDue(recovery, mail, T0 + 3 * MIN, () => {}, working);
  assert.deepEqual(told, ["read p1"], "a seat in a turn was read");
  assert.deepEqual(sent, [], "a resume went to a seat whose turn worked while its quota was read");
  assert.equal(recovery.holding("p2"), true);

  // a turn of it failed again while its quota was read: the plan of that failure stands
  recovery.failed("p3", SEAT, CODEX_LIMIT, T0);
  const failing: QuotaMarks = {
    ...marks(),
    quota: {
      read: async (seat) => {
        recovery.failed(seat.agentId, SEAT, "rate_limit_error: try again in 2m", T0 + 4 * MIN);
        return { state: "shut", resetsAt: T0 + 50 * MIN };
      },
    },
  };
  await resumeDue(recovery, mail, T0 + 3 * MIN, () => {}, failing);
  assert.equal(recovery.pending("p3")?.at, T0 + 6 * MIN, "a read in flight overwrote the plan of a later failure");
});

test("a seat's outage and the marks read so far survive a restart of the plugin", async () => {
  const file = fresh();
  const recovery = new Recovery(file, POLICY, untold);
  const { mail } = engineFor();
  recovery.failed("p1", SEAT, CODEX_LIMIT, T0);
  await resumeDue(recovery, mail, T0 + 3 * MIN, () => {}, marks([{ state: "shut", resetsAt: T0 + 50 * MIN }]));
  const again = new Recovery(file, POLICY, untold);
  assert.equal(again.pending("p1")?.at, T0 + 13 * MIN);
  await resumeDue(again, mail, T0 + 13 * MIN, () => {}, marks());
  assert.equal(again.pending("p1")?.at, T0 + 33 * MIN, "the step of the list was lost");
  await resumeDue(again, mail, T0 + 33 * MIN, () => {}, marks());
  assert.equal(again.pending("p1")?.at, T0 + 51 * MIN, "the reset a read named was lost");
});

test("a mark that comes due for a seat waiting on a quota is a read where its row has one; where nothing reads its row and the time its failure named has not come, the seat is given up there", async () => {
  const file = fresh();
  const waiting = (agentId: string) => ({
    attempts: 0,
    limitedSince: T0,
    retry: { agentId, at: T0 + 10 * MIN, attempt: 0, of: 3, kind: "limited", message: CODEX_LIMIT, since: T0 },
  });
  writeFileSync(file, JSON.stringify({ p1: waiting("p1"), p2: waiting("p2") }));
  const recovery = new Recovery(file, POLICY, untold);
  const told: string[] = [];
  const mail: Resumes = {
    recipientStatus: async () => "idle",
    seat: (id) => ({ role: "peer", provider: id === "p1" ? SEAT : "pi-peer" }),
    post: async () => {},
  };
  await resumeDue(recovery, mail, T0 + 10 * MIN, () => {}, marks([], told));
  assert.deepEqual(told, ["read p1", `noted p1 ${T0 + 20 * MIN}`, "gave up p2: its quota was not back after 0.2 h"]);
});

test("a seat gone when its resume comes is forgotten: nothing is held or kept for it", async () => {
  const file = fresh();
  const recovery = new Recovery(file, POLICY, untold);
  recovery.failed("p1", SEAT, CODEX_LIMIT, T0);
  const mail: Resumes = {
    recipientStatus: async () => "gone",
    seat: () => ({ role: "peer", provider: SEAT }),
    post: async () => {},
  };
  await resumeDue(recovery, mail, T0 + 600_000, () => {}, marks());
  assert.equal(recovery.holding("p1"), false);
  assert.equal(new Recovery(file, POLICY, untold).holding("p1"), false, "the file kept the gone seat");
});

test("mail for a seat is held from its failure until a turn of it works: through the planned resume and the resume sent", () => {
  const recovery = new Recovery(fresh(), POLICY, untold);
  assert.equal(recovery.holding("p1"), false, "a seat at work holds nothing");
  recovery.failed("p1", SEAT, CODEX_LIMIT, T0);
  assert.equal(recovery.holding("p1"), true);
  assert.equal(recovery.due(T0 + 600_000).length, 1);
  assert.equal(recovery.holding("p1"), true, "the resume went out alone; no turn has worked yet");
  recovery.failed("p1", SEAT, CODEX_LIMIT, T0 + 600_000);
  assert.equal(recovery.holding("p1"), true);
  recovery.forget("p1");
  assert.equal(recovery.holding("p1"), false);
});

test("a turn the app cut from under its seat is resumed like a passing fault and given up after the tries; one a new turn superseded is no loss", () => {
  const recovery = new Recovery(fresh(), POLICY, untold);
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
  const recovery = new Recovery(fresh(), POLICY, untold);
  const codex =
    '{"type":"error","status":400,"error":{"type":"invalid_request_error","code":"model_not_found","message":"The \'gpt-6.1-sol\' model is not supported when using Codex with a ChatGPT account."}}';
  assert.deepEqual(recovery.failed("p1", SEAT, codex, T0), { gaveUpAfter: 0, kind: "fatal" });
  assert.deepEqual(
    recovery.failed("p2", SEAT, "The model `gpt-6-astra` does not exist or you do not have access to it.", T0),
    {
      gaveUpAfter: 0,
      kind: "fatal",
    },
  );
});

test("a retry that has come due starts the seat again once, and only a seat still at rest; the list survives a restart", async () => {
  const file = fresh();
  new Recovery(file, POLICY, untold).failed("p1", SEAT, "529 Overloaded", T0);
  new Recovery(file, POLICY, untold).failed("p2", SEAT, "529 Overloaded", T0);
  const recovery = new Recovery(file, POLICY, untold);
  recovery.failed("p3", SEAT, "529 Overloaded", T0);
  const sent: { to: string; body: string }[] = [];
  const state: Record<string, "idle" | "running" | "unknown"> = { p1: "idle", p2: "running", p3: "unknown" };
  const mail: Resumes = {
    recipientStatus: async (id) => state[id],
    seat: () => ({ role: "peer", provider: SEAT }),
    post: async (posted) => void sent.push({ to: posted.to, body: posted.body }),
  };
  await resumeDue(recovery, mail, T0 + 10_000, () => {}, marks());
  assert.equal(sent.length, 0);
  await resumeDue(recovery, mail, T0 + 30_000, () => {}, marks());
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
  await resumeDue(recovery, mail, T0 + 30_000, () => {}, marks());
  assert.equal(sent.length, 1);
});

test("a retry whose post fails is tried again later; the ones after it are not lost", async () => {
  const file = join(ROOM_HOME, "recovery-batch.json");
  const recovery = new Recovery(file, POLICY, untold);
  for (const seat of ["p1", "p2"]) recovery.failed(seat, SEAT, "socket hang up", 0);
  const sent: string[] = [];
  const mail: Resumes = {
    recipientStatus: async () => "idle",
    seat: () => ({ role: "peer", provider: SEAT }),
    post: async (input) => {
      if (input.to === "p1") throw new Error("store busy");
      sent.push(input.to);
    },
  };
  await resumeDue(recovery, mail, 60_000, () => {}, marks());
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
  const recovery = new Recovery(fresh(), POLICY, untold);
  recovery.failed("p1", SEAT, "socket hang up", T0);
  const lines: string[] = [];
  const waits: number[] = [];
  let now = T0 + 30_000;
  for (let miss = 0; miss < misses; miss += 1) {
    await resumeDue(recovery, mail, now, (line) => lines.push(line), marks());
    const at = recovery.pending("p1")!.at;
    waits.push((at - now) / 1000);
    now = at;
  }
  return { waits, lines };
}

test("a retry that cannot be carried out waits twice as long each time, up to a ceiling, and is logged each time", async () => {
  const busy: Resumes = {
    recipientStatus: async () => "idle",
    seat: () => ({ role: "peer", provider: SEAT }),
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
  const { waits } = await waitsAfter(
    { recipientStatus: async () => "unknown", seat: () => ({ role: "peer", provider: SEAT }), post: async () => {} },
    3,
  );
  assert.deepEqual(waits, [60, 120, 240]);
});

test("the rounds of a task nobody finished age out with the other records; a task touched since, or one an open seat works under, stays", () => {
  const file = join(ROOM_HOME, "rounds-expire.json");
  mock.timers.enable({ apis: ["Date"], now: T0 });
  try {
    const rounds = new Rounds(file);
    rounds.handedIn("old-task");
    rounds.answered("open-task", "REJECT");
    mock.timers.tick(4 * 86_400_000);
    rounds.handedIn("recent-task");
    mock.timers.tick(86_400_000);
    const active = new Set(["open-task"]);
    assert.equal(rounds.expire(new Date(Date.now() - 3 * 86_400_000), active), 1);
    assert.equal(rounds.rejected("old-task"), 0);
    assert.equal(rounds.rejected("open-task"), 1, "the rounds of a task an open seat works under went");
    assert.equal(new Rounds(file).expire(new Date(Date.now() - 3 * 86_400_000), active), 0, "the file was rewritten");
    rounds.answered("recent-task", "REJECT");
    mock.timers.tick(2 * 86_400_000);
    assert.equal(rounds.expire(new Date(Date.now() - 3 * 86_400_000), active), 0);
    assert.equal(rounds.rejected("recent-task"), 1);
    assert.equal(
      rounds.expire(new Date(Date.now() - 3 * 86_400_000), new Set()),
      1,
      "once no open seat works under it",
    );
  } finally {
    mock.timers.reset();
  }
});

test("a seat whose quota fails it again once its outage has run limitedMaxHours is given up at once, as its turn's failure, not planned a mark", () => {
  const recovery = new Recovery(fresh(), POLICY, untold);
  recovery.failed("p1", SEAT, CODEX_LIMIT, T0);
  assert.deepEqual(recovery.failed("p1", SEAT, CODEX_LIMIT, T0 + 6 * 60 * MIN + MIN), {
    gaveUpAfter: 0,
    kind: "limited",
  });
  assert.equal(recovery.holding("p1"), false);
});

test("a seat that waits on a service retry, not on a quota, is not woken by a like seat's turn", () => {
  const recovery = new Recovery(fresh(), POLICY, untold);
  recovery.failed("p1", SEAT, "529 Overloaded", T0);
  assert.equal(recovery.wake("p1", T0 + 1_000), false);
  assert.deepEqual(
    recovery.due(T0 + 1_000).map((retry) => retry.agentId),
    [],
    "a like seat's turn brought a service retry forward",
  );
});

test("where the next thing due for a seat on a quota falls at its outage's end, its line says the room waits for its quota until then, whatever the plan would else have said", async () => {
  const recovery = new Recovery(fresh(), POLICY, untold);
  const { mail, sent } = engineFor();
  recovery.failed("p1", SEAT, "You've hit your usage limit · resets in 340m", T0);
  for (let minute = 1; minute <= 341; minute += 1)
    await resumeDue(recovery, mail, T0 + minute * MIN, () => {}, marks());
  assert.deepEqual(sent, ["p1"], "the time the first failure named came with no resume");
  const again = recovery.failed("p1", SEAT, "You've hit your usage limit · resets in 5m", T0 + 341 * MIN);
  assert.ok("retry" in again && again.retry.at === T0 + 6 * 60 * MIN, "the next thing due is not the outage's end");
  assert.ok(
    retryNote(again.retry, SEAT_CLOCKS).startsWith(
      `out of quota; the room waits for its quota until ${new Date(T0 + 6 * 60 * MIN).toISOString().slice(0, 16).replace("T", " ")} UTC; `,
    ),
  );
});

test("under a host zone that is not UTC, the word to the seat above, the seat list's note and a give-up's reason write their times as a mail header writes its own, and the person's note keeps the host's clock", () => {
  const zone = process.env.TZ;
  process.env.TZ = "Pacific/Chatham";
  try {
    const header = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
    const wall = (at: number) =>
      new Intl.DateTimeFormat("en-GB", {
        timeZone: "Pacific/Chatham",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).format(at);
    const recovery = new Recovery(fresh(), POLICY, untold);
    const failed = recovery.failed("p1", SEAT, "You've hit your usage limit · resets in 90m", T0);
    assert.ok("retry" in failed);
    const { retry } = failed;
    assert.equal(
      retryNote(retry, SEAT_CLOCKS),
      `out of quota; the room looks at its quota again at ${header(retry.at)}; its failure named ${header(T0 + 90 * MIN)}`,
    );
    assert.match(
      retryNote(retry, PERSON_CLOCKS),
      new RegExp(
        `^out of quota; the room looks at its quota again at ${wall(retry.at)}; its failure named (?:\\w{3} \\d\\d )?${wall(T0 + 90 * MIN)}$`,
      ),
    );
    assert.ok(
      quotaWord(retry, "Ada, peer p1", "claude-peer/model-a").body.includes(
        `named ${header(T0 + 90 * MIN)} for the quota's return`,
      ),
    );
    assert.ok(
      quotaWord(retry, "Ada, peer p1", "claude-peer/model-a").body.includes(
        `waits for it until ${header(T0 + 6 * 60 * MIN)} at the longest`,
      ),
    );
    const [due] = recovery.due(T0 + 6 * 60 * MIN);
    assert.deepEqual(recovery.read(due, { state: "shut", resetsAt: T0 + 10 * 60 * MIN }, T0 + 6 * 60 * MIN), {
      why: `its quota comes back only at ${header(T0 + 10 * 60 * MIN)}, past the 6 h the room waits`,
    });
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});

test("restart between quota expiry and its FAILED notice settles the original task once, and a stale open reading cannot clear a later failure", async () => {
  const file = fresh();
  const { mail, sent } = engineFor();
  const end = T0 + 6 * 60 * MIN;
  let recovery = new Recovery(file, POLICY, untold);
  recovery.failed("p1", SEAT, CODEX_LIMIT, T0);
  const [due] = recovery.due(end);
  recovery.giveUp(due, end);
  recovery = new Recovery(file, POLICY, untold);
  const told: string[] = [];
  await resumeDue(recovery, mail, end, () => {}, marks([], told));
  recovery = new Recovery(file, POLICY, untold);
  await resumeDue(recovery, mail, end, () => {}, marks([], told));
  assert.equal(told.filter((one) => one.startsWith("gave up")).length, 1);
  let answer!: (r: QuotaReading) => void;
  let started!: () => void;
  const reading = new Promise<QuotaReading>((resolve) => (answer = resolve));
  const called = new Promise<void>((resolve) => (started = resolve));
  const check = resumeDue(recovery, mail, end + 60 * MIN, () => {}, {
    ...marks(),
    quota: {
      read: () => {
        started();
        return reading;
      },
    },
  });
  await called;
  recovery.failed("p1", SEAT, CODEX_LIMIT, end + 61 * MIN);
  answer({ state: "open" });
  await check;
  assert.equal(recovery.holding("p1"), true);
  assert.deepEqual(sent, []);
});
