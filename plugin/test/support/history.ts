import { randomUUID } from "node:crypto";

/** An agent's history as Paseo 0.13 keeps and pages it (packages/server/src/server/agent/agent-timeline-store.ts): numbered rows in one epoch, read from the tail or after a cursor, one item a row. */

/** A row as `timeline.refetch` hands it. */
export interface HistoryEntry {
  item: unknown;
  timestamp: string;
  turnId?: string;
  seqStart: number;
  seqEnd: number;
}

/** What `timeline.refetch` is asked. */
export interface HistoryRead {
  direction?: "tail" | "before" | "after";
  cursor?: { epoch: string; seq: number };
  limit?: number;
}

const DEFAULT_LIMIT = 200;

export class History {
  private epoch = randomUUID();
  private rows: HistoryEntry[] = [];
  private next = 1;

  /** Adds a turn's items, each a row stamped with the turn's id as Paseo stamps them; `at` dates them. */
  append(items: readonly unknown[], turnId?: string | null, at?: string): this {
    for (const item of items) {
      const seq = this.next++;
      this.rows.push({
        item,
        timestamp: at ?? new Date().toISOString(),
        ...(turnId ? { turnId } : {}),
        seqStart: seq,
        seqEnd: seq,
      });
    }
    return this;
  }

  /** Puts these entries in place of the history, as a history read anew: a fresh epoch, its rows numbered from one. */
  reset(entries: readonly { item: unknown; timestamp?: string; turnId?: string }[]): this {
    this.epoch = randomUUID();
    this.rows = [];
    this.next = 1;
    for (const entry of entries) this.append([entry.item], entry.turnId, entry.timestamp);
    return this;
  }

  /** Drops the oldest rows, as a history cut at its start. */
  trim(keep: number): this {
    this.rows = this.rows.slice(-keep);
    return this;
  }

  /** One page as `fetch_agent_timeline_response` carries it: a cursor of another epoch, or one before the oldest row kept, is read as no cursor, from the tail. */
  read(options: HistoryRead = {}) {
    const direction = options.direction ?? (options.cursor ? "after" : "tail");
    const limit = options.limit ?? DEFAULT_LIMIT;
    const cursor = options.cursor;
    const minSeq = this.rows[0]?.seqStart ?? 0;
    const maxSeq = this.next - 1;
    const staleCursor = cursor !== undefined && cursor.epoch !== this.epoch;
    const gap =
      !staleCursor && direction === "after" && cursor !== undefined && this.rows.length > 0 && cursor.seq < minSeq - 1;
    const reset = staleCursor || gap;
    let entries: HistoryEntry[];
    let endSeq: number | null;
    let hasNewer = false;
    if (reset || direction === "tail") {
      entries = limit === 0 ? [...this.rows] : this.rows.slice(-limit);
      endSeq = this.rows.length ? maxSeq : null;
    } else if (direction === "after") {
      const after = this.rows.filter((row) => row.seqStart > (cursor?.seq ?? minSeq - 1));
      entries = limit === 0 ? after : after.slice(0, limit);
      endSeq = entries.at(-1)?.seqEnd ?? null;
      hasNewer = endSeq !== null && endSeq < maxSeq;
    } else {
      const before = this.rows.filter((row) => row.seqEnd < (cursor?.seq ?? maxSeq + 1));
      entries = limit === 0 ? before : before.slice(-limit);
      endSeq = entries.at(-1)?.seqEnd ?? null;
    }
    const at = (seq: number | null) => (seq === null ? null : { epoch: this.epoch, seq });
    return {
      direction,
      projection: "projected" as const,
      epoch: this.epoch,
      reset,
      staleCursor,
      gap,
      window: { minSeq, maxSeq, nextSeq: this.next },
      startCursor: at(entries[0]?.seqStart ?? null),
      endCursor: at(endSeq),
      hasOlder: (entries[0]?.seqStart ?? minSeq) > minSeq,
      hasNewer,
      entries: entries.map((row) => ({ ...row })),
      error: null,
    };
  }
}

/** A prompt another agent sent through Paseo, as its timeline shows it (packages/server/src/server/agent/agent-messages/envelope.ts): a tool call carrying the sender. */
export function agentMessage(
  sender: { id: string; title?: string },
  text: string,
  id: string = randomUUID(),
  event: "message" | "finished" | "errored" | "permission-required" | "closed" = "message",
) {
  return {
    type: "tool_call",
    callId: `paseo-agent-message:${id}`,
    agentMessage: { event, sender, text },
    name: "agent_message",
    status: "completed",
    error: null,
    detail: { type: "plain_text", text, icon: "bot" },
  };
}
