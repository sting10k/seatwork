import { rolesWhere, SPAWN, traits } from "./workflow";
import { isObject } from "./json";

/** The room's model table as the setup screen edits it: choices are differences laid over it, in its own shape. */

/** One of a role's models in the table: what its Owner picks it for. */
interface TableTier {
  providers: string[];
  thinking: string;
  use?: string;
  never?: string;
}

/** One seat of a role of one model in the table: its `<harness>-<role>/<model>` and its thinking level. */
interface TableSeat {
  provider: string;
  thinking: string;
}

/** The model table as the setup screen reads it: room/models.json, or that with choices laid over it; a role of one model's row is its first seat and its other seats. */
export type Table = { seats: Record<string, TableSeat & { alternatives?: TableSeat[] }> } & Record<string, unknown>;

/** A role of several models: its tiers in the table, none when the table has no entry for it. */
const tiers = (table: Table, role: string): Record<string, TableTier> =>
  ((table[role] as { tiers?: Record<string, TableTier> } | undefined)?.tiers ?? {}) as Record<string, TableTier>;

export const SEAT_ROLES: readonly string[] = rolesWhere((role) => role.models === "one");
export const TIER_ROLES: readonly string[] = rolesWhere((role) => role.models === "tiers");

type Json = Record<string, unknown>;
/** Whether a JSON object holds at least one defined key. */
const hasKeys = (value: Json): boolean => Object.values(value).some((entry) => entry !== undefined);
/** Whether a seat table overrides `role`: present and, when an object, non-empty. */
const hasSeat = (seats: Json, role: string): boolean =>
  Object.hasOwn(seats, role) && seats[role] !== undefined && (!isObject(seats[role]) || hasKeys(seats[role]));

/** Objects merge key by key, anything else replaces; `null` removes a key (a tier, say). */
export function merge(base: unknown, over: unknown): unknown {
  if (!isObject(base) || !isObject(over)) return over;
  const out: Json = { ...base };
  for (const [key, value] of Object.entries(over)) {
    if (value === null) delete out[key];
    else out[key] = merge(base[key], value);
  }
  return out;
}

/** A project's model choices laid over the room's table: objects merge like `merge`, except each custom seat row owns its alternatives too, so omitting `alternatives` leaves none instead of inheriting the room's. */
export function mergeProject(base: unknown, over: unknown): unknown {
  const merged = merge(base, over);
  if (!isObject(merged) || !isObject(over) || !isObject(over.seats) || !isObject(merged.seats)) return merged;
  const seats: Json = { ...merged.seats };
  for (const role of SEAT_ROLES) {
    if (!Object.hasOwn(over.seats, role)) continue;
    const own = over.seats[role];
    const row = seats[role];
    if (!isObject(own) || !hasKeys(own) || !isObject(row)) continue;
    if (!Object.hasOwn(own, "alternatives") || own.alternatives === undefined) {
      const { alternatives: _dropped, ...rest } = row;
      seats[role] = rest;
    }
  }
  return { ...merged, seats };
}

/** A model as the screen chooses it: agent CLI, model, thinking level ("" where the model has none). */
export interface ModelChoice {
  harness: string;
  model: string;
  thinking: string;
}

/** One of a role's models as the screen lists it; `more` counts further models under the same label. */
interface TierChoice extends ModelChoice {
  label: string;
  use: string;
  more: number;
}

/** A tier's name: lower-case letters, digits and dashes, as it appears in the table an Owner reads. */
export const isTierLabel = (text: string): boolean => /^[a-z][a-z0-9-]*$/.test(text);

function parse(entry: string, thinking: string): ModelChoice {
  const slash = entry.indexOf("/"); // the model id may hold slashes of its own
  const provider = slash < 0 ? entry : entry.slice(0, slash);
  return {
    harness: provider.slice(0, provider.indexOf("-")),
    model: slash < 0 ? "" : entry.slice(slash + 1),
    thinking: thinking === "default" ? "" : thinking,
  };
}

/** A model chosen for a role as the table writes it, and as its Owner names it. */
export const entryOf = (role: string, choice: ModelChoice) => `${choice.harness}-${role}/${choice.model}`;
/** A model without thinking options carries none: "default" tells the prompts to leave it out. */
const thinkingOf = (choice: ModelChoice) => choice.thinking || "default";

