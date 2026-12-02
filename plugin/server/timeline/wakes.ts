import table from "../../shared/timeline.json";
import { byTime, type Line } from "./store";

/** The timeline's mail to the watching seat: a wake, the lines that woke it with each reason the narrator's reading said as one; a digest, the new lines it has not seen, with its Leads as the room holds them and as the narrator read their courses, or, where those lines all wait for reports in its mail, a pointer to the reports. */

const ITEMS_SHOWN = 20;
const SUBJECT_CHARS = 120;
const SOURCES_SHOWN = 3;

const READINGS: readonly string[] = table.readings;

const hhmmss = (at: string): string => at.slice(11, 19);

const ended = (text: string): string => (/[.!?…]$/.test(text) ? text : `${text}.`);

/** A Lead as a digest tells it: what the room holds of it (whether it is in a turn, its seats open under it) and its course as the narrator read it, null where none was read since its work last closed. */
export interface DigestLead {
  name: string;
  atWork: boolean;
  open: number;
  course: string | null;
}

/** What a digest tells: the lines, oldest first; how many earlier ones wait for a read; the Leads they are about; why it went, null where a wake carries it. */
export interface Digest {
  lines: readonly Line[];
  left: number;
  leads: readonly DigestLead[];
  why: string | null;
}

/** A wake's subject and body, its first `shownMost` lines, at most ITEMS_SHOWN, in the order of their times, each with its time to the second, as the narrator orders a turn's items, the rest counted, and the digest it carries; the subject opens with the TIMELINE notice. */
export function wakeMail(
  lines: readonly Line[],
  reasons: readonly string[],
  digest: Digest | null,
  shownMost = ITEMS_SHOWN,
): { subject: string; body: string } {
  const ordered = byTime(lines);
  const first = ordered[0]?.text ?? "the timeline has news";
  const more = lines.length > 1 ? ` (+${lines.length - 1} more)` : "";
  const subject = `TIMELINE: ${first.slice(0, SUBJECT_CHARS)}${more}`;
  const body: string[] = [];
  const shown = ordered.slice(0, Math.min(shownMost, ITEMS_SHOWN));
  if (shown.length) {
    body.push("Lines:");
    for (const line of shown)
      body.push(
        `- L${line.id} ${hhmmss(line.at)} ${line.name}: ${line.text}${line.mergedCount > 1 ? ` (x${line.mergedCount})` : ""}`,
      );
  }
  const left = lines.length - shown.length;
  if (left > 0) body.push(`${left} more lines woke you; read them with seatwork_timeline do=read.`);
  if (digest) body.push("", "Also new, which wake no one:", ...digestBody(digest), "");
  body.push(
    `Woken by: ${reasons.map((reason) => (READINGS.includes(reason) ? `${reason} (${table.reading})` : reason)).join(", ")}.`,
  );
  return { subject, body: body.join("\n") };
}

/** How many new lines a digest tells, and about whom. */
function newLines(digest: Digest): string {
  const count = digest.lines.length + digest.left;
  return `${count} new line${count === 1 ? "" : "s"} about ${digest.leads.map((lead) => lead.name).join(", ")}`;
}

/** A digest as its own mail: the subject says how many lines and about whom, the body ends with why it went. */
export function digestMail(digest: Digest): { subject: string; body: string } {
  return {
    subject: `TIMELINE: ${newLines(digest)}`.slice(0, SUBJECT_CHARS + 10),
    body: [...digestBody(digest), "", `Sent because ${digest.why ?? "lines wait"}.`].join("\n"),
  };
}

/** A digest that rides on a turn opening for another reason, marked as the timeline's: the same lines and Leads, saying it came with this turn. */
export function ridingDigest(digest: Digest): string {
  return [
    `TIMELINE: ${newLines(digest)} came with this turn, as they waited when it opened:`,
    ...digestBody(digest),
  ].join("\n");
}

/** The quiet reports a digest's lines wait for, by the Lead each came from, as their mail ids, oldest first. */
export type DigestReports = readonly { lead: string; mails: readonly number[] }[];

/** A digest whose lines all wait for quiet reports to reach its reader, as its own mail: it holds no line, names each report by its id, and claims none of them read. */
export function pointerMail(reports: DigestReports, why: string | null): { subject: string; body: string } {
  const leads = reports.map((one) => one.lead).join(", ");
  return {
    subject: `TIMELINE: new lines about ${leads} rest on reports waiting in your mail`.slice(0, SUBJECT_CHARS + 10),
    body: [
      "The new lines rest only on these reports and mail you have; the reports wait in your mail, and seatwork_inbox reads one by its id:",
      ...reports.map((one) => `- ${one.lead}: ${one.mails.map((mail) => `m${mail}`).join(", ")}`),
      "",
      `Sent because ${why ?? "lines wait"}.`,
    ].join("\n"),
  };
}

/** A digest's lines, each with its time, Lead, who tells it and its sources, then what is left and each Lead: the room's fact of it, then its course as read. */
function digestBody(digest: Digest): string[] {
  const body = digest.lines.map((line) => {
    const by = READINGS.includes(line.kind) ? "the narrator" : "the room";
    const marks = line.truncated ? ["truncated"] : [];
    const more = line.sources.length > SOURCES_SHOWN ? ` +${line.sources.length - SOURCES_SHOWN}` : "";
    const sources = line.sources.length ? ` [${line.sources.slice(0, SOURCES_SHOWN).join(", ")}${more}]` : "";
    return `- L${line.id} ${line.at.slice(11, 16)} ${line.name}, by ${by}${marks.length ? ` (${marks.join(", ")})` : ""}: ${line.text}${sources}`;
  });
  if (digest.left > 0)
    body.push(
      `${digest.left} later line${digest.left === 1 ? "" : "s"} wait for the next digest; seatwork_timeline do=read shows them now.`,
    );
  body.push("Leads:");
  for (const lead of digest.leads)
    body.push(
      `- ${lead.name}: ${lead.atWork ? "at work" : "at rest"}, ${lead.open} seat${lead.open === 1 ? "" : "s"} under it open. Course, ${table.reading}: ${ended(lead.course ?? "none stated since its work last closed")}`,
    );
  return body;
}
