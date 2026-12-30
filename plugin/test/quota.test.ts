import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { join } from "node:path";
import { Recovery, resumeDue, type QuotaReading, type QuotaSeat, type Resumes } from "../server/orchestration/recovery";
import type { PaseoApi } from "../server/paseo/api";
import { PaseoQuota } from "../server/paseo/quota";
import { ROOM_HOME } from "../server/paths";
import { findProgram, launchOf } from "../server/programs";
import TABLE from "../shared/harnesses.json";
import { limitLine as recorded } from "./support/limit-event";

const T0 = Date.parse("2026-11-23T08:00:00Z");
const iso = (at: number) => new Date(at).toISOString();
type Report = Awaited<ReturnType<PaseoApi["usage"]["list"]>>["reports"][number];
type Windows = Extract<Report["report"], { status: "available" }>["windows"];
type Runner = ConstructorParameters<typeof PaseoQuota>[1];
type Run = Parameters<Runner>[0];

/** What a test's fakes of the app were asked that the reader must never ask: a usage call that names another agent than the seat's, or both an agent and reports by their ids, which the app refuses, or neither, which the app answers with the reports of the host's sign-ins. */
const misuse: string[] = [];
afterEach(() => {
  const seen = misuse.splice(0);
  assert.deepEqual(
    seen,
    [],
    "the reader asked the app's usage reports otherwise than by the seat's agent or by report ids",
  );
});

const AGENT = "a1";
const LABEL = "someone@example.invalid";
const REPORT_ID = "codex:made-up-account-0001";
const REPORT_ERROR = "made-up report error 0001";

/** One of the app's usage reports, of `sourceId`, fetched at `fetchedAt`, available with `windows` unless `rest` says otherwise; its account and id made up. */
const report = (sourceId: string, windows: Windows, fetchedAt = T0 + 60_000, rest: Partial<Report> = {}): Report => ({
  id: REPORT_ID,
  account: { label: LABEL },
  fetchedAt: iso(fetchedAt),
  sourceId,
  sourceLabel: sourceId,
  report: { status: "available", windows },
  ...rest,
});

/** A report of `sourceId` whose sign-in could not be read: `problem` its kind, fetched at `fetchedAt`. */
const unread = (sourceId: string, problem: "rejected" | "expired", fetchedAt = T0 + 60_000): Report =>
  report(sourceId, [], fetchedAt, {
    report: {
      status: "unavailable",
      problem:
        problem === "rejected" ? { kind: "rejected", status: 401 } : { kind: "expired", expiresAt: iso(T0 - 60_000) },
    },
  });

const ROOM: Windows = [{ id: "primary", label: "5h", usedPct: 10 }];
const CONFIGURED = { claude: { command: ["/opt/made-up/claude"] } };

/** The app as the reader asks it of the seats `agents`: each call of its usage reports answered by `usage` (a throw for an Error), told whether it was forced past the cache and, for a call by report ids, the ids; its configuration's providers, by default the Claude row's program given as a path, so that only the case about it rests on how a program is found by its name; the calls made, `usage` or `forced`, each after `ids ` where it asked by report ids. */
function app(
  usage: (forced: boolean, ids?: string[]) => Report[] | Error | Promise<Report[] | Error>,
  providers: Record<string, object> = CONFIGURED,
  agents: readonly string[] = [AGENT],
) {
  const calls: string[] = [];
  const paseo = {
    usage: {
      list: async (ask?: { agentId?: string; reportIds?: string[]; forceRefresh?: boolean }) => {
        const byIds = ask?.reportIds !== undefined;
        if (byIds === (ask?.agentId !== undefined)) misuse.push(`a call by ${JSON.stringify(ask ?? null)}`);
        else if (!byIds && !agents.includes(ask?.agentId ?? "")) misuse.push(`a call for ${String(ask?.agentId)}`);
        const forced = ask?.forceRefresh === true;
        calls.push(`${byIds ? "ids " : ""}${forced ? "forced" : "usage"}`);
        const answer = await usage(forced, ask?.reportIds);
        if (answer instanceof Error) throw answer;
        return { reports: answer };
      },
    },
    config: { get: async () => ({ config: { providers } }) },
  } as unknown as PaseoApi;
  return { paseo, calls };
}

/** The app answering a seat's usage reports with `first`, and with `forced` where it is asked past its cache. */
const answering = (first: Report[], forced: Report[] = first) => app((force) => (force ? forced : first));

