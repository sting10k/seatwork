import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOM_DIR, ROOM_HOME, SEATS_FILE } from "../paths";
import { loadModels, promptVars, render, tableVars, type Models } from "./models";
import { SIGNAL_VARS } from "../../shared/signal-words";
import type { RoomParams } from "../policy";
import { inRoom, isRole, REVIEWING_SPECS, unaware } from "../../shared/workflow";
import { KNOWLEDGE_VARS } from "../../shared/knowledge-words";
import { parseJson, readText } from "../persisted";
import { acpAgent, capabilitiesOf } from "../../shared/harness";
import TABLE from "../../shared/harnesses.json";
import { promptAddenda } from "./packs";

/** The seats of the room: a provider named `<harness>-<role>`, or `<agent>-<role>` for an ACP agent of shared/acp-agents.json, the room's prompts for them, and which of them this machine has. */

/** One of Paseo's own providers a seat runs on: a row of shared/harnesses.json. */
export type BuiltIn = keyof typeof TABLE.harnesses;

/** Paseo's own providers a seat runs on, by their names, in the order of shared/harnesses.json. */
export const HARNESSES = Object.keys(TABLE.harnesses) as readonly BuiltIn[];

/** A seat's agent CLI: one of Paseo's own providers, or `acp`, an agent Paseo's generic ACP provider runs, named by `Seat.agent`. */
export type Harness = BuiltIn | "acp";

/** A seat; `agent` names its ACP agent where its harness is `acp`. */
export interface Seat {
  provider: string;
  harness: Harness;
  role: string;
  agent?: string;
}

/** The harness and ACP agent a provider's prefix names; null for one that names neither. */
function harnessOf(prefix: string): Pick<Seat, "harness" | "agent"> | null {
  if ((HARNESSES as readonly string[]).includes(prefix)) return { harness: prefix as Harness };
  return acpAgent(prefix) ? { harness: "acp", agent: prefix } : null;
}

/** The name a seat's CLI goes by in shared/harnesses.json and its hook: its ACP agent's, else its harness's. */
export const cliOf = (seat: Pick<Seat, "harness" | "agent">): string => seat.agent ?? seat.harness;

/** A seat is a provider named `<harness>-<role>`, e.g. `claude-lead`, or `<agent>-<role>`, e.g. `agy-lead`; any other provider is left alone. */
export function parseSeat(provider: string | undefined): Seat | null {
  if (!provider) return null;
  const dash = provider.indexOf("-");
  if (dash <= 0) return null;
  const cli = harnessOf(provider.slice(0, dash));
  const role = provider.slice(dash + 1);
  if (!cli || !isRole(role)) return null;
  return { provider, ...cli, role };
}

/** Whether a provider is one the room sets up: a seat of a role it has. */
export function isRoomProvider(provider: string): boolean {
  return parseSeat(provider) !== null;
}

/** A file's plain text, or null where there is none. */
function readIfExists(path: string): string | null {
  return existsSync(path) ? readText(path) : null;
}

/** Every seat the room's setup chose for a role on this machine, laid in Paseo or not (an ACP agent's before its home is signed in), read from the seats.json written when it was set up. */
export function chosenSeats(): string[] {
  if (!existsSync(SEATS_FILE)) return [];
  const parsed = parseJson(readFileSync(SEATS_FILE, "utf8")) as {
    seats?: Record<string, string[]>;
    providers?: string[];
  };
  const byRole = Object.entries(parsed.seats ?? {}).flatMap(([role, clis]) => clis.map((cli) => `${cli}-${role}`));
  return [...new Set([...(parsed.providers ?? []), ...byRole])].filter((provider) => parseSeat(provider));
}

/** The seats the room has on this machine, read from the seats.json written when it was set up. */
export function enabledSeats(): Seat[] {
  if (!existsSync(SEATS_FILE)) throw new Error(`seatwork: ${SEATS_FILE} not found; set the room up again`);
  const parsed = parseJson(readFileSync(SEATS_FILE, "utf8")) as { providers?: string[] };
  return (parsed.providers ?? []).map(parseSeat).filter((s): s is Seat => s !== null);
}

/** `specs/<name>.md` and its text, when the seat asked for a specialization the room has. */
function specSheet(name: string | undefined): { file: string; text: string } | null {
  if (!name || !/^[a-z0-9-]+$/.test(name)) return null;
  const file = join(ROOM_DIR, "specs", `${name}.md`);
  const text = readIfExists(file);
  return text === null ? null : { file, text };
}

