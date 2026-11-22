import config from "../../shared/mail.json";
import { STEERED_CUT, type Delivery, type Message } from "./store";
import { clip } from "../excerpt";

/** What a seat reads of a mail: one tagged block per mail, and one line per mail in a list. */

/** `from`: the sender as this reader sees it; `chars`: how much of the body is shown; `now`: when it reaches its reader, in ms, absent for a mail looked up. */
export interface Shown {
  message: Message;
  delivery?: Pick<Delivery, "kind" | "state" | "quiet" | "how">;
  from: string;
  chars?: number;
  now?: number;
}

/** Whether its reader may have had this mail before: an earlier delivery of it was cut off, or a stop cut away the turn it was handed into. */
const sentAgain = (delivery: Shown["delivery"]) => delivery?.state === "sending" || delivery?.how === STEERED_CUT;

/** A header value as one line, with what would end the header written as entities. */
const attribute = (value: string) =>
  value
    .replace(/\s+/g, " ")
    .trim()
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
/** A time as `YYYY-MM-DD HH:MM`. */
export const clock = (at: string) => at.slice(0, 16).replace("T", " ");

/** How long a mail waited before it reached its reader, when that is past `lateMinutes`; null when it came in time or was looked up. */
function waited(message: Message, now: number | undefined): string | null {
  const minutes = now === undefined ? 0 : Math.round((now - Date.parse(message.at)) / 60_000);
  if (!(minutes > config.lateMinutes)) return null;
  if (minutes < 120) return `${minutes} min`;
  return minutes < 2880 ? `${Math.round(minutes / 60)} h` : `${Math.round(minutes / 1440)} d`;
}

/** A seat as a mail names it: its name where it has one, role, the start of its id, its title without the role tag. */
export function seatLabel(seat: { role: string; agentId: string; title: string | null; name?: string }): string {
  const title = (seat.title ?? "").replace(/^\[[^\]]*\]\s*/, "").trim();
  const who = `${seat.role} ${seat.agentId.slice(0, 8)}`;
  return `${seat.name ? `${seat.name}, ${who}` : who}${title ? `: ${title}` : ""}`;
}

/** A body as its block holds it: what would open or close a block is the sender's text, so its bracket is written as an entity. */
export const blockBody = (body: string): string => body.trim().replace(/<(\/?mail)\b/gi, "&lt;$1");

/** The body as a reader gets it: whole, or cut where its inbox shows the rest, which names each seat as this reader knows it. */
function shownBody(message: Message, chars: number | undefined): string {
  const body = blockBody(message.body);
  if (chars === undefined || body.length <= chars) return body;
  return `${body.slice(0, chars).trimEnd()}\n[cut at ${chars} of ${body.length} characters; seatwork_inbox \`id: ${message.id}\` shows it whole]`;
}

/** One mail as a tagged block: its header values on one line, when it was sent and how long it waited if late among them, its body cut where its inbox takes over. */
export function envelope({ message, delivery, from, chars, now }: Shown): string {
  const late = waited(message, now);
  const marks = [
    `id="${message.id}"`,
    `at="${clock(message.at)} UTC"`,
    `from="${attribute(from)}"`,
    `subject="${attribute(message.subject)}"`,
    `needs="${message.needs}"`,
    `thread="${attribute(message.thread)}"`,
    ...(delivery && delivery.kind !== "to" ? [`as="${delivery.kind}"`] : []),
    ...(message.why ? [`note="${attribute(message.why)}"`] : []),
    ...(message.files.length > 0 ? [`files="${attribute(message.files.join(", "))}"`] : []),
    ...(late ? [`waited="${late}"`] : []),
    ...(sentAgain(delivery) ? [`repeat="an earlier delivery was cut off; if you handled it, do nothing"`] : []),
  ];
  return `<mail ${marks.join(" ")}>\n${shownBody(message, chars)}\n</mail>`;
}

const ROOM_TAGS = ["<mail ", "<knowledge>"];