/** A probe runner that hands over every line of `lines`, as a program prints them, keeping each run it was asked for; `gate`, where given, holds each run until it settles. */
function runner(lines: string[], gate?: Promise<void>) {
  const runs: { run: Run; signal: AbortSignal }[] = [];
  const run: Runner = async (probe, line, signal) => {
    runs.push({ run: probe, signal });
    await gate;
    for (const text of lines) line(text);
  };
  return { run, runs };
}

const seatOn = (provider: string, rowSince = T0, failedAt = T0, agentId = AGENT): QuotaSeat => ({
  agentId,
  provider,
  failedAt,
  rowSince,
});

/** A reading as a test compares it: its state and the reset it names, the words of who named it left to the room's line. */
const seen = (reading: QuotaReading) =>
  reading.state === "shut"
    ? { state: "shut", ...(reading.resetsAt !== undefined ? { resetsAt: reading.resetsAt } : {}) }
    : reading;

/** What a Codex seat's read makes of the app's usage reports `answer`, its failure at T0. */
const byReport = async (answer: Report[], provider = "codex-peer") =>
  seen(await new PaseoQuota(answering(answer).paseo, runner([]).run, () => {}).read(seatOn(provider)));

/** What a Claude seat's read makes of the lines its probe prints, the usage report telling nothing. */
const byProbe = async (lines: string[]) =>
  seen(
    await new PaseoQuota(app(() => new Error("off")).paseo, runner(lines).run, () => {}).read(seatOn("claude-peer")),
  );

test("the usage report reads a full window as not back, with the latest reset among the full ones, and room in every window as back", async () => {
  const full = [
    report("claude", [
      { id: "session", label: "Session", usedPct: 100, resetsAt: iso(T0 + 3_600_000) },
      { id: "weekly", label: "Weekly", usedPct: 100, resetsAt: iso(T0 + 7_200_000) },
      { id: "weekly-model", label: "Weekly · model", usedPct: 20, resetsAt: iso(T0 + 9_000_000) },
    ]),
    report("codex", [{ id: "primary", label: "5h", usedPct: 10 }]),
  ];
  assert.deepEqual(await byReport(full, "claude-peer"), { state: "shut", resetsAt: T0 + 7_200_000 });
  assert.deepEqual(await byReport(full), { state: "open" });
  const spent = [report("codex", [{ id: "primary", label: "5h", remainingPct: 0 }])];
  assert.equal((await byReport(spent)).state, "shut");
  const short = [report("codex", [{ id: "primary", label: "5h", usedPct: 99 }])];
  assert.equal((await byReport(short)).state, "open", "a window one point short of full");
});

test("a seat's usage reading comes from the one report of its row's source that is available, with a window that gives a number; anything else tells nothing", async () => {
  const unknown = { state: "unknown" };
  assert.deepEqual(await byReport([report("claude", ROOM)]), unknown, "no report of the source");
  assert.deepEqual(await byReport([report("codex", [])]), unknown, "no window");
  assert.deepEqual(
    await byReport([report("codex", [{ id: "primary", label: "5h", usedPct: null, remainingPct: null }])]),
    unknown,
    "no window with a number",
  );
  assert.deepEqual(
    await byReport([report("codex", [], undefined, { report: { status: "error", error: REPORT_ERROR } })]),
    unknown,
    "an error",
  );
  assert.deepEqual(await byReport([unread("codex", "expired")]), unknown, "an expired sign-in");
  assert.deepEqual(await byReport([unread("codex", "rejected")]), unknown, "a refused sign-in");
  assert.deepEqual(
    await byReport([
      report("codex", [], undefined, {
        report: { status: "unavailable", problem: { kind: "no_quota", detail: "none" } },
      }),
    ]),
    unknown,
    "no quota to read",
  );
  assert.deepEqual(
    await byReport([
      report("codex", [], undefined, {
        report: { status: "error", error: REPORT_ERROR },
        lastSuccessful: { fetchedAt: iso(T0 + 30_000), report: { status: "available", windows: ROOM } },
      }),
    ]),
    unknown,
    "the last report that worked, under one that did not",
  );
  assert.deepEqual(
    await byReport([report("codex", [], undefined, { report: { status: "not_fetched" } })]),
    unknown,
    "a source nobody has refreshed",
  );
});