/** The specializations the room has a sheet for. */
export function knownSpecs(): string[] {
  const dir = join(ROOM_DIR, "specs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((file) => file.endsWith(".md"))
    .map((file) => file.slice(0, -3))
    .sort();
}

/** What a seat's prompt is rendered from: its agent CLI (`harness`, and `agent` for a seat on an ACP agent), its specialization, the room's numbers, the table in force, the folder a reviewing seat writes the long part of its report in, whether the seat is offered the knowledge record and the decisions, and whether what the table fills is left empty (`withoutTable`). */
interface PromptContext {
  harness: Harness;
  agent: string | undefined;
  knowledge: boolean;
  decisions: boolean;
  spec?: string;
  params: RoomParams;
  models?: Models;
  reviews?: string;
  withoutTable?: boolean;
}

/** Words as a sentence lists them: the last after "or". */
const oneOf = (words: readonly string[]): string =>
  words.length > 1 ? `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}` : words.join("");

/** The mark of a prompt line read only by a seat offered the decisions. */
const WITH_DECISIONS = "with_decisions";

/** The mark of a prompt line read only by a seat offered the knowledge record. */
const WITH_KNOWLEDGE = "with_knowledge";

/** The mark of a prompt line read only by a seat whose CLI's providers hold it at work while a command it left running runs (`holdBackgroundCommands`). */
const WITH_BACKGROUND_HOLD = "with_background_hold";

/** A seat's prompt: the room's layer and its agent CLI's part, the same word for word for every seat of that CLI (every ACP agent's: the part common to them), then its role, what the installed packs add to it, and its spec; read on every call, and only a seat at home in the room is shown the room's directories; a seat told nothing of the room gets its role, the packs' lines for it and its spec alone; a line marked `{{with_decisions}}` is left out for a seat not offered the decisions, one marked `{{with_knowledge}}` for one not offered the knowledge record, and one marked `{{with_background_hold}}` for a seat whose CLI's row does not carry `holdBackgroundCommands`. */
export function rolePrompt(role: string, context: PromptContext): string {
  const vars = pageVars(context);
  const [shared, cli, own, spec] = pageSources(role, context).map(({ file, lines }) => {
    const missing: string[] = [];
    const rendered = render(lines.join("\n"), vars, (name) => missing.push(name));
    if (missing.length) console.error(`seatwork: ${file} uses unknown placeholders: ${missing.join(", ")}`);
    return rendered;
  });
  const needsRoomDir = inRoom(role);
  const added = promptAddenda(role);
  const parts = unaware(role)
    ? [own, ...added, spec ? `---\n\n${spec}` : null]
    : [
        shared,
        cli,
        `---\n\n# Seat: ${role}${context.spec ? ` (specialization: ${context.spec})` : ""}`,
        needsRoomDir ? `ROOM_DIR=${ROOM_DIR}. ROOM_HOME=${ROOM_HOME}.` : null,
        own,
        ...added,
        spec ? `---\n\n${spec}` : null,
      ];
  return parts.filter((p): p is string => typeof p === "string" && p.length > 0).join("\n\n");
}

/** The lines of a seat's page that the model table fills, rendered on the table in `context` as the page prints them; empty for a page that shows nothing of the table. */
export function tablePart(role: string, context: PromptContext & { models: Models }): string {
  const names = Object.keys(tableVars(context.models));
  if (names.length === 0) return "";
  const filled = new RegExp(`\\{\\{\\s*(${names.join("|")})\\s*\\}\\}`);
  const sources = pageSources(role, context);
  const shown = unaware(role) ? sources.slice(2) : sources;
  const vars = pageVars(context);
  return shown
    .flatMap(({ lines }) => lines.filter((line) => filled.test(line)))
    .map((line) => render(line, vars))
    .join("\n\n");
}

/** What a page's placeholders are filled with: the table's and the room's numbers, the room's words, its specializations and the folder a reviewing seat writes in. */
function pageVars(context: PromptContext): Record<string, string> {
  const models = context.models ?? loadModels();
  return {
    ...promptVars(models, context.params),
    ...(context.withoutTable ? Object.fromEntries(Object.keys(tableVars(models)).map((name) => [name, ""])) : {}),
    ...SIGNAL_VARS,
    ...KNOWLEDGE_VARS,
    specs: knownSpecs()
      .map((spec) => `\`${spec}\``)
      .join(", "),
    reviewing_specs: oneOf(REVIEWING_SPECS.map((spec) => `\`${spec}\``)),
    ...(context.reviews ? { reviews_folder: context.reviews } : {}),
    [WITH_DECISIONS]: "",
    [WITH_KNOWLEDGE]: "",
    [WITH_BACKGROUND_HOLD]: "",
  };
}

/** The files a seat's page is made of, in its order, the room's layer, its agent CLI's part, its role's and its spec's, each with the lines it keeps: one read only by a seat offered the decisions, or the knowledge record, is left out for a seat not offered it, and one read only where the seat's CLI holds a command left running is left out on any other. */
function pageSources(role: string, context: PromptContext): { file: string; lines: string[] }[] {
  const texts = [
    join(ROOM_DIR, "harness", "room.md"),
    join(ROOM_DIR, "harness", `${context.harness}-system.md`),
    join(ROOM_DIR, "roles", `${role}.md`),
  ].map((file) => {
    const text = readIfExists(file);
    if (!text) throw new Error(`seatwork: missing prompt file ${file} (set the room up again)`);
    return { file, text };
  });
  const sheet = specSheet(context.spec);
  const marked = new RegExp(`\\{\\{\\s*${WITH_DECISIONS}\\s*\\}\\}`);
  const recorded = new RegExp(`\\{\\{\\s*${WITH_KNOWLEDGE}\\s*\\}\\}`);
  const held = new RegExp(`\\{\\{\\s*${WITH_BACKGROUND_HOLD}\\s*\\}\\}`);
  const holds = capabilitiesOf(cliOf(context))?.holdBackgroundCommands === true;
  return [...texts, ...(sheet ? [sheet] : [])].map(({ file, text }) => {
    const lines = text.trim().split("\n");
    return {
      file,
      lines: lines.filter(
        (line) =>
          (context.decisions || !marked.test(line)) &&
          (context.knowledge || !recorded.test(line)) &&
          (holds || !held.test(line)),
      ),
    };
  });
}
