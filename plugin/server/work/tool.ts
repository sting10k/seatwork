import config from "../../shared/work.json";
import { WorkError, type Followup, type FollowupKind, type WorkPolicy, type WorkStore } from "./store";

/** What a seat does with its project's follow-ups through seatwork_followups. */

/** What the room knows of a call: the caller, its open run card, the task key, open run card, name and role label of the seat `from` names (the caller where none is named), which throws a WorkError to refuse a seat neither the caller nor under it, and the name the caller knows a seat by, given the name and label a follow-up `kept` of it, null where neither the room nor those name it. */
export interface FollowupCall {
  by: string;
  card: number | null;
  from(named: string | null): { task: string; card: number | null; name: string | null; label: string | null };
  named(seat: string, kept?: { name: string | null; label: string | null }): string | null;
}

type Args = Record<string, unknown>;

const ACTIONS = ["create", "close", "list", "show"];
const STATES = ["open", "closed"];
const KINDS = Object.keys(config.kinds);

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
/** A text argument that must be given. */
function need(args: Args, field: string): string {
  const value = text(args[field])?.trim();
  if (!value) throw new WorkError("VALIDATION_FAILED", `give \`${field}\``);
  return value;
}
/** A word argument from its list, or undefined where left out; refused when it is another. */
function oneOf(args: Args, field: string, words: readonly string[]): string | undefined {
  const value = args[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !words.includes(value))
    throw new WorkError("VALIDATION_FAILED", `\`${field}\` is one of ${words.join(", ")}`);
  return value;
}

/** A follow-up as a list shows a seat at a glance: the id it passes to `show` and `close`, its title and kind, the seat it came from by the name kept with it, as the caller knows that seat, and the day; a closed one adds the day, its closer and why, if it was told. */
function brief(one: Followup, named: FollowupCall["named"]): Record<string, string> {
  const from =
    one.from_name || one.from_label
      ? named(one.from_task ?? one.created_by, { name: one.from_name, label: one.from_label })
      : null;
  const item: Record<string, string> = { id: one.id, title: one.title, kind: one.kind };
  if (from) item.from = from;
  item.day = one.created_at.slice(0, 10);
  if (one.closed_at === null) return item;
  const by = named(one.closed_by!);
  return {
    ...item,
    closed: one.closed_at.slice(0, 10),
    ...(by ? { by } : {}),
    ...(one.close_reason ? { reason: one.close_reason } : {}),
  };
}

/** One thing done to the project's follow-ups, named by `do`. */
export function followups(store: WorkStore, rules: WorkPolicy, call: FollowupCall, args: Args): unknown {
  switch (oneOf(args, "do", ACTIONS) ?? need(args, "do")) {
    case "create": {
      const kind = (oneOf(args, "kind", KINDS) ?? need(args, "kind")) as FollowupKind;
      const title = need(args, "title");
      const body = need(args, "text");
      const from = call.from(text(args.from)?.trim() || null);
      return brief(
        store.create({
          title,
          text: body,
          kind,
          fromTask: from.task,
          fromName: from.name,
          fromLabel: from.label,
          card: from.card,
          by: call.by,
        }),
        call.named,
      );
    }
    case "close":
      return brief(
        store.closeFollowup(
          need(args, "id"),
          { reason: need(args, "reason"), by: call.by, card: call.card },
          rules.close,
        ),
        call.named,
      );
    case "list": {
      const found = store.list({
        open: oneOf(args, "state", STATES) !== "closed",
        kind: oneOf(args, "kind", KINDS) as FollowupKind | undefined,
        limit: Number(args.limit) >= 1 ? Number(args.limit) : undefined,
      });
      return { followups: found.followups.map((one) => brief(one, call.named)), total: found.total };
    }
    case "show":
      return store.get(need(args, "id"));
  }
}