test("a report fetched before the failure is asked once more past the app's cache and believed when newer; one still older tells nothing, with no third call; one fetched after it is asked once", async () => {
  const read = async (first: Report[], forced: Report[]) => {
    const { paseo, calls } = answering(first, forced);
    return { reading: seen(await new PaseoQuota(paseo, runner([]).run, () => {}).read(seatOn("codex-peer"))), calls };
  };
  assert.deepEqual(await read([report("codex", [], T0 - 1)], [report("codex", ROOM, T0 + 1)]), {
    reading: { state: "open" },
    calls: ["usage", "forced"],
  });
  assert.deepEqual(await read([report("codex", [], T0)], [report("codex", ROOM, T0 + 1)]), {
    reading: { state: "open" },
    calls: ["usage", "forced"],
  });
  assert.deepEqual(await read([report("codex", ROOM, T0 - 1)], [report("codex", ROOM, T0)]), {
    reading: { state: "unknown" },
    calls: ["usage", "forced"],
  });
  assert.deepEqual(await read([report("codex", ROOM, T0 + 1)], []), {
    reading: { state: "open" },
    calls: ["usage"],
  });
});

test("two seats of one sign-in a minute apart: the second believes, unforced, the report the first one's forced read left, being newer than its own failure", async () => {
  // two Claude seats on the user's one home: one sign-in route, so the app answers the second from the entry the first one's forced fetch wrote
  const full: Windows = [{ id: "session", label: "Session", usedPct: 100 }];
  const answers = [
    [report("claude", ROOM, T0 - 120_000)],
    [report("claude", full, T0 + 180_000)],
    [report("claude", full, T0 + 180_000)],
  ];
  const { paseo, calls } = app(() => answers.shift() ?? new Error("asked once too often"), {}, [AGENT, "a2"]);
  const reader = new PaseoQuota(paseo, runner([]).run, () => {});
  assert.equal((await reader.read(seatOn("claude-peer", T0, T0))).state, "shut");
  assert.equal((await reader.read(seatOn("claude-lead", T0, T0 + 60_000, "a2"))).state, "shut");
  assert.deepEqual(calls, ["usage", "forced", "usage"]);
});

const FULL: Windows = [{ id: "primary", label: "5h", usedPct: 100 }];

/** A report as the app answers a refresh the vendor refused within its grace (the fork's usage-sources, the deferred entry of a fetch): the earlier report under the attempt's fetch time `fetchedAt`, `successfulAt` the time of its last success, marked `refreshDeferred`. */
const deferred = (sourceId: string, windows: Windows, fetchedAt: number, successfulAt: number): Report =>
  Object.assign(report(sourceId, windows, fetchedAt, { successfulAt: iso(successfulAt) }), {
    refreshDeferred: { reason: "made-up vendor refusal 0001", retryAt: iso(fetchedAt + 600_000) },
  });

/** What a Codex seat's read, its failure at T0, makes of the app's reports `first`, and `forced` where it is asked past its cache; the calls made. */
const readTwice = async (first: Report[], forced: Report[]) => {
  const { paseo, calls } = answering(first, forced);
  return { reading: seen(await new PaseoQuota(paseo, runner([]).run, () => {}).read(seatOn("codex-peer"))), calls };
};

test("a deferred report fetched after the failure is not read as an open quota, even where its last success came after the failure: it is asked once more past the app's cache, and tells nothing while still deferred", async () => {
  assert.deepEqual(
    await readTwice(
      [deferred("codex", ROOM, T0 + 60_000, T0 + 30_000)],
      [deferred("codex", ROOM, T0 + 90_000, T0 + 30_000)],
    ),
    { reading: { state: "unknown" }, calls: ["usage", "forced"] },
  );
  assert.deepEqual(
    await readTwice(
      [deferred("codex", ROOM, T0 + 60_000, T0 + 30_000)],
      [report("codex", FULL, T0 + 90_000, { successfulAt: iso(T0 + 91_000) })],
    ),
    { reading: { state: "shut" }, calls: ["usage", "forced"] },
  );
});

test("a report whose last success came before the failure tells nothing past it, whatever its fetch time, and is asked once more past the app's cache", async () => {
  const before = report("codex", ROOM, T0 + 60_000, { successfulAt: iso(T0 - 60_000) });
  assert.deepEqual(await readTwice([before], [before]), { reading: { state: "unknown" }, calls: ["usage", "forced"] });
  assert.deepEqual(
    await readTwice([deferred("codex", ROOM, T0 + 60_000, T0 - 60_000)], [report("codex", ROOM, T0 + 90_000)]),
    {
      reading: { state: "open" },
      calls: ["usage", "forced"],
    },
  );
});

