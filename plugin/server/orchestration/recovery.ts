import type { SeatState as Liveness, TurnCut, TurnOutcome } from "../host";
import { readJson, writeJson } from "../persisted";
import { ROOM_SENDER } from "../coordination/address";
import { unaware } from "../../shared/workflow";
import { acpAgent, type AcpAgent, type FailureKind } from "../../shared/harness";
import { parseSeat } from "./seats";

/** A failed turn: a quota is waited out, a service error tried again, the rest told to the Owner. */

/** What an ACP agent's profile tells of its failures (shared/acp-agents.json, `failures`). */
export type FailureWords = AcpAgent["failures"];

/** How a failed turn is mended; `silentMinutes` absent or 0: a seat gone silent in its turn is named to nobody. */
export interface RecoveryPolicy {
  delaysSeconds: number[];
  limitedMinutes: number;
  limitedMaxHours: number;
  silentMinutes?: number;
}

/** A resume planned for a seat: when, which try of how many, and the failure it answers; `cut` is a turn its closing session took; `since` and `lifts`, for a quota: when it began, and when its message says it lifts. */
interface Retry {
  agentId: string;
  at: number;
  attempt: number;
  of: number;
  kind: FailureKind | "cut";
  message: string;
  misses?: number;
  since?: number;
  lifts?: number;
}

type Outcome = { retry: Retry } | { gaveUpAfter: number; kind: FailureKind | "cut" };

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

/** A failure of an ACP agent's seat, by its profile alone: its code, then the sentence its message starts with, else a passing fault. */
function byProfile(words: FailureWords, message: string, code?: string): FailureKind {
  if (code && Object.hasOwn(words.codes, code)) return words.codes[code];
  return words.sentences.find((one) => message.trimStart().startsWith(one.starts))?.kind ?? "service";
}

/** The failure words of the ACP agent a provider's seat runs on; undefined for a seat of any other harness. */
export function failureWords(provider: string): FailureWords | undefined {
  const agent = parseSeat(provider)?.agent;
  return agent ? acpAgent(agent)?.failures : undefined;
}

/** A turn's end as the room reads it: a completed turn of an ACP agent whose final text starts with one of its profile's failure sentences failed, that text its error, as the agent ends such a turn as any other. */
export function failedByWords<T extends { seat: { provider: string }; outcome: TurnOutcome; text: string }>(end: T): T {
  const words = failureWords(end.seat.provider);
  if (end.outcome.kind !== "completed" || !words?.sentences.some((one) => end.text.trimStart().startsWith(one.starts)))
    return end;
  return { ...end, outcome: { kind: "failed", error: end.text } };
}

/** What a failure is: a quota (with the time its message says it lifts), a refused account or prompt, or a passing fault; for an ACP agent's seat by its profile's `words`; else told by the kind of error its harness names (Claude Code's, by the fork's S9) where it is one the room knows, else by the message's words, as with a code of upstream's own. */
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

/** `resuming`: its resume went out and no turn has worked since. */
interface SeatState {
  attempts: number;
  limitedSince?: number;
  retry?: Retry;
  resuming?: boolean;
}

const STOPS: ReadonlySet<TurnCut> = new Set(["closed", "restarted", "reloaded"]);

/** The resumes the room plans for seats whose turn failed or was cut off, kept on disk across restarts; an unreadable file starts empty, a seat left failed being seen by its Owner's next look. */
export class Recovery {
  private readonly seats = new Map<string, SeatState>();

  constructor(
    private readonly file: string,
    private readonly policy: RecoveryPolicy,
  ) {
    for (const [agentId, state] of Object.entries(readJson<Record<string, SeatState>>(file, {})))
      this.seats.set(agentId, state);
  }

  /** A turn failed with `message` and, where its harness names one, the kind of error `code`, read by an ACP agent's profile's `words` where the seat is one: the retry the room plans, or after how many tries it gives the seat up. */
  failed(agentId: string, message: string, now: number, code?: string, words?: FailureWords): Outcome {
    const state = this.seats.get(agentId) ?? { attempts: 0 };
    const { kind, liftsAt: lifts } = classify(message, now, code, words);
    const of = this.policy.delaysSeconds.length;
    let at: number | null = null;
    state.resuming = false;
    if (kind === "limited") {
      state.limitedSince ??= now;
      const last = state.limitedSince + this.policy.limitedMaxHours * 3_600_000;
      // knocked on every few minutes, not only at the time named: a quota restored by hand is found
      const wanted = Math.min(lifts ?? Infinity, now + this.policy.limitedMinutes * 60_000);
      if (now < last) at = Math.min(Math.max(wanted, now + 60_000), last);
    } else if (kind === "service" && state.attempts < of) {
      state.attempts += 1;
      at = now + this.policy.delaysSeconds[state.attempts - 1] * 1000;
    }
    if (at === null) {
      this.seats.delete(agentId);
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
      ...(kind === "limited" ? { since: state.limitedSince, ...(lifts ? { lifts } : {}) } : {}),
    };
    this.seats.set(agentId, state);
    this.save();
    return { retry: state.retry };
  }