/** What a role of one model runs on. */
export function seatChoice(table: Table, role: string): ModelChoice {
  return parse(table.seats[role].provider, table.seats[role].thinking);
}

/** The roles that open a role, in the spawn data's order. */
const openers = (role: string): string[] => Object.keys(SPAWN).filter((parent) => SPAWN[parent].includes(role));

/** Whether a role of one model is one a role opens, whose Owner may name another of its row's seats: the room starts the others itself, on the first. */
export const hasOthers = (role: string): boolean => openers(role).length > 0;

/** The roles that open a role, by their labels, as a person reads them: "Supervisor", "Supervisor or Lead". */
export function openedBy(role: string): string {
  const labels = openers(role).map((parent) => traits(parent).label);
  return labels.length > 1 ? `${labels.slice(0, -1).join(", ")} or ${labels[labels.length - 1]}` : (labels[0] ?? "");
}

/** A role of one model's seats in the table's order, the first then the others, each with its own level. */
function rowChoices(table: Table, role: string): ModelChoice[] {
  const { provider, thinking, alternatives = [] } = table.seats[role];
  return [{ provider, thinking }, ...alternatives].map((seat) => parse(seat.provider, seat.thinking));
}

/** A role of one model's other seats, in the table's order. */
export const otherSeats = (table: Table, role: string): ModelChoice[] => rowChoices(table, role).slice(1);

/** The choices with a role of one model's row written whole, its first seat and the list of its others, which replaces the list under it. */
function chooseRow(choices: Json, role: string, row: ModelChoice[]): Json {
  const [first, ...others] = row;
  const seat = (choice: ModelChoice) => ({ provider: entryOf(role, choice), thinking: thinkingOf(choice) });
  return merge(choices, { seats: { [role]: { ...seat(first), alternatives: others.map(seat) } } }) as Json;
}

/** The choices with a role of one model's first seat set, the row written whole as the table shows it. */
export function chooseFirst(choices: Json, table: Table, role: string, choice: ModelChoice): Json {
  const row = rowChoices(table, role);
  row[0] = choice;
  return chooseRow(choices, role, row);
}

/** The choices with the `at`th of a role's other seats set. */
export function chooseOther(choices: Json, table: Table, role: string, at: number, choice: ModelChoice): Json {
  const row = rowChoices(table, role);
  row[at + 1] = choice;
  return chooseRow(choices, role, row);
}

/** The choices with a seat added after a role's other seats. */
export const addOther = (choices: Json, table: Table, role: string, choice: ModelChoice): Json =>
  chooseRow(choices, role, [...rowChoices(table, role), choice]);

/** The choices with the `at`th of a role's other seats taken out. */
export function dropOther(choices: Json, table: Table, role: string, at: number): Json {
  const row = rowChoices(table, role);
  row.splice(at + 1, 1);
  return chooseRow(choices, role, row);
}

/** The choices with the `at`th of a role's other seats made its first, the first taking its place among the others. */
export function makeFirst(choices: Json, table: Table, role: string, at: number): Json {
  const row = rowChoices(table, role);
  [row[0], row[at + 1]] = [row[at + 1], row[0]];
  return chooseRow(choices, role, row);
}

/** An agent CLI as the screen offers it: whether it is ready here, and its models with the level each starts at. */
interface Offered {
  id: string;
  available: boolean;
  models: { id: string; defaultThinking: string }[];
}

/** The models of `harness` the `at`th seat of a role's row may run on (0 the first): those no other seat of the row is on. */
export function freeModels<M extends { id: string }>(
  table: Table,
  role: string,
  at: number,
  harness: { id: string; models: M[] },
): M[] {
  const taken = new Set(
    rowChoices(table, role)
      .filter((_, i) => i !== at)
      .map((seat) => `${seat.harness}/${seat.model}`),
  );
  return harness.models.filter((model) => !taken.has(`${harness.id}/${model.id}`));
}

/** The seat a role's row is offered to add: the first model of an agent CLI ready here that no seat of the row is on, at its level; null where there is none. */
export function freshSeat(table: Table, role: string, harnesses: Offered[]): ModelChoice | null {
  const at = rowChoices(table, role).length;
  for (const harness of harnesses.filter((one) => one.available)) {
    const model = freeModels(table, role, at, harness)[0];
    if (model) return { harness: harness.id, model: model.id, thinking: model.defaultThinking };
  }
  return null;
}