test("a report with no last success and no deferred mark is seen at its fetch time, and one whose fetch began before the failure is not newer for a success after it", async () => {
  assert.deepEqual(await readTwice([report("codex", ROOM, T0 + 1)], []), {
    reading: { state: "open" },
    calls: ["usage"],
  });
  const spanning = report("codex", ROOM, T0 - 1, { successfulAt: iso(T0 + 1) });
  assert.deepEqual(await readTwice([spanning], [spanning]), {
    reading: { state: "unknown" },
    calls: ["usage", "forced"],
  });
  assert.deepEqual(await readTwice([report("codex", ROOM, T0 + 1, { successfulAt: iso(T0 + 2) })], []), {
    reading: { state: "open" },
    calls: ["usage"],
  });
});

/** The app as a seat's reads find it once it closes agents (the fork's usage-sources, listReports): each read by agent answered in turn by `byAgent` (an Error where it refuses an agent it no longer holds open), a read by report ids by `byIds`, given the ids asked; the ids each read by ids named. */
function closing(byAgent: (Report[] | Error)[], byIds: (forced: boolean) => Report[]) {
  const asked: string[][] = [];
  const { paseo, calls } = app((forced, ids) => {
    if (ids === undefined) return byAgent.shift() ?? new Error("asked by agent once too often");
    asked.push(ids);
    return byIds(forced);
  });
  return { paseo, calls, asked };
}

const REFUSED = new Error("Unknown agent: a1");

test("a seat whose read by agent the app refuses, or answers with no report of its source, is read by the id of the one report its last read by agent answered, by the same rule, and no probe starts", async () => {
  const { paseo, calls, asked } = closing(
    [[report("claude", FULL)], REFUSED, [report("codex", ROOM)], REFUSED],
    (forced) => (forced ? [report("claude", FULL, T0 + 300_000)] : [report("claude", ROOM, T0 + 120_000)]),
  );
  const probe = runner([]);
  const reader = new PaseoQuota(paseo, probe.run, () => {});
  const seat = seatOn("claude-peer");
  assert.equal((await reader.read(seat)).state, "shut");
  assert.equal((await reader.read(seat)).state, "open", "refused by agent");
  assert.equal((await reader.read(seat)).state, "open", "no report of its source by agent");
  assert.deepEqual(probe.runs, []);
  assert.deepEqual(calls, ["usage", "usage", "ids usage", "usage", "ids usage"]);
  assert.deepEqual(asked, [[REPORT_ID], [REPORT_ID]]);
  // an answer by id that tells nothing past the failure is asked once more by id, past the app's cache
  const late = seatOn("claude-peer", T0, T0 + 200_000);
  assert.equal((await reader.read(late)).state, "shut");
  assert.deepEqual(calls.slice(5), ["usage", "ids usage", "ids forced"]);
  assert.deepEqual(probe.runs, []);
});

test("a refused read by agent with no id kept, or with no answer by its id, takes today's path: the probe on a row that has one, nothing on a row that has none", async () => {
  const none = closing([REFUSED], () => [report("claude", ROOM)]);
  const probeNone = runner([]);
  assert.equal(
    (await new PaseoQuota(none.paseo, probeNone.run, () => {}).read(seatOn("claude-peer"))).state,
    "unknown",
  );
  assert.deepEqual(none.calls, ["usage"], "no id kept, yet asked by ids");
  assert.equal(probeNone.runs.length, 1);

  const silent = closing([[report("claude", FULL)], REFUSED], () => []);
  const probeSilent = runner([]);
  const reader = new PaseoQuota(silent.paseo, probeSilent.run, () => {});
  assert.equal((await reader.read(seatOn("claude-peer"))).state, "shut");
  assert.equal((await reader.read(seatOn("claude-peer"))).state, "unknown");
  assert.deepEqual(silent.calls, ["usage", "usage", "ids usage"]);
  assert.equal(probeSilent.runs.length, 1, "no answer by id, and the probe did not start");

  const codex = closing([[report("codex", FULL)], REFUSED], () => []);
  const probeCodex = runner([]);
  const codexReader = new PaseoQuota(codex.paseo, probeCodex.run, () => {});
  assert.equal((await codexReader.read(seatOn("codex-peer"))).state, "shut");
  assert.equal((await codexReader.read(seatOn("codex-peer"))).state, "unknown");
  assert.deepEqual(codex.calls, ["usage", "usage", "ids usage"]);
  assert.deepEqual(probeCodex.runs, []);
});

test("a seat the room forgets takes its kept report id with it: a later refused read by agent asks no report by id", async () => {
  const { paseo, calls } = closing([[report("codex", FULL)], REFUSED], () => [report("codex", ROOM)]);
  const reader = new PaseoQuota(paseo, runner([]).run, () => {});
  assert.equal((await reader.read(seatOn("codex-peer"))).state, "shut");
  reader.forget(AGENT);
  assert.equal((await reader.read(seatOn("codex-peer"))).state, "unknown");
  assert.deepEqual(calls, ["usage", "usage"]);
});

