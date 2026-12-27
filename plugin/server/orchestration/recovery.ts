import type { SeatState as Liveness, TurnCut } from "../host";
import { claimed, isObject, readEntries, writeJson } from "../persisted";
import { ROOM_SENDER } from "../coordination/address";
import { seatTime } from "../coordination/envelope";
import { unaware } from "../../shared/workflow";
import { acpAgent, capabilitiesOf, type AcpAgent, type FailureKind } from "../../shared/harness";
import { cliOf, parseSeat } from "./seats";

/** A failed turn: a quota is waited out by reads of the seat's sign-in, a service error tried again, the rest told to the Owner. */

/** What an ACP agent's profile tells of its failures (shared/acp-agents.json, `failures`). */
export type FailureWords = AcpAgent["failures"];

/** How a failed turn is mended: `readMinutes` the waits between two marks of a quota, the last repeating; `silentMinutes` absent or 0: a seat gone silent in its turn is named to nobody. */
export interface RecoveryPolicy {
  delaysSeconds: number[];
  readMinutes: number[];
  limitedMaxHours: number;
  silentMinutes?: number;
}

/** What a read of a seat's quota learned: `open` its sign-in serves now; `shut` it does not, `resetsAt` (ms) when the source says, `by` who said it, in words for a person; `unknown` nothing was learned. */
export type QuotaReading = { state: "open" } | { state: "shut"; resetsAt?: number; by?: string } | { state: "unknown" };

/** A seat whose quota is read: its provider, when its last turn failed (ms), and since when (ms) a seat on its CLI or ACP agent has waited without a break. */
export interface QuotaSeat {
  agentId: string;
  provider: string;
  failedAt: number;
  rowSince: number;
}

/** Reads whether a seat's sign-in serves again; implemented outside the room, by the app's own sources; `forget` lets go of what it keeps for a seat the room has forgotten. */
export interface QuotaReader {
  read(seat: QuotaSeat, reportsOnly?: boolean): Promise<QuotaReading>;
  forget(agentId: string): void;
}

/** The CLI row or ACP agent a seat runs on, which seats of one sign-in share; null for a provider that is no seat. */
export function rowOf(provider: string | undefined): string | null {
  const seat = parseSeat(provider);
  return seat ? cliOf(seat) : null;
}

/** Whether a seat's quota can be read: its row's data names a source. */
const readable = (provider: string | undefined): boolean => {
  const row = rowOf(provider);
  return row !== null && !!capabilitiesOf(row)?.quota;
};

/** A resume planned for a seat: when, which try of how many, and the failure it answers; `cut` is a turn its closing session took; for a quota, `at` is its next mark, `since` when the outage began and `ends` when the room gives it up, `lifts` when its last failure's message says it lifts, `reads` whether its quota is read at the mark, `reset` and `by` the latest reset a reading named and who named it, and `like` that a like seat's working turn stands for a reading. */
export interface Retry {
  agentId: string;
  at: number;
  attempt: number;
  of: number;
  kind: FailureKind | "cut";
  message: string;
  misses?: number;
  since?: number;
  ends?: number;
  lifts?: number;
  reads?: boolean;
  reset?: number;
  by?: string;
  like?: boolean;
}

/** What opened or cut into a turn the app cut off, kept so the turn resumed for it still knows what work it answers: `wakeIds` the mail that opened it, `cutInFrom` who sent mail for now that starts a turn inside it, `since` the earliest known start (ISO) of the cut work, and `resumeMailId` the RESUME mail sent to continue it. */
export interface CutCause {
  wakeIds: number[];
  cutInFrom?: string[];
  since?: string;
  resumeMailId?: number;
}

/** What the room does after a failed or cut turn: the retry it plans, `began` where that failure began the seat's wait on its quota and `told` where the seat above was mailed of the wait it is in, or after how many tries it gave the seat up, with `abandoned` the cut turn's cause when giving up on a cut. */
export type Failure =
  | { retry: Retry; began?: boolean; told?: boolean }
  | { gaveUpAfter: number; kind: FailureKind | "cut"; abandoned?: CutCause };

/** The word to the seat above that a seat's wait on its quota began: its reader and the mail's id. */
interface Told {
  to: string;
  mail: number;
}

const LIMITED =
  /rate[\s._-]?limit|too many requests|quota exceeded|insufficient_quota|usage limit|plan limit|limit (?:reached|will reset)|(?:hit|reached) your [^·.\n]{0,40}\blimit\b|RESOURCE_EXHAUSTED|throttl|requests? per min|(?:status|error|code|http)\D{0,12}429\b/i;
const FATAL =
  /unauthori[sz]ed|(?:status|error|code|http)\D{0,12}40[13]\b|invalid (?:api )?key|not logged in|log ?in again|authenticat|credit balance|billing|prompt is too long|context (?:length|window)|too many tokens|model_not_found|model\b.{0,60}\b(?:not found|does not exist|is not supported)/i;
