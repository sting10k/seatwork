import { existsSync, readFileSync } from "node:fs";
import { acpAgent } from "../../shared/harness";
import { join } from "node:path";
import { ROOM_DIR } from "../paths";
import type { RoomParams } from "../policy";
import { merge, mergeProject } from "../../shared/model-choices";
import { rolesWhere, tableNote, traits } from "../../shared/workflow";
import families from "../../shared/families.json";
import { isObject } from "../../shared/json";
import { parseJson } from "../persisted";

/** room/models.json: every model id the room uses; role prompts carry {{placeholders}} filled from it. */

/** One seat of a role of one model: its `<harness>-<role>/<model>` and the thinking level it is created at, "default" for none. */
export interface RowSeat {
  provider: string;
  thinking: string;
}

/** A role of one model's row: its first seat, the one a seat opens on, then its other seats. */
interface SeatModel extends RowSeat {
  alternatives?: RowSeat[];
}

/** One of a role's models: what its Owner picks it for, and never for. */
interface Tier {
  providers: string[];
  thinking: string;
  use: string;
  never: string;
}

/** A role of several models: its tiers, beside the table's own words about them. */
interface TierGroup {
  tiers: Record<string, Tier>;
  [word: string]: unknown;
}

/** The table: `seats` holds the roles of one model each; a role of several models has its own entry of tiers. */
export type Models = { seats: Record<string, SeatModel>; modes: Record<string, string | null> } & Record<
  string,
  unknown
>;

const MODELS_FILE = join(ROOM_DIR, "models.json");

/** The room's table, read from room/models.json. */
export function loadModels(): Models {
  if (!existsSync(MODELS_FILE)) throw new Error(`seatwork: ${MODELS_FILE} not found; set the room up again`);
  return parseJson(readFileSync(MODELS_FILE, "utf8")) as Models;
}

/** A role's entry when it is one of several models. */
export const tiersOf = (m: Models, role: string): TierGroup | undefined => {
  const group = m[role] as TierGroup | undefined;
  return group && typeof group === "object" && group.tiers ? group : undefined;
};

/** The session mode a provider's seat is created in, by the harness or ACP agent its name starts with: the table's, else the agent's profile's; null when it has none. */
export const modeOf = (m: Pick<Models, "modes">, provider: string): string | null => {
  const prefix = provider.slice(0, provider.indexOf("-"));
  return m.modes[prefix] ?? acpAgent(prefix)?.mode ?? null;
};

/** A role's models as its Owner reads them: one row a tier, in the table's order. */
function tierTable(tiers: Record<string, Tier>): string {
  const rows = Object.entries(tiers).map(
    ([tier, t]) =>
      `| ${tier} | ${t.providers.map((p) => `\`${p}\``).join(" · ")} | ${t.thinking} | ${t.use ?? "—"} | ${t.never ?? "—"} |`,
  );
  return ["| `tier` | `provider` | thinking | Use for | Never for |", "|---|---|---|---|---|", ...rows].join("\n");
}
const snake = (name: string) => name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

/** A param as prompts quote it: `readBudgetTokens` is {{read_budget}}, shown as ~80k. */
function paramVar(name: string, value: string | number): [string, string] {
  const unit = /(Minutes|Tokens)$/.exec(name)?.[1];
  const key = snake(unit ? name.slice(0, -unit.length) : name);
  if (typeof value !== "number") return [key, value];
  return [key, unit === "Tokens" ? `~${Math.round(value / 1000)}k` : value.toLocaleString("en-US")];
}

/** The placeholder map for role prompts: seats, tiers, the table's own words about a role (reviewThinking is {{review_thinking}}) and the params. */
export function promptVars(m: Models, params: RoomParams): Record<string, string> {
  const vars = tableVars(m);
  for (const [name, value] of Object.entries(params))
    if (value !== undefined) {
      const [key, shown] = paramVar(name, value);
      vars[key] = shown;
    }
  return vars;
}

/** The placeholders a table fills: each role of one model's seat, level and alternatives, each tiered role's table and its words. */
export function tableVars(m: Models): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const role of rolesWhere((role) => role.models === "one")) {
    const seat = m.seats[role];
    if (!seat) continue;
    vars[`${role}_provider`] = seat.provider;
    vars[`${role}_thinking`] = seat.thinking;
    vars[`${role}_alternatives`] =
      seatsOf(m, role)
        .slice(1)
        .map((one) => `\`${one.provider}\``)
        .join(", ") || "none";
  }
  for (const role of rolesWhere((role) => role.models === "tiers")) {
    const group = tiersOf(m, role);
    if (!group) continue;
    const models = new Set(Object.values(group.tiers).flatMap((tier) => tier.providers)).size;
    vars[`${role}_table`] = [tierTable(group.tiers), tableNote(role, models)].filter(Boolean).join("\n\n");
    for (const [word, value] of Object.entries(group)) if (typeof value === "string") vars[snake(word)] = value;
  }
  return vars;
}

