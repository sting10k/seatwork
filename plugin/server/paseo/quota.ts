import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { capabilitiesOf, type QuotaProbe } from "../../shared/harness";
import { rowOf, type QuotaReader, type QuotaReading, type QuotaSeat } from "../orchestration/recovery";
import { ROOM_HOME } from "../paths";
import { launchOf, programFile } from "../programs";
import type { PaseoApi } from "./api";

/** Reads whether a seat's sign-in serves again: the app's usage report first, then, for a CLI whose row asks for one, one turn of that CLI outside every seat. */

/** One of the app's usage reports as a plugin gets it, by the fork's own type; `refreshDeferred` the mark the app sets on an answer it gave from its earlier report, the vendor having refused the refresh. */
type UsageReport = Awaited<ReturnType<PaseoApi["providers"]["listUsageReports"]>>["reports"][number] & {
  refreshDeferred?: unknown;
};

/** Whom a usage read asks: one agent's session, or reports by their ids. */
type UsageTarget = { agentId: string } | { reportIds: string[] };

/** A probe's program as it is started: the file, its arguments, its environment, its folder, and how long it may run in seconds. */
interface ProbeRun {
  file: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  seconds: number;
  options: object;
}

/** Runs a probe's program, handing each line it prints to `line`, and stops it when `line` returns true, at its time bound, or when `signal` aborts; settles once it is gone. */
export type ProbeRunner = (run: ProbeRun, line: (text: string) => boolean, signal: AbortSignal) => Promise<void>;

/** What a reader of a probe's printed lines made of them: the reading, and whether it is decided, so the program can stop. */
interface ProbeVerdict {
  reading: QuotaReading;
  decided: boolean;
}

const UNKNOWN: QuotaReading = { state: "unknown" };
const BY_REPORT = "the service's usage report";
const BY_CLI = "the CLI's own limit report";
const PROBE_FOLDER = "quota-probe";
const SETTLE_MS = 2_000;
const OUTPUT_BYTES = 1_048_576;

/** What a seat's usage reports say for its row's source: `stale` the one report tells nothing past the failure, being a deferred answer or seen before it (seen at the earlier of its fetch and its last success), so nothing in it is believed; else the reading of exactly one report of the source whose status is available, with at least one window giving a number (`shut` when a window is full, its reset the latest among the full ones), and `dead` where its sign-in was refused. None of the source, or more than one, reads `unknown`. */
function usageReading(
  reports: UsageReport[],
  source: string,
  failedAt: number,
): { reading: QuotaReading; stale: boolean; dead: boolean } {
  const mine = reports.filter((one) => one.sourceId === source);
  if (mine.length !== 1) return { reading: UNKNOWN, stale: false, dead: false };
  const [{ fetchedAt, successfulAt, refreshDeferred, report }] = mine;
  const seen = Math.min(Date.parse(fetchedAt), Date.parse(successfulAt ?? fetchedAt));
  if (refreshDeferred !== undefined || !(seen > failedAt)) return { reading: UNKNOWN, stale: true, dead: false };
  if (report.status !== "available")
    return {
      reading: UNKNOWN,
      stale: false,
      dead: report.status === "unavailable" && report.problem.kind === "rejected",
    };
  const counted = report.windows.filter(
    (window) => typeof window.usedPct === "number" || typeof window.remainingPct === "number",
  );
  const full = counted.filter(
    (window) =>
      (typeof window.usedPct === "number" && window.usedPct >= 100) ||
      (typeof window.remainingPct === "number" && window.remainingPct <= 0),
  );
  if (full.length > 0) {
    const resets = full.map((window) => Date.parse(window.resetsAt ?? "")).filter((at) => !Number.isNaN(at));
    return {
      reading: { state: "shut", ...(resets.length > 0 ? { resetsAt: Math.max(...resets) } : {}), by: BY_REPORT },
      stale: false,
      dead: false,
    };
  }
  return { reading: counted.length > 0 ? { state: "open" } : UNKNOWN, stale: false, dead: false };
}

/** An object's field as an object; undefined for anything else. */
const objectAt = (value: unknown, key: string): Record<string, unknown> | undefined => {
  const field = typeof value === "object" && value !== null ? (value as Record<string, unknown>)[key] : undefined;
  return typeof field === "object" && field !== null && !Array.isArray(field)
    ? (field as Record<string, unknown>)
    : undefined;
};

/** A reset time as a printed event gives it, a number of seconds since the epoch of ten digits, as milliseconds; undefined for anything else. */
const resetOf = (value: unknown): number | undefined =>
  typeof value === "number" && value >= 1e9 && value < 1e10 ? value * 1000 : undefined;