const HOUR = 3_600_000;
const limitLine = (info: Record<string, unknown> = {}, windows: Parameters<typeof recorded>[2] = {}) =>
  recorded(T0, info, windows);

test("the probe's printed lines read back on an allowed limit event with no window full, and not back on a rejected one or a full window, its reset the latest among those", async () => {
  assert.deepEqual(await byProbe(["not json", limitLine()]), { state: "open" });
  assert.deepEqual(await byProbe([limitLine({}, { seven_day: { utilization: 1, status: "rejected" } })]), {
    state: "shut",
    resetsAt: T0 + 7 * HOUR,
  });
  assert.deepEqual(await byProbe([limitLine({ status: "rejected", resetsAt: (T0 + 600_000) / 1000 })]), {
    state: "shut",
    resetsAt: T0 + 600_000,
  });
  const used = (utilization: number) => byProbe([limitLine({}, { five_hour: { utilization } })]);
  assert.deepEqual(await used(1), { state: "shut", resetsAt: T0 + 2 * HOUR });
  assert.deepEqual(await used(0.99), { state: "open" }, "a window just short of full");
  assert.deepEqual(await byProbe([limitLine({}, { five_hour: { status: "rejected", resetsAt: undefined } })]), {
    state: "shut",
  });
});

test("an overage the service says is rejected, on a quota that is open, reads back", async () => {
  assert.deepEqual(await byProbe([limitLine({ overageStatus: "rejected", isUsingOverage: false })]), {
    state: "open",
  });
});

test("a reset an event gives as anything but seconds since the epoch is no reset: the reading stands without a time", async () => {
  for (const resetsAt of [T0 + 600_000, 99_999_999_999, -1, 0, null, "2026-11-23T08:10:00Z"])
    assert.deepEqual(
      await byProbe([limitLine({ status: "rejected", resetsAt }, { seven_day: { utilization: 1, resetsAt } })]),
      { state: "shut" },
      `the reset ${String(resetsAt)} was read as a time`,
    );
});

test("the probe's printed lines tell nothing of an event with no status the reader knows, and read a refused retry with status 429 as not back", async () => {
  const unknown = { state: "unknown" };
  assert.deepEqual(await byProbe([limitLine({ status: undefined })]), unknown, "an event with no status");
  assert.deepEqual(await byProbe([limitLine({ status: "pending" })]), unknown, "a status the reader does not know");
  assert.deepEqual(await byProbe([JSON.stringify({ type: "rate_limit_event" })]), unknown);
  assert.deepEqual(await byProbe([JSON.stringify({ type: "result", subtype: "success" })]), unknown);
  assert.deepEqual(
    await byProbe([JSON.stringify({ type: "system", subtype: "api_retry", error_status: 401 })]),
    unknown,
  );
  assert.deepEqual(await byProbe([JSON.stringify({ type: "system", subtype: "api_retry", error_status: 429 })]), {
    state: "shut",
  });
});

const ALLOWED = limitLine();
const PROBE = TABLE.harnesses.claude.quota.probe;

test("the reader asks the app's usage report first, and runs the probe only where the report tells nothing and the CLI's row asks for one", async () => {
  const { paseo, calls } = answering([report("claude", ROOM)]);
  const { run, runs } = runner([ALLOWED]);
  const reader = new PaseoQuota(paseo, run, () => {});
  assert.deepEqual(await reader.read(seatOn("claude-peer")), { state: "open" });
  assert.deepEqual([calls, runs.length], [["usage"], 0], "the probe ran on a report that told");

  const silent = app(() => new Error("Usage is off on this host."));
  const probing = new PaseoQuota(silent.paseo, runner([ALLOWED]).run, () => {});
  assert.deepEqual(await probing.read(seatOn("claude-peer")), { state: "open" });
  const codex = runner([ALLOWED]);
  assert.deepEqual(await new PaseoQuota(silent.paseo, codex.run, () => {}).read(seatOn("codex-peer")), {
    state: "unknown",
  });
  assert.equal(codex.runs.length, 0, "a probe ran for a row that asks for none");
  const none = app(() => new Error("never asked"));
  assert.deepEqual(await new PaseoQuota(none.paseo, codex.run, () => {}).read(seatOn("pi-peer")), {
    state: "unknown",
  });
  assert.deepEqual(none.calls, [], "the report was asked for a row with no read");
});

