import { ACCEPT } from "../signals";
import { shownWords } from "./names";

/** The seats under an orchestrating seat, as one text it reads in a single call. */

export interface SeatRow {
  agentId: string;
  role: string;
  name?: string;
  title: string | null;
  depth: number;
  status: string;
  waiting: boolean;
  updatedAt: string | null;
  turnStartedAt: string | null;
  heldMail: number;
  heldSince?: string;
  heldForRound?: { reports: number; dueAt: string };
  owes?: { asks: number; oldestAt: string };
  retry: string | null;
  failed: boolean;
  error: string | null;
  contextTokens: number | null;
  costUsd: number | null;
  lastSignal: string | null;
  rejected: number;
}

/** What the caller's project spent on the UTC day, in all and by role, beside its daily cap; a cap field left out is no cap. */
export interface ProjectSpend {
  usd: number;
  turns: number;
  byRole: { role: string; usd: number }[];
  cap: { dailyUsd?: number; dailyTurns?: number } | null;
}

/** A seat of a project as the room's records hold it, in the list a removal answers with: whether the app listed it open at the removal, and the day the room learned of its archive, which may be later than the archive (ISO, absent while not). */
export interface HadSeat {
  role: string;
  name?: string;
  title: string | null;
  depth: number;
  open: boolean;
  archived?: string;
}

const HAD_MOST = 12;

/** The head of a seat's line in a list of seats: its place in the nesting, its role and its name where it has one. */
const lineHead = (row: { role: string; name?: string; depth: number }) =>
  `${"  ".repeat(row.depth)}- ${row.role}${row.name ? ` ${row.name}` : ""}`;

const turnsOf = (n: number) => `${n} turn${n === 1 ? "" : "s"}`;

/** The line of what the caller's project spent today, beside its cap. */
function spendLine(spend: ProjectSpend): string {
  const caps = [
    spend.cap?.dailyUsd !== undefined ? `$${spend.cap.dailyUsd.toFixed(2)}` : null,
    spend.cap?.dailyTurns !== undefined ? turnsOf(spend.cap.dailyTurns) : null,
  ].filter((cap) => cap !== null);
  const roles = spend.byRole.map(({ role, usd }) => `${role} $${usd.toFixed(2)}`).join(", ");
  const capped = caps.length ? `of a daily cap of ${caps.join(" and ")}` : "with no daily cap";
  return `Your project spent $${spend.usd.toFixed(2)} over ${turnsOf(spend.turns)} today (UTC), ${capped}${roles ? `: ${roles}` : ""}.`;
}

const minutesSince = (at: string | null, now: number) =>
  at ? Math.max(0, Math.floor((now - Date.parse(at)) / 60_000)) : null;

/** What a seat is doing, in words: at work, waiting, failed, or at rest, and for how long; a planned retry is said in place of the failure it answers. */
function state(row: SeatRow, now: number): string {
  if (row.waiting) return "waiting for a permission";
  if (row.status === "running") {
    const inTurn = minutesSince(row.turnStartedAt, now);
    return inTurn === null ? "at work" : `at work for ${inTurn} min`;
  }
  if (row.retry) return row.retry;
  if (row.failed) return row.error ? `its last turn failed: ${row.error}` : "its last turn failed";
  if (row.status !== "idle" && row.status !== "closed") return "starting";
  const rested = minutesSince(row.updatedAt, now);
  return rested === null ? "at rest" : `at rest for ${rested} min`;
}