/** One printed limit event's reading, from its `rate_limit_info` and the windows under it: `shut` when its status is rejected or a window is full or rejected, its reset the latest among those; `open` when its status allows and no window is full; undecided otherwise. Every field may be absent; overage fields are not read. */
function limitEvent(event: Record<string, unknown>): ProbeVerdict {
  const info = objectAt(event, "rate_limit_info") ?? {};
  const windows = Object.values(objectAt(info, "unifiedWindows") ?? {}).filter(
    (window): window is Record<string, unknown> => typeof window === "object" && window !== null,
  );
  const full = windows.filter(
    (window) => (typeof window.utilization === "number" && window.utilization >= 1) || window.status === "rejected",
  );
  const rejected = info.status === "rejected";
  if (rejected || full.length > 0) {
    const resets = [
      ...(rejected ? [resetOf(info.resetsAt)] : []),
      ...full.map((window) => resetOf(window.resetsAt)),
    ].filter((at): at is number => at !== undefined);
    return {
      reading: { state: "shut", ...(resets.length > 0 ? { resetsAt: Math.max(...resets) } : {}), by: BY_CLI },
      decided: true,
    };
  }
  if (info.status === "allowed" || info.status === "allowed_warning")
    return { reading: { state: "open" }, decided: true };
  return { reading: UNKNOWN, decided: false };
}

/** The reader of one line of a CLI's stream of JSON lines that carries its limit events: a decisive limit event, or a retry the service refused with status 429 as `shut`; anything else, as a line that is no JSON, tells nothing. */
function rateLimitEvents(line: string): ProbeVerdict {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return { reading: UNKNOWN, decided: false };
  }
  const fields = typeof event === "object" && event !== null ? (event as Record<string, unknown>) : {};
  if (fields.type === "rate_limit_event") return limitEvent(fields);
  if (fields.type === "system" && fields.subtype === "api_retry" && fields.error_status === 429)
    return { reading: { state: "shut", by: BY_CLI }, decided: true };
  return { reading: UNKNOWN, decided: false };
}

/** The readers of a probe's printed lines, one line at a time, by the kind a row's data names. */
const READERS: Readonly<Record<string, (line: string) => ProbeVerdict>> = { rateLimitEvents };

/** A provider's entry in the app's configuration, as far as the probe reads it. */
interface ProviderEntry {
  command?: string[];
  env?: Record<string, string>;
}

/** Starts a probe's program as an attached child of the daemon, its output read line by line, none on a signal already aborted. It is stopped at the first decisive line, at its time bound, when the signal aborts, or once its output passes OUTPUT_BYTES, and no line is handed over after that; a stopped run lets go of the output and settles when the program closes or SETTLE_MS later, whichever comes first, so a program the stopped one started, still holding the output, holds no read; a program still there at SETTLE_MS is killed for good. */
export const spawnProbe: ProbeRunner = (run, line, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return resolve();
    const child = spawn(run.file, run.args, {
      ...run.options,
      cwd: run.cwd,
      env: run.env,
      stdio: ["ignore", "pipe", "ignore"],
    });
    const output = child.stdout!;
    const lines = createInterface({ input: output });
    let stopped = false;
    let settled = false;
    let printed = 0;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(bound);
      clearTimeout(grace);
      signal.removeEventListener("abort", stop);
      if (error) reject(error);
      else resolve();
    };
    const stop = () => {
      if (stopped) return;
      stopped = true;
      lines.close();
      output.destroy();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      grace = setTimeout(() => {
        // a program the stop did not end would outlive its run on a daemon that runs for days
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        finish();
      }, SETTLE_MS);
    };
    const bound = setTimeout(stop, run.seconds * 1000);
    signal.addEventListener("abort", stop, { once: true });
    child.once("error", finish);
    child.once("close", () => finish());
    output.on("data", (chunk: Buffer) => {
      printed += chunk.length;
      if (printed > OUTPUT_BYTES) stop();
    });
    // readline goes on with the lines of a chunk it has begun, closed or not
    lines.on("line", (text) => {
      if (!stopped && line(text)) stop();
    });
  });

/** Whether a kept probe reading answers a seat's read at `now`: within the row's `keptSeconds` of its reading, for a seat whose failure came before the probe began, and not past a reset it names, which the time alone has shown it may no longer tell. */
function answers(
  kept: { reading: QuotaReading; startedAt: number; at: number },
  seat: QuotaSeat,
  keptSeconds: number,
  now: number,
): boolean {
  const outlived = kept.reading.state === "shut" && kept.reading.resetsAt !== undefined && now >= kept.reading.resetsAt;
  return seat.failedAt < kept.startedAt && now - kept.at < keptSeconds * 1000 && !outlived;
}

/** The room's reader of its seats' quotas on the app that runs them: by a seat's row, the app's usage reports for that seat's own agent, believed as `usageReading` says, asked once more past the app's cache where the one that came tells nothing past the failure, kept dead for the row from a refused sign-in while a seat of the row has waited since; where the app refuses the read by agent or answers no report of the source, as for an agent it no longer holds open, the same read by the id of the one report of the source its last read by agent answered, kept one for each seat until the room forgets the seat or the reader closes; else, where the row asks for one, one probe turn at a time for the row, its reading shared by the reads that come while it runs and kept in memory for the row's `keptSeconds`, for each seat whose failure came before it began. Every failure reads `unknown`, and so does every usage read on an app whose client has no call for a seat's reports. */
export class PaseoQuota implements QuotaReader {
  private readonly dead = new Map<string, number>();
  private readonly probing = new Map<string, Promise<QuotaReading>>();
  private readonly kept = new Map<string, { reading: QuotaReading; startedAt: number; at: number }>();
  private readonly reportId = new Map<string, string>();
  private readonly closing = new AbortController();