test("an empty answer for a seat, or an error of the call, tells nothing and asks usage nothing more: the probe runs where the row has one; only the error is a failure the room logs", async () => {
  const cases: [Report[] | Error, number][] = [
    [[], 0],
    [new Error(`Unknown agent: ${AGENT}`), 1],
  ];
  for (const [answer, logged] of cases) {
    const lines: string[] = [];
    const claude = app(() => answer);
    const { run, runs } = runner([ALLOWED]);
    const reader = new PaseoQuota(claude.paseo, run, (line) => void lines.push(line));
    assert.deepEqual(await reader.read(seatOn("claude-peer")), { state: "open" });
    assert.deepEqual([claude.calls, runs.length, lines.length], [["usage"], 1, logged]);
    const codex = app(() => answer);
    assert.deepEqual(await new PaseoQuota(codex.paseo, runner([]).run, () => {}).read(seatOn("codex-peer")), {
      state: "unknown",
    });
    assert.deepEqual(codex.calls, ["usage"]);
  }
});

test("the probe runs the app's command for the seat's provider over its row's, with the row's arguments and model, the app's environment for it and the probe's own", async () => {
  const { paseo } = app(() => new Error("off"), {
    claude: { command: ["/opt/wrap/claude-wrap", "--flag"], env: { BASE: "1", BOTH: "base" } },
    "claude-peer": { env: { BOTH: "seat" } },
  });
  const { run, runs } = runner([ALLOWED]);
  assert.deepEqual(await new PaseoQuota(paseo, run, () => {}).read(seatOn("claude-peer")), { state: "open" });
  assert.equal(runs.length, 1);
  const [{ run: probe }] = runs;
  assert.equal(probe.file, "/opt/wrap/claude-wrap");
  assert.deepEqual(probe.args, ["--flag", ...PROBE.args.map((arg) => arg.replaceAll("{model}", PROBE.model))]);
  assert.deepEqual([probe.env.BASE, probe.env.BOTH, probe.env.MAX_THINKING_TOKENS], ["1", "seat", "0"]);
  assert.equal(probe.seconds, PROBE.seconds);
});

const CLAUDE_ON_PATH = findProgram("claude");

test(
  "where the app's configuration gives the row no command, the probe runs the row's own program by its name",
  {
    skip:
      process.platform === "win32" &&
      !CLAUDE_ON_PATH &&
      "needs claude on PATH on Windows, where the room runs a program by its name only from there",
  },
  async () => {
    const { paseo } = app(() => new Error("off"), {});
    const { run, runs } = runner([ALLOWED]);
    assert.deepEqual(await new PaseoQuota(paseo, run, () => {}).read(seatOn("claude-peer")), { state: "open" });
    assert.equal(runs.length, 1);
    assert.equal(
      runs[0].run.file,
      CLAUDE_ON_PATH && process.platform === "win32" ? launchOf(CLAUDE_ON_PATH, []).file : "claude",
    );
  },
);

test("a refused sign-in, in a report fetched after the failure, is not asked again while a seat of the row has waited since, its reads going to the probe; a later outage asks it again", async () => {
  const { paseo, calls } = app(() => [unread("claude", "rejected", Date.now() + 60_000)]);
  const { run, runs } = runner([ALLOWED]);
  const reader = new PaseoQuota(paseo, run, () => {});
  assert.deepEqual(await reader.read(seatOn("claude-peer", T0)), { state: "open" });
  await reader.read(seatOn("claude-peer", T0, Date.now() + 1));
  assert.deepEqual(calls, ["usage"], "the refused report was asked again in the same outage");
  assert.equal(runs.length, 2, "a read of the refused row did not go to the probe");
  await reader.read(seatOn("claude-peer", Date.now() + 1, Date.now() + 1));
  assert.deepEqual(calls, ["usage", "usage"]);
});

test("a refusal that only the read past the app's cache brings, fetched after the failure, marks the row as one the first read brings does", async () => {
  const { paseo, calls } = answering([report("claude", ROOM, T0 - 1)], [unread("claude", "rejected", T0 + 1)]);
  const { run, runs } = runner([ALLOWED]);
  const reader = new PaseoQuota(paseo, run, () => {});
  assert.deepEqual(await reader.read(seatOn("claude-peer")), { state: "open" });
  await reader.read(seatOn("claude-peer", T0, Date.now() + 1));
  assert.deepEqual(calls, ["usage", "forced"], "the refusal the forced read brought did not mark the row");
  assert.equal(runs.length, 2, "a read of the refused row did not go to the probe");
});

