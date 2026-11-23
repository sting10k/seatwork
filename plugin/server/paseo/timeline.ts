import type { RoomPrompt, ToolStatus, TurnEvent } from "../host";
import room from "../../shared/host.json";

/** Paseo's timeline items as the room's turn events: the words, the reasoning, the tool calls, and who gave each prompt. */

const OUTPUT_CHARS = 2000;
const TEXT_CHARS = 20_000;
const STATUSES: readonly ToolStatus[] = ["running", "completed", "failed", "canceled"];
const MESSAGE_RULE = "\n\n---\n\n";

/** A text as the room keeps it of an entry: at most `most` characters, and where it was cut, a line that says so. */
const text = (value: unknown, most: number): string => {
  if (typeof value !== "string") return "";
  return value.length <= most ? value : `${value.slice(0, most).trimEnd()}\n[cut by the room at ${most} characters]`;
};
/** The end of an output: where a command says how it went. */
const tail = (value: unknown): string => (typeof value === "string" ? value.slice(-OUTPUT_CHARS) : "");

/** A seat's words without the Markdown rule Paseo's Codex agent opens each message of a turn after its first with: a turn's result and events drop it, a history page keeps it. */
const words = (value: unknown): unknown =>
  typeof value === "string" && value.startsWith(MESSAGE_RULE) ? value.slice(MESSAGE_RULE.length) : value;

/** The exit of Claude Code's Bash call where Paseo names none: Claude fails a call that exits non-zero, saying `Exit code N`, so one that completed exited 0; null for another tool or a failure it gives no code for. */
function claudeExit(entry: Record<string, unknown>, status: ToolStatus): number | null {
  if (entry.name !== "Bash") return null;
  if (status === "completed") return 0;
  if (status !== "failed") return null;
  const error = entry.error as { content?: unknown } | null | undefined;
  const code = typeof error?.content === "string" ? /^Exit code (\d+)\b/.exec(error.content) : null;
  return code ? Number(code[1]) : null;
}

/** The command Claude Code's Monitor starts, which Paseo shows as a tool it knows no more of: the call ends as the watch begins, so no exit comes with it; null for another tool. */
function claudeWatch(entry: Record<string, unknown>, detail: Record<string, unknown>): string | null {
  if (entry.name !== "Monitor" || detail.type !== "unknown") return null;
  const command = (detail.input as { command?: unknown } | null | undefined)?.command;
  return typeof command === "string" ? text(command, TEXT_CHARS) : null;
}

/** A message another agent sent the seat through Paseo, which its timeline shows as a tool call naming the sender: its words, and whether it is a message or Paseo's word that the sender finished; null for any other item. */
export function agentMessageOf(item: unknown): { text: string; event: string } | null {
  const entry = item as { type?: unknown; agentMessage?: unknown } | null;
  if (entry?.type !== "tool_call" || !entry.agentMessage || typeof entry.agentMessage !== "object") return null;
  const message = entry.agentMessage as { event?: unknown; text?: unknown };
  return {
    text: typeof message.text === "string" ? message.text : "",
    event: typeof message.event === "string" ? message.event : "message",
  };
}

/** The id the room hands a text under, which the seat's timeline keeps as its user message's own: the room's mark before the engine's id, so the room knows its own texts in any read, after a restart too. */
export const deliveryId = (id: string): string => `${room.pluginId}:${id}`;

/** Who gave a user message, by its id: the room by its mark, with the id it handed the text under and that text's whole length, a plugin where the turn's result names one (`plugins`, the ids another plugin delivered), else a person; none for a first prompt given at a seat's start. */
function promptFrom(
  id: unknown,
  words: unknown,
  plugins: ReadonlySet<string>,
): { from?: "person" | "room"; id?: string; chars?: number } {
  if (typeof id !== "string" || id === "") return {};
  if (id.startsWith(deliveryId("")))
    return {
      from: "room",
      id: id.slice(deliveryId("").length),
      ...(typeof words === "string" ? { chars: words.length } : {}),
    };
  return plugins.has(id) ? {} : { from: "person" };
}

