import { join } from "node:path";
import config from "../../shared/mail.json";
import { SQL_DIR } from "../paths";
import { readPersisted, writeJson } from "../persisted";
import { Sqlite, keptOutOfGit, type Row } from "../sqlite";
import { noteSettled, type Settled, type SettledLine } from "./archive";
import { keptNote } from "./header";

/** A project's mail in SQLite: messages, how each recipient stands with them, what happened. */

export type Needs = "nothing" | "reply" | "decision";
export type Priority = "blocking" | "action" | "fyi";
export type Kind = "to" | "cc" | "team";
type State = "kept" | "queued" | "sending" | "delivered" | "read" | "bounced" | "replaced" | "withdrawn";

const SETTLED_STATES = config.settled as readonly State[];

export interface Message {
  id: number;
  at: string;
  thread: string;
  replyTo: number | null;
  sender: string;
  senderRole: string;
  signal: string;
  subject: string;
  body: string;
  file: string | null;
  files: string[];
  needs: Needs;
  why: string;
  answeredAt: string | null;
  answeredBy: number | null;
}

export interface Delivery {
  seat: string;
  kind: Kind;
  priority: Priority;
  state: State;
  quiet: boolean;
  down: boolean;
  urgent: boolean;
  round: string | null;
  heldUntil: string | null;
  deliveredAt: string | null;
  how: string | null;
}

/** A message as one recipient holds it. */
export type Held = Message & Delivery;

export type NewMessage = Pick<Message, "sender" | "senderRole" | "signal" | "subject" | "body" | "needs"> &
  Partial<Pick<Message, "thread" | "replyTo" | "files" | "why">> & {
    fingerprint: string;
    key?: string | null;
  };

type NewDelivery = Pick<Delivery, "seat" | "kind" | "priority"> &
  Partial<Pick<Delivery, "state" | "quiet" | "down" | "urgent" | "round" | "heldUntil" | "how">>;

/** One line of what was posted, as room stats read it; `signal` is empty for a mail pruned since. */
export interface PostedLine {
  at: string;
  id: string;
  from: string;
  to: string;
  priority: string;
  signal: string;
  subject: string;
}

/** A wake-up not yet due: `by` asked at `at` for `seat` to be woken at `due`, a UTC ISO time, with `note`; `repeat` for a seat's own that repeats. */
export interface WakeUp {
  id: number;
  seat: string;
  by: string;
  at: string;
  due: string;
  note: string;
  repeat?: Repeat;
}

/** A wake-up that repeats: a WAKE due every `every` minutes from when it was set, `times` at most, `fired` of them sent. */
export interface Repeat {
  every: number;
  times: number;
  fired: number;
}

/** A wake-up that fired and whose WAKE mail, `mail`, still waits unread: `seat` the seat that mail waits for now, `by` the seat that set it, that one where it set it for itself. */
export type FiredWake = Omit<WakeUp, "note" | "repeat"> & { mail: number };

/** The answer to a request for a wake-up: the one now waiting, and whether it was waiting already. */
export type WakeAdded = { wake: WakeUp; repeat: boolean };

export interface Hit {
  id: number;
  at: string;
  thread: string;
  sender: string;
  subject: string;
  snippet: string;
}

export const DRAFT = "draft";
export const TAKEN = "taken";
export const READ_FIRST = "read-first";
export const CANCELED = "canceled";
export const REFUSED = "delivery-failed";
export const GONE = "reader-gone";
export const PASSED = "passed";
export const NOW = "now";
export const IN_TURN = "in-turn";
export const STEERED = "steered";
export const STEERED_CUT = "steered-cut";

const MESSAGE = `m.id, m.at, m.thread, m.reply_to, m.sender, m.sender_role, m.signal, m.subject, m.body,
  m.file, m.files, m.needs, m.why, m.answered_at, m.answered_by`;
const DELIVERY = `d.seat, d.kind, d.priority, d.state, d.quiet, d.down, d.urgent, d.round, d.held_until,
  d.delivered_at, d.how`;
const WAKEUP = "id, seat, by, at, due, note, every, times, fired";
const WAKE_COPY = "wakeups.json";
const RECLAIM_PAGES = 4000;
const LINEAGE_MOST = 16;
const MAX_ID = Number.MAX_SAFE_INTEGER;
const LIVE = `EXISTS (SELECT 1 FROM deliveries l WHERE l.message_id = m.id AND l.state NOT IN ('replaced', 'withdrawn', 'bounced'))`;
const OWED = `m.needs <> 'nothing' AND m.answered_at IS NULL AND m.sender_role <> 'system'
  AND d.kind = 'to' AND d.state IN ('delivered', 'read')`;
const SEEN_BY = `(m.sender IN (SELECT value FROM json_each(?1))
  OR EXISTS (SELECT 1 FROM deliveries s WHERE s.message_id = m.id AND s.seat IN (SELECT value FROM json_each(?1))))`;

/** The clause that the delivery at `alias` is a report held back from going out: kept, or taken to go out. */
const heldAt = (alias: string) =>
  `(${alias}.state = 'kept' OR (${alias}.state = 'withdrawn' AND ${alias}.how = '${TAKEN}'))`;

/** The clause that leaves out a mail whose delivery to the seat at `?<seat>` is a report held for its round until after `?<now>`. */
const notHeldFor = (seat: number, now: number) =>
  `NOT EXISTS (SELECT 1 FROM deliveries r WHERE r.message_id = m.id AND r.seat = ?${seat} AND r.state = 'queued' AND r.held_until > ?${now})`;

const toMessage = (row: Row): Message => ({
  id: Number(row.id),
  at: String(row.at),
  thread: String(row.thread),
  replyTo: row.reply_to === null ? null : Number(row.reply_to),
  sender: String(row.sender),
  senderRole: String(row.sender_role),
  signal: String(row.signal),
  subject: String(row.subject),
  body: String(row.body),
  file: (row.file as string | null) ?? null,
  files: JSON.parse(String(row.files)) as string[],
  needs: row.needs as Needs,
  why: String(row.why),
  answeredAt: (row.answered_at as string | null) ?? null,
  answeredBy: row.answered_by === null ? null : Number(row.answered_by),
});

const toDelivery = (row: Row): Delivery => ({
  seat: String(row.seat),
  kind: row.kind as Kind,
  priority: row.priority as Priority,
  state: row.state as State,
  quiet: row.quiet === 1,
  down: row.down === 1,
  urgent: row.urgent === 1,
  round: (row.round as string | null) ?? null,
  heldUntil: (row.held_until as string | null) ?? null,
  deliveredAt: (row.delivered_at as string | null) ?? null,
  how: (row.how as string | null) ?? null,
});

const toHeld = (row: Row): Held => ({ ...toMessage(row), ...toDelivery(row) });

const toWakeUp = (row: Row): WakeUp => ({
  id: Number(row.id),
  seat: String(row.seat),
  by: String(row.by),
  at: String(row.at),
  due: String(row.due),
  note: String(row.note),
  ...(row.every === null || row.every === undefined
    ? {}
    : { repeat: { every: Number(row.every), times: Number(row.times), fired: Number(row.fired) } }),
});

/** The repeat of a wake-up as its copy holds it; undefined, a wake-up set once, for anything else. */
function repeatOf(value: unknown): Repeat | undefined {
  const { every, times, fired } = (value ?? {}) as Record<string, unknown>;
  const count = (n: unknown, least: number): n is number => Number.isSafeInteger(n) && (n as number) >= least;
  return count(every, 1) && count(times, 0) && count(fired, 0) && fired < times ? { every, times, fired } : undefined;
}

