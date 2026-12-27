import mailConfig from "../../shared/mail.json";
import { unaware } from "../../shared/workflow";
import type { MailStore } from "../coordination/store";
import { QUIET } from "../signals";

/** Which text is a seat's brief: the room reads none of its words, only which mail started the seat's turns. */

const BRIEF_MAILS = 50;

/** A brief in force as the room built it: the prompt the seat was created with, whole up to the bound of a brief, the mails from above that started its turns, oldest first, each as the seat reads it, and how many older ones were left out for length. */
export interface Brief {
  first: string;
  mails: string[];
  left: number;
}

/** The brief a line of the room's seat log holds, as the room reads it back; null where the line logged none. */
export function loggedBrief(value: unknown): Brief | null {
  const brief = value as { first?: unknown; mails?: unknown; left?: unknown } | null | undefined;
  if (!brief || typeof brief.first !== "string" || !Array.isArray(brief.mails)) return null;
  return { first: brief.first, mails: brief.mails.map(String), left: Number(brief.left) || 0 };
}

/** One mail as it stands in a brief: its subject, without its signal for a seat that reads none, then its words. */
const asWritten = (mail: { signal: string; subject: string; body: string }, plain: boolean): string => {
  const subject =
    plain && mail.signal && mail.subject.startsWith(mail.signal)
      ? mail.subject.slice(mail.signal.length).replace(/^\W+/, "")
      : mail.subject;
  return [`### Later: ${subject.trim()}`, mail.body.trim()].filter(Boolean).join("\n");
};

/** The brief a seat works to: the brief the room built for it at a rotation, else the first of the prompts its history holds, then every mail from a seat above it that started one of its turns, in order; the newest of them, BRIEF_MAILS at most, while the whole stays within the bound of a brief, the first prompt always whole, and the rest counted as left out; that bound is the one a brief is held to when a seat is opened. */
export function briefInForce(
  mail: Pick<MailStore, "briefing"> | null,
  seat: { agentId: string; role: string; brief?: Brief },
  prompts: readonly string[] | null,
): Brief | null {
  const prompt = prompts?.[0];
  const first = seat.brief?.first ?? (prompt === undefined ? null : cut(prompt));
  if (first === null) return null;
  const { mails: newest, total } = mail?.briefing(seat.agentId, BRIEF_MAILS, [...QUIET]) ?? { mails: [], total: 0 };
  const before = seat.brief?.mails ?? [];
  const all = [...before, ...newest.reverse().map((one) => asWritten(one, unaware(seat.role)))];
  const mails: string[] = [];
  let used = first.length;
  for (const one of [...all].reverse()) {
    if (used + one.length > mailConfig.bodyChars) break;
    mails.unshift(one);
    used += one.length;
  }
  return { first, mails, left: (seat.brief?.left ?? 0) + before.length + total - mails.length };
}

/** A brief as its seat reads it: the first prompt, then the mails, with a line for those left out. */
export function briefText(brief: Brief): string {
  const left =
    brief.left > 0
      ? `(${brief.left} earlier mail${brief.left === 1 ? "" : "s"} from above ${brief.left === 1 ? "is" : "are"} left out for length)`
      : null;
  return [brief.first, left, ...brief.mails].filter(Boolean).join("\n\n");
}

/** A first prompt past the bound of a brief ends there, and says it was cut. */
const cut = (text: string): string =>
  text.length <= mailConfig.bodyChars
    ? text
    : `${text.slice(0, mailConfig.bodyChars).trimEnd()}\n[cut by the room at ${mailConfig.bodyChars} characters]`;