/** Replaces {{name}} with vars[name]; an unknown name is left as it is and reported. */
export function render(text: string, vars: Record<string, string>, onMissing?: (name: string) => void): string {
  return text.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (whole, name: string) => {
    if (name in vars) return vars[name];
    onMissing?.(name);
    return whole;
  });
}

/** A role of one model's seats in the table's order, the first then the others, each with its own level; none where the table has no row for it. */
export function seatsOf(m: Pick<Models, "seats">, role: string): RowSeat[] {
  const seat = m.seats?.[role];
  return seat ? [{ provider: seat.provider, thinking: seat.thinking }, ...(seat.alternatives ?? [])] : [];
}

/** Every `<harness>-<role>/<model>` a role may run on, as the table names them. */
export function allowed(m: Models): Record<string, string[]> {
  return Object.fromEntries(
    rolesWhere(() => true).map((role) => [
      role,
      traits(role).models === "one"
        ? seatsOf(m, role).map((seat) => seat.provider)
        : Object.values(tiersOf(m, role)?.tiers ?? {}).flatMap((t) => t.providers ?? []),
    ]),
  );
}

/** Whether a row's other seat is written as the table writes one: a provider entry and a level, both words. */
const isRowSeat = (entry: unknown): entry is RowSeat =>
  isObject(entry) && typeof entry.provider === "string" && typeof entry.thinking === "string";

const providerOf = (entry: string): string => String(entry).split("/")[0];

/** The room's table with a project's `override` laid over it, checked for everything but whether its seats exist. */
function laidOver(override: unknown, where: string): Models {
  return layProjectModels(loadModels(), override, where);
}

/** `base` with `override` laid over it: objects merge, other values replace, null removes a key. */
export function layModels(base: Models, override: unknown, where: string): Models {
  if (!isObject(override)) throw new Error(`${where}: "models" must be an object shaped like ${MODELS_FILE}`);
  return checkModels(merge(base, override) as Models, where);
}

/** `base` with a project's `override` laid over it: objects merge like `layModels`, except each custom seat row owns its alternatives too. */
export function layProjectModels(base: Models, override: unknown, where: string): Models {
  if (!isObject(override)) throw new Error(`${where}: "models" must be an object shaped like ${MODELS_FILE}`);
  return checkModels(mergeProject(base, override) as Models, where);
}

/** `table` as the room reads a table: each role's seats written as the table writes them; throws, naming the entry, where it is not. */
export function checkModels(merged: Models, where: string): Models {
  for (const role of rolesWhere((role) => role.models === "one")) {
    const others: unknown = merged.seats?.[role]?.alternatives ?? [];
    const shape = `{"provider": "<harness>-${role}/<model>", "thinking": "<level or default>"}`;
    if (!Array.isArray(others))
      throw new Error(`${where}: the ${role} role's "alternatives" must be a list, each entry ${shape}`);
    const wrong = others.find((entry) => !isRowSeat(entry));
    if (wrong !== undefined)
      throw new Error(`${where}: the ${role} role's alternative ${JSON.stringify(wrong)} must be ${shape}`);
  }
  for (const [role, entries] of Object.entries(allowed(merged))) {
    if (entries.length === 0) throw new Error(`${where}: "models" leaves the ${role} role without a model`);
    for (const entry of entries) {
      if (!String(entry).includes("/")) throw new Error(`${where}: "${entry}" must be <harness>-<role>/<model>`);
      if (!providerOf(entry).endsWith(`-${role}`))
        throw new Error(`${where}: "${entry}" is listed for ${role} but is not a ${role} seat`);
    }
  }
  return merged;
}

