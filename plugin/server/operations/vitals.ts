import { statSync } from "node:fs";
import { PerformanceObserver } from "node:perf_hooks";
import settings from "../../shared/operations.json";
import { wasSleep } from "../sleep";
import { storeStats, takeSlowCalls, type StoreStat } from "../sqlite";

/** The room's vital signs, read each minute: how long its event loop was held, its memory, how its stores did, and the trend of each as a series of minutes. */

const LAG_TICK_MS = 100;
const MB = 1024 * 1024;
const {
  heldMs: HELD_MS,
  severeHeldMs: SEVERE_HELD_MS,
  ownHeldMs: OWN_HELD_MS,
  walMb: WAL_MB,
  trend: TREND,
  wakes: WAKES,
} = settings.vitals;
const RISE = TREND.rise as Record<string, number>;

const round = (value: number): number => Math.round(value * 10) / 10;

/** A line of trouble of one minute; `wakes`: its operator is mailed it, else it waits for the digest. */
export interface Trouble {
  line: string;
  wakes: boolean;
}

/** Runs a step of the room's own work and says, as a line of `district`, a run of it that held the event loop past ownHeldMs: a fault of the room's code, whatever the host's load, but for a run the host slept through; an async step is timed up to its first wait. */
export function timed<T>(district: string, what: string, say: (line: string) => void, work: () => T): T {
  const began = performance.now();
  const cpu = process.cpuUsage();
  const result = work();
  const held = Math.round(performance.now() - began);
  if (held >= OWN_HELD_MS && !wasSleep(held, process.cpuUsage(cpu)))
    say(`${district}: ${what} was slow: the room's own code held the event loop ${held} ms in one run`);
  return result;
}

/** The size of a file in bytes, 0 when it is gone. */
function sizeOf(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/** The process's memory as Node reports it: `external` and `arrayBuffers`, in bytes, are what lives outside the heap. */
interface Memory {
  heapUsed: number;
  rss: number;
  external?: number;
  arrayBuffers?: number;
}

/** The longest garbage collection Node reported since the last ask, in ms, and the observer to let go of. */
function collections(): { longest: () => number; close: () => void } {
  let longest = 0;
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) longest = Math.max(longest, entry.duration);
  });
  observer.observe({ entryTypes: ["gc"] });
  return {
    longest: () => {
      const taken = longest;
      longest = 0;
      return taken;
    },
    close: () => observer.disconnect(),
  };
}

/** The vital signs of the process: lines of trouble each minute, a series of each measure, and a reading on demand; the event loop's hold is a short timer's lateness on the monotonic clock, since Node's own delay histogram misses one long hold and the wall clock steps, a lateness past suspendMs with the process near idle being a host that slept, not a hold; a slow minute names its longest garbage collection. */
export class Vitals {
  private readonly largeLogs = new Set<string>();
  private readonly series = new Map<string, { kind: string; values: number[]; at: number }>();
  private readonly told = new Map<string, number>();
  private readonly timer: NodeJS.Timeout;
  private lagMs = 0;
  private minutes = 0;
  private last = { maxMs: 0, gcMs: 0 };
  private readonly gc: { longest: () => number; close: () => void } | null;

  constructor(
    private readonly stats: () => StoreStat[] = storeStats,
    private readonly gauges: () => Record<string, number> = () => ({}),
    private readonly memory: () => Memory = () => process.memoryUsage(),
    pauses?: () => number,
  ) {
    this.gc = pauses ? { longest: pauses, close: () => {} } : collections();
    let expected = performance.now() + LAG_TICK_MS;
    let cpuAt = process.cpuUsage();
    this.timer = setInterval(() => {
      const now = performance.now();
      const lag = Math.round(now - expected);
      const spent = process.cpuUsage(cpuAt);
      cpuAt = process.cpuUsage();
      if (!wasSleep(lag, spent)) this.lagMs = Math.max(this.lagMs, lag);
      expected = now + LAG_TICK_MS;
    }, LAG_TICK_MS);
    this.timer.unref();
  }

