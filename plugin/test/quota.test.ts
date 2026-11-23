import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { Recovery, resumeDue, type QuotaReading, type QuotaSeat, type Resumes } from "../server/orchestration/recovery";
import type { PaseoApi } from "../server/paseo/api";
import { PaseoQuota } from "../server/paseo/quota";
import { ROOM_HOME } from "../server/paths";
import TABLE from "../shared/harnesses.json";
import { limitLine as recorded } from "./support/limit-event";

const T0 = Date.parse("2026-11-23T08:00:00Z");
const iso = (at: number) => new Date(at).toISOString();
type UsageReply = Awaited<ReturnType<PaseoApi["providers"]["listUsage"]>>;
type Entry = UsageReply["providers"][number];
type Runner = ConstructorParameters<typeof PaseoQuota>[1];
type Run = Parameters<Runner>[0];

/** An entry of the app's usage report for `providerId`, available with `windows` unless `rest` says otherwise. */
const entry = (providerId: string, windows: Entry["windows"], rest: Partial<Entry> = {}): Entry => ({
  providerId,
  displayName: providerId,
  status: "available",
  planLabel: null,
  windows,
  ...rest,
});

/** The app's usage report, fetched at `fetchedAt`. */
const reply = (providers: Entry[], fetchedAt = T0 + 60_000): UsageReply => ({
  requestId: "r1",
  fetchedAt: iso(fetchedAt),
  providers,
});

/** The app as the reader asks it: its usage report by `usage` (a throw for an Error), its configuration's providers; the calls made. */
function app(usage: () => UsageReply | Error | Promise<UsageReply>, providers: Record<string, object> = {}) {
  const calls: string[] = [];
  const paseo = {
    providers: {
      listUsage: async () => {
        calls.push("usage");
        const answer = await usage();
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
    config: { get: async () => ({ config: { providers } }) },
  } as unknown as PaseoApi;
  return { paseo, calls };
}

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

const seatOn = (provider: string, rowSince = T0, failedAt = T0): QuotaSeat => ({
  agentId: "a1",
  provider,
  failedAt,
  rowSince,
});

/** A reading as a test compares it: its state and the reset it names, the words of who named it left to the room's line. */
const seen = (reading: QuotaReading) =>
  reading.state === "shut"
    ? { state: "shut", ...(reading.resetsAt !== undefined ? { resetsAt: reading.resetsAt } : {}) }
    : reading;

/** What a Codex seat's read makes of the app's usage report `answer`, its failure at T0. */
const byReport = async (answer: UsageReply, provider = "codex-peer") =>
  seen(await new PaseoQuota(app(() => answer).paseo, runner([]).run, () => {}).read(seatOn(provider)));

/** What a Claude seat's read makes of the lines its probe prints, the usage report telling nothing. */
const byProbe = async (lines: string[]) =>
  seen(
    await new PaseoQuota(app(() => new Error("off")).paseo, runner(lines).run, () => {}).read(seatOn("claude-peer")),
  );

test("the usage report reads a full window as not back, with the latest reset among the full ones, and room in every window as back", async () => {
  const full = reply([
    entry("claude", [
      { id: "session", label: "Session", usedPct: 100, resetsAt: iso(T0 + 3_600_000) },
      { id: "weekly", label: "Weekly", usedPct: 100, resetsAt: iso(T0 + 7_200_000) },
      { id: "weekly-model", label: "Weekly · model", usedPct: 20, resetsAt: iso(T0 + 9_000_000) },
    ]),
    entry("codex", [{ id: "primary", label: "5h", usedPct: 10 }]),
  ]);
  assert.deepEqual(await byReport(full, "claude-peer"), { state: "shut", resetsAt: T0 + 7_200_000 });
  assert.deepEqual(await byReport(full), { state: "open" });
  const spent = reply([entry("codex", [{ id: "primary", label: "5h", remainingPct: 0 }])]);
  assert.equal((await byReport(spent)).state, "shut");
  const short = reply([entry("codex", [{ id: "primary", label: "5h", usedPct: 99 }])]);
  assert.equal((await byReport(short)).state, "open", "a window one point short of full");
});

test("the usage report is believed only when fetched after the failure, of one available entry of the source, with a window that gives a number", async () => {
  const room = [{ id: "primary", label: "5h", usedPct: 10 }];
  const unknown = { state: "unknown" };
  assert.deepEqual(await byReport(reply([entry("codex", room)], T0 - 1)), unknown, "a report from before the failure");
  assert.deepEqual(await byReport(reply([entry("codex", room)], T0)), unknown, "a report of the failure's own instant");
  assert.deepEqual(await byReport(reply([entry("codex", room), entry("codex", room)])), unknown, "two entries");
  assert.deepEqual(await byReport(reply([entry("claude", room)])), unknown, "no entry of the source");
  assert.deepEqual(await byReport(reply([entry("codex", [])])), unknown, "no window");
  assert.deepEqual(
    await byReport(reply([entry("codex", [{ id: "primary", label: "5h", usedPct: null, remainingPct: null }])])),
    unknown,
    "no window with a number",
  );
  assert.deepEqual(await byReport(reply([entry("codex", [], { status: "error", error: "429" })])), unknown, "an error");
  assert.deepEqual(
    await byReport(reply([entry("codex", [], { status: "unavailable", error: "refused" })])),
    unknown,
    "an unavailable entry",
  );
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
  const { paseo, calls } = app(() =>
    reply([entry("claude", [{ id: "s", label: "S", usedPct: 10 }])], Date.now() + 60_000),
  );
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

test("a report an entry of which said unavailable is not asked again while a seat of the row has waited since; a later outage asks it again", async () => {
  const { paseo, calls } = app(() =>
    reply([entry("claude", [], { status: "unavailable", error: "refused" })], Date.now() + 60_000),
  );
  const reader = new PaseoQuota(paseo, runner([ALLOWED]).run, () => {});
  await reader.read(seatOn("claude-peer", T0));
  await reader.read(seatOn("claude-peer", T0));
  assert.deepEqual(calls, ["usage"], "the dead report was asked again in the same outage");
  await reader.read(seatOn("claude-peer", Date.now() + 1));
  assert.deepEqual(calls, ["usage", "usage"]);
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

test("a reader closed while it waits on the app's usage report or configuration asks the app nothing more and starts no probe", async () => {
  for (const waits of ["usage", "config"] as const) {
    let configs = 0;
    let answer = () => {};
    const gate = new Promise<void>((resolve) => (answer = resolve));
    const paseo = {
      providers: {
        listUsage: async () => {
          if (waits === "usage") await gate;
          throw new Error("off");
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
  }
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
  const reader = new PaseoQuota(app(() => new Error("off")).paseo, run, () => {});
  const recovery = new Recovery(join(ROOM_HOME, "kept-reset.json"), {
    delaysSeconds: [30, 60, 120],
    readMinutes: [3, 10, 20, 30, 60],
    limitedMaxHours: 6,
  });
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