const BY_CODE: Record<string, FailureKind> = {
  rate_limit: "limited",
  authentication_failed: "fatal",
  oauth_org_not_allowed: "fatal",
  account_on_hold: "fatal",
  verification_required: "fatal",
  billing_error: "fatal",
  invalid_request: "fatal",
  model_not_found: "fatal",
  overloaded: "service",
  server_error: "service",
  max_output_tokens: "service",
  cloud_credential_error: "service",
};
const UNITS: Record<string, number> = { s: 1, m: 60, h: 3600 };
const MISS_WAIT_MS = 60_000;
const MISS_WAIT_MAX_MS = 30 * 60_000;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const NAMED =
  /(?:resets?|try again) (?:at )?(?:([a-z]{3}) (\d{1,2})(?:st|nd|rd|th)?,? (?:(\d{4}),? )?)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)?(?:\s*\(([^)\s]+)\))?/i;

/** The calendar fields of an instant in `zone`; throws for a zone the host does not know. */
function fieldsIn(at: number, zone: string): { year: number; month: number; day: number; offset: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(at);
  const of = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const wall = Date.UTC(of("year"), of("month") - 1, of("day"), of("hour"), of("minute"), of("second"));
  return { year: of("year"), month: of("month") - 1, day: of("day"), offset: wall - Math.floor(at / 1000) * 1000 };
}

/** The instant a wall-clock time in `zone` names; a day or month past its end runs on into the next. */
function wallTime(zone: string, year: number, month: number, day: number, hour: number, minute: number): number {
  const wall = Date.UTC(year, month, day, hour, minute);
  const first = wall - fieldsIn(wall, zone).offset;
  return wall - fieldsIn(first, zone).offset;
}

/** When a quota message says it lifts, as a time; undefined when it names none the room can read. A clock time, as Claude Code's `resets 10:10pm (Asia/Ho_Chi_Minh)` or `resets Oct 17, 9am (Zone)` and Codex's `try again at Oct 16th, 2026 2:30 PM`, is read in the zone the message names, else the host's, where the harness that wrote it runs; one with no date is its next coming, one with a date and no year this year's or, once past, next year's. A retry-after past a day of seconds is a timestamp, kept when it falls in the next two days. */
function liftsAt(message: string, now: number): number | undefined {
  const after = /retry[- ]after:?\s*(\d+)/i.exec(message);
  if (after) {
    const value = Number(after[1]);
    if (value <= 86_400) return now + value * 1000;
    const at = value < 1e12 ? value * 1000 : value;
    return at > now && at < now + 2 * 86_400_000 ? at : undefined;
  }
  const span = /(?:try again|retry|resets?|reset) (?:in|after) (\d+)\s*(s|m|h)/i.exec(message);
  if (span) return now + Number(span[1]) * UNITS[span[2].toLowerCase()] * 1000;
  const named = NAMED.exec(message);
  if (!named) return undefined;
  const [, monthName, dayText, yearText, hourText, minuteText, half, zoneName] = named;
  const month = monthName ? MONTHS.indexOf(monthName.toLowerCase()) : -1;
  if (monthName && month < 0) return undefined;
  let hour = Number(hourText) % 24;
  if (half) hour = (hour % 12) + (half.toLowerCase() === "pm" ? 12 : 0);
  const minute = Number(minuteText ?? 0);
  try {
    const zone = zoneName ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    const today = fieldsIn(now, zone);
    if (month < 0) {
      const at = wallTime(zone, today.year, today.month, today.day, hour, minute);
      return at > now ? at : wallTime(zone, today.year, today.month, today.day + 1, hour, minute);
    }
    const year = yearText ? Number(yearText) : today.year;
    const at = wallTime(zone, year, month, Number(dayText), hour, minute);
    return at > now || yearText ? at : wallTime(zone, year + 1, month, Number(dayText), hour, minute);
  } catch {
    return undefined;
  }
}

/** A failure of an ACP agent's seat, by its profile alone: its code, then the first of its sentences its message holds, else a passing fault. */
function byProfile(words: FailureWords, message: string, code?: string): FailureKind {
  if (code && Object.hasOwn(words.codes, code)) return words.codes[code];
  return words.sentences.find((one) => message.includes(one.text))?.kind ?? "service";
}

/** The failure words of the ACP agent a provider's seat runs on; undefined for a seat of any other harness. */
function failureWords(provider: string): FailureWords | undefined {
  const agent = parseSeat(provider)?.agent;
  return agent ? acpAgent(agent)?.failures : undefined;
}

/** What a failure is: a quota (with the time its message says it lifts), a refused account or prompt, or a passing fault; for an ACP agent's seat by its profile's `words`; else told by the kind of error its harness names where it is one the room knows, else by the message's words, as with a code of upstream's own. */
function classify(
  message: string,
  now: number,
  code?: string,
  words?: FailureWords,
): { kind: FailureKind; liftsAt?: number } {
  const kind = words
    ? byProfile(words, message, code)
    : ((code && Object.hasOwn(BY_CODE, code) ? BY_CODE[code] : undefined) ??
      (LIMITED.test(message) ? "limited" : FATAL.test(message) ? "fatal" : "service"));
  return kind === "limited" ? { kind, liftsAt: liftsAt(message, now) } : { kind };
}