  /** The minute's lines of trouble: an event loop held too long, the slow statements since the last minute, a write-ahead log grown large, a measure whose low point keeps rising; each file is measured once whatever handles hold it, and a file no longer open, or a measure no longer given, takes its series with it. */
  minute(): Trouble[] {
    const lines: Trouble[] = [];
    this.last = { maxMs: this.lagMs, gcMs: Math.round(this.gc?.longest() ?? 0) };
    this.lagMs = 0;
    this.minutes += 1;
    if (this.last.maxMs >= HELD_MS) {
      const severe = this.last.maxMs >= SEVERE_HELD_MS;
      lines.push({
        line: `room: the event loop ${severe ? "stalled" : "was slow"}, held up to ${this.last.maxMs} ms in the last minute; its longest garbage collection took ${this.last.gcMs} ms`,
        wakes: severe,
      });
    }
    const memory = this.memory();
    this.sample("room loop ms", "loopMs", this.last.maxMs);
    this.sample("room heap MB", "heapMb", memory.heapUsed / MB);
    this.sample("room rss MB", "rssMb", memory.rss / MB);
    if (memory.external !== undefined) this.sample("room external MB", "externalMb", memory.external / MB);
    for (const [name, value] of Object.entries(this.gauges())) this.sample(name, name, value);
    for (const slow of takeSlowCalls())
      lines.push({
        line: `sqlite: ${slow.name} was slow ${slow.count} times in the last minute, its slowest ${slow.slowestMs} ms on ${slow.slowest}`,
        wakes: slow.slowestMs >= OWN_HELD_MS,
      });
    const files = new Map<string, StoreStat>();
    for (const store of this.stats()) if (!files.has(store.file)) files.set(store.file, store);
    for (const [file, store] of files) {
      const large = store.walBytes >= WAL_MB * MB;
      if (large && !this.largeLogs.has(file))
        lines.push({
          line: `sqlite: ${store.name} has a write-ahead log of ${Math.round(store.walBytes / MB)} MB not checkpointed`,
          wakes: WAKES.wal,
        });
      if (large) this.largeLogs.add(file);
      else this.largeLogs.delete(file);
      this.sample(`${file} log MB`, "walMb", store.walBytes / MB);
      this.sample(`${file} file MB`, "fileMb", store.fileBytes / MB);
    }
    for (const file of this.largeLogs)
      if (!files.has(file) && sizeOf(`${file}-wal`) < WAL_MB * MB) this.largeLogs.delete(file);
    for (const [name, one] of this.series) if (one.at !== this.minutes) this.drop(name);
    return [...lines, ...this.rising().map((line) => ({ line, wakes: WAKES.rising }))];
  }

  /** Keeps a measure's value for this minute; a series holds its last `keepMinutes`. */
  private sample(name: string, kind: string, value: number): void {
    const one = this.series.get(name) ?? { kind, values: [], at: 0 };
    one.at = this.minutes;
    one.values.push(round(value));
    if (one.values.length > TREND.keepMinutes) one.values.splice(0, one.values.length - TREND.keepMinutes);
    this.series.set(name, one);
  }

  private drop(name: string): void {
    this.series.delete(name);
    this.told.delete(name);
  }

  /** A line for each measure whose low point over the last minutes stands above its low point at the window's start by its kind's rise, told once a window. */
  private rising(): string[] {
    const lines: string[] = [];
    for (const [name, { kind, values }] of this.series) {
      const rise = RISE[kind];
      if (rise === undefined || values.length < TREND.windowMinutes) continue;
      const window = values.slice(-TREND.windowMinutes);
      const before = Math.min(...window.slice(0, TREND.lowPointMinutes));
      const now = Math.min(...window.slice(-TREND.lowPointMinutes));
      const toldAt = this.told.get(name);
      if (now - before < rise || (toldAt !== undefined && this.minutes - toldAt < TREND.windowMinutes)) continue;
      this.told.set(name, this.minutes);
      lines.push(
        `room: ${name} did not come down in the last ${TREND.windowMinutes} minutes: its low point rose from ${before} to ${now}`,
      );
    }
    return lines;
  }

  /** The process now: the last minute's event loop delay, memory, each open store, and the change of each measure over the last 10 and 60 minutes. */
  reading(): Record<string, unknown> {
    const memory = this.memory();
    const change = (values: number[], minutes: number) =>
      values.length > minutes ? round(values[values.length - 1] - values[values.length - 1 - minutes]) : null;
    return {
      loop: this.last,
      heapMb: Math.round(memory.heapUsed / MB),
      rssMb: Math.round(memory.rss / MB),
      ...(memory.external !== undefined ? { externalMb: Math.round(memory.external / MB) } : {}),
      ...(memory.arrayBuffers !== undefined ? { buffersMb: Math.round(memory.arrayBuffers / MB) } : {}),
      stores: this.stats().map(({ name, file, calls, slow, slowestMs, walBytes, fileBytes }) => ({
        name,
        file,
        calls,
        slow,
        slowestMs,
        walMb: round(walBytes / MB),
        fileMb: round(fileBytes / MB),
      })),
      trend: [...this.series].map(([name, { values }]) => ({
        name,
        now: values[values.length - 1],
        change10: change(values, 10),
        change60: change(values, 60),
        minutes: values.length,
      })),
    };
  }

  close(): void {
    clearInterval(this.timer);
    this.gc?.close();
  }
}
