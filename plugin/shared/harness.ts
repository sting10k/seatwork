import TABLE from "./harnesses.json";
import ACP from "./acp-agents.json";
import MAIL from "./mail.json";

/** What the room does by agent CLI, read from shared/harnesses.json and shared/acp-agents.json: code asks a CLI's capability, never its name. */

/** The shape of the room's hook's answer a CLI reads (shared/harnesses.json, `$comment`). */
export type HookAnswer = "hookSpecificOutput" | "note" | "decision";

/** How mail marked for now reaches a seat in its turn (shared/harnesses.json, `$comment_carriers`). */
export type Carrier = keyof typeof TABLE.carriers;

/** A failure's kind: a quota, a refused account or prompt, or a passing fault. */
export type FailureKind = "limited" | "service" | "fatal";

/** The grammar a shell tool's commands are read in: a POSIX shell's, or PowerShell's. */
export type Shell = "sh" | "powershell";

/** The kind of step an ACP agent's hook puts a note before a model call as: a system message, or a message in the user's own voice. */
export type NoteStep = "systemMessage" | "userMessage";

/** The room's hook in a seat's home: its answer's shape, where it sends the tool's name; for an ACP agent, where it is laid and what is written there, and what more it reads of a call (shared/acp-agents.json, `$comment_keys`). */
export interface Hook {
  answer: HookAnswer;
  toolName: string;
  noteChars?: number;
  file?: string;
  laid?: unknown;
  args?: string;
  writes?: Readonly<Record<string, readonly string[]>>;
  commands?: Readonly<Record<string, readonly string[]>>;
  reads?: Readonly<Record<string, readonly string[]>>;
  writesNothing?: readonly string[];
  shell?: Readonly<Record<string, Shell>>;
  cwd?: string;
  ownDir?: string;
  event?: string;
  noteEvent?: string;
  noteAnswer?: "injectSteps";
  noteStep?: NoteStep;
  silent?: Readonly<Record<string, unknown>>;
}

/** How a seat's quota is read once its turn failed on one (shared/harnesses.json, `$comment_quota`): the app's usage source by its id, and the one turn of the CLI run outside every seat where that source tells nothing. */
export interface Quota {
  usage: string;
  probe?: QuotaProbe;
}

/** The probe's turn: its arguments, `{model}` standing for `model`; what its environment adds; the reader of its printed lines by kind; how long it may run, in seconds; how long its reading answers the row's other seats, in seconds. */
export interface QuotaProbe {
  args: readonly string[];
  model: string;
  env: Readonly<Record<string, string>>;
  reader: string;
  seconds: number;
  keptSeconds: number;
}

/** What the room reads of one CLI: its hook, or null where it runs none; the carriers of mail for now, in order; the tools of its that ask a person; whether a page laid again for an open seat reaches its model (absent: it does not); whether a reload lays its page beside the one it began on, in place of replacing it, but for a seat given its page on the session's load alone (absent: it does not); whether its seats run on the user's own home of it, the room laying them none (absent: the room lays one); whether its seats' providers ask the app to hold a seat at work while a command it left running runs (absent: they do not); how its quota is read (absent: it is not). */
export interface Capabilities {
  hook: Hook | null;
  carriers: readonly Carrier[];
  questionTools: readonly string[];
  pageLaidAgain?: boolean;
  pageStacksOnReload?: boolean;
  userHome?: boolean;
  holdBackgroundCommands?: boolean;
  quota?: Quota;
}

/** One ACP agent's profile (shared/acp-agents.json, `$comment_keys`). */
export interface AcpAgent extends Capabilities {
  label: string;
  program: string;
  args: readonly string[];
  homeEnv?: string;
  role: { channel: "system" } | { channel: "meta"; path: string; onLoadOnly?: boolean };
  seams: readonly string[];
  holdRunningTools?: boolean;
  models?: readonly string[];
  mode?: string;
  failures: {
    codes: Readonly<Record<string, FailureKind>>;
    sentences: readonly { text: string; kind: FailureKind }[];
  };
  signIn: {
    files: readonly (readonly string[])[];
    keyringOn?: readonly string[];
    login?: readonly string[];
    link?: { home: string; file: string; login?: readonly string[] };
    how: string;
  };
  keepOutOfCommits: readonly string[];
  logs?: string;
  sessions?: readonly string[];
}

const CARRIERS = TABLE.carriers as Readonly<
  Record<Carrier, { built: boolean; when: string; hook?: boolean; atSend?: boolean }>
>;
/** How one of Paseo's own CLIs is shown (shared/harnesses.json, `$comment_harnesses`). */
export interface Shown {
  label: string;
  isolation: string;
  color: string;
}

const BUILT_IN = TABLE.harnesses as Readonly<Record<string, Omit<Capabilities, "questionTools"> & Shown>>;

/** The ACP agents the room knows, by name. */
export const ACP_AGENTS = ACP.agents as unknown as Readonly<Record<string, AcpAgent>>;

/** An ACP agent's profile; undefined for a name that is none. */
export function acpAgent(name: string): AcpAgent | undefined {
  return Object.hasOwn(ACP_AGENTS, name) ? ACP_AGENTS[name] : undefined;
}

/** How one of Paseo's own CLIs is shown; undefined for a name that is none, an ACP agent's among them. */
export function shownOf(cli: string): Shown | undefined {
  return Object.hasOwn(BUILT_IN, cli) ? BUILT_IN[cli] : undefined;
}

/** What the room reads of a CLI, one of Paseo's by name or an ACP agent by its profile's; null for a name that is neither. Every CLI refuses the room's question tools; an agent adds its own. */
export function capabilitiesOf(cli: string): Capabilities | null {
  const agent = acpAgent(cli);
  if (agent) return { ...agent, questionTools: [...TABLE.questionTools, ...agent.questionTools] };
  if (!Object.hasOwn(BUILT_IN, cli)) return null;
  return { ...BUILT_IN[cli], questionTools: TABLE.questionTools };
}

/** The carriers a CLI's seats take mail for now by inside a turn, in order: those the room builds, the turn's end left out, and those of the room's hook only where it carries the room's lines to the seat (`hooked`). */
export function inTurnCarriers(capabilities: Capabilities | null, hooked: boolean): Carrier[] {
  return (capabilities?.carriers ?? []).filter(
    (carrier) => CARRIERS[carrier].built && CARRIERS[carrier].when && (hooked || !CARRIERS[carrier].hook),
  );
}

/** When a seat in a turn reads mail for now still waiting for it, in the sender's receipt: by its first carrier inside a turn that does not hand the mail as it is sent, null where it reads it only at the turn's end. */
export function readsNowWhen(capabilities: Capabilities | null, hooked: boolean): string | null {
  const first = inTurnCarriers(capabilities, hooked).find((carrier) => !CARRIERS[carrier].atSend);
  return first ? CARRIERS[first].when : null;
}

/** The most characters of mail a note of the room's hook carries into a seat's turn on a CLI (shared/harnesses.json, `$comment`): its hook's own where it names one, else one delivery's. */
export function hookNoteChars(capabilities: Capabilities | null): number {
  return capabilities?.hook?.noteChars ?? MAIL.deliveryChars;
}

/** Whether a CLI's seats take mail for now into their running turn by the app as it is sent. */
export function steersIn(capabilities: Capabilities | null): boolean {
  return capabilities?.carriers.includes("steer") === true && CARRIERS.steer.built;
}

/** When a seat reads mail for now the app took into its running turn, in the sender's receipt. */
export const STEERED_WHEN = CARRIERS.steer.when;