/** A stopped task's sign-in hold: next usage read, earliest trial, and the one mail admitted on an inconclusive reading. */
interface StoppedQuota {
  checkAt: number;
  tryAfter: number;
  trial?: number;
  trialAllowed?: boolean;
  settlement?: string;
}

/** `checking`: the retry handed out, until its resume is stored; `resuming`: its resume went out, or its quota is being read, and no turn has worked since; `cut`: what opened or cut into a cut turn; for a quota, `failedAt` when its last turn failed on it, `step` how many marks of the list have passed, `floor` the earliest its next resume may go, `reset` and `by` the latest reset a reading named and who named it, `told` the word that told the seat above of the outage; each absent, as at the outage's start. */
interface SeatState {
  stopped?: StoppedQuota;
  episodeSince?: number;
  checking?: Retry;
  attempts: number;
  limitedSince?: number;
  told?: Told;
  retry?: Retry;
  resuming?: boolean;
  failedAt?: number;
  step?: number;
  floor?: number;
  reset?: number;
  by?: string;
  cut?: CutCause;
}

/** Whether a value read from the file is a seat's state, each part it holds of its own kind. */
function isSeatState(value: unknown): value is SeatState {
  if (!isObject(value) || typeof value.attempts !== "number") return false;
  const holds = (part: unknown, fits: (part: Record<string, unknown>) => boolean) =>
    part === undefined || (isObject(part) && fits(part));
  const isRetry = (retry: Record<string, unknown>) => typeof retry.agentId === "string" && typeof retry.at === "number";
  return (
    holds(value.retry, isRetry) &&
    holds(value.checking, isRetry) &&
    holds(value.told, ({ to, mail }) => typeof to === "string" && typeof mail === "number") &&
    holds(value.stopped, ({ checkAt, tryAfter }) => typeof checkAt === "number" && typeof tryAfter === "number") &&
    holds(value.cut, ({ wakeIds }) => Array.isArray(wakeIds) && wakeIds.every((id) => typeof id === "number"))
  );
}

/** A seat that waits on a quota: since when, and when its last turn failed on it (ms). */
export interface Outage {
  agentId: string;
  since: number;
  failedAt: number;
}

const STOPS: ReadonlySet<TurnCut> = new Set(["closed", "restarted", "reloaded"]);

/** The earliest valid ISO timestamp among `times`, normalized to UTC; undefined when none is known. */
export function earliestTime(...times: (string | null | undefined)[]): string | undefined {
  let best: number | undefined;
  for (const at of times) {
    if (!at) continue;
    const ms = Date.parse(at);
    if (Number.isNaN(ms)) continue;
    if (best === undefined || ms < best) best = ms;
  }
  return best === undefined ? undefined : new Date(best).toISOString();
}

/** Combines a seat's saved cut cause with a newer cut's: a cut of the turn the room resumed keeps the original turn's cause and earliest known start without the RESUME mail, adding any mail that came with or into that resumed turn; any other cut starts anew. */
function mergeCut(previous: CutCause | undefined, next: CutCause): CutCause {
  if (!previous?.resumeMailId || !next.wakeIds.includes(previous.resumeMailId)) return next;
  const wakeIds = [...new Set([...previous.wakeIds, ...next.wakeIds.filter((id) => id !== previous.resumeMailId)])];
  const cutInFrom = [...new Set([...(previous.cutInFrom ?? []), ...(next.cutInFrom ?? [])])];
  const since = earliestTime(previous.since, next.since);
  return { wakeIds, ...(cutInFrom.length ? { cutInFrom } : {}), ...(since ? { since } : {}) };
}

/** The resumes the room plans for seats whose turn failed or was cut off, kept on disk across restarts; a damaged file starts empty, a seat left failed being seen by its Owner's next look; the word to the seat above of an outage is handed to `withdraw` when the outage ends, to be taken back while unread. */
export class Recovery {
  private readonly seats = new Map<string, SeatState>();

  private readonly inspecting = new Set<string>();
  private closed = false;
  private readonly owned: () => boolean;

  constructor(
    private readonly file: string,
    private readonly policy: RecoveryPolicy,
    private readonly withdraw: (told: Told) => void,
    private readonly waitingChanged?: () => void,
    log?: (line: string) => void,
  ) {
    this.owned = claimed(file);
    for (const [agentId, state] of readEntries(file, isSeatState, log)) {
      if (state.checking && !state.retry) state.retry = state.checking;
      delete state.checking;
      this.seats.set(agentId, state);
    }
  }