/** A search safe to hand to FTS5: the first `searchWords` words, each quoted, the last open to a longer word; a query's cost grows with the square of its words. */
function ftsQuery(text: string): string {
  const words = (text.match(/[\p{L}\p{N}_-]+/gu) ?? []).slice(0, config.searchWords);
  return words.map((word, index) => `"${word}"${index === words.length - 1 ? "*" : ""}`).join(" ");
}

function databaseIn(dir: string): string {
  return join(keptOutOfGit(dir), "mail.db");
}

/** A project's mail store: `folder` holds its database, its mail files and its journal; `soonest` is the due time of its soonest wake-up, null for none, read at its opening and after each change of its wake-ups. */
export class MailStore extends Sqlite {
  private soonest: string | null;

  constructor(
    readonly folder: string,
    busyTimeoutMs: number,
    private readonly now: () => Date = () => new Date(),
  ) {
    super(databaseIn(folder), {
      busyTimeoutMs,
      scripts: join(SQL_DIR, "mail"),
      name: "the mail store",
      now,
      reclaims: true,
    });
    try {
      this.soonest = this.soonestDue();
    } catch (error) {
      // no one holds a store whose opening failed, and an open handle keeps Windows from setting its file aside
      try {
        this.close();
      } catch {
        // the error that failed the opening is the one to tell
      }
      throw error;
    }
  }

  /** The due time of the soonest wake-up waiting, by its index; null for none. */
  private soonestDue(): string | null {
    return this.row<{ due: string | null }>("SELECT min(due) AS due FROM wakeups")?.due ?? null;
  }

