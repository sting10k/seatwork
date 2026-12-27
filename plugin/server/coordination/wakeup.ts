import config from "../../shared/mail.json";
import { MailError, ROOM_SENDER } from "./address";
import { WAKE } from "../signals";
import type { NewMail } from "./engine";
import type { Repeat, WakeUp } from "./store";

/** Timed wake-ups: a request read against the settings, and the WAKE mail a wake-up becomes when it falls due. */

/** What a seat asked for: a time, as an ISO time with its zone or as minutes from now, or a period and how many times, and a note. */
export interface WakeAsk {
  at?: unknown;
  inMinutes?: unknown;
  everyMinutes?: unknown;
  times?: unknown;
  note?: unknown;
}

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const MOST_AT_CHARS = 40;
const SUBJECT_NOTE_CHARS = 100;
const ZONED = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i;
const given = (value: unknown) => value !== undefined && value !== null && String(value).trim() !== "";

/** An ISO time with a zone as milliseconds; NaN for any other text and for a day the month does not have. */
function parseZoned(text: string): number {
  if (text.length > MOST_AT_CHARS || !ZONED.test(text)) return NaN;
  const [year, month, day] = text.slice(0, 10).split("-").map(Number);
  const calendar = new Date(Date.UTC(year, month - 1, day));
  return calendar.getUTCMonth() === month - 1 && calendar.getUTCDate() === day ? Date.parse(text) : NaN;
}

/** The UTC time a request names, as ISO text; refused when it is unreadable, under the minimum ahead or past the horizon. */
export function dueOf(ask: WakeAsk, now: Date): string {
  const earliest = now.getTime() + config.wake.minMinutes * MINUTE_MS;
  const latest = now.getTime() + config.wake.maxDays * DAY_MS;
  const window = {
    now: now.toISOString(),
    earliest: new Date(earliest).toISOString(),
    latest: new Date(latest).toISOString(),
  };
  if (given(ask.at) && given(ask.inMinutes))
    throw new MailError("INVALID_ARGUMENT", "give `at` or `in_minutes`, not both");
  let due: number;
  if (given(ask.at)) {
    due = parseZoned(String(ask.at).trim());
    if (Number.isNaN(due))
      throw new MailError(
        "INVALID_ARGUMENT",
        "`at` is an ISO time with its zone, such as 2026-10-16T09:00:00Z or 2026-10-16T09:00:00+07:00; or give `in_minutes`",
        window,
      );
  } else if (given(ask.inMinutes)) {
    const minutes = typeof ask.inMinutes === "number" ? ask.inMinutes : Number(String(ask.inMinutes));
    if (!Number.isFinite(minutes))
      throw new MailError("INVALID_ARGUMENT", "`in_minutes` is a number of minutes from now", window);
    due = now.getTime() + Math.round(minutes * MINUTE_MS);
  } else
    throw new MailError(
      "INVALID_ARGUMENT",
      "give `at` (an ISO time with its zone, such as 2026-10-16T09:00:00Z) or `in_minutes`",
      window,
    );
  if (due < earliest || due > latest)
    throw new MailError(
      "INVALID_ARGUMENT",
      `a wake-up is at least ${config.wake.minMinutes} minute${config.wake.minMinutes === 1 ? "" : "s"} and at most ${config.wake.maxDays} days from now; give a time between earliest and latest`,
      window,
    );
  return new Date(due).toISOString();
}

/** Whether a request asks for a wake-up that repeats. */
export const repeats = (ask: WakeAsk): boolean => given(ask.everyMinutes) || given(ask.times);

/** The repeat a request asks for, none fired yet: a period of at least the shortest, and a whole number of times whose last falls within the days a wake-up lasts; undefined for a wake-up set once. */
export function repeatOf(ask: WakeAsk): Repeat | undefined {
  if (!repeats(ask)) return undefined;
  const { minMinutes: least, maxDays } = config.wake;
  const span = maxDays * 1440;
  if (given(ask.at) || given(ask.inMinutes)) {
    const gave = [given(ask.everyMinutes) ? "`every_minutes`" : "", given(ask.times) ? "`times`" : ""].filter(Boolean);
    throw new MailError(
      "INVALID_ARGUMENT",
      `${gave.join(" and ")} set a wake-up that repeats, due every \`every_minutes\` from now: give no \`at\` or \`in_minutes\` with ${gave.length > 1 ? "them" : "it"}`,
    );
  }
  const every = Number(ask.everyMinutes);
  if (!Number.isInteger(every) || every < least || every > span)
    throw new MailError(
      "INVALID_ARGUMENT",
      `\`every_minutes\` is a whole number from ${least} to ${span}, the ${maxDays} days a wake-up lasts`,
    );
  const times = Number(ask.times);
  if (!Number.isInteger(times) || times < 1)
    throw new MailError("INVALID_ARGUMENT", "`times` is a whole number, 1 or more");
  const fits = Math.floor(span / every);
  if (times > fits)
    throw new MailError(
      "INVALID_ARGUMENT",
      `a wake-up lasts ${maxDays} days from when it is set: every ${every} minutes, \`times\` is ${fits} at most`,
      { times: fits },
    );
  return { every, times, fired: 0 };
}

/** A repeating wake-up's first due time after `now`, given one at or before it: its due times are whole periods apart, so a late look does not move them. */
export function nextDue(due: string, every: number, now: Date): string {
  const period = every * MINUTE_MS;
  const from = Date.parse(due);
  return new Date(from + period * (Math.floor((now.getTime() - from) / period) + 1)).toISOString();
}

/** The line a repeating wake-up's WAKE ends with: which of how many it is and how to stop it, or that it is the last, by its times or by the days a wake-up lasts. */
export function repeatLine(id: number, repeat: Repeat, last: "times" | "days" | null): string {
  const which = `Wake-up #${id} repeats: this is ${repeat.fired + 1} of ${repeat.times}`;
  if (last === "times") return `${which}, the last.`;
  if (last === "days") return `${which}, the last: its ${config.wake.maxDays} days end before the next.`;
  return `${which}; \`unwake\` #${id} stops it.`;
}

/** The note of a request as it is kept, trimmed; empty for none. */
export const noteText = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/** The note of a request, which must be given; its length is held where the call is read, as a mail's body is. */
export function noteOf(value: unknown): string {
  const note = noteText(value);
  if (!note)
    throw new MailError("INVALID_ARGUMENT", "give a `note`: what you do when the wake-up comes, in a sentence");
  return note;
}

/** The room's mail that wakes `seat` with `body` under the note's subject: the one posted when a wake-up falls due, and the one its note is held as when it is set. */
export const wakeMail = (seat: string, note: string, body: string): NewMail => ({
  from: ROOM_SENDER,
  to: seat,
  priority: "action",
  signal: WAKE,
  subject: wakeSubject(note),
  body,
  needs: "nothing",
  plain: true,
});

/** The subject of a WAKE mail: the first line of its note, cut short. */
export const wakeSubject = (note: string): string =>
  `${WAKE}: ${note.split("\n")[0].trim().slice(0, SUBJECT_NOTE_CHARS)}`;

/** The body of a WAKE mail: its note, and who set it when another seat did. */
export const wakeBody = (wake: WakeUp, by: string): string =>
  by === "you" ? wake.note : `${wake.note}\n\nSet by ${by}.`;