/** One timeline item as a turn event, a skill call with the skill named in its label; null for what the room does not read. A user message is told by its id, as promptFrom reads it. */
export function eventOf(item: unknown, at?: string, plugins: ReadonlySet<string> = new Set()): TurnEvent | null {
  if (!item || typeof item !== "object") return null;
  const entry = item as Record<string, unknown>;
  const dated = at ? { at } : {};
  if (entry.type === "user_message")
    return {
      kind: "prompt",
      text: text(entry.text, TEXT_CHARS),
      ...promptFrom(entry.clientMessageId, entry.text, plugins),
      ...dated,
    };
  if (entry.type === "assistant_message") return { kind: "say", text: text(words(entry.text), TEXT_CHARS), ...dated };
  const message = agentMessageOf(entry);
  if (message) return { kind: "prompt", text: text(message.text, TEXT_CHARS), from: "agent", ...dated };
  if (entry.type === "reasoning") return { kind: "think", text: text(entry.text, TEXT_CHARS), ...dated };
  // Claude, Codex, Pi and OpenCode mark a compaction's start `loading` and its end `completed`: only the end is one
  if (entry.type === "compaction") return entry.status === "loading" ? null : { kind: "compaction", ...dated };
  if (entry.type !== "tool_call") return null;
  const status = STATUSES.includes(entry.status as ToolStatus) ? (entry.status as ToolStatus) : "completed";
  const detail = (entry.detail ?? {}) as Record<string, unknown>;
  if (detail.type === "shell")
    return {
      kind: "shell",
      command: text(detail.command, TEXT_CHARS),
      exitCode: typeof detail.exitCode === "number" ? detail.exitCode : claudeExit(entry, status),
      output: tail(detail.output),
      status,
      ...dated,
    };
  if ((detail.type === "edit" || detail.type === "write") && typeof detail.filePath === "string")
    return { kind: "change", path: detail.filePath, status, ...dated };
  if (detail.type === "read" && typeof detail.filePath === "string")
    return { kind: "read", path: detail.filePath, ...dated };
  const label = detail.type === "plain_text" && typeof detail.label === "string" ? text(detail.label, 200) : "";
  const command = claudeWatch(entry, detail);
  return {
    kind: "tool",
    name: text(entry.name, 200),
    ...(label ? { label } : {}),
    ...(command === null ? {} : { command }),
    status,
    ...dated,
  };
}

/** A timeline entry as Paseo hands it in a turn's result, its events and a history page: `seqStart`/`seqEnd` the rows it covers. */
export interface TurnEntry {
  item: unknown;
  timestamp?: string;
  seqStart?: number;
  seqEnd?: number;
}

/** Entries as events, in order; `dated` gives each the time Paseo dated its entry, `plugins` the ids another plugin delivered. */
export function eventsOf(entries: readonly TurnEntry[], dated: boolean, plugins?: ReadonlySet<string>): TurnEvent[] {
  return entries.flatMap((entry) => eventOf(entry.item, dated ? entry.timestamp : undefined, plugins) ?? []);
}

/** The ids of a turn's prompts that its result names as another plugin's. */
export function otherPlugins(
  prompts: readonly { messageId: string | null; source: { kind: string; pluginId?: string } }[],
): Set<string> {
  return new Set(
    prompts.flatMap(({ messageId, source }) =>
      messageId && source.kind === "plugin" && source.pluginId !== room.pluginId ? [messageId] : [],
    ),
  );
}

/** The room's own texts among a turn's prompts, each once: by the id the room handed each under, with its whole text's length, read from the turn's result's prompts and from its events, which keep the prompts the result's drop. */
export function roomPrompts(
  events: readonly TurnEvent[],
  prompts: readonly { messageId: string | null; text: string }[],
): RoomPrompt[] {
  const found = new Map<string, number | null>();
  for (const { messageId, text } of prompts)
    if (messageId?.startsWith(deliveryId(""))) found.set(messageId.slice(deliveryId("").length), text.length);
  for (const event of events)
    if (event.kind === "prompt" && event.from === "room" && event.id && !found.has(event.id))
      found.set(event.id, event.chars ?? null);
  return [...found].map(([id, chars]) => ({ id, chars }));
}