  /** A turn of a seat on `provider` failed with `message` and, where its harness names one, the kind of error `code`, read by its ACP agent's profile where it runs on one: the retry the room plans, or after how many tries it gives the seat up. A quota is planned a mark: a read of the quota, or a resume at the time its failure names where nothing reads it; a seat whose quota nothing reads and whose failure names no time within the outage is given up at once. */
  failed(agentId: string, provider: string, message: string, now: number, code?: string): Failure {
    const state = this.seats.get(agentId) ?? { attempts: 0 };
    const { kind, liftsAt: lifts } = classify(message, now, code, failureWords(provider));
    const of = this.policy.delaysSeconds.length;
    let at: number | null = null;
    const wasStopped = state.stopped !== undefined;
    if (wasStopped && kind === "fatal") {
      this.canceled(agentId, now);
      return { gaveUpAfter: state.attempts, kind };
    }
    if (wasStopped) {
      state.episodeSince ??= state.limitedSince;
      state.limitedSince = now;
      state.attempts = 0;
      delete state.stopped;
      delete state.step;
      delete state.floor;
    }
    delete state.checking;
    const began = kind === "limited" && (wasStopped || state.limitedSince === undefined);
    state.resuming = false;
    delete state.cut;
    if (kind === "limited") {
      state.limitedSince ??= now;
      state.failedAt = now;
      at = this.mark(state, now, lifts, readable(provider));
    } else if (kind === "service" && state.attempts < of) {
      state.attempts += 1;
      at = now + this.policy.delaysSeconds[state.attempts - 1] * 1000;
    }
    if (at === null) {
      if (state.episodeSince !== undefined || (kind === "limited" && this.seats.has(agentId) && readable(provider)))
        this.stopQuota(agentId, state, now, lifts);
      else this.drop(agentId);
      this.save();
      return { gaveUpAfter: state.attempts, kind };
    }
    state.retry = {
      agentId,
      at,
      attempt: state.attempts,
      of,
      kind,
      message: message.slice(0, 300),
      ...(kind === "limited" ? this.quotaFields(state, lifts, readable(provider)) : {}),
    };
    this.seats.set(agentId, state);
    this.save();
    return { retry: state.retry, began, told: state.told !== undefined };
  }

  /** The seat above was told that the outage begun at `since` began: kept with it while it is still the one waiting, else taken back now. */
  told(agentId: string, since: number, told: Told): void {
    const state = this.seats.get(agentId);
    if (state?.limitedSince !== since || state.stopped) return this.withdraw(told);
    state.told = told;
    this.save();
  }

  /** The seat's state goes; the word of its outage to the seat above is taken back if still unread. */
  private drop(agentId: string): boolean {
    const told = this.seats.get(agentId)?.told;
    const reset = this.stoppedReset(agentId);
    const had = this.seats.delete(agentId);
    if (reset !== undefined) this.waitingChanged?.();
    if (told) this.withdraw(told);
    return had;
  }

  /** What a quota's planned mark carries for the note that shows it. */
  private quotaFields(state: SeatState, lifts: number | undefined, reads: boolean): Partial<Retry> {
    return {
      since: state.limitedSince,
      ends: this.end(state),
      ...(lifts !== undefined ? { lifts } : {}),
      reads,
      ...(state.reset !== undefined ? { reset: state.reset, ...(state.by ? { by: state.by } : {}) } : {}),
    };
  }

  /** The wait of the list at the seat's step, the last one repeating (ms). */
  private wait(state: SeatState): number {
    const list = this.policy.readMinutes;
    return list[Math.min(state.step ?? 0, list.length - 1)] * 60_000;
  }

  /** When the outage ends and the seat is given up (ms). */
  private end(state: SeatState): number {
    return (state.limitedSince ?? 0) + this.policy.limitedMaxHours * 3_600_000;
  }

  /** The next mark of a seat on a quota: the list's next wait, or sooner a minute after the latest reset a reading named, or the time its failure names; never before its floor, nor past the outage's end; null at the end, or where nothing reads the seat's quota and its failure names no time within the outage. A seat that is read is read at its marks whatever reset is named, another sign-in or a person able to bring its quota back sooner. */
  private mark(state: SeatState, now: number, lifts: number | undefined, reads: boolean): number | null {
    const end = this.end(state);
    const reset = state.reset !== undefined && state.reset > now ? state.reset : undefined;
    if (now >= end || (!reads && (lifts === undefined || lifts >= end))) return null;
    const at = reads
      ? Math.min(now + this.wait(state), lifts ?? Infinity, reset === undefined ? Infinity : reset + 60_000)
      : lifts!;
    return Math.min(Math.max(at, now + 60_000, state.floor ?? 0), end);
  }

  /** The seat's recovery state as a due retry handed out found it, while it is still that one and nothing was planned since: no turn worked, no other failure or cut came, and the room has not stopped. */
  private same(retry: Retry): SeatState | undefined {
    const state = this.seats.get(retry.agentId);
    return !this.closed &&
      state &&
      state.resuming &&
      !state.retry &&
      state.attempts === retry.attempt &&
      (retry.kind !== "limited" || state.checking === retry)
      ? state
      : undefined;
  }

  /** Whether the retry handed out still waits as it was left. */
  waitsAsLeft(retry: Retry): boolean {
    return this.same(retry) !== undefined;
  }

  /** The seats waiting on a quota. */
  outages(): Outage[] {
    const out: Outage[] = [];
    for (const [agentId, state] of this.seats)
      if (state.limitedSince !== undefined)
        out.push({
          agentId,
          since: state.episodeSince ?? state.limitedSince,
          failedAt: state.failedAt ?? state.limitedSince,
        });
    return out;
  }

