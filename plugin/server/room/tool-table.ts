import table from "../../shared/tools.json";
import work from "../../shared/work.json";
import mailConfig from "../../shared/mail.json";
import operations from "../../shared/operations.json";
import timeline from "../../shared/timeline.json";
import { KNOWLEDGE_VARS } from "../../shared/knowledge-words";
import {
  above,
  childrenOf,
  inRoom,
  narrates,
  owns,
  readByPerson,
  ROLES,
  routeOpen,
  traits,
  unaware,
} from "../../shared/workflow";
import { knownSpecs } from "../orchestration/seats";
import { offered, QUIET, SEAT_SIGNALS, type Direction } from "../signals";
import { SIGNAL_VARS } from "../../shared/signal-words";
import { OWNER_QUESTION_CHARS } from "./status";
import { VIEWS } from "../coordination/reader";
import { ENTRY_KINDS } from "../knowledge/record";
import { NOTE_KINDS } from "../operations/index";
import { ON_OFF, ROOM_VALUE, TIMELINE_MODES } from "../../shared/project-switches";
import { OUTCOMES } from "../timeline/answer";
import { PACES } from "../timeline/tool";

/** The room's own tools, written once in shared/tools.json: a seat is given those its role may call, each as its role is shown it. */

interface ToolRow {
  callers: "any" | "spawners" | "project spawners" | "room" | "watchers" | "narrators" | "personal";
  description: string;
  inputSchema: Record<string, unknown>;
  parts?: ToolPart[];
}

/** One part of what a tool adds for some roles: `recorders`, a role that records decisions; `room`, a role at home in the room. */
interface ToolPart {
  to: "recorders" | "room";
  description?: string;
  do?: string[];
  properties?: Record<string, unknown>;
}

/** Which of the room's switched tools a seat is offered: the knowledge record's and the decisions'. */
export interface ToolSwitches {
  knowledge: boolean;
  decisions: boolean;
}

/** The tools a switch offers, by the switch. */
const SWITCHED: Readonly<Record<keyof ToolSwitches, string>> = {
  knowledge: "seatwork_knowledge",
  decisions: "seatwork_decisions",
};

/** A room tool as a seat is shown it: its name, its description and its arguments' JSON Schema. */
export interface RoomTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const TOOLS = table.tools as Record<string, ToolRow | undefined>;
export const TOOL_NAMES: readonly string[] = Object.keys(table.tools);

/** A value of the room's own that a tool's text names, as `{{name}}`: a list is joined in text, and is the whole value where it stands alone, as an enum. */
type Vars = Record<string, string | readonly string[]>;

function fill(value: unknown, vars: Vars): unknown {
  if (typeof value === "string") {
    const alone = /^\{\{(\w+)\}\}$/.exec(value)?.[1];
    if (alone && Array.isArray(vars[alone])) return [...vars[alone]];
    return value.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => {
      const one = vars[name];
      return one === undefined ? whole : typeof one === "string" ? one : one.join(", ");
    });
  }
  if (Array.isArray(value)) return value.map((item) => fill(item, vars));
  if (value !== null && typeof value === "object")
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item, vars)]));
  return value;
}

/** A JSON Schema as shared/tools.json writes one. */
type Schema = Record<string, any>;

/** Whether a field takes null as written: one of any type, or one whose type lists null, where null says something of its own. */
const takesNull = (field: Schema): boolean =>
  (field.type === undefined && field.anyOf === undefined) || (Array.isArray(field.type) && field.type.includes("null"));

/** A schema whose every field a call may leave out takes null as well, as models send null for "none". */
function nullable(schema: Schema): Schema {
  const shown: Schema = { ...schema };
  if (schema.items) shown.items = nullable(schema.items);
  if (schema.properties) {
    const required = new Set<string>(schema.required ?? []);
    shown.properties = Object.fromEntries(
      Object.entries(schema.properties as Record<string, Schema>).map(([key, field]) => {
        const { description, ...inner } = nullable(field);
        const told = description === undefined ? {} : { description };
        return required.has(key) || takesNull(field)
          ? [key, { ...inner, ...told }]
          : [key, { anyOf: [inner, { type: "null" }], ...told }];
      }),
    );
  }
  return shown;
}

/** A tool's text and arguments, with the parts it adds for the roles a part is `to`: those of `takes`. */
function laid(row: ToolRow, takes: (part: ToolPart) => boolean): Pick<ToolRow, "description" | "inputSchema"> {
  const parts = (row.parts ?? []).filter(takes);
  if (parts.length === 0) return row;
  const schema = row.inputSchema as Schema;
  return {
    description: [row.description, ...parts.flatMap((part) => part.description ?? [])].join(" "),
    inputSchema: {
      ...schema,
      properties: {
        ...schema.properties,
        do: {
          ...schema.properties.do,
          enum: [...schema.properties.do.enum, ...parts.flatMap((part) => part.do ?? [])],
        },
        ...Object.assign({}, ...parts.map((part) => part.properties)),
      },
    },
  };
}