  /** The app cut a turn of the seat: one that stopped its work (its session closed under the turn, the app restarted, or a reloaded session took it) is resumed like a passing fault, or given up after the tries; null for a cut that left it working, a turn another superseded going on in that one. */
  cut(agentId: string, cut: TurnCut, now: number): Outcome | null {
    if (!STOPS.has(cut)) return null;
    const state = this.seats.get(agentId) ?? { attempts: 0 };
    const of = this.policy.delaysSeconds.length;
    if (state.attempts >= of) {
      this.seats.delete(agentId);
      this.save();
      return { gaveUpAfter: state.attempts, kind: "cut" };
    }
    state.attempts += 1;
    state.resuming = false;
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

  /** Whether mail for the seat waits: a resume is planned or went out, and no turn has worked since. */
  holding(agentId: string): boolean {
    const state = this.seats.get(agentId);
    return !!state && (!!state.retry || !!state.resuming);
  }

  /** The seat finished a turn, or is gone: nothing is held against it. */
  forget(agentId: string): void {
    if (this.seats.delete(agentId)) this.save();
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
      delete state.retry;
      state.resuming = true;
    }
    if (out.length > 0) this.save();
    return out;
  }

  /** A retry that could not be carried out, kept for later: each miss in a row doubles the wait, up to a ceiling. */
  postpone(retry: Retry, now: number): void {
    const state = this.seats.get(retry.agentId);
    if (!state) return;
    const misses = (retry.misses ?? 0) + 1;
    state.retry = { ...retry, misses, at: now + Math.min(MISS_WAIT_MS * 2 ** (misses - 1), MISS_WAIT_MAX_MS) };
    this.save();
  }

  private save(): void {
    writeJson(this.file, Object.fromEntries(this.seats));
  }
}

/** The part of the mail engine a resume needs. */
export interface Resumes {
  recipientStatus(agentId: string): Promise<Liveness>;
  seat?(agentId: string): { role: string } | undefined;
  post(mail: {
    from: { agentId: string; role: "system" };
    to: string;
    priority: "action";
    signal: string;
    subject: string;
    body: string;
    needs: "nothing";
    plain?: boolean;
    urgent?: boolean;
  }): Promise<unknown>;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Starts again the seats whose retry has come due, when they still are as the failure left them. */
export async function resumeDue(
  recovery: Recovery,
  mail: Resumes,
  now: number,
  log: (line: string) => void = () => {},
): Promise<void> {
  for (const retry of recovery.due(now)) {
    try {
      await resumeOne(recovery, mail, retry, now);
    } catch (error) {
      log(`resuming ${retry.agentId} did not work, it is tried again later: ${errorText(error)}`);
      recovery.postpone(retry, now);
    }
  }
}

/** Posts the resume to one seat that is at rest; a seat that is gone or at work again needs none. */
async function resumeOne(recovery: Recovery, mail: Resumes, retry: Retry, now: number): Promise<void> {
  const status = await mail.recipientStatus(retry.agentId);
  if (status === "unknown") recovery.postpone(retry, now);
  // a seat that is gone needs no resume, and nothing is kept for it
  if (status === "gone") recovery.forget(retry.agentId);
  if (status !== "idle") return;
  const plain = unaware(mail.seat?.(retry.agentId)?.role);
  // it goes alone, past the mail held for the seat: if the service still refuses, nothing more is spent on a turn that fails
  await mail.post({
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
  });
}

const clock = (at: number) => new Date(at).toTimeString().slice(0, 5);

/** What the seat reads when the room starts it again; `plain` for a seat told nothing of the room. */
function resumeText(retry: Retry, plain: boolean): string {
  const cause =
    retry.kind === "limited"
      ? "Your last turn stopped because the model service was out of quota for this seat"
      : retry.kind === "cut"
        ? "Your last turn was cut off when its session closed, not by your work"
        : `Your last turn stopped on an error of the model service, not on your work ("${retry.message}")`;
  const count = retry.kind === "limited" ? "" : ` This is try ${retry.attempt} of ${retry.of}.`;
  const owed = plain ? "" : ", and nobody was told: your Owner still expects the report of that turn";
  return `${cause}. Nothing you did is lost${owed}. Look at the tree and at your last step first, then continue where you stopped.${count}`;
}

/** How a waiting retry reads in the Owner's view of its seats. */
export function retryNote(retry: Retry): string {
  if (retry.kind === "limited")
    return `out of quota; the room tries it again at ${clock(retry.at)}${retry.lifts ? `, the service names ${clock(retry.lifts)}` : ""}`;
  return retry.kind === "cut"
    ? `its last turn was cut off when its session closed; the room resumes it at ${clock(retry.at)}, try ${retry.attempt} of ${retry.of}`
    : `its last turn failed on a service error; the room resumes it at ${clock(retry.at)}, try ${retry.attempt} of ${retry.of}`;
}