  /** Whether a mark came at or past the end of its outage. */
  ended(retry: Retry, now: number): boolean {
    const state = this.seats.get(retry.agentId);
    return !!state && now >= this.end(state);
  }

  /** A canceled turn settles its task without declaring its quota available. */
  canceled(agentId: string, now: number): void {
    const state = this.seats.get(agentId);
    if (state?.limitedSince === undefined) return this.forget(agentId);
    if (state.stopped?.settlement) return;
    this.stopQuota(agentId, state, now, state.retry?.lifts ?? state.stopped?.tryAfter);
    this.save();
  }

  /** The task is over. Persist the delivery hold separately from work still waiting for a resume. */
  private stopQuota(id: string, state: SeatState, now: number, lifts?: number): void {
    const told = state.told;
    delete state.told;
    delete state.checking;
    delete state.retry;
    delete state.resuming;
    state.episodeSince ??= state.limitedSince;
    state.reset ??= lifts;
    const next = now + this.wait(state);
    state.stopped = {
      checkAt: Math.min(next, Math.max(now + 60_000, state.reset ?? lifts ?? next)),
      tryAfter: state.reset ?? lifts ?? next,
    };
    this.seats.set(id, state);
    if (told) this.withdraw(told);
  }

  /** Stop retrying this task once, retaining the sign-in failure until evidence of recovery. */
  giveUp(retry: Retry, now: number): string | null {
    const state = this.same(retry);
    if (!state) return null;
    const hours = Math.round((now - (state.limitedSince ?? now)) / 360_000) / 10;
    const why =
      state.reset !== undefined && state.reset > now
        ? `its quota comes back only at ${utc(state.reset)}, past the ${this.policy.limitedMaxHours} h the room waits`
        : `its quota was not back after ${hours} h`;
    this.stopQuota(retry.agentId, state, now, retry.lifts);
    state.stopped!.settlement = why;
    this.save();
    return why;
  }

  stopped(agentId: string): boolean {
    return this.seats.get(agentId)?.stopped !== undefined;
  }

  stoppedReset(agentId: string): number | undefined {
    const state = this.seats.get(agentId);
    return state?.stopped ? state.reset : undefined;
  }

  episode(agentId: string): number | undefined {
    const state = this.seats.get(agentId);
    return state?.episodeSince ?? state?.limitedSince;
  }

  /** Reserve one actionable mail on an inconclusive reading. Retries of that delivery retain its ID across restart. */
  trial(agentId: string, id: number, now: number): boolean {
    const stop = this.seats.get(agentId)?.stopped;
    if (!stop || stop.settlement) return false;
    if (!stop.trialAllowed || now < stop.tryAfter || now >= stop.checkAt) return false;
    if (stop.trial !== undefined) return stop.trial === id;
    stop.trial = id;
    this.save();
    return true;
  }

  /** A trial the host explicitly refused can give way to another attempt at the next check. */
  trialRefused(agentId: string, ids: readonly number[], now: number): void {
    const state = this.seats.get(agentId);
    const stop = state?.stopped;
    if (!state || !stop || stop.trial === undefined || !ids.includes(stop.trial)) return;
    delete stop.trial;
    delete stop.trialAllowed;
    stop.tryAfter = Math.max(stop.tryAfter, now + this.wait(state));
    this.save();
  }

  /** Inspect stopped seats at existing quota intervals. Only a passive report can release the whole queue. */
  async inspectStopped(mail: Resumes, marks: QuotaMarks, now: number, log: (line: string) => void): Promise<void> {
    for (const [id, state] of this.seats) {
      const stop = state.stopped;
      if (!stop || this.inspecting.has(id) || (!stop.settlement && now < stop.checkAt)) continue;
      this.inspecting.add(id);
      try {
        if (stop.settlement) {
          const why = stop.settlement;
          await marks.gaveUp(id, why, state.limitedSince!);
          if (this.seats.get(id)?.stopped !== stop) continue;
          delete stop.settlement;
          this.save();
        }
        if (now < stop.checkAt) continue;
        const next = now + this.wait(state);
        const provider = mail.seat(id)?.provider;
        if (!provider) {
          this.forget(id);
          continue;
        }
        const reading = await marks.quota.read(
          { agentId: id, provider, failedAt: state.failedAt!, rowSince: state.episodeSince ?? state.limitedSince! },
          true,
        );
        if (this.seats.get(id)?.stopped !== stop) continue;
        if (reading.state === "open") {
          this.forget(id);
        } else {
          stop.trialAllowed = reading.state === "unknown";
          if (reading.state === "shut") {
            if (reading.resetsAt !== undefined && reading.resetsAt !== state.reset) {
              state.reset = reading.resetsAt;
              this.waitingChanged?.();
            }
            stop.tryAfter = Math.max(next, state.reset ?? stop.tryAfter);
            if (state.reset !== undefined && state.reset > now) stop.tryAfter = state.reset;
          }
          stop.checkAt = Math.min(next, stop.tryAfter > now ? stop.tryAfter : next);
          this.save();
        }
        await mail.deliver?.(id);
      } catch (error) {
        log(`checking the stopped quota of ${id} did not work: ${errorText(error)}`);
      } finally {
        this.inspecting.delete(id);
      }
    }
  }

