import config from "../../shared/work.json";
import { WorkError, type Followup, type FollowupKind, type WorkPolicy, type WorkStore } from "./store";

/** What a seat does with its project's follow-ups through seatwork_followups. */

/** What the room knows of a call: the caller, its open run card, the task key, open run card, name and role label of the seat `from` names (the caller where none is named), which throws a WorkError to refuse a seat neither the caller nor under it, and a seat as the caller knows it, given the name and label a follow-up `kept` of it, null where neither the room nor those name it. */
export interface FollowupCall {
  by: string;
  card: number | null;
  from(named: string | null): { task: string; card: number | null; name: string | null; label: string | null };
  seen(seat: string, kept?: { name: string | null; label: string | null }): SeatSeen | null;
}

/** A seat as a caller knows it: `owner`, `unnamed` (by its id alone), by its `role`, a `person`, or `unknown` (no role of the room has its label); `shown` the words that name it so, null for none. */
export interface SeatSeen {
  as: "owner" | "unnamed" | "role" | "person" | "unknown";
  shown: string | null;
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
function brief(one: Followup, seen: FollowupCall["seen"]): Record<string, string> {
  const from = one.from_name || one.from_label ? cameFrom(one, seen)?.shown : null;
  const item: Record<string, string> = { id: one.id, title: one.title, kind: one.kind };
  if (from) item.from = from;
  item.day = one.created_at.slice(0, 10);
  if (one.closed_at === null) return item;
  const by = seen(one.closed_by!)?.shown;
  return {
    ...item,
    closed: one.closed_at.slice(0, 10),
    ...(by ? { by } : {}),
    ...(one.close_reason ? { reason: one.close_reason } : {}),
  };
}

/** The seat a follow-up came from, its task's, as the caller knows it, by the name and label kept with it where it has them. */
const cameFrom = (one: Followup, seen: FollowupCall["seen"]): SeatSeen | null =>
  seen(
    one.from_task ?? one.created_by,
    one.from_name || one.from_label ? { name: one.from_name, label: one.from_label } : undefined,
  );

/** A follow-up whole as the caller reads it: each seat it names as the caller knows that seat (its id where it knows it by its role, as kept), the task key it came from only where the caller knows that seat by its role, the rest as kept. */
function whole(one: Followup, seen: FollowupCall["seen"]): Record<string, unknown> {
  const from = cameFrom(one, seen);
  const known = (as: SeatSeen["as"] | undefined) => as === "role" || as === "person";
  const seat = (id: string | null) => {
    if (id === null) return null;
    const it = id === one.from_task ? from : seen(id);
    return known(it?.as) ? id : (it?.shown ?? null);
  };
  const named = known(from?.as)
    ? {}
    : {
        from_task: undefined,
        from_name: from?.as === "unknown" ? one.from_name : null,
        from_label: from?.as === "unknown" ? null : (from?.shown ?? null),
      };
  const shown: Record<string, unknown> = { ...named, created_by: seat(one.created_by), closed_by: seat(one.closed_by) };
  return Object.fromEntries(
    Object.entries(one).flatMap(([key, value]) =>
      !Object.hasOwn(shown, key) ? [[key, value]] : shown[key] === undefined ? [] : [[key, shown[key]]],
    ),
  );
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
        call.seen,
      );
    }
    case "close":
      return brief(
        store.closeFollowup(
          need(args, "id"),
          { reason: need(args, "reason"), by: call.by, card: call.card },
          rules.close,
        ),
        call.seen,
      );
    case "list": {
      const found = store.list({
        open: oneOf(args, "state", STATES) !== "closed",
        kind: oneOf(args, "kind", KINDS) as FollowupKind | undefined,
        limit: Number(args.limit) >= 1 ? Number(args.limit) : undefined,
      });
      return { followups: found.followups.map((one) => brief(one, call.seen)), total: found.total };
    }
    case "show":
      return whole(store.get(need(args, "id")), call.seen);
  }
}