test("a refusal fetched before the failure, and an expired sign-in, mark nothing: the next read asks the usage report again", async () => {
  const before = answering([unread("claude", "rejected", T0 - 1)], [unread("claude", "rejected", T0 - 1)]);
  const probing = new PaseoQuota(before.paseo, runner(["{}"]).run, () => {});
  await probing.read(seatOn("claude-peer"));
  await probing.read(seatOn("claude-peer"));
  assert.deepEqual(
    before.calls,
    ["usage", "forced", "usage", "forced"],
    "a refusal from before the failure marked the row",
  );
  const expired = answering([unread("codex", "expired")]);
  const codex = new PaseoQuota(expired.paseo, runner([]).run, () => {});
  assert.deepEqual(await codex.read(seatOn("codex-peer")), { state: "unknown" });
  await codex.read(seatOn("codex-peer"));
  assert.deepEqual(expired.calls, ["usage", "usage"], "an expired sign-in marked the row");
});

test("reads of one row that come while its probe runs share it, and closing the reader stops a probe, and asks the app nothing and starts no probe after", async () => {
  const { paseo, calls } = app(() => new Error("off"));
  let release = () => {};
  const { run, runs } = runner([ALLOWED], new Promise<void>((resolve) => (release = resolve)));
  const reader = new PaseoQuota(paseo, run, () => {});
  const both = Promise.all([reader.read(seatOn("claude-peer")), reader.read(seatOn("claude-lead"))]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(runs.length, 1, "a second probe ran for the same row");
  reader.close();
  assert.equal(runs[0].signal.aborted, true, "closing left the probe running");
  release();
  await both;
  const asked = calls.length;
  assert.deepEqual(await reader.read(seatOn("claude-peer")), { state: "unknown" });
  assert.equal(calls.length, asked, "a closed reader asked the app's usage report");
  assert.equal(runs.length, 1, "a probe started after the reader closed");
});

test("a line the probe prints after its decisive one never changes the reading, whatever the runner still hands over", async () => {
  const rejected = limitLine({ status: "rejected", resetsAt: (T0 + 600_000) / 1000 });
  assert.deepEqual(await byProbe([rejected, "{}", JSON.stringify({ type: "result" })]), {
    state: "shut",
    resetsAt: T0 + 600_000,
  });
  assert.deepEqual(await byProbe([ALLOWED, rejected]), { state: "open" });
});

test("a reader closed while it waits on the app's usage report or configuration asks the app nothing more, past its cache or otherwise, and starts no probe", async () => {
  for (const waits of ["usage", "config"] as const) {
    let configs = 0;
    const calls: string[] = [];
    let answer = () => {};
    const gate = new Promise<void>((resolve) => (answer = resolve));
    const paseo = {
      usage: {
        list: async (ask: { agentId?: string; forceRefresh?: boolean }) => {
          calls.push(ask.forceRefresh ? "forced" : "usage");
          if (waits !== "usage") throw new Error("off");
          await gate;
          return { reports: [report("claude", ROOM, T0 - 1)] };
        },
      },
      config: {
        get: async () => {
          configs += 1;
          if (waits === "config") await gate;
          return { config: { providers: {} } };
        },
      },
    } as unknown as PaseoApi;
    const { run, runs } = runner([ALLOWED]);
    const reader = new PaseoQuota(paseo, run, () => {});
    const reading = reader.read(seatOn("claude-peer"));
    await new Promise((resolve) => setImmediate(resolve));
    reader.close();
    answer();
    assert.deepEqual(await reading, { state: "unknown" });
    assert.equal(runs.length, 0, `a probe started after a close that came while the reader waited on its ${waits}`);
    assert.equal(configs, waits === "config" ? 1 : 0, "the app's configuration was asked after the close");
    assert.deepEqual(calls, ["usage"], "the usage report was asked again after the close");
  }
});

test("nothing of the account reaches the room's log: not its label, its report's id or its report's error text, on any path of a read", async () => {
  const lines: string[] = [];
  const refusal = {
    report: { status: "error" as const, error: REPORT_ERROR },
    loginErrors: [{ harness: "Codex", report: { status: "error" as const, error: REPORT_ERROR } }],
  };
  const paths: [Report[] | Error, Report[]][] = [
    [[report("codex", ROOM)], []],
    [[report("codex", [], undefined, refusal)], []],
    [[report("codex", ROOM, T0 - 1)], [report("codex", [], T0 - 1, refusal)]],
    [[report("codex", [], T0 - 1, refusal)], [report("codex", ROOM)]],
    [[unread("codex", "rejected")], []],
    [[unread("codex", "expired")], []],
    [new Error(`Unknown agent: ${AGENT}`), []],
  ];
  for (const [first, forced] of paths) {
    const { paseo } = app((force) => (force ? forced : first));
    await new PaseoQuota(paseo, runner([]).run, (line) => void lines.push(line)).read(seatOn("codex-peer"));
  }
  assert.ok(lines.length > 0, "no line was logged to look in");
  for (const secret of [LABEL, REPORT_ID, REPORT_ERROR])
    assert.deepEqual(
      lines.filter((line) => line.includes(secret)),
      [],
      `the log carries ${secret}`,
    );
});

test("on an app whose client has no call for a seat's usage reports, one line says so, every usage reading tells nothing, and the probe still runs", async () => {
  const lines: string[] = [];
  const paseo = {
    providers: {},
    config: { get: async () => ({ config: { providers: CONFIGURED } }) },
  } as unknown as PaseoApi;
  const { run, runs } = runner([ALLOWED]);
  const reader = new PaseoQuota(paseo, run, (line) => void lines.push(line));
  assert.equal(lines.length, 1, "the reader did not say once that the call is missing");
  assert.deepEqual(await reader.read(seatOn("claude-peer")), { state: "open" });
  assert.equal(runs.length, 1);
  assert.deepEqual(await reader.read(seatOn("codex-peer")), { state: "unknown" });
  assert.equal(lines.length, 1, "a read logged the missing call again");
});

test("one probe turn answers, for its row's keptSeconds, every seat of the row whose failure came before it began, whatever it read; past that time, or for a seat that failed since it began, a new one runs", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 + 600_000 });
  const keep = PROBE.keptSeconds;
  const { run, runs } = runner(["{}"]);
  const reader = new PaseoQuota(app(() => new Error("off")).paseo, run, () => {});
  assert.deepEqual(await reader.read(seatOn("claude-peer")), { state: "unknown" });
  t.mock.timers.tick(keep * 1000 - 1);
  assert.deepEqual(await reader.read(seatOn("claude-lead")), { state: "unknown" });
  assert.equal(runs.length, 1, "a second seat of the row, due later, started its own probe");
  await reader.read(seatOn("claude-peer", T0, Date.now()));
  assert.equal(runs.length, 2, "a seat that failed after the probe began was answered by it");
  t.mock.timers.tick(keep * 1000);
  await reader.read(seatOn("claude-lead"));
  assert.equal(runs.length, 3, "a probe's reading answered past its row's keptSeconds");
});