  /** A read at a mark said the quota is not back, or told nothing: the next mark, or why the seat is given up (the outage's end), or nothing where the outage is no longer the one the mark was for. */
  read(retry: Retry, reading: QuotaReading, now: number): { retry: Retry } | { why: string } | null {
    const state = this.same(retry);
    if (!state) return null;
    state.step = (state.step ?? 0) + 1;
    if (reading.state === "shut" && reading.resetsAt !== undefined) {
      state.reset = reading.resetsAt;
      if (reading.by) state.by = reading.by;
      else delete state.by;
    }
    const at = this.mark(state, now, retry.lifts, true);
    if (at === null) {
      const why = this.giveUp(retry, now);
      return why === null ? null : { why };
    }
    delete state.checking;
    state.retry = { ...retry, at, ...this.quotaFields(state, retry.lifts, true) };
    delete state.retry.misses;
    delete state.retry.like;
    state.resuming = false;
    this.save();
    return { retry: state.retry };
  }

  /** A resume went out at a mark: the next one goes no sooner than the list's next wait. */
  resumed(retry: Retry, now: number): void {
    const state = this.same(retry);
    if (!state) return;
    delete state.checking;
    state.step = (state.step ?? 0) + 1;
    state.floor = now + this.wait(state);
    this.save();
  }

  /** A like seat's turn worked: a seat waiting on the same quota is resumed at the next sweep, unless its floor holds it; whether it is. */
  wake(agentId: string, now: number, failedAt?: number): boolean {
    const state = this.seats.get(agentId);
    if (failedAt !== undefined && state?.failedAt !== failedAt) return false;
    if (state?.stopped && !state.stopped.settlement) {
      this.forget(agentId);
      return true;
    }
    if (!state?.retry || state.retry.kind !== "limited" || now < (state.floor ?? 0)) return false;
    state.retry = { ...state.retry, at: now, like: true };
    this.save();
    return true;
  }

  /** The app cut a turn of the seat: one that stopped its work (its session closed under the turn, the app restarted, or a reloaded session took it) is resumed like a passing fault, keeping `cause` for the resumed turn, or given up after the tries; null for a cut that left it working, a turn another superseded going on in that one. */
  cut(agentId: string, cut: TurnCut, now: number, cause?: CutCause): Failure | null {
    if (!STOPS.has(cut)) return null;
    if (this.stopped(agentId)) {
      this.canceled(agentId, now);
      return null;
    }
    const state = this.seats.get(agentId) ?? { attempts: 0 };
    const of = this.policy.delaysSeconds.length;
    const merged = cause ? mergeCut(state.cut, cause) : state.cut;
    if (state.attempts >= of) {
      this.drop(agentId);
      this.save();
      return { gaveUpAfter: state.attempts, kind: "cut", ...(merged ? { abandoned: merged } : {}) };
    }
    state.attempts += 1;
    state.resuming = false;
    if (merged) state.cut = merged;
    else delete state.cut;
    state.retry = {
      agentId,
      at: now + this.policy.delaysSeconds[state.attempts - 1] * 1000,
      attempt: state.attempts,
      of,
      kind: "cut",
      message: "its session closed in the middle of the turn",
    };
    this.seats.set(agentId, state);
    this.save();
    return { retry: state.retry };
  }

  /** The RESUME mail of a retry handed out is stored, before its delivery runs: the retry needs keeping no more, and only the turn that mail opens inherits a cut turn's cause. */
  sent(retry: Retry, mailId: number): void {
    const state = this.same(retry);
    if (!state) return;
    delete state.checking;
    if (state.cut && retry.kind === "cut") state.cut = { ...state.cut, resumeMailId: mailId };
    this.save();
  }

  /** The cut turn's cause when `wakeIds` carries the RESUME mail sent for it; null for any other turn. */
  cutFor(agentId: string, wakeIds: readonly number[]): CutCause | null {
    const cut = this.seats.get(agentId)?.cut;
    return cut?.resumeMailId !== undefined && wakeIds.includes(cut.resumeMailId) ? cut : null;
  }

  /** Whether mail for the seat waits: a resume is planned or went out, and no turn has worked since. */
  holding(agentId: string): boolean {
    const state = this.seats.get(agentId);
    return !!state && (!!state.retry || !!state.resuming);
  }

  /** The seat finished a turn, or is gone: nothing is held against it. */
  forget(agentId: string): void {
    if (this.drop(agentId)) this.save();
  }

  /** The retry waiting for a seat, if any. */
  pending(agentId: string): Retry | undefined {
    return this.seats.get(agentId)?.retry;
  }

  /** How many retries wait for their time, none taken. */
  waiting(): number {
    let count = 0;
    for (const state of this.seats.values()) if (state.retry) count += 1;
    return count;
  }

  /** The retries whose time has come; each is handed out once. */
  due(now: number): Retry[] {
    const out: Retry[] = [];
    for (const state of this.seats.values()) {
      if (!state.retry || state.retry.at > now) continue;
      out.push(state.retry);
      state.checking = state.retry;
      delete state.retry;
      state.resuming = true;
    }
    if (out.length > 0) this.save();
    return out;
  }