/** The choices with that role's model set: differences from the room's table, in the table's shape. */
export function chooseSeat(choices: Json, role: string, choice: ModelChoice): Json {
  return merge(choices, {
    seats: { [role]: { provider: entryOf(role, choice), thinking: thinkingOf(choice) } },
  }) as Json;
}

/** The models a role of several may run on, in the table's order: the ladder its Owner climbs. */
export function tierChoices(table: Table, role: string): TierChoice[] {
  return Object.entries(tiers(table, role)).map(([label, tier]) => ({
    label,
    use: tier.use ?? "",
    more: Math.max(0, tier.providers.length - 1),
    ...parse(tier.providers[0] ?? "", tier.thinking),
  }));
}

/** The choices with one of a role's models set; a new label is added after the others. */
export function chooseTier(choices: Json, role: string, label: string, choice: ModelChoice, use?: string): Json {
  const tier = {
    providers: [entryOf(role, choice)],
    thinking: thinkingOf(choice),
    ...(use === undefined ? {} : { use, never: "—" }),
  };
  return merge(choices, { [role]: { tiers: { [label]: tier } } }) as Json;
}

/** The choices with one model taken out: `null` in place of a room's own, a plain drop for an added one. */
export function dropTier(choices: Json, room: Table, role: string, label: string): Json {
  const group = isObject(choices[role]) ? (choices[role] as Json) : {};
  const next: Json = { ...(isObject(group.tiers) ? group.tiers : {}) };
  if (label in tiers(room, role)) next[label] = null;
  else delete next[label];
  return { ...choices, [role]: { ...group, tiers: next } };
}

/** What applying would do to one of a role's models: nothing, change it, add it, or take it out. */
type TierChange = "same" | "changed" | "added" | "removed";

/** A role's models in `next`, each marked by how it differs from `now`, then those it dropped. */
export function tierDiff(now: Table | null, next: Table, role: string): (TierChoice & { change: TierChange })[] {
  const before = new Map((now ? tierChoices(now, role) : []).map((tier) => [tier.label, tier]));
  const same = (a: TierChoice, b: TierChoice) =>
    a.harness === b.harness && a.model === b.model && a.thinking === b.thinking && a.use === b.use;
  const after = tierChoices(next, role).map((tier) => {
    const was = before.get(tier.label);
    before.delete(tier.label);
    return { ...tier, change: (!now ? "same" : !was ? "added" : same(was, tier) ? "same" : "changed") as TierChange };
  });
  return [...after, ...[...before.values()].map((tier) => ({ ...tier, change: "removed" as TierChange }))];
}

/** Whether a role of one model's row would differ after applying: its first seat, or any of its others or their order. */
export function seatChanged(now: Table | null, next: Table, role: string): boolean {
  if (!now) return false;
  const [a, b] = [rowChoices(now, role), rowChoices(next, role)];
  return (
    a.length !== b.length ||
    a.some((seat, i) => seat.harness !== b[i].harness || seat.model !== b[i].model || seat.thinking !== b[i].thinking)
  );
}

/** The roles a set of choices changes, in the screen's order. */
export function changedRoles(choices: Json): string[] {
  const seats = isObject(choices.seats) ? choices.seats : {};
  return [
    ...SEAT_ROLES.filter((role) => hasSeat(seats, role)),
    ...TIER_ROLES.filter((role) => isObject(choices[role]) && hasKeys(choices[role] as Json)),
  ];
}

/** The choices with nothing left for that role: it follows the table underneath again. */
export function clearRole(choices: Json, role: string): Json {
  const next: Json = { ...choices };
  if (TIER_ROLES.includes(role)) {
    delete next[role];
    return next;
  }
  const seats: Json = { ...(isObject(next.seats) ? next.seats : {}) };
  delete seats[role];
  if (Object.keys(seats).length) next.seats = seats;
  else delete next.seats;
  return next;
}

/** Whether two sets of choices are the same, whatever order their keys were written in. */
export function sameChoices(a: unknown, b: unknown): boolean {
  const ordered = (value: unknown): unknown =>
    Array.isArray(value)
      ? value.map(ordered)
      : isObject(value)
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, ordered(value[key])]),
          )
        : value;
  return JSON.stringify(ordered(a)) === JSON.stringify(ordered(b));
}