/** The room's table under a project's `models`; throws, naming the entry, when unusable. */
export function projectModels(override: unknown, enabledProviders: string[], where: string): Models {
  if (override === undefined) return loadModels();
  const merged = laidOver(override, where);
  for (const entry of Object.values(allowed(merged)).flat()) {
    const provider = providerOf(entry);
    if (!enabledProviders.includes(provider))
      throw new Error(
        `${where}: "${entry}" names ${provider}, which the room has not enabled (enabled: ${enabledProviders.join(", ")})`,
      );
  }
  return merged;
}

/** The seats a project's `models` names that the room does not have yet. */
export function missingSeats(override: unknown, enabledProviders: string[], where: string): string[] {
  if (override === undefined) return [];
  const named = Object.values(allowed(laidOver(override, where)))
    .flat()
    .map(providerOf);
  return [...new Set(named)].filter((provider) => !enabledProviders.includes(provider));
}

/** The entries a table names that the room's own does not: their seats list them in Paseo once the room's setup is planned with that table. */
export function beyondRoom(m: Models): string[] {
  const room = new Set(Object.values(allowed(loadModels())).flat());
  return Object.values(allowed(m))
    .flat()
    .filter((entry) => !room.has(entry));
}

/** A table entry as its provider and model; the model id may hold slashes of its own. */
const split = (entry: string): [provider: string, model: string] => {
  const slash = entry.indexOf("/");
  return [entry.slice(0, slash), entry.slice(slash + 1)];
};

/** Whether a model name is the table's id or a dated build of it (`sonnet-20261001` is `sonnet`). */
const isModel = (model: string, id: string): boolean => model === id || model.startsWith(`${id}-`);

/** What the table in force makes of a seat about to be created. */
export type SeatFit = { ok: true; model?: string; thinking?: string } | { ok: false; listed: string[] };

/** Holds a new seat to the table in force, whatever model its creator's prompt names: a model the row lists stands with its asked level; a role of one model asked for none, or for one its row does not list, starts on the row's first seat on that provider at that seat's level; a role of several models asked for by provider alone starts on its first listed model. */
export function fitSeat(m: Models, role: string, provider: string, model: string | undefined): SeatFit {
  const listed = allowed(m)[role] ?? [];
  const mine = listed.filter((entry) => split(entry)[0] === provider);
  if (mine.length === 0) return { ok: false, listed };
  if (model && mine.some((entry) => isModel(model, split(entry)[1]))) return { ok: true };
  if (traits(role).models === "one") {
    const seat = seatsOf(m, role).find((one) => split(one.provider)[0] === provider)!;
    return { ok: true, model: split(seat.provider)[1], thinking: seat.thinking };
  }
  return model ? { ok: false, listed } : { ok: true, model: split(mine[0])[1] };
}

/** A tier's model on one provider, with what the tier is for. */
export interface TierModel {
  tier: string;
  model: string;
}

/** The tiers of a role that list a model on this provider, in the table's order. */
function tiersOn(m: Models, role: string, provider: string): TierModel[] {
  return Object.entries(tiersOf(m, role)?.tiers ?? {}).flatMap(([tier, one]) => {
    const entry = (one.providers ?? []).find((listed) => providerOf(listed) === provider);
    return entry ? [{ tier, model: split(entry)[1] }] : [];
  });
}

/** The next tier up on the same provider, as the table orders its tiers, and its model there; undefined where there is none. */
export function tierUp(m: Models, role: string, provider: string, model: string): TierModel | undefined {
  const tiers = tiersOn(m, role, provider);
  const at = tiers.findIndex((one) => isModel(model, one.model));
  return at < 0 ? undefined : tiers[at + 1];
}

/** A model's family by the parts of its id, else its agent CLI's; null when neither tells. */
export function familyOf(model: string | null | undefined, harness: string): string | null {
  const parts = (model ?? "")
    .toLowerCase()
    .split(/[/:._ -]+/)
    .filter(Boolean);
  for (const [family, words] of Object.entries(families.families))
    if (parts.some((part) => words.some((word) => part.startsWith(word)))) return family;
  return (families.byHarness as Record<string, string>)[harness] ?? null;
}
