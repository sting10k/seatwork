import table from "../../shared/timeline.json";
import { DECIDES, verdictOf } from "../signals";
import type { MailItem, Named } from "./episodes";
import type { NewLine } from "./store";

/** Lines the room writes from facts it already holds as data: a Lead's verdicts, asks owed past their time, spend since an acceptance. No text is read for meaning. */

const EVENTS = table.events as Record<FactEvent, boolean>;
const SUBJECT_CHARS = 200;

/** A fact the room holds as data of a seat's work: see shared/timeline.json's events. */
export type FactEvent = keyof typeof table.events;

/** What fact lines are written against: who a seat is and the Lead it works under. */
export interface FactContext {
  at: string;
  named(seat: string): Named;
  leadOf(seat: string): Named | null;
}

/** A fact line about a seat: `departs` when it shows the work going other than its Lead said, `knownTo` the seats that were told it. */
function fact(
  about: Named,
  text: string,
  departs: boolean,
  sources: string[],
  at: string,
  knownTo: readonly string[],
): NewLine {
  return {
    at,
    seat: about.seat,
    name: about.name,
    role: about.role,
    text,
    sources,
    reasonVerified: null,
    byCode: true,
    kind: "fact",
    tier: departs ? "now" : "store",
    truncated: false,
    model: null,
    knownTo: [...new Set(knownTo)],
  };
}

/** The fact lines a project's new mail makes, and the Leads whose acceptance resets what their work spent. */
export function factLines(mails: readonly MailItem[], context: FactContext): { lines: NewLine[]; accepted: string[] } {
  const lines: NewLine[] = [];
  const accepted: string[] = [];
  for (const mail of mails) {
    const sources = [`mail:${mail.id}#0`];
    const subject = mail.subject.slice(0, SUBJECT_CHARS);
    const verdict = verdictOf(mail.signal);
    const lead = verdict ? context.leadOf(mail.sender) : null;
    if ((verdict !== "accepted" && verdict !== "returned") || !lead || lead.seat !== mail.sender) continue;
    for (const to of mail.to)
      lines.push(
        fact(
          lead,
          `${lead.name} sent ${mail.signal} to ${context.named(to).name}: ${subject}`,
          false,
          sources,
          mail.at,
          [lead.seat, to],
        ),
      );
    if (verdict === "accepted") accepted.push(lead.seat);
  }
  return { lines, accepted };
}

/** Whether a mail a Lead sent up asks for an answer the timeline keeps track of. */
export const isAsk = (mail: Pick<MailItem, "signal" | "needs">): boolean =>
  DECIDES.has(mail.signal) || mail.needs === "decision";

/** The line for an ask a Lead sent that waited past its time unanswered, known to the seats it went to. */
export function overdueLine(mail: MailItem, lead: Named, to: string, minutes: number, at: string): NewLine {
  return fact(
    lead,
    `${lead.name}'s ${mail.signal} m${mail.id} to ${to} has waited ${minutes} min unanswered: ${mail.subject.slice(0, SUBJECT_CHARS)}`,
    true,
    [`mail:${mail.id}#0`],
    at,
    [mail.sender, ...mail.to],
  );
}

/** The line for what a Lead's work spent since its last acceptance, a stored fact for a cost or history question that wakes no one. */
export function spendLine(lead: Named, usd: number, since: string, accepted: boolean, at: string): NewLine {
  const hours = Math.max(0, (Date.parse(at) - Date.parse(since)) / 3_600_000);
  return fact(
    lead,
    `${lead.name}'s work spent ${usd.toFixed(2)} USD in ${hours.toFixed(1)} h since ${accepted ? "its last ACCEPT" : "the timeline began counting it"}`,
    false,
    [],
    at,
    [],
  );
}

/** The line for a fact the room holds of a seat's work, about `about`, known to the seats `knownTo`. */
export function eventLine(
  event: FactEvent,
  about: Named,
  text: string,
  sources: readonly string[],
  at: string,
  knownTo: readonly string[],
): NewLine {
  return fact(about, text.slice(0, table.factChars), EVENTS[event], [...sources], at, knownTo);
}
