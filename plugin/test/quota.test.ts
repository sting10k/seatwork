import assert from "node:assert/strict";
import { test } from "node:test";
import type { QuotaSeat } from "../server/orchestration/recovery";
import type { PaseoApi } from "../server/paseo/api";
import { PaseoQuota, rateLimitEvents, usageReading, type ProbeRun, type UsageReply } from "../server/paseo/quota";
import TABLE from "../shared/harnesses.json";

const T0 = Date.parse("2026-11-23T08:00:00Z");
const iso = (at: number) => new Date(at).toISOString();
type Entry = UsageReply["providers"][number];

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

test("the usage report reads a full window as not back, with the latest reset among the full ones, and room in every window as back", () => {
  const full = reply([
    entry("claude", [
      { id: "session", label: "Session", usedPct: 100, resetsAt: iso(T0 + 3_600_000) },
      { id: "weekly", label: "Weekly", usedPct: 100, resetsAt: iso(T0 + 7_200_000) },
      { id: "weekly-model", label: "Weekly · model", usedPct: 20, resetsAt: iso(T0 + 9_000_000) },
    ]),
    entry("codex", [{ id: "primary", label: "5h", usedPct: 10 }]),
  ]);
  assert.deepEqual(usageReading(full, "claude", T0), {
    reading: { state: "shut", resetsAt: T0 + 7_200_000, by: "the service's usage report" },
    dead: false,
  });
  assert.deepEqual(usageReading(full, "codex", T0), { reading: { state: "open" }, dead: false });
  const spent = reply([entry("codex", [{ id: "primary", label: "5h", remainingPct: 0 }])]);
  assert.equal(usageReading(spent, "codex", T0).reading.state, "shut");
  const short = reply([entry("codex", [{ id: "primary", label: "5h", usedPct: 99 }])]);
  assert.equal(usageReading(short, "codex", T0).reading.state, "open", "a window one point short of full");
});

test("the usage report is believed only when fetched after the failure, of one available entry of the source, with a window that gives a number", () => {
  const room = [{ id: "primary", label: "5h", usedPct: 10 }];
  const unknown = { reading: { state: "unknown" }, dead: false };
  assert.deepEqual(
    usageReading(reply([entry("codex", room)], T0 - 1), "codex", T0),
    unknown,
    "a report from before the failure",
  );
  assert.deepEqual(
    usageReading(reply([entry("codex", room)], T0), "codex", T0),
    unknown,
    "a report of the failure's own instant",
  );
  assert.deepEqual(
    usageReading(reply([entry("codex", room), entry("codex", room)]), "codex", T0),
    unknown,
    "two entries",
  );
  assert.deepEqual(usageReading(reply([entry("claude", room)]), "codex", T0), unknown, "no entry of the source");
  assert.deepEqual(usageReading(reply([entry("codex", [])]), "codex", T0), unknown, "no window");
  assert.deepEqual(
    usageReading(
      reply([entry("codex", [{ id: "primary", label: "5h", usedPct: null, remainingPct: null }])]),
      "codex",
      T0,
    ),
    unknown,
    "no window with a number",
  );
  assert.deepEqual(
    usageReading(reply([entry("codex", [], { status: "error", error: "429" })]), "codex", T0),
    unknown,
    "an error",
  );
  assert.deepEqual(
    usageReading(reply([entry("codex", [], { status: "unavailable", error: "refused" })]), "codex", T0),
    { reading: { state: "unknown" }, dead: true },
    "an unavailable entry",
  );
});

/** A limit event as the CLI prints it, with the windows read in the owner's own records: `utilization` a fraction, `resetsAt` in seconds, each window's own `status`. */
const limitLine = (info: object) =>
  JSON.stringify({ type: "rate_limit_event", rate_limit_info: info, uuid: "u", session_id: "s" });
const window = (utilization: number, resetsAt: number, status = "allowed") => ({
  utilization,
  resetsAt: resetsAt / 1000,
  status,
});

test("the probe's printed lines read back on an allowed limit event with no window full, and not back on a rejected one or a full window, its reset the latest among those", () => {
  const allowed = limitLine({
    status: "allowed_warning",
    unifiedWindows: { five_hour: window(0.95, T0 + 3_600_000), seven_day: window(0.5, T0 + 86_400_000) },
  });
  assert.deepEqual(rateLimitEvents(["not json", allowed]), { reading: { state: "open" }, decided: true });
  const full = limitLine({
    status: "allowed",
    unifiedWindows: {
      five_hour: window(0.4, T0 + 3_600_000),
      seven_day: window(1, T0 + 86_400_000, "rejected"),
    },
  });
  assert.deepEqual(rateLimitEvents([full]).reading, {
    state: "shut",
    resetsAt: T0 + 86_400_000,
    by: "the CLI's own limit report",
  });
  assert.deepEqual(rateLimitEvents([limitLine({ status: "rejected", resetsAt: (T0 + 600_000) / 1000 })]), {
    reading: { state: "shut", resetsAt: T0 + 600_000, by: "the CLI's own limit report" },
    decided: true,
  });
  const used = (utilization: number) =>
    rateLimitEvents([
      limitLine({ status: "allowed", unifiedWindows: { five_hour: window(utilization, T0 + 3_600_000) } }),
    ]).reading;
  assert.deepEqual([used(1).state, (used(1) as { resetsAt?: number }).resetsAt], ["shut", T0 + 3_600_000]);
  assert.equal(used(0.99).state, "open", "a window just short of full");
  assert.deepEqual(rateLimitEvents([limitLine({ unifiedWindows: { five_hour: { status: "rejected" } } })]).reading, {
    state: "shut",
    by: "the CLI's own limit report",
  });
});