  /** A retry that could not be carried out, kept for later: each miss in a row doubles the wait, up to a ceiling. */
  postpone(retry: Retry, now: number): void {
    const state = this.seats.get(retry.agentId);
    if (!this.waitsAsLeft(retry) || !state) return;
    delete state.checking;
    const misses = (retry.misses ?? 0) + 1;
    state.retry = { ...retry, misses, at: now + Math.min(MISS_WAIT_MS * 2 ** (misses - 1), MISS_WAIT_MAX_MS) };
    this.save();
  }

  /** The room's stores close: a retry handed out whose resume was not stored is the next start's to hand out again, as it stands. */
  close(): void {
    this.closed = true;
  }

  private save(): void {
    if (this.owned()) writeJson(this.file, Object.fromEntries(this.seats));
  }
}

/** The part of the mail engine a resume needs. */
export interface Resumes {
  deliver?(agentId: string): Promise<void>;
  recipientStatus(agentId: string): Promise<Liveness>;
  seat(agentId: string): { role: string; provider: string } | undefined;
  post(
    mail: {
      from: { agentId: string; role: "system" };
      to: string;
      priority: "action";
      signal: string;
      subject: string;
      body: string;
      needs: "nothing";
      plain?: boolean;
      urgent?: boolean;
    },
    onStored?: (mail: { id: number }) => void,
  ): Promise<unknown>;
}