/** A prompt with the mail and the room's notes it carried taken out: what is left was typed to the seat. */
export function withoutMail(prompt: string): string {
  const kept = prompt
    .replace(/<mail\s[^>]*>[\s\S]*?\n<\/mail>/g, "")
    .replace(/<knowledge>[\s\S]*?\n<\/knowledge>/g, "")
    // a prompt the app cut short ends inside the room's block: the rest of that block is the room's too
    .replace(/<mail\s[\s\S]*$|<knowledge>[\s\S]*$/, "");
  // a cut that falls inside the tag itself leaves its start
  const tag = kept.lastIndexOf("<");
  const end = tag >= 0 && ROOM_TAGS.some((one) => one.startsWith(kept.slice(tag))) ? kept.slice(0, tag) : kept;
  return end.trim();
}

const SUBJECT_CHARS = 80;

/** The subject the room makes of a mail's body when its sender wrote none: the body's first line, clipped. */
export function subjectOf(body: string): string {
  return clip(body.trim().split("\n")[0] ?? "", SUBJECT_CHARS);
}

/** One mail as a seat told nothing of the room reads it, whole, as it has no inbox and no mail of the room's is its to open: the words and the files they name, a subject its sender wrote after its signal heading the body, the room's notices only their body, and how long ago it was written when it comes late. */
function plainly({ message, delivery, now }: Shown, fromRoom: boolean): string {
  const subject = message.subject.replace(/^\W+/, "");
  const signal = message.signal;
  const heading =
    fromRoom || message.subject === subjectOf(message.body)
      ? ""
      : (signal && subject.startsWith(signal) ? subject.slice(signal.length).replace(/^\W+/, "") : subject).trim();
  const body = message.body.trim();
  const again = sentAgain(delivery) ? ["(sent again: if you handled this already, do nothing)"] : [];
  const late = waited(message, now);
  if (late) again.push(`(written ${late} ago)`);
  const files = message.files.length > 0 ? `Files: ${message.files.join(", ")}` : "";
  return [...again, heading && !body.startsWith(heading) ? heading : "", body, files].filter(Boolean).join("\n\n");
}

/** How a reader is written mail: one mail alone, and what stands between two in one prompt; plain for a seat told nothing of the room (`fromRoom`: whether a mail is the room's own), else tagged. */
export interface Writing {
  one(mail: Shown): string;
  between: string;
}

/** The way a seat told nothing of the room (`plain`) or a seat of the room is written mail. */
export function writing(plain: boolean, fromRoom: (message: Message) => boolean): Writing {
  return plain
    ? { one: (mail) => plainly(mail, fromRoom(mail.message)), between: "\n\n---\n\n" }
    : { one: envelope, between: "\n\n" };
}

/** Several mails as one prompt in a reader's way: those that ask the most first, then by age. */
export function written(mails: readonly (Shown & { rank: number })[], way: Writing): string {
  return [...mails]
    .sort((a, b) => a.rank - b.rank || a.message.id - b.message.id)
    .map((mail) => way.one(mail))
    .join(way.between);
}

/** Several mails as one tagged prompt. */
export const digest = (mails: readonly (Shown & { rank: number })[]): string =>
  written(
    mails,
    writing(false, () => false),
  );

/** One mail as a line of a list: who, what, and where it stands. */
export function line(message: Message, from: string, state?: string): string {
  const answered =
    message.needs === "nothing" ? "" : message.answeredBy ? `, answered by #${message.answeredBy}` : ", unanswered";
  const where = state ? ` [${state}]` : "";
  return `#${message.id} ${clock(message.at)} ${from} · ${message.subject} · needs ${message.needs}${answered} · thread ${message.thread}${where}`;
}

/** A thread as its record reads: one entry per mail, oldest first. */
export function threadEntry(message: Message, from: string, to: string): string {
  return `## #${message.id} · ${clock(message.at)} · ${from} → ${to}\n\n**${message.subject}**\n\n${message.body.trim()}\n`;
}