test("the probe's printed lines tell nothing of an event with no status the reader knows, and read a refused retry with status 429 as not back", () => {
  const undecided = { reading: { state: "unknown" }, decided: false };
  assert.deepEqual(rateLimitEvents([limitLine({})]), undecided, "an event with no status");
  assert.deepEqual(rateLimitEvents([limitLine({ status: "pending" })]), undecided, "a status the reader does not know");
  assert.deepEqual(rateLimitEvents([JSON.stringify({ type: "rate_limit_event" })]), undecided);
  assert.deepEqual(rateLimitEvents([JSON.stringify({ type: "result", subtype: "success" })]), undecided);
  assert.deepEqual(
    rateLimitEvents([JSON.stringify({ type: "system", subtype: "api_retry", error_status: 401 })]),
    undecided,
  );
  assert.deepEqual(rateLimitEvents([JSON.stringify({ type: "system", subtype: "api_retry", error_status: 429 })]), {
    reading: { state: "shut", by: "the CLI's own limit report" },
    decided: true,
  });
});

/** The app as the reader asks it: its usage report by `usage` (a throw for an Error), its configuration's providers; the calls made. */
function app(usage: () => UsageReply | Error, providers: Record<string, object> = {}) {
  const calls: string[] = [];
  const paseo = {
    providers: {
      listUsage: async () => {
        calls.push("usage");
        const answer = usage();
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
    config: { get: async () => ({ config: { providers } }) },
  } as unknown as PaseoApi;
  return { paseo, calls };
}

/** A probe runner that prints `lines` one after another until one is decisive, keeping each run it was asked for and whether it was stopped by a decisive line; `gate`, where given, holds each run until it settles. */
function runner(lines: string[], gate?: Promise<void>) {
  const runs: { run: ProbeRun; stopped: boolean; signal: AbortSignal }[] = [];
  const run = async (probe: ProbeRun, line: (text: string) => boolean, signal: AbortSignal) => {
    const kept = { run: probe, stopped: false, signal };
    runs.push(kept);
    await gate;
    for (const text of lines) if (line(text)) return void (kept.stopped = true);
  };
  return { run, runs };
}

const seatOn = (provider: string, rowSince = T0): QuotaSeat => ({ agentId: "a1", provider, failedAt: T0, rowSince });
const ALLOWED = limitLine({ status: "allowed", unifiedWindows: { five_hour: window(0.2, T0 + 3_600_000) } });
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

test("the probe runs the app's command for the seat's provider over its row's, with the row's arguments and model, the app's environment for it and the probe's own, and is stopped at its first decisive line", async () => {
  const { paseo } = app(() => new Error("off"), {
    claude: { command: ["/opt/wrap/claude-wrap", "--flag"], env: { BASE: "1", BOTH: "base" } },
    "claude-peer": { env: { BOTH: "seat" } },
  });
  const { run, runs } = runner(["{}", ALLOWED, "never read"]);
  assert.deepEqual(await new PaseoQuota(paseo, run, () => {}).read(seatOn("claude-peer")), { state: "open" });
  assert.equal(runs.length, 1);
  const [{ run: probe, stopped }] = runs;
  assert.equal(probe.file, "/opt/wrap/claude-wrap");
  assert.deepEqual(probe.args, ["--flag", ...PROBE.args.map((arg) => arg.replaceAll("{model}", PROBE.model))]);
  assert.deepEqual([probe.env.BASE, probe.env.BOTH, probe.env.MAX_THINKING_TOKENS], ["1", "seat", "0"]);
  assert.equal(probe.seconds, PROBE.seconds);
  assert.equal(stopped, true, "the probe ran on past its decisive line");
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

test("reads of one row that come while its probe runs share it, and closing the reader stops a probe and starts none", async () => {
  const { paseo } = app(() => new Error("off"));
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
  assert.deepEqual(await reader.read(seatOn("claude-peer")), { state: "unknown" });
  assert.equal(runs.length, 1, "a probe started after the reader closed");
});