test("a kept reading does not outlive the reset it names: the mark a minute past that reset probes again, and the seat is resumed there", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 });
  const MIN = 60_000;
  const at: number[] = [];
  const seconds = (when: number) => Math.floor(when / 1000);
  const run: Runner = async (_probe, line) => {
    at.push((Date.now() - T0) / MIN);
    line(
      at.length === 1
        ? limitLine(
            { status: "rejected", resetsAt: seconds(T0 + 5 * MIN), rateLimitType: "five_hour" },
            { five_hour: { status: "rejected", utilization: 1, resetsAt: seconds(T0 + 5 * MIN) } },
          )
        : limitLine(),
    );
  };
  const reader = new PaseoQuota(app(() => new Error("off"), CONFIGURED, ["p1"]).paseo, run, () => {});
  const recovery = new Recovery(
    join(ROOM_HOME, "kept-reset.json"),
    {
      delaysSeconds: [30, 60, 120],
      readMinutes: [3, 10, 20, 30, 60],
      limitedMaxHours: 6,
    },
    () => {},
  );
  recovery.failed("p1", "claude-peer", "You've hit your usage limit", T0);
  const resumed: number[] = [];
  const mail: Resumes = {
    recipientStatus: async () => "idle",
    seat: () => ({ role: "peer", provider: "claude-peer" }),
    post: async () => void resumed.push((Date.now() - T0) / MIN),
  };
  for (let minute = 1; minute <= 30; minute += 1) {
    t.mock.timers.tick(MIN);
    await resumeDue(recovery, mail, Date.now(), () => {}, { quota: reader, gaveUp: async () => {}, noted: () => {} });
  }
  assert.deepEqual([at, resumed], [[3, 6], [6]]);
});

test("reading availability after a task has stopped uses the usage report and starts no CLI turn when it is missing", async () => {
  const probe = runner([]);
  let reports: Report[] = [];
  const reader = new PaseoQuota(app(() => reports).paseo, probe.run, () => {});
  const seat = seatOn("claude-hq");
  assert.deepEqual(await reader.read(seat, true), { state: "unknown" });
  reports = [report("claude", ROOM)];
  assert.deepEqual(await reader.read(seat, true), { state: "open" });
  assert.equal(probe.runs.length, 0);
});