  /** Whether a wake-up here is due at `now`, read from memory, so a look with none due reads nothing. */
  dueBy(now: string): boolean {
    return this.soonest !== null && this.soonest <= now;
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  /** Writes one line of what happened; every caller is inside a write. */
  private event(kind: string, messageId: number | null, seat: string | null, detail?: unknown, at?: string): void {
    this.run(
      "INSERT INTO events (at, kind, message_id, seat, detail) VALUES (?, ?, ?, ?, ?)",
      at ?? this.stamp(),
      kind,
      messageId,
      seat,
      detail === undefined ? null : JSON.stringify(detail),
    );
  }

  /** Notes something about the room's mail that changed no message. */
  note(kind: string, seat: string | null, detail?: unknown): void {
    this.transaction("write", () => this.event(kind, null, seat, detail));
  }

  count(): number {
    return Number(this.row<{ n: number }>("SELECT count(*) AS n FROM messages")?.n ?? 0);
  }

  /** A message and its deliveries in one write; a thread of its own when it joins none. */
  insert(input: NewMessage, deliveries: readonly NewDelivery[], at: string = this.stamp()): Message {
    const subject = input.subject.slice(0, config.subjectChars);
    return this.transaction("write", () => {
      const { lastInsertRowid: id } = this.run(
        `INSERT INTO messages (at, thread, reply_to, sender, sender_role, signal, subject, body, files,
           needs, why, fingerprint, key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        at,
        input.thread ?? "",
        input.replyTo ?? null,
        input.sender,
        input.senderRole,
        input.signal,
        subject,
        input.body,
        JSON.stringify(input.files ?? []),
        input.needs,
        keptNote(input.why ?? ""),
        input.fingerprint,
        input.key ?? null,
      );
      if (!input.thread) this.run("UPDATE messages SET thread = ? WHERE id = ?", `m${id}`, id);
      this.run("INSERT INTO search (rowid, subject, body) VALUES (?, ?, ?)", id, subject, input.body);
      for (const to of deliveries) this.deliver(id, to, { sender: input.sender, subject });
      return this.get(id)!;
    });
  }

  /** Puts back mail read from its files, a report's round and hold with it; a delivery the journal names no settled state for is sent once more. */
  restore(entries: readonly { message: Message; deliveries: readonly NewDelivery[] }[], settled: Settled): number {
    return this.transaction("write", () => {
      for (const { message, deliveries } of entries) {
        const subject = message.subject.slice(0, config.subjectChars);
        this.run(
          `INSERT INTO messages (id, at, thread, reply_to, sender, sender_role, signal, subject, body, file, files,
             needs, why, fingerprint, answered_at, answered_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
          message.id,
          message.at,
          message.thread,
          message.replyTo ?? null,
          message.sender,
          message.senderRole,
          message.signal,
          subject,
          message.body,
          message.file,
          JSON.stringify(message.files ?? []),
          message.needs,
          keptNote(message.why ?? ""),
          settled.answers.get(message.id)?.at ?? message.answeredAt ?? null,
          settled.answers.get(message.id)?.by ?? message.answeredBy ?? null,
        );
        this.run("INSERT INTO search (rowid, subject, body) VALUES (?, ?, ?)", message.id, subject, message.body);
        for (const to of deliveries) {
          // settled in the journal stays settled; any other is sent again as a possible repeat
          const state = settled.states.get(`${message.id}|${to.seat}`) ?? "sending";
          this.run(
            "INSERT INTO deliveries (message_id, seat, kind, priority, state, quiet, down, round, held_until, delivered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            message.id,
            to.seat,
            to.kind,
            to.priority,
            state,
            to.quiet ? 1 : 0,
            to.down ? 1 : 0,
            state === "sending" ? (to.round ?? null) : null,
            state === "sending" ? (to.heldUntil ?? null) : null,
            state === "sending" ? null : message.at,
          );
          // the record of what was posted comes back with the mail, at the mail's own time
          this.event(
            "posted",
            message.id,
            to.seat,
            { from: message.sender, to: to.seat, subject, priority: to.priority },
            message.at,
          );
        }
      }
      this.event("restored", null, null, { messages: entries.length });
      return entries.length;
    });
  }

  private deliver(id: number, to: NewDelivery, message: Pick<NewMessage, "sender" | "subject">): void {
    this.run(
      `INSERT INTO deliveries (message_id, seat, kind, priority, state, quiet, down, urgent, round, held_until, how)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      to.seat,
      to.kind,
      to.priority,
      to.state ?? "queued",
      to.quiet ? 1 : 0,
      to.down ? 1 : 0,
      to.urgent ? 1 : 0,
      to.round ?? null,
      to.heldUntil ?? null,
      to.how ?? null,
    );
    this.event(to.state === "kept" ? "kept" : "posted", id, to.seat, {
      from: message.sender,
      to: to.seat,
      subject: message.subject,
      priority: to.priority,
    });
  }

  /** One message by id; null when there is none. */
  get(id: number): Message | null {
    const row = this.row(`SELECT ${MESSAGE} FROM messages m WHERE m.id = ?`, id);
    return row ? toMessage(row) : null;
  }

  /** The mail that went out after `id`, oldest first, at most `limit`, with its recipients; a report still kept or taken to go out holds back what follows it, so a reader that keeps its place reads each mail once, as sent. */
  after(id: number, limit: number): (Message & { to: string[] })[] {
    const messages = this.rows(
      `SELECT ${MESSAGE} FROM messages m
       WHERE m.id > ?1
         AND m.id < coalesce((SELECT min(h.message_id) FROM deliveries h INDEXED BY deliveries_held
                              WHERE h.message_id > ?1 AND ${heldAt("h")}), ${MAX_ID})
         AND EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND NOT (d.state = 'replaced' AND d.how = '${DRAFT}'))
       ORDER BY m.id LIMIT ?2`,
      id,
      limit,
    ).map(toMessage);
    if (messages.length === 0) return [];
    const to = new Map<number, string[]>();
    for (const row of this.rows<{ message_id: number; seat: string }>(
      "SELECT message_id, seat FROM deliveries WHERE message_id BETWEEN ? AND ? ORDER BY message_id, seat",
      messages[0].id,
      messages[messages.length - 1].id,
    )) {
      const seats = to.get(row.message_id);
      if (seats) seats.push(row.seat);
      else to.set(row.message_id, [row.seat]);
    }
    return messages.map((message) => ({ ...message, to: to.get(message.id) ?? [] }));
  }

  /** Messages with the seats each went to. */
  private withRecipients(messages: Message[]): (Message & { to: string[] })[] {
    if (messages.length === 0) return [];
    const to = new Map<number, string[]>();
    for (const row of this.rows<{ message_id: number; seat: string }>(
      "SELECT message_id, seat FROM deliveries WHERE message_id IN (SELECT value FROM json_each(?)) ORDER BY message_id, seat",
      JSON.stringify(messages.map((message) => message.id)),
    ))
      to.set(row.message_id, [...(to.get(row.message_id) ?? []), row.seat]);
    return messages.map((message) => ({ ...message, to: to.get(message.id) ?? [] }));
  }

  /** What reached a seat after `after` and up to `until`, by when it was delivered, oldest first, at most `limit`, with its recipients. */
  deliveredTo(seat: string, after: string, until: string, limit: number): (Message & { to: string[] })[] {
    return this.withRecipients(
      this.rows(
        `SELECT ${MESSAGE} FROM deliveries d INDEXED BY deliveries_by_delivery CROSS JOIN messages m ON m.id = d.message_id
         WHERE d.seat = ? AND d.delivered_at IS NOT NULL AND d.delivered_at > ? AND d.delivered_at <= ? AND d.state IN ('delivered', 'read')
         ORDER BY d.delivered_at, d.message_id LIMIT ?`,
        seat,
        after,
        until,
        limit,
      ).map(toMessage),
    );
  }

  /** Whether a mail from one of `senders` that opens a turn was delivered to one of `readers` after `after`. */
  reached(senders: readonly string[], readers: readonly string[], after: string): boolean {
    return (
      this.row(
        `SELECT 1 AS yes FROM deliveries d INDEXED BY deliveries_by_delivery CROSS JOIN messages m ON m.id = d.message_id
         WHERE d.seat IN (SELECT value FROM json_each(?1)) AND d.delivered_at IS NOT NULL AND d.delivered_at > ?3
           AND d.quiet = 0 AND m.sender IN (SELECT value FROM json_each(?2))
         LIMIT 1`,
        JSON.stringify(readers),
        JSON.stringify(senders),
        after,
      ) !== undefined
    );
  }

  /** The mail waiting for a seat, oldest first, at most `limit`, with its recipients. */
  queuedFirst(seat: string, limit: number): (Message & { to: string[] })[] {
    return this.withRecipients(
      this.rows(
        `SELECT ${MESSAGE} FROM deliveries d INDEXED BY deliveries_by_seat CROSS JOIN messages m ON m.id = d.message_id
         WHERE d.seat = ? AND d.state IN ('queued', 'sending') ORDER BY d.message_id LIMIT ?`,
        seat,
        limit,
      ).map(toMessage),
    );
  }

  /** What a seat sent after `id`, oldest first, at most `limit`, with its recipients; a draft it replaced is not mail. */
  sentAfter(sender: string, id: number, limit: number): (Message & { to: string[] })[] {
    return this.withRecipients(
      this.rows(
        `SELECT ${MESSAGE} FROM messages m INDEXED BY messages_by_sender
         WHERE m.sender = ? AND m.id > ?
           AND EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND NOT (d.state = 'replaced' AND d.how = '${DRAFT}'))
         ORDER BY m.id LIMIT ?`,
        sender,
        id,
        limit,
      ).map(toMessage),
    );
  }

  /** The messages after `id` posted at or before `before`, oldest first, at most `limit`, with their recipients. */
  postedUntil(id: number, before: string, limit: number): (Message & { to: string[] })[] {
    return this.withRecipients(
      this.rows(
        `SELECT ${MESSAGE} FROM messages m WHERE m.id > ? AND m.at <= ? ORDER BY m.id LIMIT ?`,
        id,
        before,
        limit,
      ).map(toMessage),
    );
  }

  /** The deliveries of one message, a line per recipient, `held` where it is a report held back from going out, as `after` reads it. */
  deliveries(id: number): (Delivery & { held: boolean })[] {
    return this.rows(
      `SELECT ${DELIVERY}, ${heldAt("d")} AS held FROM deliveries d WHERE d.message_id = ? ORDER BY d.seat`,
      id,
    ).map((row) => ({ ...toDelivery(row), held: row.held === 1 }));
  }

  /** The same text from the same sender since `since`: a retry, not a second mail. */
  duplicate(sender: string, fingerprint: string, since: string): Message | null {
    const row = this.row(
      `SELECT ${MESSAGE} FROM messages m WHERE m.sender = ? AND m.fingerprint = ? AND m.at >= ? AND ${LIVE} ORDER BY m.id LIMIT 1`,
      sender,
      fingerprint,
      since,
    );
    return row ? toMessage(row) : null;
  }

  /** Where `seat`'s delivery of the newest mail a sender posted under a key of its own stands; null where it has none. */
  keyedState(sender: string, key: string, seat: string): State | null {
    const row = this.row<{ state: State }>(
      `SELECT d.state FROM messages m CROSS JOIN deliveries d ON d.message_id = m.id
       WHERE m.sender = ? AND m.key = ? AND d.seat = ? ORDER BY m.id DESC LIMIT 1`,
      sender,
      key,
      seat,
    );
    return row?.state ?? null;
  }

  /** What a sender posted under a key of its own since `since`, with its text's print. */
  byKey(sender: string, key: string, since: string): { message: Message; fingerprint: string } | null {
    const row = this.row(
      `SELECT ${MESSAGE}, m.fingerprint FROM messages m WHERE m.sender = ? AND m.key = ? AND m.at >= ? AND ${LIVE}
       ORDER BY m.id LIMIT 1`,
      sender,
      key,
      since,
    );
    return row ? { message: toMessage(row), fingerprint: String(row.fingerprint) } : null;
  }

  /** What waits for a seat, oldest first: queued, or cut off while it was being sent. */
  queued(seat: string): Held[] {
    return this.rows(
      `SELECT ${MESSAGE}, ${DELIVERY} FROM deliveries d CROSS JOIN messages m ON m.id = d.message_id
       WHERE d.seat = ? AND d.state IN ('queued', 'sending') ORDER BY d.message_id`,
      seat,
    ).map(toHeld);
  }

  /** How many mails wait for each seat that has any, and since when the oldest does; a mail held until a time after `now` is not waiting yet. */
  waiting(now: string): Map<string, { count: number; since: string }> {
    const rows = this.rows<{ seat: string; n: number; since: string }>(
      `SELECT d.seat, count(*) AS n, min(m.at) AS since FROM deliveries d CROSS JOIN messages m ON m.id = d.message_id
       WHERE d.state IN ('queued', 'sending') AND (d.held_until IS NULL OR d.held_until <= ?) GROUP BY d.seat`,
      now,
    );
    return new Map(rows.map((row) => [row.seat, { count: Number(row.n), since: row.since }]));
  }

  /** How many deliveries of the store wait to reach their seats, held ones too. */
  backlog(): number {
    return this.row<{ n: number }>(
      "SELECT count(*) AS n FROM deliveries INDEXED BY deliveries_by_state WHERE state IN ('queued', 'sending')",
    )!.n;
  }

  /** How many mails wait for one seat and since when the oldest does, and how many are held until a time after `now` and the first such time; undefined when there are none. Reads no body. */
  waitingFor(
    seat: string,
    now: string,
  ): { count: number; since: string | null; later: number; due: string | null } | undefined {
    const row = this.row<{ n: number | null; since: string | null; later: number | null; due: string | null }>(
      `SELECT sum(d.held_until IS NULL OR d.held_until <= ?2) AS n,
              min(CASE WHEN d.held_until IS NULL OR d.held_until <= ?2 THEN m.at END) AS since,
              sum(d.held_until > ?2) AS later, min(CASE WHEN d.held_until > ?2 THEN d.held_until END) AS due
       FROM deliveries d CROSS JOIN messages m ON m.id = d.message_id
       WHERE d.seat = ?1 AND d.state IN ('queued', 'sending')`,
      seat,
      now,
    );
    const [count, later] = [Number(row?.n ?? 0), Number(row?.later ?? 0)];
    return count + later > 0 ? { count, since: row!.since, later, due: row!.due } : undefined;
  }

  /** Withdraws as expired mail sent only to be read and unread before `before`; never an ask. */
  expire(before: string): number {
    const stale = this.rows<{ message_id: number; seat: string }>(
      `SELECT d.message_id, d.seat FROM deliveries d CROSS JOIN messages m ON m.id = d.message_id
       WHERE d.state = 'queued' AND d.quiet = 1 AND m.needs = 'nothing' AND m.at < ?`,
      before,
    );
    const bySeat = new Map<string, number[]>();
    for (const { message_id, seat } of stale) {
      const ids = bySeat.get(seat);
      if (ids) ids.push(message_id);
      else bySeat.set(seat, [message_id]);
    }
    for (const [seat, ids] of bySeat) this.mark(seat, ids, "withdrawn", "expired");
    return stale.length;
  }

  /** The threads a seat wrote or was written in, newest first: their last mail and how many they hold. */
  threadsOf(seat: string, limit: number): { thread: string; last: Message; count: number }[] {
    return this.rows<{ thread: string; last: number; n: number }>(
      `SELECT m.thread, max(m.id) AS last, count(*) AS n FROM messages m
       WHERE m.sender = ? OR EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.seat = ?)
       GROUP BY m.thread ORDER BY last DESC LIMIT ?`,
      seat,
      seat,
      limit,
    ).flatMap((row) => {
      const last = this.get(Number(row.last));
      return last ? [{ thread: row.thread, last, count: Number(row.n) }] : [];
    });
  }

  /** Asks answered since `since`: how long each took, in minutes, and how many are still open. */
  replies(since: string): { minutes: number[]; open: number } {
    const answered = this.rows<{ at: string; answered_at: string }>(
      "SELECT at, answered_at FROM messages WHERE needs <> 'nothing' AND answered_at IS NOT NULL AND at >= ?",
      since,
    );
    const open = this.row<{ n: number }>(
      `SELECT count(*) AS n FROM messages m WHERE m.needs <> 'nothing' AND m.answered_at IS NULL AND m.at >= ? AND ${LIVE}`,
      since,
    );
    return {
      minutes: answered.map((row) => (Date.parse(row.answered_at) - Date.parse(row.at)) / 60_000),
      open: Number(open?.n ?? 0),
    };
  }

  /** The refusals of the mail tools since `since`, by code. */
  refusals(since: string): Map<string, number> {
    const rows = this.rows<{ detail: string }>(
      "SELECT detail FROM events INDEXED BY events_by_kind WHERE kind = 'refused' AND at >= ?",
      since,
    );
    const counts = new Map<string, number>();
    for (const row of rows) {
      const code = String((JSON.parse(row.detail) as { code?: unknown }).code ?? "?");
      counts.set(code, (counts.get(code) ?? 0) + 1);
    }
    return counts;
  }

  /** The reports seats wrote before their turn ended, one per seat that has one. */
  kept(sender?: string): Held[] {
    return this.rows(
      `SELECT ${MESSAGE}, ${DELIVERY} FROM deliveries d CROSS JOIN messages m ON m.id = d.message_id
       WHERE d.state = 'kept' AND (?1 IS NULL OR m.sender = ?1) ORDER BY d.message_id`,
      sender ?? null,
    ).map(toHeld);
  }

  /** Moves deliveries of one seat on in their life, `how` noting why (DRAFT: a replaced draft; TAKEN: a report taken to go out; READ_FIRST: news its reader read where it is kept before the mail came; CANCELED: a WAKE whose wake-up was canceled; REFUSED: a text the app refused, kept until it is delivered; NOW: a mail its sender marked for now, waiting to be handed inside its reader's running turn; IN_TURN: one handed there, inside the reader's running turn; STEERED: one the app took by its own send, into the reader's running turn or as its next turn's start; STEERED_CUT: one sent so, or that the app may have taken, that a stop cut away with its turn, to go again with the stop); returns how many changed. */
  mark(seat: string, ids: readonly number[], state: State, how?: string): number {
    if (ids.length === 0) return 0;
    const settled = SETTLED_STATES.includes(state);
    const notes: SettledLine[] = [];
    const moved = this.transaction("write", () => {
      let changed = 0;
      for (const id of ids) {
        const one = this.run(
          `UPDATE deliveries SET state = ?, how = coalesce(?, how), delivered_at = CASE WHEN ? THEN ? ELSE delivered_at END
           WHERE message_id = ? AND seat = ? AND state <> ?`,
          state,
          how ?? null,
          settled ? 1 : 0,
          this.stamp(),
          id,
          seat,
          state,
        ).changes;
        // a delivery already in this state did not move: no event, no line in the journal
        if (one === 0) continue;
        changed += one;
        this.event(how ? `${state}-${how}` : state, id, seat);
        if (settled) notes.push({ id, seat, state, at: this.stamp() });
      }
      return changed;
    });
    this.journal(notes);
    return moved;
  }

  /** The journal is told what the store settled once it is settled: a journal that fails never undoes it. */
  private journal(notes: readonly SettledLine[]): void {
    if (notes.length === 0) return;
    try {
      noteSettled(this.folder, notes);
    } catch (error) {
      console.error(`seatwork: the mail journal of ${this.folder} missed ${notes.length} lines`, error);
    }
  }

  /** A report taken to go out that did not: kept again, as it was before it was taken. */
  keepAgain(id: number): void {
    this.run("UPDATE deliveries SET state = 'kept' WHERE message_id = ? AND state = 'withdrawn'", id);
  }

  /** Puts back as kept every report taken to go out by a process that stopped before it did; returns how many. */
  keepTaken(): number {
    return this.run(`UPDATE deliveries SET state = 'kept' WHERE state = 'withdrawn' AND how = '${TAKEN}'`).changes;
  }

  /** A kept report goes out: it is queued, for `to` when its recipient changed meanwhile, at `shape`'s priority and quietness where it gives them. */
  revive(id: number, to?: string, shape: Partial<Pick<Delivery, "priority" | "quiet">> = {}): void {
    this.transaction("write", () => {
      const message = this.get(id);
      if (!message) return;
      for (const row of this.rows<{ seat: string; priority: string; quiet: number }>(
        "SELECT seat, priority, quiet FROM deliveries WHERE message_id = ? AND state IN ('kept', 'withdrawn')",
        id,
      )) {
        const seat = to ?? row.seat;
        const priority = shape.priority ?? row.priority;
        this.run(
          "UPDATE deliveries SET state = 'queued', seat = ?, priority = ?, quiet = ? WHERE message_id = ? AND seat = ?",
          seat,
          priority,
          shape.quiet === undefined ? row.quiet : Number(shape.quiet),
          id,
          row.seat,
        );
        this.event("posted", id, seat, {
          from: message.sender,
          to: seat,
          subject: message.subject,
          priority,
        });
      }
    });
  }

  /** Changes what a kept or held message says, and what it asks, before it goes out. */
  revise(id: number, change: Partial<Pick<Message, "body" | "why" | "file" | "needs">>): void {
    this.transaction("write", () => {
      if (change.needs !== undefined) this.run("UPDATE messages SET needs = ? WHERE id = ?", change.needs, id);
      if (change.body !== undefined) {
        this.run("UPDATE messages SET body = ? WHERE id = ?", change.body, id);
        this.run("UPDATE search SET body = ? WHERE rowid = ?", change.body, id);
      }
      if (change.why !== undefined) this.run("UPDATE messages SET why = ? WHERE id = ?", keptNote(change.why), id);
      if (change.file !== undefined) this.run("UPDATE messages SET file = ? WHERE id = ?", change.file, id);
    });
  }

  /** Sets how a delivery is held: its round, and until when it starts no turn. */
  hold(id: number, seat: string, round: string | null, heldUntil: string | null): void {
    this.transaction("write", () =>
      this.run(
        "UPDATE deliveries SET round = ?, held_until = ? WHERE message_id = ? AND seat = ?",
        round,
        heldUntil,
        id,
        seat,
      ),
    );
  }

  /** Lifts the hold on a seat's queued reports of a round; returns how many were held. */
  release(seat: string, round: string): number {
    return this.transaction(
      "write",
      () =>
        this.run(
          "UPDATE deliveries SET held_until = NULL WHERE seat = ? AND round = ? AND state = 'queued' AND held_until IS NOT NULL",
          seat,
          round,
        ).changes,
    );
  }

  /** Lifts the hold on every queued report of a round; returns the seats they wait for. */
  releaseRounds(): string[] {
    return this.transaction("write", () => {
      const seats = this.rows<{ seat: string }>(
        "SELECT DISTINCT seat FROM deliveries WHERE state = 'queued' AND held_until IS NOT NULL",
      ).map((row) => row.seat);
      if (seats.length > 0)
        this.run("UPDATE deliveries SET held_until = NULL WHERE state = 'queued' AND held_until IS NOT NULL");
      return seats;
    });
  }

  /** What waits for one seat waits for another: a successor takes its mail, and the wake-ups it holds or set; returns how many mails moved. */
  readdress(from: string, to: string): number {
    const done = this.transaction("write", () => {
      const woken = this.run(
        `UPDATE wakeups SET seat = CASE WHEN seat = ?1 THEN ?2 ELSE seat END, by = CASE WHEN by = ?1 THEN ?2 ELSE by END
         WHERE seat = ?1 OR by = ?1`,
        from,
        to,
      ).changes;
      const moved = this.run(
        `UPDATE deliveries SET seat = ?2 WHERE seat = ?1
           AND (state IN ('queued', 'kept', 'sending') OR (state IN ('delivered', 'read') AND kind = 'to' AND EXISTS (
             SELECT 1 FROM messages m WHERE m.id = deliveries.message_id AND m.needs <> 'nothing' AND m.answered_at IS NULL)))
           AND NOT EXISTS (SELECT 1 FROM deliveries o WHERE o.message_id = deliveries.message_id AND o.seat = ?2)`,
        from,
        to,
      ).changes;
      // kept even when nothing moved: it is the record of which seat `to` replaced
      this.event("readdressed", null, to, { from, moved, woken });
      return { moved, woken };
    });
    if (done.woken > 0) this.copyWakeUps();
    return done.moved;
  }

  /** Of the mail `senders` sent `from`, kind to, the ids `from` never read: waiting, or bounced as `from` was gone (GONE); open asks first, then mail that starts a turn, then the rest, the newest first within each, at most `most`. */
  unreadFrom(from: string, senders: readonly string[], most: number): number[] {
    return this.rows<{ id: number }>(
      `SELECT d.message_id AS id FROM deliveries d INDEXED BY deliveries_by_seat CROSS JOIN messages m ON m.id = d.message_id
       WHERE d.seat = ?1 AND d.state IN ('queued', 'sending', 'bounced') AND (d.state <> 'bounced' OR d.how = '${GONE}')
         AND d.kind = 'to' AND m.sender IN (SELECT value FROM json_each(?2))
       ORDER BY (m.needs <> 'nothing' AND m.answered_at IS NULL) DESC, d.quiet, d.message_id DESC LIMIT ?3`,
      from,
      JSON.stringify(senders),
      most,
    ).map((row) => Number(row.id));
  }

  /** Mail `from` never read waits for `to` instead, each of `ids` that `to` does not hold already, as sent and never delivered; returns the ids that moved. */
  passOn(ids: readonly number[], from: string, to: string): number[] {
    return this.transaction("write", () =>
      ids.filter((id) => {
        const moved = this.run(
          `UPDATE deliveries SET seat = ?3, state = 'queued', how = NULL, delivered_at = NULL
           WHERE message_id = ?1 AND seat = ?2 AND state IN ('queued', 'sending', 'bounced')
             AND NOT EXISTS (SELECT 1 FROM deliveries o WHERE o.message_id = ?1 AND o.seat = ?3)`,
          id,
          from,
          to,
        ).changes;
        if (moved > 0) this.event(PASSED, id, to, { from });
        return moved > 0;
      }),
    );
  }

  /** The seat mail `id` went on to, unread, from `seat`; null where it did not. */
  passedFrom(id: number, seat: string): string | null {
    return (
      this.row<{ seat: string }>(
        `SELECT seat FROM events INDEXED BY events_by_kind
         WHERE kind = '${PASSED}' AND message_id = ? AND json_extract(detail, '$.from') = ? ORDER BY seq DESC LIMIT 1`,
        id,
        seat,
      )?.seat ?? null
    );
  }

  /** Whether `seat` was adopted from `owner`, as this store's record keeps it. */
  adoptedFrom(seat: string, owner: string): boolean {
    return (
      this.row(
        `SELECT 1 AS yes FROM events INDEXED BY events_by_kind
         WHERE kind = 'adopted' AND seat = ? AND json_extract(detail, '$.previous') = ? LIMIT 1`,
        seat,
        owner,
      ) !== undefined
    );
  }

  /** The seats `seat` replaced, its predecessor first, back through the record this store still keeps. */
  replaced(seat: string): string[] {
    const out: string[] = [];
    for (let at = seat; out.length < LINEAGE_MOST;) {
      const row = this.row<{ detail: string }>(
        "SELECT detail FROM events INDEXED BY events_by_kind WHERE kind = 'readdressed' AND seat = ? ORDER BY seq DESC LIMIT 1",
        at,
      );
      const from = row ? (JSON.parse(row.detail) as { from?: unknown }).from : undefined;
      if (typeof from !== "string" || from === seat || out.includes(from)) break;
      out.push(from);
      at = from;
    }
    return out;
  }

  /** Keeps a wake-up, or answers with the one waiting that it repeats: of the same setter, seat, note and period, its time within `sameWithinMs`. */
  addWakeUp(input: Omit<WakeUp, "id">, sameWithinMs: number): WakeAdded {
    const added = this.transaction("write", (): WakeAdded => {
      const due = Date.parse(input.due);
      const same = this.row(
        `SELECT ${WAKEUP} FROM wakeups WHERE seat = ?1 AND due BETWEEN ?2 AND ?3 AND by = ?4 AND note = ?5 AND every IS ?6
         ORDER BY due, id LIMIT 1`,
        input.seat,
        new Date(due - sameWithinMs).toISOString(),
        new Date(due + sameWithinMs).toISOString(),
        input.by,
        input.note,
        input.repeat?.every ?? null,
      );
      if (same) return { wake: toWakeUp(same), repeat: true };
      const { lastInsertRowid: id } = this.run(
        "INSERT INTO wakeups (seat, by, at, due, note, every, times, fired) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        input.seat,
        input.by,
        input.at,
        input.due,
        input.note,
        input.repeat?.every ?? null,
        input.repeat?.times ?? null,
        input.repeat?.fired ?? 0,
      );
      this.event("wakeup-set", null, input.seat, {
        id,
        by: input.by,
        due: input.due,
        ...(input.repeat ? { every: input.repeat.every, times: input.repeat.times } : {}),
      });
      return { wake: { id, ...input }, repeat: false };
    });
    if (!added.repeat) {
      this.soonest = this.soonestDue();
      this.copyWakeUps();
    }
    return added;
  }

  /** One waiting wake-up by id; null once it fired, was dropped or was canceled. */
  wakeUp(id: number): WakeUp | null {
    const row = this.row(`SELECT ${WAKEUP} FROM wakeups WHERE id = ?`, id);
    return row ? toWakeUp(row) : null;
  }

  /** The wake-ups waiting for a seat or set by it, soonest first. */
  wakeUpsOf(seat: string, limit: number): WakeUp[] {
    return this.rows(
      `SELECT ${WAKEUP} FROM wakeups WHERE seat = ?1 UNION SELECT ${WAKEUP} FROM wakeups WHERE by = ?1
       ORDER BY due, id LIMIT ?2`,
      seat,
      limit,
    ).map(toWakeUp);
  }

  /** The wake-ups due at `now` or before, oldest first. */
  dueWakeUps(now: string, limit: number): WakeUp[] {
    return this.rows(`SELECT ${WAKEUP} FROM wakeups WHERE due <= ? ORDER BY due, id LIMIT ?`, now, limit).map(toWakeUp);
  }

  /** A wake-up is over: it fired as the mail `mail`, was dropped with its seat, was canceled, or a repeating one's next due time is past its horizon (`ended`); false when it was over already. A look that closes several copies them once itself. */
  closeWakeUp(
    id: number,
    outcome: "fired" | "dropped" | "canceled" | "ended",
    copy = true,
    mail: number | null = null,
  ): boolean {
    const closed = this.transaction("write", () => {
      const wake = this.wakeUp(id);
      if (!wake) return false;
      this.run("DELETE FROM wakeups WHERE id = ?", id);
      this.event(`wakeup-${outcome}`, mail, wake.seat, {
        id,
        by: wake.by,
        at: wake.at,
        due: wake.due,
        ...(wake.repeat ? { every: wake.repeat.every } : {}),
      });
      return true;
    });
    if (closed) this.soonest = this.soonestDue();
    if (closed && copy) this.copyWakeUps();
    return closed;
  }

  /** A repeating wake-up waits again until `due`: it sent one WAKE, the mail `mail`, or with none passed over a due time while one of it waited unread; false when it was over already. */
  repeatWakeUp(id: number, due: string, mail: number | null): boolean {
    const moved = this.transaction("write", () => {
      const wake = this.wakeUp(id);
      if (!wake?.repeat) return false;
      this.run("UPDATE wakeups SET fired = fired + ?, due = ? WHERE id = ?", mail === null ? 0 : 1, due, id);
      if (mail !== null)
        this.event("wakeup-fired", mail, wake.seat, {
          id,
          by: wake.by,
          at: wake.at,
          due: wake.due,
          every: wake.repeat.every,
        });
      return true;
    });
    if (moved) this.soonest = this.soonestDue();
    return moved;
  }

  /** The wake-up whose WAKE is the mail `mail`, posted at `at`: the seat that set it, the seat it woke, and whether it repeats; null for a mail no wake-up fired. */
  firedWake(mail: number, at: string): { by: string; seat: string; repeats: boolean } | null {
    const row = this.row<{ seat: string; detail: string }>(
      "SELECT seat, detail FROM events INDEXED BY events_by_kind WHERE kind = 'wakeup-fired' AND at >= ? AND message_id = ? LIMIT 1",
      at,
      mail,
    );
    if (!row) return null;
    const detail = JSON.parse(row.detail) as { by?: unknown; every?: unknown };
    return typeof detail.by === "string"
      ? { by: detail.by, seat: row.seat, repeats: detail.every !== undefined }
      : null;
  }

  /** The wake-ups `sender` fired whose WAKE still waits unread: the one of id `id`, or each waiting for `seat`, oldest first. */
  firedWaiting(sender: string, which: { id: number } | { seat: string }): FiredWake[] {
    const fired = `CROSS JOIN events e INDEXED BY events_by_kind
      ON e.kind = 'wakeup-fired' AND e.at >= m.at AND e.message_id = m.id`;
    const rows =
      "id" in which
        ? this.rows<{ mail: number; seat: string; woke: string; detail: string }>(
            `SELECT m.id AS mail, d.seat, e.seat AS woke, e.detail FROM messages m INDEXED BY messages_by_key
               CROSS JOIN deliveries d ON d.message_id = m.id ${fired}
             WHERE m.sender = ? AND m.key = ? AND d.state = 'queued' ORDER BY m.id`,
            sender,
            `wake-${which.id}`,
          )
        : this.rows<{ mail: number; seat: string; woke: string; detail: string }>(
            `SELECT m.id AS mail, d.seat, e.seat AS woke, e.detail FROM deliveries d INDEXED BY deliveries_by_seat
               CROSS JOIN messages m ON m.id = d.message_id ${fired}
             WHERE d.seat = ? AND d.state = 'queued' AND m.sender = ? ORDER BY m.id`,
            which.seat,
            sender,
          );
    return rows.flatMap((row) => {
      const set = JSON.parse(row.detail) as { id?: unknown; by?: unknown; at?: unknown; due?: unknown };
      const { id, by, at, due } = set;
      if (typeof id !== "number" || typeof by !== "string" || typeof at !== "string" || typeof due !== "string")
        return [];
      if ("id" in which && id !== which.id) return [];
      // a seat that woke itself goes on waking itself in the seat that took its place
      return [{ id, seat: row.seat, by: by === row.woke ? row.seat : by, at, due, mail: row.mail }];
    });
  }

  /** Writes the pending wake-ups and the highest id given beside the database, so a rebuilt store has them back and gives no id twice; a copy that cannot be written is said and never undoes the change. */
  copyWakeUps(): void {
    try {
      const after = this.row<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name = 'wakeups'")?.seq ?? 0;
      const wakeups = this.rows(`SELECT ${WAKEUP} FROM wakeups ORDER BY id`).map(toWakeUp);
      writeJson(join(this.folder, WAKE_COPY), { after: Number(after), wakeups });
    } catch (error) {
      console.error(`seatwork: the wake-ups of ${this.folder} were not copied`, error);
    }
  }

  /** Puts back, in a store that was started anew, the wake-ups of the copy beside its database; returns how many; a damaged copy is said in `log`. */
  restoreWakeUps(log?: (line: string) => void): number {
    const copy = readPersisted<{ after?: unknown; wakeups?: unknown }>(join(this.folder, WAKE_COPY), {}, log);
    const text = (value: unknown) => typeof value === "string" && value !== "";
    const wakes = (Array.isArray(copy.wakeups) ? copy.wakeups : []).filter(
      (wake): wake is WakeUp =>
        Number.isInteger(wake?.id) && wake.id > 0 && [wake.seat, wake.by, wake.at, wake.due, wake.note].every(text),
    );
    const last = Math.max(
      Number.isSafeInteger(copy.after) ? (copy.after as number) : 0,
      ...wakes.map((wake) => wake.id),
    );
    if (last === 0) return 0;
    const restored = this.transaction("write", () => {
      for (const wake of wakes) {
        const repeat = repeatOf(wake.repeat);
        this.run(
          "INSERT OR IGNORE INTO wakeups (id, seat, by, at, due, note, every, times, fired) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          wake.id,
          wake.seat,
          wake.by,
          wake.at,
          wake.due,
          wake.note,
          repeat?.every ?? null,
          repeat?.times ?? null,
          repeat?.fired ?? 0,
        );
      }
      this.run(
        "INSERT INTO sqlite_sequence (name, seq) SELECT 'wakeups', ?1 WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'wakeups')",
        last,
      );
      this.run("UPDATE sqlite_sequence SET seq = max(seq, ?1) WHERE name = 'wakeups'", last);
      this.event("wakeups-restored", null, null, { wakeups: wakes.length });
      return wakes.length;
    });
    this.soonest = this.soonestDue();
    return restored;
  }

  /** The asks `asker` sent `asked` that nobody answered, oldest first or `newest` first, in a thread when one is given, but none whose signal is one of `except`. */
  openAsks(
    asker: string,
    asked: string,
    thread: string | null,
    limit: number,
    except: readonly string[],
    newest = false,
  ): Message[] {
    return this.rows(
      `SELECT ${MESSAGE} FROM messages m INDEXED BY messages_owed
       WHERE m.sender = ?1 AND m.needs <> 'nothing' AND m.answered_at IS NULL AND (?3 IS NULL OR m.thread = ?3)
         AND m.signal NOT IN (SELECT value FROM json_each(?5))
         AND EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.seat = ?2 AND d.kind = 'to')
       ORDER BY m.id ${newest ? "DESC" : "ASC"} LIMIT ?4`,
      asker,
      asked,
      thread,
      limit,
      JSON.stringify(except),
    ).map(toMessage);
  }

  /** An ask got its answer; the first one stands. */
  answer(ask: number, by: number): boolean {
    const answered = this.transaction("write", () => {
      const changed = this.run(
        "UPDATE messages SET answered_at = ?, answered_by = ? WHERE id = ? AND answered_at IS NULL",
        this.stamp(),
        by,
        ask,
      ).changes;
      if (changed > 0) this.event("answered", ask, null, { by });
      return changed > 0;
    });
    if (answered) this.journal([{ id: ask, answeredBy: by, at: this.stamp() }]);
    return answered;
  }

  /** Settles the open asks of `sender`, those that open with `signal` where one is given; returns how many. */
  closeAsks(sender: string, signal: string | null = null): number {
    const closed = this.transaction("write", () => {
      const open = this.rows<{ id: number }>(
        "SELECT id FROM messages WHERE sender = ?1 AND (?2 IS NULL OR signal = ?2) AND needs <> 'nothing' AND answered_at IS NULL",
        sender,
        signal,
      );
      for (const { id } of open) {
        this.run("UPDATE messages SET answered_at = ? WHERE id = ?", this.stamp(), id);
        this.event("answered", id, null, { by: null });
      }
      return open.map(({ id }) => id);
    });
    this.journal(closed.map((id) => ({ id, answeredBy: null, at: this.stamp() })));
    return closed.length;
  }

  /** Asks of other seats that reached a seat and wait for its answer, oldest first; found from the open asks, so the seat's mail already read costs nothing. */
  owedBy(seat: string): Message[] {
    return this.rows(
      `SELECT ${MESSAGE} FROM messages m INDEXED BY messages_owed CROSS JOIN deliveries d ON d.message_id = m.id AND d.seat = ?
       WHERE ${OWED} ORDER BY m.id`,
      seat,
    ).map(toMessage);
  }

  /** How many asks `owedBy` lists for a seat, and since when the oldest of them has waited; undefined when none. Reads no body. */
  owedCount(seat: string): { count: number; since: string } | undefined {
    const row = this.row<{ n: number; since: string | null }>(
      `SELECT count(*) AS n, min(m.at) AS since FROM messages m INDEXED BY messages_owed
         CROSS JOIN deliveries d ON d.message_id = m.id AND d.seat = ?
       WHERE ${OWED}`,
      seat,
    );
    return row && row.n > 0 ? { count: Number(row.n), since: String(row.since) } : undefined;
  }

  /** Asks a seat sent that nobody answered yet, oldest first. */
  owedTo(seat: string): Message[] {
    return this.rows(
      `SELECT ${MESSAGE} FROM messages m INDEXED BY messages_owed
       WHERE m.sender = ? AND m.needs <> 'nothing' AND m.answered_at IS NULL AND ${LIVE} ORDER BY m.id`,
      seat,
    ).map(toMessage);
  }

  /** A thread's messages a reader may see, oldest first; the newest `limit` of them, but a report held for its round from `reader` at `now`. */
  thread(thread: string, seenBy: readonly string[] | null, limit: number, reader: string, now: string): Message[] {
    return this.rows(
      `SELECT ${MESSAGE} FROM messages m WHERE m.thread = ?2 AND (?1 IS NULL OR ${SEEN_BY}) AND ${notHeldFor(4, 5)}
       ORDER BY m.id DESC LIMIT ?3`,
      seenBy ? JSON.stringify(seenBy) : null,
      thread,
      limit,
      reader,
      now,
    )
      .map(toMessage)
      .reverse();
  }

  /** How many mails of a thread the seats `seenBy` may read, every one for null, but the reports held for their round from `reader` at `now`. */
  threadCount(thread: string, seenBy: readonly string[] | null, reader: string, now: string): number {
    return (
      this.row<{ n: number }>(
        `SELECT count(*) AS n FROM messages m WHERE m.thread = ?2 AND (?1 IS NULL OR ${SEEN_BY}) AND ${notHeldFor(3, 4)}`,
        seenBy ? JSON.stringify(seenBy) : null,
        thread,
        reader,
        now,
      )?.n ?? 0
    );
  }

  /** What a seat sent, newest first. */
  sent(sender: string, limit: number, since?: string): Message[] {
    return this.rows(
      `SELECT ${MESSAGE} FROM messages m WHERE m.sender = ? AND (? IS NULL OR m.at > ?) ORDER BY m.id DESC LIMIT ?`,
      sender,
      since ?? null,
      since ?? null,
      limit,
    ).map(toMessage);
  }

  /** What reached a seat, newest first: its mailbox as history, but the reports held for their round from it at `now`. */
  received(seat: string, limit: number, now: string, filter: { since?: string; signal?: string } = {}): Held[] {
    return this.rows(
      `SELECT ${MESSAGE}, ${DELIVERY} FROM deliveries d INDEXED BY deliveries_by_seat
         CROSS JOIN messages m ON m.id = d.message_id
       WHERE d.seat = ?1 AND d.state <> 'kept' AND (?2 IS NULL OR m.at > ?2) AND (?3 IS NULL OR m.signal = ?3)
         AND NOT (d.state = 'queued' AND d.held_until IS NOT NULL AND d.held_until > ?5)
       ORDER BY d.message_id DESC LIMIT ?4`,
      seat,
      filter.since ?? null,
      filter.signal ?? null,
      limit,
      now,
    ).map(toHeld);
  }

  /** The mail from above that started `seat`'s turns, the newest `limit` of it newest first, and how many there are in all: delivered to it, not quiet, and no word of `quiet`. */
  briefing(seat: string, limit: number, quiet: readonly string[]): { mails: Held[]; total: number } {
    const FROM = `FROM deliveries d INDEXED BY deliveries_briefing CROSS JOIN messages m ON m.id = d.message_id
       WHERE d.seat = ?1 AND d.down = 1 AND d.kind = 'to' AND d.quiet = 0 AND d.state IN ('delivered', 'read')
         AND m.signal NOT IN (SELECT value FROM json_each(?2))`;
    const words = JSON.stringify(quiet);
    const mails = this.rows(
      `SELECT ${MESSAGE}, ${DELIVERY} ${FROM} ORDER BY d.message_id DESC LIMIT ?3`,
      seat,
      words,
      limit,
    ).map(toHeld);
    const total = Number(this.row(`SELECT COUNT(*) AS n ${FROM}`, seat, words)?.n ?? 0);
    return { mails, total };
  }

  /** Full-text search over what a reader may see, best match first, but the reports held for their round from `reader` at `now`. */
  search(
    text: string,
    seenBy: readonly string[] | null,
    filter: { limit: number; thread?: string; signal?: string; since?: string },
    reader: string,
    now: string,
  ): Hit[] {
    const query = ftsQuery(text);
    if (!query) return [];
    return this.rows(
      `SELECT m.id, m.at, m.thread, m.sender, m.subject, snippet(search, 1, '[', ']', ' … ', 16) AS snippet
       FROM search CROSS JOIN messages m ON m.id = search.rowid
       WHERE search MATCH ?2 AND (?1 IS NULL OR ${SEEN_BY})
         AND (?3 IS NULL OR m.thread = ?3) AND (?4 IS NULL OR m.signal = ?4) AND (?5 IS NULL OR m.at > ?5)
         AND ${notHeldFor(7, 8)}
       ORDER BY bm25(search, 2.0, 1.0) LIMIT ?6`,
      seenBy ? JSON.stringify(seenBy) : null,
      query,
      filter.thread ?? null,
      filter.signal ?? null,
      filter.since ?? null,
      filter.limit,
      reader,
      now,
    ) as unknown as Hit[];
  }

  /** Whether a reader may see a message: it wrote it, got it, or stands above a seat that did. */
  seen(id: number, seenBy: readonly string[]): boolean {
    return (
      this.row(`SELECT 1 AS yes FROM messages m WHERE m.id = ?2 AND ${SEEN_BY}`, JSON.stringify(seenBy), id) !==
      undefined
    );
  }

  /** What was posted since `since`, a line per recipient, oldest first. */
  posted(since: string): PostedLine[] {
    return this.rows<{ at: string; message_id: number; detail: string; signal: string }>(
      `SELECT e.at, e.message_id, e.detail, coalesce(m.signal, '') AS signal
       FROM events e INDEXED BY events_by_kind LEFT JOIN messages m ON m.id = e.message_id
       WHERE e.kind = 'posted' AND e.at >= ? ORDER BY e.seq`,
      since,
    ).map((row) => {
      const detail = JSON.parse(row.detail) as { from: string; to: string; subject: string; priority: string };
      return { at: row.at, id: String(row.message_id), signal: row.signal, ...detail };
    });
  }

  /** The events `replaced` and `adoptedFrom` read for the seats `roots`: each one's line of predecessors, as far back as `replaced` walks, and the adoptions between seats of those lines. */
  private lineageEvents(roots: ReadonlySet<string>): number[] {
    const newest = new Map<string, { seq: number; from: unknown }>();
    for (const row of this.rows<{ seq: number; seat: string | null; detail: string }>(
      "SELECT seq, seat, detail FROM events INDEXED BY events_by_kind WHERE kind = 'readdressed' ORDER BY seq DESC",
    ))
      if (row.seat !== null && !newest.has(row.seat))
        newest.set(row.seat, { seq: row.seq, from: (JSON.parse(row.detail) as { from?: unknown }).from });
    const kept = new Set<number>();
    const lineage = new Set(roots);
    for (const root of roots)
      for (let at = root, hops = 0; hops < LINEAGE_MOST; hops += 1) {
        const step = newest.get(at);
        if (typeof step?.from !== "string") break;
        kept.add(step.seq);
        lineage.add(step.from);
        at = step.from;
      }
    for (const row of this.rows<{ seq: number; seat: string | null; detail: string }>(
      "SELECT seq, seat, detail FROM events INDEXED BY events_by_kind WHERE kind = 'adopted'",
    )) {
      const previous = (JSON.parse(row.detail) as { previous?: unknown }).previous;
      if (row.seat !== null && lineage.has(row.seat) && typeof previous === "string" && lineage.has(previous))
        kept.add(row.seq);
    }
    return [...kept];
  }

  /** Drops what is finished and older than `before`, and the events older than it but those of a mail kept and those that name the line of seats one of `keptSeats`, or a seat a mail kept went to, replaced; returns how many mails, the files of those mails and the threads left empty. */
  prune(
    before: string,
    keptSeats: ReadonlySet<string>,
  ): {
    messages: number;
    files: Pick<Message, "id" | "at" | "signal">[];
    threads: string[];
    ids: Set<number>;
  } {
    const pruned = this.transaction("write", () => {
      const gone = this.rows<{ id: number; at: string; signal: string; thread: string }>(
        `SELECT m.id, m.at, m.signal, m.thread FROM messages m WHERE m.at < ?
           AND (m.needs = 'nothing' OR m.answered_at IS NOT NULL OR NOT ${LIVE})
           AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id AND d.state IN ('kept', 'queued', 'sending'))`,
        before,
      );
      for (const { id } of gone) {
        this.run("DELETE FROM search WHERE rowid = ?", id);
        this.run("DELETE FROM messages WHERE id = ?", id);
      }
      const roots = new Set([
        ...keptSeats,
        ...this.rows<{ seat: string }>(
          `SELECT DISTINCT d.seat AS seat FROM messages m INDEXED BY messages_by_at
             CROSS JOIN deliveries d ON d.message_id = m.id WHERE m.at < ?`,
          before,
        ).map((row) => row.seat),
      ]);
      this.run(
        `DELETE FROM events INDEXED BY events_by_at WHERE at < ?
           AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.id = events.message_id)
           AND seq NOT IN (SELECT value FROM json_each(?))`,
        before,
        JSON.stringify(this.lineageEvents(roots)),
      );
      const threads = [...new Set(gone.map((row) => row.thread))].filter(
        (thread) => this.row("SELECT 1 AS found FROM messages WHERE thread = ? LIMIT 1", thread) === undefined,
      );
      // a file is found again from what names it, never from a path kept in the store
      const files = gone.map(({ id, at, signal }) => ({ id, at, signal }));
      return { messages: gone.length, files, threads, ids: new Set(gone.map((row) => row.id)) };
    });
    // what the prune freed goes back to the disk, a slice each pass, on a file made to give it back
    if (pruned.messages > 0) this.reclaim(RECLAIM_PAGES);
    return pruned;
  }
}
