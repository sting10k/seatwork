import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { RecoveryPolicy } from "./orchestration/recovery";
import { decisionsInRange, knowledgeInRange, type DecisionsPolicy, type KnowledgePolicy } from "./knowledge/index";
import type { OwnSwitches } from "./orchestration/registry";

/** Whether the knowledge record is on where a project gives `own` (none: the room's): the policy's numbers in range and the mode in force there on. */
export const knowledgeOn = (policy: Pick<RuntimePolicy, "knowledge">, own?: OwnSwitches["knowledge"]): boolean =>
  knowledgeInRange(policy.knowledge) && (own?.mode ?? policy.knowledge?.mode) === "on";

/** Whether decisions are on where a project gives `own` (none: the room's): the policy's numbers in range and the mode in force there on. */
export const decisionsOn = (policy: Pick<RuntimePolicy, "decisions">, own?: OwnSwitches["decisions"]): boolean =>
  decisionsInRange(policy.decisions) && (own?.mode ?? policy.decisions?.mode) === "on";
import type { TimelinePolicy } from "./timeline/index";
import type { BudgetPolicy } from "./operations/budget";
import type { McpPolicy } from "./orchestration/role-mcp";
import type { InstructionFiles } from "./orchestration/instructions";
import type { AcceptancePolicy } from "./acceptance/index";
import type { HookPolicy } from "./hook/index";
import type { WorkPolicy } from "./work/store";
import { ROOM_HOME } from "./paths";
import { parseJson } from "./persisted";
import type { BuiltIn, Harness } from "./orchestration/seats";

/** Types and loader for policy.json: no defaults here, a broken file stops the plugin. */

/** A Claude seat's runtime choices: its denied skills, and the tool sets each role is denied (`disallowedTools`), which a Codex seat's home forbids too. */
interface ClaudeRuntimePolicy {
  deniedSkills: string[];
  disallowedTools?: { sets: Record<string, string[]>; roles: Record<string, string[]> };
}

/** How a harness's seats start: `{runtime}` in an env value is the seat's home; `extraArgs` are launch flags; `options` Paseo's provider options; `settings` the CLI's own settings it starts with. */
interface LaunchPolicy {
  env: Record<string, string>;
  extraArgs?: Record<string, string | null>;
  options?: Record<string, unknown>;
  settings?: Record<string, unknown>;
}

export interface CodexRuntimePolicy {
  shareFiles: string[];
  shareSkills: string[];
  sharePlugins: boolean;
  shareHooks: boolean;
  stripTables: string[];
  stripKeys: string[];
  featuresOff: string[];
  toolsOff?: string[];
  multiAgentV2Off: boolean;
  agentsOff: boolean;
  listSkills?: boolean;
  projectTrust: string;
}

/** What the room does for the Owner in the app: `notify` sends the person's devices a notification when something new waits on them or a run is done. */
interface OwnerPolicy {
  notify: boolean;
}

interface PiRuntimePolicy {
  shareFiles: string[];
  shareDirs: string[];
  settings: Record<string, unknown>;
}

interface OpenCodeRuntimePolicy {
  shareEntries: string[];
  config: Record<string, unknown>;
}

/** Mail delivery. */
export interface MailPolicy {
  port: number;
  gatherReviews?: boolean;
  quietChars: number;
  dedupeSeconds: number;
  keepDays?: number;
  expireUnreadDays?: number;
}

/** Knobs that role prompts quote; rendered into {{...}} placeholders at seat creation. */
export interface RoomParams {
  [name: string]: string | number | undefined;
  mailChars: number;
}

/** How the room works beside its workflow (shared/workflow.json): its numbers, the instruction files its seats read, recovery, rotation, work store. */
interface RoomPolicy {
  params: RoomParams;
  instructions?: InstructionFiles;
  recovery: RecoveryPolicy;
  rotation: { answerMinutes: number };
  work: WorkPolicy;
}

/** Garbage collection, see gc.ts. Hours of 0 mean "never archive that role", a floor of 0 that no temporary folder goes early; the file is a person's, so the floor is checked where it is used (scratch.ts). */
export interface GcPolicy {
  everyMinutes: number;
  idleHoursBeforeArchive: Record<string, number>;
  tellParent: boolean;
  scratchFreeFloorGiB?: unknown;
  runtimes: Partial<Record<Harness, RuntimeLeftovers>>;
}

/** What an agent CLI leaves in a seat's home: what it makes again, and its session folders. */
export interface RuntimeLeftovers {
  rebuilt: string[];
  sessions: string[];
}

/** This machine's ACP agents (shared/acp-agents.json): by agent, the program that runs it, empty where it has none, how the room signs its home in (`link`, else its owner's own login), and the models its owner had read from the agent itself on the Seatwork screen, none where it has not. */
export interface AcpPolicy {
  agents: Record<string, { command?: string; signIn?: string; models?: { id: string; label: string }[] }>;
}