/** What the room gives the marks of a quota: the reader of a seat's quota, the word to the seat above or the person when a seat is given up on it (`why` in words for them), and the note a planned mark now reads as. */
export interface QuotaMarks {
  quota: Pick<QuotaReader, "read">;
  gaveUp(agentId: string, why: string, taskSince: number): Promise<void>;
  noted(retry: Retry): void;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Starts again the seats whose retry has come due, when they still are as the failure left them; a quota's mark reads the quota first where its seat's row has a read. */
export async function resumeDue(
  recovery: Recovery,
  mail: Resumes,
  now: number,
  log: (line: string) => void,
  marks: QuotaMarks,
): Promise<void> {
  for (const retry of recovery.due(now)) {
    try {
      if (retry.kind === "limited") await markDue(recovery, mail, retry, now, marks);
      else await resumeOne(recovery, mail, retry, now);
    } catch (error) {
      log(`resuming ${retry.agentId} did not work, it is tried again later: ${errorText(error)}`);
      recovery.postpone(retry, now);
    }
  }
  await recovery.inspectStopped(mail, marks, now, log);
}

/** A quota's mark for a seat at rest: past the outage's end it is given up; else it is resumed where a like seat's turn worked, its failure's time has come or nothing reads its quota, and otherwise only on a reading that its sign-in serves again, the seat still at rest in the same outage; a reading that says no plans the next mark. A seat in a turn is left to that turn's end. */
async function markDue(recovery: Recovery, mail: Resumes, retry: Retry, now: number, marks: QuotaMarks): Promise<void> {
  const id = retry.agentId;
  const status = await mail.recipientStatus(id);
  if (!recovery.waitsAsLeft(retry)) return;
  if (status === "unknown") return recovery.postpone(retry, now);
  if (status === "gone") return recovery.forget(id);
  if (status !== "idle") return;
  if (recovery.ended(retry, now)) {
    recovery.giveUp(retry, now);
    return;
  }
  const provider = mail.seat(id)?.provider ?? "";
  const come = retry.lifts !== undefined && now >= retry.lifts;
  if (!retry.like && !come) {
    // nothing reads this row's quota and the time its failure named has not come: the mark has nothing to do
    if (!readable(provider)) {
      recovery.giveUp(retry, now);
      return;
    }
    const outage = recovery.outages().find((one) => one.agentId === id);
    const row = rowOf(provider);
    const rowSince = Math.min(
      ...recovery
        .outages()
        .filter((one) => rowOf(mail.seat(one.agentId)?.provider) === row)
        .map((one) => one.since),
    );
    const reading = await marks.quota.read({ agentId: id, provider, failedAt: outage?.failedAt ?? now, rowSince });
    if (reading.state !== "open") {
      const next = recovery.read(retry, reading, now);
      if (next && "retry" in next) marks.noted(next.retry);
      return;
    }
    // the read took time: a turn that worked meanwhile, an archive or a rotation wins
    if ((await mail.recipientStatus(id)) !== "idle" || !recovery.waitsAsLeft(retry)) return;
  }
  recovery.resumed(retry, now);
  await post(mail, retry);
}

/** Posts the resume to one seat that is at rest; a seat that is gone, at work again or no longer waiting on this retry needs none. */
async function resumeOne(recovery: Recovery, mail: Resumes, retry: Retry, now: number): Promise<void> {
  const status = await mail.recipientStatus(retry.agentId);
  if (!recovery.waitsAsLeft(retry)) return;
  if (status === "unknown") return recovery.postpone(retry, now);
  // a seat that is gone needs no resume, and nothing is kept for it
  if (status === "gone") return recovery.forget(retry.agentId);
  if (status !== "idle") return;
  await post(mail, retry, ({ id }) => recovery.sent(retry, id));
}

/** The resume itself: it goes alone, past the mail held for the seat, so if the service still refuses nothing more is spent on a turn that fails. */
async function post(mail: Resumes, retry: Retry, onStored?: (mail: { id: number }) => void): Promise<void> {
  const plain = unaware(mail.seat(retry.agentId)?.role);
  await mail.post(
    {
      from: ROOM_SENDER,
      to: retry.agentId,
      priority: "action",
      signal: "RESUME",
      subject:
        retry.kind === "cut"
          ? "RESUME: your last turn was cut off when its session closed"
          : "RESUME: your last turn stopped on the model service, not on your work",
      body: resumeText(retry, plain),
      needs: "nothing",
      plain: true,
      urgent: true,
    },
    onStored,
  );
}

const clock = (at: number) => new Date(at).toTimeString().slice(0, 5);

/** A time a person reads: its clock, with its day where it is not today. */
function stamp(at: number): string {
  const day = new Date(at).toDateString();
  return day === new Date().toDateString() ? clock(at) : `${day.slice(4, 10)} ${clock(at)}`;
}

/** A time a seat reads, as its mail headers write theirs. */
const utc = (at: number): string => seatTime(new Date(at).toISOString());

/** How the room writes a time for its reader: `next` the time of its own next step, `named` one a failure or a reading named. */
interface Clocks {
  next(at: number): string;
  named(at: number): string;
}

/** A seat reads every time in its mail headers' form, whatever the host's zone. */
export const SEAT_CLOCKS: Clocks = { next: utc, named: utc };

/** A person reads the host's clock, a named time with its day where it is not today. */
export const PERSON_CLOCKS: Clocks = { next: clock, named: stamp };

/** What the seat reads when the room starts it again; `plain` for a seat told nothing of the room. */
function resumeText(retry: Retry, plain: boolean): string {
  const cause =
    retry.kind === "limited"
      ? "Your last turn stopped because the model service was out of quota for this seat"
      : retry.kind === "cut"
        ? "Your last turn was cut off when its session closed, not by your work"
        : `Your last turn stopped on an error of the model service, not on your work ("${retry.message}")`;
  const count = retry.kind === "limited" ? "" : ` This is try ${retry.attempt} of ${retry.of}.`;
  const owed = plain ? "" : ": your Owner still expects the report of that turn";
  return `${cause}. Nothing you did is lost${owed}. Look at the tree and at your last step first, then continue where you stopped.${count}`;
}

/** The word to the seat above when a seat's wait on its quota begins: `seat` as a mail names it, `service` its provider and model, or its provider alone where the model cannot be read; the time its failure named said only where it falls before the outage's end. */
export function quotaWord(retry: Retry, seat: string, service: string): { subject: string; body: string } {
  const ends = retry.ends ?? retry.at;
  const named =
    retry.lifts === undefined
      ? "Its failure named no time for the quota's return: until you archive it, the room starts it again by itself when it learns the quota is back"
      : retry.lifts < ends
        ? `Its failure named ${utc(retry.lifts)} for the quota's return: until you archive it, the room starts it again by itself at that time, or sooner if it learns the quota is back`
        : `Its failure named ${utc(retry.lifts)} for the quota's return, later than the room waits: until you archive it, the room starts it again by itself if it learns sooner that the quota is back`;
  return {
    subject: `QUOTA: ${seat}: out of quota, the room waits for it`,
    body: `Its last turn stopped on the model service's quota for \`${service}\`, not on its work. ${named}; its report then comes to you as any turn's does. The room waits for it until ${utc(ends)} at the longest; if it gives the seat up, it tells you.`,
  };
}

/** How a waiting retry reads, its times on the clocks of its reader (the seat list's seat, the person's list's person): for a quota, when the room looks next or resumes it, or, where that is the outage's end, until when it waits, and the reset time with who named it, or that none is named. */
export function retryNote(retry: Retry, clocks: Clocks): string {
  if (retry.kind === "limited") {
    const resumes = !retry.reads || retry.like || (retry.lifts !== undefined && retry.at >= retry.lifts);
    const named =
      retry.reset !== undefined
        ? `${retry.by ?? "a read of its quota"} names ${clocks.named(retry.reset)} for its reset`
        : retry.lifts !== undefined
          ? `its failure named ${clocks.named(retry.lifts)}`
          : "no reset time is named";
    // at the outage's end the room gives the seat up, with no read and no resume
    const next =
      retry.at >= (retry.ends ?? Infinity)
        ? "waits for its quota until"
        : resumes
          ? "resumes it at"
          : "looks at its quota again at";
    return `out of quota; the room ${next} ${clocks.next(retry.at)}; ${named}`;
  }
  return retry.kind === "cut"
    ? `its last turn was cut off when its session closed; the room resumes it at ${clocks.next(retry.at)}, try ${retry.attempt} of ${retry.of}`
    : `its last turn failed on a service error; the room resumes it at ${clocks.next(retry.at)}, try ${retry.attempt} of ${retry.of}`;
}
