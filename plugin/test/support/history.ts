import { randomUUID } from "node:crypto";

/** An agent's history as Paseo 0.13 keeps and pages it (packages/server/src/server/agent/agent-timeline-store.ts): numbered rows in one epoch, read from the tail or after a cursor, one item a row. */

/** A row as `timeline.refetch` hands it. */
export interface HistoryEntry {
  item: unknown;
  timestamp: string;
  turnId?: string;
  turnMetrics?: { label: string; value: string }[];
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

  /** A row is written again, as a tool call's is at each word of it: it keeps its place and its turn, and a read after a cursor its last word lies past gives it again (sqlite-backend.ts selectAfter). */
  updated(seqStart: number): this {
    this.rows.find((row) => row.seqStart === seqStart)!.seqEnd = this.next++;
    return this;
  }

  /** A turn completed: its last message, else its last row that no prompt is, bears its metrics, the model at least, as the fork stamps them (timeline-projection.ts stampTurnMetrics, agent-manager.ts withTurnMetrics); a turn that failed or was canceled bears none. */
  completed(turnId: string, model = "claude-sonnet-5-5"): this {
    const own = this.rows.filter((row) => row.turnId === turnId);
    const typeOf = (row: HistoryEntry) => (row.item as { type?: string }).type;
    const footer =
      own.findLast((row) => typeOf(row) === "assistant_message") ??
      own.findLast((row) => typeOf(row) !== "user_message" && !(row.item as { agentMessage?: unknown }).agentMessage);
    if (footer) footer.turnMetrics = [{ label: "Model", value: model }];
    return this;
  }

  /** A turn failed: the app writes its error after it, on a row of no turn (agent-manager.ts appendSystemErrorTimelineMessage). */
  failed(message: string, at?: string): this {
    return this.append([{ type: "assistant_message", text: `[System Error] ${message}` }], null, at);
  }

  /** A notice, as Claude, Codex, Pi and a plugin's provider give one: a row of the turn that runs, else under a new id of its own, no turn begun (agent-manager.ts attachManagedTurnIdentity). */
  notice(message: string, turnId: string = randomUUID()): this {
    return this.append([{ type: "notification", level: "info", message }], turnId);
  }

  /** A compaction Codex tells of under its own id of the turn, none of Paseo's, whether a turn of Paseo's runs or the seat rests (codex-app-server-agent.ts handleContextCompactedNotification); under a turn's id, one any provider tells of in that turn. */
  compaction(turnId: string = randomUUID()): this {
    return this.append([{ type: "compaction", status: "completed" }], turnId);
  }

  /** The card of background work that ended, under the id of the turn it should wake: one Claude keeps for that turn, which another card or a prompt gives up with no turn begun (claude/agent.ts observeNotificationTurn and startTurn), or that of the turn Codex opened for it (codex-app-server-agent.ts wakeForEndedCommands). */
  card(text: string, turnId: string = randomUUID()): this {
    const item = {
      type: "tool_call",
      callId: `task_notification_${randomUUID()}`,
      name: "task_notification",
      status: "completed",
      error: null,
      detail: { type: "plain_text", label: "Background task completed", icon: "wrench", text },
      metadata: { synthetic: true },
    };
    return this.append([item], turnId);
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
      const after = this.rows.filter((row) => row.seqEnd > (cursor?.seq ?? minSeq - 1));
      entries = limit === 0 ? after : after.slice(0, limit);
      endSeq = entries.length ? Math.max(...entries.map((row) => row.seqEnd)) : null;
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
