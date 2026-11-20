import table from "./workflow.json";
import { SIGNAL_VARS } from "./signal-words";

/** The orchestration in force, from shared/workflow.json: code asks a role's traits, never its name; the room's role is the first at home in the room. */

/** What a role is and does: how the setup screen shows it, and which behaviors the code gives its seats. */
export interface RoleTraits {
  label: string;
  profile: string;
  icon: string;
  count: string;
  job: string;
  home?: "room";
  models: "one" | "tiers";
  progress?: boolean;
  briefs?: boolean;
  judges?: boolean;
  briefed?: boolean;
  writes?: boolean;
  reviews?: boolean;
  unaware?: boolean;
  narrates?: boolean;
  watches?: boolean;
  toolless?: boolean;
  named?: boolean;
  decides?: ("room" | "project")[];
  told?: ("room" | "project")[];
  tableNote?: { one: string; several: string };
}

type Note = keyof typeof table.notes;

const TRAITS = table.roles as Record<string, RoleTraits>;
const NONE: RoleTraits = { label: "", profile: "", icon: "", count: "", job: "", models: "one" };

export const ROLES: readonly string[] = Object.keys(TRAITS);
export const ROOM_PROJECT: string = table.roomProject;
export const ROOM_ROLE: string | undefined = ROLES.find((role) => TRAITS[role].home === "room");
const ROUTES: Readonly<Record<string, boolean>> = table.routes;
export const SPAWN: Readonly<Record<string, readonly string[]>> = table.spawn;
export const RETIRED: readonly string[] = table.retired;
export const REVIEW_STALL: string = table.reviewers.stall;

/** Whether the workflow has a role of this name. */
export const isRole = (name: string): boolean => Object.hasOwn(TRAITS, name);
/** A role's traits; none at all for a name that is no role. */
export const traits = (role: string | undefined): RoleTraits =>
  role && Object.hasOwn(TRAITS, role) ? TRAITS[role] : NONE;
/** The roles whose traits satisfy `pick`, in the workflow's order. */
export const rolesWhere = (pick: (traits: RoleTraits) => unknown): string[] =>
  ROLES.filter((role) => pick(TRAITS[role]));

export const ROOTS: readonly string[] = (() => {
  const home = ROLES.filter((role) => TRAITS[role].home === "room");
  return home.length ? home : ROLES.filter((role) => !ROLES.some((parent) => (SPAWN[parent] ?? []).includes(role)));
})();

/** Whether a seat of this role sits above every project, in the room's own. */
export const inRoom = (role: string | undefined): boolean => traits(role).home === "room";
/** Whether a seat of this role is told nothing of the room and takes the seat above for a person. */
export const unaware = (role: string | undefined): boolean => traits(role).unaware === true;
/** Of the room's and its project's, the scopes whose decisions reach a seat of this role: in its prompt when it starts, and in its list. */
export const toldOf = (role: string | undefined): readonly ("room" | "project")[] => traits(role).told ?? [];
/** Whether a seat of this role is a project's narrator, started and read by the room alone. */
export const narrates = (role: string | undefined): boolean => traits(role).narrates === true;
/** Whether a seat of this role starts with no tool of its harness. */
export const toolless = (role: string | undefined): boolean => traits(role).toolless === true;
/** Whether mail goes from `from` to `to` by the route table. */
export const routeOpen = (from: string, to: string): boolean => ROUTES[`${from}>${to}`] === true;
/** Whether a role may create seats: such a seat owns the seats under it. */
export const owns = (role: string | undefined): boolean => (SPAWN[role ?? ""] ?? []).length > 0;
/** Whether a seat of role `upper` stands above one of role `role` by the spawn table: it creates that role, or a role that does. */
export function above(upper: string | undefined, role: string | undefined): boolean {
  const seen = new Set<string>();
  const next = [upper ?? ""];
  while (next.length > 0) {
    const one = next.pop()!;
    if (seen.has(one)) continue;
    seen.add(one);
    for (const made of SPAWN[one] ?? []) {
      if (made === role) return true;
      next.push(made);
    }
  }
  return false;
}
/** How a seat of `role` shows to a seat of role `reader`: `owner` when the reader answers a seat of that role above it as its Owner, `unnamed` when it stands above such a role, as a seat knows only its Owner, else `role`, by its role. */
export function shownAs(role: string, reader: string): "owner" | "unnamed" | "role" {
  const owners = ROLES.filter((one) => routeOpen(reader, one) && above(one, reader));
  if (owners.includes(role)) return "owner";
  return owners.some((one) => above(role, one)) ? "unnamed" : "role";
}
/** The roles a role creates: the tree the setup screen draws. */
export const childrenOf = (role: string): readonly string[] => SPAWN[role] ?? [];
/** Whether only a person reads a seat of this role: no role creates it with a route up open, and the room does not read it as a narrator's. */
export const readByPerson = (role: string | undefined): boolean =>
  role !== undefined &&
  isRole(role) &&
  !narrates(role) &&
  ROLES.every((owner) => !childrenOf(owner).includes(role) || !routeOpen(role, owner));

/** A seat as the workflow reads it: its role, the spec kept at its creation, and its creator's title as given. */
export interface SeatKind {
  role: string;
  spec?: string;
}

/** Whether a seat of this role takes a name from the pool. */
export const named = (role: string | undefined): boolean => traits(role).named === true;

/** Whether a seat of role `parent` may create one of role `child`. */
export const maySpawn = (parent: string, child: string): boolean => (SPAWN[parent] ?? []).includes(child);

/** The label a create request names a seat's spec by. */
export const SPEC_LABEL = table.specLabel;

/** The specs that make their seat a reviewer, which writes nothing. */
export const REVIEWING_SPECS: readonly string[] = table.reviewers.specs;

/** Whether a spec makes its seat a reviewer, which writes nothing. */
const reviewSpec = (spec: string | undefined): boolean => spec !== undefined && REVIEWING_SPECS.includes(spec);

/** A seat that reads and reports: by its role or the spec it was created with. */
export function reviews(seat: SeatKind): boolean {
  return traits(seat.role).reviews === true || reviewSpec(seat.spec);
}

/** Whether a seat's turns may hand work in to the seat above it: a writer told nothing of the room, but a reviewer. */
export function handsIn(seat: SeatKind): boolean {
  return unaware(seat.role) && traits(seat.role).writes === true && !reviews(seat);
}

/** A text with its `{{name}}` placeholders filled from `vars`; one without a value stays as written. */
const fill = (text: string, vars: Record<string, string | number>) =>
  text.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => (Object.hasOwn(vars, name) ? String(vars[name]) : whole));

/** One of the room's lines about a task's rounds, filled, its room words too. */
export const note = (name: Note, vars: Record<string, string | number>): string =>
  fill(table.notes[name], { ...SIGNAL_VARS, ...vars });

/** The line under a role's table of models in prompts, for one model or several. */
export function tableNote(role: string, models: number): string {
  const lines = traits(role).tableNote;
  return lines ? (models > 1 ? lines.several : lines.one) : "";
}