/** A seat's line: its place in the nesting, its title and id, what it is doing, and what it spent, signalled and holds. */
function seatLine(row: SeatRow, now: number): string {
  const parts = [row.title ?? "(no title)", row.agentId, state(row, now)];
  if (row.contextTokens !== null) parts.push(`context ${Math.round(row.contextTokens / 1000)}K tokens`);
  if (row.costUsd !== null) parts.push(`$${row.costUsd.toFixed(2)}`);
  if (row.lastSignal) parts.push(`last turn ended with ${row.lastSignal}`);
  if (row.rejected > 0)
    parts.push(`${row.rejected} rejection${row.rejected === 1 ? "" : "s"} since its last ${ACCEPT}`);
  if (row.heldMail > 0) {
    const waited = minutesSince(row.heldSince ?? null, now);
    parts.push(
      `${row.heldMail} mail${row.heldMail === 1 ? "" : "s"} held for it${waited === null ? "" : `, the oldest for ${waited} min`}`,
    );
  }
  if (row.heldForRound) {
    const { reports, dueAt } = row.heldForRound;
    const due = Math.max(0, Math.ceil((Date.parse(dueAt) - now) / 60_000));
    parts.push(`${reports} report${reports === 1 ? "" : "s"} held for a round, due in ${due} min`);
  }
  if (row.owes)
    parts.push(
      `owes ${row.owes.asks === 1 ? "an answer" : `${row.owes.asks} answers`}, the oldest for ${minutesSince(row.owes.oldestAt, now)} min`,
    );
  return `${lineHead(row)} ${parts.join(" · ")}`;
}

const atWorkOf = (rows: readonly SeatRow[]) => rows.filter((row) => row.status === "running" && !row.waiting).length;

/** One line per seat, nested by depth, under a head line that counts them, and a last line of what the caller's project spent today. */
export function describeSeats(rows: readonly SeatRow[], now: number, spend: ProjectSpend | null = null): string {
  const spent = spend ? [spendLine(spend)] : [];
  if (rows.length === 0) return ["No seat you launched is open.", ...spent].join("\n");
  return [
    `${rows.length} open seat${rows.length === 1 ? "" : "s"} under you, ${atWorkOf(rows)} at work.`,
    ...rows.map((row) => seatLine(row, now)),
    ...spent,
  ].join("\n");
}

/** A project's open seats, as a tree. */
export interface ProjectSeats {
  name: string;
  rows: readonly SeatRow[];
}

/** Every open project seat, under a head line that counts them, then by project, each project's name over its seats nested by depth; a project with none is left out. */
export function describeProjectSeats(groups: readonly ProjectSeats[], now: number): string {
  const shown = groups.filter((group) => group.rows.length > 0);
  const rows = shown.flatMap((group) => group.rows);
  if (rows.length === 0) return "No project seat is open.";
  return [
    `${rows.length} open project seat${rows.length === 1 ? "" : "s"}, ${atWorkOf(rows)} at work.`,
    ...shown.flatMap((group) => [`${group.name}:`, ...group.rows.map((row) => `  ${seatLine(row, now)}`)]),
  ].join("\n");
}

/** A removed project's seats in the room's records, given in tree order, each under the seat it reported to: the first twelve taken level by level, each with its shown title, marked open, or archived on or before the day the room learned of the archive where that UTC day is earlier than `now`'s, then the rest counted by role; none told as none the room holds, kept `keepDays` days. */
export function describeHad(project: string, rows: readonly HadSeat[], now: number, keepDays: number): string {
  if (rows.length === 0)
    return `The room holds no seat record of ${project}; a seat archived more than about ${keepDays} days ago may no longer be in its records.`;
  const today = new Date(now).toISOString().slice(0, 10);
  const shown = new Set(
    rows
      .map((row, at) => ({ row, at }))
      .sort((a, b) => a.row.depth - b.row.depth || a.at - b.at)
      .slice(0, HAD_MOST)
      .map(({ row }) => row),
  );
  const lines = rows
    .filter((row) => shown.has(row))
    .map((row) => {
      const words = shownWords(row.title);
      const day = row.archived?.slice(0, 10);
      const mark = row.open ? " (open)" : day && day < today ? ` (archived on or before ${day})` : "";
      return `${lineHead(row)}${words ? ` "${words}"` : ""}${mark}`;
    });
  const rest = new Map<string, number>();
  for (const row of rows) if (!shown.has(row)) rest.set(row.role, (rest.get(row.role) ?? 0) + 1);
  const counted = [...rest].sort((a, b) => b[1] - a[1]).map(([role, n]) => `${n} ${role}`);
  return [
    `Seats of ${project} in the room's records, each under the seat it reported to:`,
    ...lines,
    ...(counted.length ? [`- and ${rows.length - shown.size} more in the records: ${counted.join(", ")}`] : []),
  ].join("\n");
}