/** A tool as a seat of `role` is shown it, its `{{placeholders}}` filled from `vars`. */
function roomTool(name: string, vars: Vars, role: string): RoomTool {
  const row = TOOLS[name];
  if (!row) throw new Error(`seatwork: shared/tools.json defines no tool ${name}`);
  const records = (traits(role).decides ?? []).length > 0;
  const { description, inputSchema } = laid(row, (part) => (part.to === "room" ? inRoom(role) : records));
  const shown = fill({ description, inputSchema: nullable(inputSchema) }, vars) as Omit<RoomTool, "name">;
  return { name, ...shown };
}

/** A value as the room reads it under `schema`: a null where a field takes none is left out. */
function bare(value: unknown, schema: Schema): unknown {
  if (Array.isArray(value)) return schema.items ? value.map((one) => bare(one, schema.items)) : value;
  if (value === null || typeof value !== "object" || !schema.properties) return value;
  const fields = schema.properties as Record<string, Schema | undefined>;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, one]) => one !== null || !fields[key] || takesNull(fields[key]))
      .map(([key, one]) => [key, fields[key] ? bare(one, fields[key]) : one]),
  );
}

/** A call's arguments as the room reads them: a null in a field the tool takes no null in is left out, as the seat meant. */
export const leftOut = (name: string, args: Record<string, unknown>): Record<string, unknown> =>
  TOOLS[name] ? (bare(args, laid(TOOLS[name], () => true).inputSchema) as Record<string, unknown>) : args;

/** The room's tools a seat of this role calls to answer the room, unasked: a narrator's, its only ones. */
export const answerTools = (role: string | undefined): string[] =>
  narrates(role) ? TOOL_NAMES.filter((name) => TOOLS[name]?.callers === "narrators") : [];

/** Whether a seat of this role may call a tool. A narrator calls its own tools alone. */
function mayCall(name: string, role: string | undefined): boolean {
  const callers = TOOLS[name]?.callers;
  if (narrates(role) !== (callers === "narrators")) return false;
  return (
    callers === "narrators" ||
    callers === "any" ||
    (callers === "spawners" && owns(role)) ||
    (callers === "project spawners" && owns(role) && !inRoom(role)) ||
    (callers === "room" && inRoom(role)) ||
    (callers === "watchers" && (traits(role).watches === true || inRoom(role))) ||
    (callers === "personal" && readByPerson(role))
  );
}

/** The words a seat of `role` may give on each route its mail takes, and all of them in the order a seat is shown them. */
function signalsOf(role: string): { signals: string[]; signal_routes: string } {
  const routes = ROLES.filter((reader) => routeOpen(role, reader)).map((reader) => {
    const direction: Direction = above(role, reader) ? "down" : above(reader, role) ? "up" : "across";
    const label = traits(reader).label || reader;
    const to =
      direction === "down" ? `to a ${label} under you` : direction === "up" ? `to your Owner` : `to a ${label}`;
    return { to, words: offered(role, reader, direction) };
  });
  const words = new Set(routes.flatMap((route) => route.words));
  return {
    signals: SEAT_SIGNALS.filter((word) => words.has(word)),
    signal_routes: routes.map(({ to, words }) => `${to}: ${words.length ? words.join(", ") : "none"}`).join("; "),
  };
}

/** Every switched tool offered. */
export const ALL_SWITCHES: ToolSwitches = { knowledge: true, decisions: true };

/** The names of the tools a seat of `role` is given, in the order shared/tools.json lists them: those its role may call but a switched one its switch leaves off, and to a seat told nothing of the room only those it answers through. */
export const toolNamesOf = (role: string, switches: ToolSwitches = ALL_SWITCHES): string[] => {
  const off = new Set(
    (Object.keys(SWITCHED) as (keyof ToolSwitches)[]).flatMap((key) => (switches[key] ? [] : [SWITCHED[key]])),
  );
  return unaware(role) ? answerTools(role) : TOOL_NAMES.filter((name) => !off.has(name) && mayCall(name, role));
};

/** The tools a seat of `role` is given with its switches, as its role is shown them, a part only to the roles it is `to`: the same whether the room runs or not. */
export function toolsOf(role: string, switches: ToolSwitches): RoomTool[] {
  const vars = {
    ...SIGNAL_VARS,
    ...KNOWLEDGE_VARS,
    ...signalsOf(role),
    quiet_signals: SEAT_SIGNALS.filter((word) => QUIET.has(word)).join(" and "),
    owner_question_chars: String(OWNER_QUESTION_CHARS),
    spawn_roles: childrenOf(role),
    specs: knownSpecs(),
    followup_kinds: Object.keys(work.kinds),
    followup_kinds_said: Object.entries(work.kinds)
      .map(([kind, meaning]) => `${kind}: ${meaning}`)
      .join("; "),
    inbox_views: VIEWS,
    inbox_limit: String(mailConfig.inbox.limit),
    inbox_limit_most: String(mailConfig.inbox.limitMost),
    entry_kinds: ENTRY_KINDS,
    trace_note_kinds: NOTE_KINDS,
    snooze_most_hours: String(operations.snoozeMostHours),
    project_timeline: [...TIMELINE_MODES, ROOM_VALUE],
    project_on_off: [...ON_OFF, ROOM_VALUE],
    paces: PACES,
    stats_days: String(timeline.statsDays),
    stats_days_most: String(timeline.statsDaysMost),
    objection_outcomes: OUTCOMES,
  };
  return toolNamesOf(role, switches).map((name) => roomTool(name, vars, role));
}
