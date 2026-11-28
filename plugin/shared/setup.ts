import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/** The setup screen's settings and questions to the plugin; model choices are differences from the room's table, in its own shape. */

const modelChoices = z.record(z.string(), z.json());

export const roomSettings = defineSettings({
  id: "room",
  scope: "host",
  version: 1,
  // a choice saved as "chime" before notifications is read as "notify", the version kept so an older plugin still reads it
  schema: z.preprocess(
    (stored) =>
      stored !== null &&
      typeof stored === "object" &&
      !("notify" in stored) &&
      "chime" in stored &&
      typeof stored.chime === "boolean"
        ? { ...stored, notify: stored.chime }
        : stored,
    z.object({
      models: modelChoices.default({}),
      notify: z.boolean().default(true),
    }),
  ),
});
export type RoomChoices = z.infer<typeof roomSettings.schema>;

const choices = z.object({ models: modelChoices, notify: z.boolean() });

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

const project = z.object({
  name: z.string(),
  root: z.string(),
  file: z.string(),
  own: z.boolean(),
  models: modelChoices,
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
    checks: z.array(check),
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
  input: z.object({ name: z.string(), models: modelChoices.nullable() }),
  output: z.object({ own: z.boolean(), seats: z.array(z.string()) }),
});

/** Reads an ACP agent's models from the agent itself, on its owner's press: how many it gave, and when. */
export const setupAcpModels = defineRpc({
  name: "setup.acp-models",
  input: z.object({ agent: z.string() }),
  output: z.object({ models: z.number(), at: z.string() }),
});

/** A path as its owner writes it: the home folder, /Users/x, /home/x or C:\Users\x, as ~. */
export const ownerPath = (path: string): string =>
  path.replace(/^\/(Users|home)\/[^/]+/, "~").replace(/^[A-Za-z]:\\Users\\[^\\]+/i, "~");