/** The room's policy as the running room reads it; `paseoTools` is the Paseo tools each role's seats get, none for a role it leaves out. */
export interface RuntimePolicy {
  room: RoomPolicy;
  mail: MailPolicy;
  gc: GcPolicy;
  owner: OwnerPolicy;
  launch: Record<BuiltIn, LaunchPolicy>;
  acp: AcpPolicy;
  claude: ClaudeRuntimePolicy;
  codex: CodexRuntimePolicy;
  pi: PiRuntimePolicy;
  opencode: OpenCodeRuntimePolicy;
  hook: HookPolicy;
  acceptance?: AcceptancePolicy;
  knowledge?: KnowledgePolicy;
  decisions?: DecisionsPolicy;
  budget?: BudgetPolicy;
  mcp?: McpPolicy;
  timeline?: TimelinePolicy;
  paseoTools: Record<string, string[]>;
  ownAgentMode: boolean;
}

export const POLICY_FILE = join(ROOM_HOME, "policy.json");

/** A Claude seat's denied tools: the sets its role lists in `claude.disallowedTools`. */
export function claudeDisallowed(raw: Record<string, any>, role: string): string[] {
  const { sets, roles } = raw.claude.disallowedTools as {
    sets: Record<string, string[]>;
    roles: Record<string, string[]>;
  };
  return (roles[role] ?? []).flatMap((name) => {
    if (!sets[name])
      throw new Error(`paseo/policy.json: claude.disallowedTools.roles.${role} names an unknown set "${name}"`);
    return sets[name];
  });
}

export const REQUIRED_KEYS = [
  "claude",
  "claude.launch",
  "room",
  "room.params",
  "room.recovery",
  "room.rotation",
  "room.work",
  "mail",
  "mail.quietChars",
  "mail.dedupeSeconds",
  "gc",
  "gc.runtimes",
  "owner",
  "owner.notify",
  "codex.launch",
  "codex.runtime",
  "pi.launch",
  "pi.runtime",
  "opencode.launch",
  "opencode.runtime",
  "hook",
];

/** The value at a dotted key of a parsed policy; undefined where a part of the way is not there. */
export function valueAt(policy: Record<string, any>, key: string): unknown {
  return key.split(".").reduce<any>((node, part) => node?.[part], policy);
}

/** The policy the room runs on, read from the room home; it stops on one without a key of REQUIRED_KEYS (a parent listed before its children), which setting the room up puts back. */
export function loadPolicy(): RuntimePolicy {
  if (!existsSync(POLICY_FILE)) throw new Error(`seatwork: ${POLICY_FILE} not found; set the room up again`);
  const parsed = parseJson(readFileSync(POLICY_FILE, "utf8")) as Record<string, any>;
  const missing = REQUIRED_KEYS.find((key) => valueAt(parsed, key) == null);
  if (missing) throw new Error(`seatwork: ${POLICY_FILE} is missing "${missing}" (set the room up again)`);
  const { claude, room } = parsed;
  if (typeof parsed.owner.notify !== "boolean")
    throw new Error(`seatwork: ${POLICY_FILE} owner.notify must be true or false`);
  return {
    room: {
      params: room.params,
      instructions: room.instructions,
      recovery: room.recovery,
      rotation: room.rotation,
      work: room.work,
    },
    mail: parsed.mail,
    gc: parsed.gc,
    owner: { notify: parsed.owner.notify },
    launch: {
      claude: claude.launch,
      codex: parsed.codex.launch,
      pi: parsed.pi.launch,
      opencode: parsed.opencode.launch,
    },
    acp: { agents: parsed.acp?.agents ?? {} },
    claude: { deniedSkills: claude.deniedSkills ?? [], disallowedTools: claude.disallowedTools },
    codex: parsed.codex.runtime,
    pi: parsed.pi.runtime,
    opencode: parsed.opencode.runtime,
    hook: parsed.hook,
    acceptance: parsed.acceptance,
    knowledge: parsed.knowledge,
    decisions: parsed.decisions,
    budget: parsed.budget,
    mcp: parsed.mcp,
    timeline: parsed.timeline,
    paseoTools: parsed.paseoTools?.allow ?? {},
    ownAgentMode: parsed.daemon?.ownAgentMode === "room",
  };
}

const stampOf = (file: string): string => {
  try {
    const stat = statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return "";
  }
};

/** Keeps a running policy's budget and MCP servers as its file has them, read again when the file changes, so what the owner changed there holds without a restart. */
export function followOwned(policy: RuntimePolicy): () => void {
  let seen = stampOf(POLICY_FILE);
  return () => {
    const now = stampOf(POLICY_FILE);
    if (now === seen) return;
    try {
      const file = parseJson(readFileSync(POLICY_FILE, "utf8")) as Pick<RuntimePolicy, "budget" | "mcp">;
      policy.budget = file.budget;
      policy.mcp = file.mcp;
      seen = now;
    } catch {
      // a file half written, or no JSON: what was read last stands until the file is whole
    }
  };
}
