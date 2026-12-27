import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { ON_OFF, ROOM_VALUE, TIMELINE_MODES, type ProjectSwitches, type RoomSwitches } from "./project-switches";

/** The setup screen's settings and questions to the plugin; model choices are differences from the room's table, in its own shape. */

const modelChoices = z.record(z.string(), z.json());

/** A project's own switches, flat; a key absent where it follows the room's. */
const projectSwitches = z.object({
  timeline: z.enum(TIMELINE_MODES).optional(),
  acceptance: z.enum(ON_OFF).optional(),
  knowledge: z.enum(ON_OFF).optional(),
  decisions: z.enum(ON_OFF).optional(),
});

/** The room's switches, as its policy gives them. */
const roomSwitches = z.object({
  timeline: z.enum(TIMELINE_MODES),
  acceptance: z.enum(ON_OFF),
  knowledge: z.enum(ON_OFF),
  decisions: z.enum(ON_OFF),
});

/** The screen's choices for the room; `switches` are differences from the policy the plugin ships, a key absent where the shipped value stands. */
export const roomSettings = defineSettings({
  id: "room",
  scope: "host",
  version: 1,
  schema: z.object({
    models: modelChoices.default({}),
    notify: z.boolean().default(true),
    switches: projectSwitches.default({}),
  }),
});
export type RoomChoices = z.infer<typeof roomSettings.schema>;

const choices = z.object({ models: modelChoices, notify: z.boolean(), switches: projectSwitches.default({}) });

const harness = z.object({
  id: z.string(),
  label: z.string(),
  available: z.boolean(),
  why: z.string(),
  models: z.array(
    z.object({ id: z.string(), label: z.string(), thinking: z.array(z.string()), defaultThinking: z.string() }),
  ),
});

/** An ACP agent's check as its card on the screen tells it: the agent, its seats' state in one short line, the name of the press that shows the check's full words, the command that signs in (null for none to type), and whether the models its seats are offered were read from the agent itself, not the plugin's own list. */
const acpCard = z.object({
  agent: z.string(),
  line: z.string(),
  press: z.string(),
  command: z.string().nullable(),
  modelsRead: z.boolean(),
});

/** What the owner should know before trusting the room on this machine: `ok` null is "cannot tell", `applies` marks what Apply sets right, and `acp` is the card of the ACP agent the check is of. */
const check = z.object({
  id: z.string(),
  label: z.string(),
  ok: z.boolean().nullable(),
  detail: z.string(),
  applies: z.boolean().optional(),
  acp: acpCard.optional(),
});
export type SetupCheck = z.input<typeof check>;

/** The switches the screen saves for a project: a value of its own, `room` to follow the room's again; a key absent leaves that switch as it is. */
const switchChoices = z.object({
  timeline: z.enum([...TIMELINE_MODES, ROOM_VALUE]).optional(),
  acceptance: z.enum([...ON_OFF, ROOM_VALUE]).optional(),
  knowledge: z.enum([...ON_OFF, ROOM_VALUE]).optional(),
  decisions: z.enum([...ON_OFF, ROOM_VALUE]).optional(),
});

/** A skill as the screen lists it: what its own front matter says of it, the roles given it, and where it comes from: `room`, `pack:<pack>` or `local`. */
const skill = z.object({
  name: z.string(),
  description: z.string(),
  roles: z.array(z.string()),
  source: z.string(),
});

/** A law preset a project may take, as the screen lists it: `id` is what a project's settings name it by. */
const lawPreset = z.object({ id: z.string(), name: z.string(), description: z.string(), source: z.string() });

/** A registered project as the screen lists it: `own` whether it has a model table of its own, `switches` those of the room's it gives itself, `lawPresets` the presets its law opens with, in order, installed or not. */
const project = z.object({
  name: z.string(),
  root: z.string(),
  file: z.string(),
  own: z.boolean(),
  models: modelChoices,
  switches: projectSwitches,
  lawPresets: z.array(z.string()),
  error: z.string().nullable(),
});

export const setupState = defineRpc({
  name: "setup.state",
  input: z.object({}),
  output: z.object({
    version: z.string(),
    home: z.string(),
    applied: choices.extend({ version: z.string(), seats: z.array(z.string()) }).nullable(),
    table: z.json(),
    harnesses: z.array(harness),
    projects: z.array(project),
    skills: z.array(skill),
    lawPresets: z.array(lawPreset),
    checks: z.array(check),
    switches: roomSwitches,
    shippedSwitches: roomSwitches,
  }),
});

export const setupInit = defineRpc({
  name: "setup.init",
  input: choices,
  output: z.object({ seats: z.array(z.string()), removed: z.array(z.string()), notes: z.array(z.string()) }),
});

export const setupRemove = defineRpc({
  name: "setup.remove",
  input: z.object({}),
  output: z.object({
    removed: z.array(z.string()),
    movedTo: z.string(),
    notes: z.array(z.string()),
  }),
});

export const setupProject = defineRpc({
  name: "setup.project",
  input: z.object({
    name: z.string(),
    models: modelChoices.nullable(),
    switches: switchChoices.optional(),
    lawPresets: z.array(z.string()).optional(),
  }),
  output: z.object({ own: z.boolean(), seats: z.array(z.string()) }),
});

/** Reads an ACP agent's models from the agent itself, on its owner's press: how many it gave, and when. */
export const setupAcpModels = defineRpc({
  name: "setup.acp-models",
  input: z.object({ agent: z.string() }),
  output: z.object({ models: z.number(), at: z.string() }),
});

/** The switches of `live` that differ from `shipped`: what the screen keeps as its choices for the room. */
export const diffSwitches = (live: RoomSwitches, shipped: RoomSwitches): ProjectSwitches =>
  Object.fromEntries(
    (Object.keys(shipped) as (keyof RoomSwitches)[]).flatMap((key) =>
      live[key] !== shipped[key] ? [[key, live[key]]] : [],
    ),
  );

/** The room's switches a draft of the screen's choices gives: the shipped value where it gives none. */
export const draftSwitches = (shipped: RoomSwitches, chosen: ProjectSwitches): RoomSwitches => ({
  ...shipped,
  ...chosen,
});

/** A path as its owner writes it: the home folder, /Users/x, /home/x or C:\Users\x, as ~. */
export const ownerPath = (path: string): string =>
  path.replace(/^\/(Users|home)\/[^/]+/, "~").replace(/^[A-Za-z]:\\Users\\[^\\]+/i, "~");