  private readonly reports: boolean;

  constructor(
    private readonly paseo: PaseoApi,
    private readonly run: ProbeRunner,
    private readonly log: (line: string) => void,
  ) {
    this.reports = typeof paseo.providers.listUsageReports === "function";
    if (!this.reports) log("the app's client has no call for a seat's usage reports: no usage report is read");
  }

  async read(seat: QuotaSeat, reportsOnly = false): Promise<QuotaReading> {
    const row = rowOf(seat.provider);
    const quota = row === null ? undefined : capabilitiesOf(row)?.quota;
    if (row === null || !quota || this.closing.signal.aborted) return UNKNOWN;
    if (this.reports && (this.dead.get(row) ?? -Infinity) < seat.rowSince) {
      try {
        const asked = async (target: UsageTarget, forceRefresh: boolean) => {
          const { reports } = await this.paseo.providers.listUsageReports({
            ...target,
            ...(forceRefresh ? { forceRefresh } : {}),
          });
          const mine = reports.filter((one) => one.sourceId === quota.usage);
          if ("agentId" in target && mine.length === 1) this.reportId.set(seat.agentId, mine[0].id);
          return mine;
        };
        let target: UsageTarget = { agentId: seat.agentId };
        let mine = await asked(target, false).catch((error: unknown) => {
          this.log(`the usage report for ${seat.agentId} was not read: ${String(error)}`);
          return [];
        });
        const id = this.reportId.get(seat.agentId);
        if (mine.length === 0 && id !== undefined && !this.closing.signal.aborted) {
          target = { reportIds: [id] };
          mine = await asked(target, false);
        }
        let found = usageReading(mine, quota.usage, seat.failedAt);
        // a report that tells nothing past the failure is asked once more, past the app's cache, of the same target; still so, it tells nothing
        if (found.stale && !this.closing.signal.aborted)
          found = usageReading(await asked(target, true), quota.usage, seat.failedAt);
        if (found.dead) this.dead.set(row, Date.now());
        if (found.reading.state !== "unknown") return found.reading;
      } catch (error) {
        this.log(`the usage report for ${seat.agentId} was not read: ${String(error)}`);
      }
    }
    // a close that came while the report was asked starts no probe
    if (reportsOnly || !quota.probe || this.closing.signal.aborted) return UNKNOWN;
    const last = this.kept.get(row);
    if (last && answers(last, seat, quota.probe.keptSeconds, Date.now())) return last.reading;
    const running = this.probing.get(row);
    if (running) return running;
    const startedAt = Date.now();
    const probe = this.probe(row, seat.provider, quota.probe)
      .then((reading) => {
        if (!this.closing.signal.aborted) this.kept.set(row, { reading, startedAt, at: Date.now() });
        return reading;
      })
      .finally(() => this.probing.delete(row));
    this.probing.set(row, probe);
    return probe;
  }

  /** The seat is gone: the id of its report kept for a later read goes. */
  forget(agentId: string): void {
    this.reportId.delete(agentId);
  }

  /** Every probe still running is stopped, and none starts again. */
  close(): void {
    this.closing.abort();
    this.kept.clear();
    this.reportId.clear();
  }

  /** One probe turn of a row's CLI, as the app runs it for the seat's provider: its command and environment from the app's configuration (the seat's provider over its row's), else the row's own program; the reading of its printed lines. */
  private async probe(row: string, provider: string, probe: QuotaProbe): Promise<QuotaReading> {
    const reader = Object.hasOwn(READERS, probe.reader) ? READERS[probe.reader] : undefined;
    if (!reader) return UNKNOWN;
    try {
      const { config } = await this.paseo.config.get();
      if (this.closing.signal.aborted) return UNKNOWN;
      const entries = (config.providers ?? {}) as Record<string, ProviderEntry | undefined>;
      const own = entries[provider];
      const base = entries[row];
      const argv = own?.command ?? base?.command ?? [row];
      const file = /[\\/]/.test(argv[0]) ? argv[0] : programFile(argv[0]);
      const launch = launchOf(file, [
        ...argv.slice(1),
        ...probe.args.map((arg) => arg.replaceAll("{model}", probe.model)),
      ]);
      const cwd = join(ROOM_HOME, PROBE_FOLDER);
      mkdirSync(cwd, { recursive: true });
      let verdict: ProbeVerdict = { reading: UNKNOWN, decided: false };
      await this.run(
        {
          file: launch.file,
          args: launch.args,
          options: launch.options,
          env: { ...process.env, ...base?.env, ...own?.env, ...probe.env },
          cwd,
          seconds: probe.seconds,
        },
        // the first decided reading stands: a line after it, which a runner may still hand over, changes nothing
        (text) => {
          if (!verdict.decided) verdict = reader(text);
          return verdict.decided;
        },
        this.closing.signal,
      );
      return verdict.reading;
    } catch (error) {
      this.log(`the probe of ${row}'s quota did not run: ${String(error)}`);
      return UNKNOWN;
    }
  }
}
