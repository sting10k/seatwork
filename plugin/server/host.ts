/** What the room needs from the app that runs its seats; server/paseo/ is the one implementation. */

/** What a seat is doing; `idle` is any seat a message starts a turn in: at rest, closed, or after a failed turn. */
export type SeatState = "idle" | "running" | "permission" | "gone" | "unknown";

/** What a seat's agent CLI reports after a turn: output tokens and context held now. */
export interface SeatUsage {
  outputTokens?: number;
  contextWindowUsedTokens?: number;
}

/** An open seat as the app shows it: `workspaceId` the app's workspace it sits in, null where the app names none; `status` as the app names it (idle, running, initializing, error, closed; closed is a seat at rest with no runtime, which a message opens again), `waiting` for a permission, and `state` what the two come to; `error` the failure of its last turn, kept through a close and cleared by a turn that succeeds, null where none. */
export interface LiveSeat {
  id: string;
  provider: string;
  title: string | null;
  cwd: string;
  workspaceId: string | null;
  status: string;
  state: SeatState;
  waiting: boolean;
  updatedAt: string;
  turnStartedAt: string | null;
  error: string | null;
  usage: SeatUsage | null;
  model: string | null;
  thinking: string | null;
}

/** Whether a seat's last turn failed: the app shows it failed, or at rest, closed or reloaded, with that failure still on it. */
export function lastTurnFailed(seat: LiveSeat): boolean {
  return seat.status === "error" || (seat.error !== null && (seat.status === "closed" || seat.status === "idle"));
}

/** A seat to start; `key` names the start, so one asked again under it makes no second seat; `spec` the specialization it is labelled with, `scope` the paths it writes; `parent` the seat the app lists it under and archives it with; with `workspaceId` it starts in that workspace of the app, in its folder, and without one in the workspace the app finds or makes for its folder; `background` true starts it as one the app keeps out of the person's lists, tabs and notifications, for good. */
export interface NewSeat {
  key: string;
  provider: string;
  model: string;
  thinking?: string;
  cwd: string;
  workspaceId?: string;
  parent?: string;
  title: string;
  spec?: string;
  prompt: string;
  background?: boolean;
}

/** How a tool call ended, as the app records it. */
export type ToolStatus = "running" | "completed" | "failed" | "canceled";

/** One step of a seat's turn, as the app reports it; `at` where the app dates it, a prompt's `from` whether the room sent it, a person typed it, another agent sent it through the app, or another plugin did, absent where the app gives it no id to tell by, `opens` the prompt the room created the seat with, `id` what the room handed one of its own under and `chars` that text's whole length, before the room cuts it; a tool's `command` the shell line it started to run in the background, whose exit no step shows. */
export type TurnEvent =
  | {
      kind: "prompt";
      text: string;
      at?: string;
      from?: "room" | "person" | "agent" | "plugin";
      opens?: true;
      id?: string;
      chars?: number;
    }
  | { kind: "say"; text: string; at?: string }
  | { kind: "think"; text: string; at?: string }
  | {
      kind: "shell";
      command: string;
      exitCode: number | null;
      output: string;
      status: ToolStatus;
      at?: string;
    }
  | { kind: "change"; path: string; status: ToolStatus; at?: string }
  | { kind: "read"; path: string; at?: string }
  | { kind: "tool"; name: string; label?: string; command?: string; status: ToolStatus; at?: string }
  | { kind: "compaction"; at?: string };

/** Why the app cut a turn it was running: its session `closed` under it, the app `restarted`, a `reloaded` session took it, or a new turn `superseded` it. */
export type TurnCut = "closed" | "restarted" | "reloaded" | "superseded";

/** How a turn ended; a canceled one the app cut names why in `cut`, one a person or the agent canceled has none; a failed one's `code` is the kind of error its harness names, absent where it names none. */
export type TurnOutcome =
  { kind: "completed" } | { kind: "canceled"; cut?: TurnCut } | { kind: "failed"; error: string; code?: string };

/** What blocked an archive the app refused before it changed anything: changes not committed in the folder, agents still running in the workspace, and the app's other warnings or another plugin's, each on one line and cut short, the first few, with how many more. */
export interface ArchiveBlock {
  uncommitted: boolean;
  running: boolean;
  other: string[];
  more: number;
}

/** What became of a worktree as the app was asked to let it go: its folder gone; its workspace archived and its folder left on disk, held by a program; `unknown`, the app not answering within the room's wait, so it may yet let it go or refuse; or `blocked`, refused by the app with nothing changed. */
export type Dropped = "gone" | "left" | "unknown" | { blocked: ArchiveBlock };

/** When a text handed to a seat lands: `idle` at the end of the turn it runs, or at once on a seat at rest, never steering; `now` ends the running turn first, as a stop order does. */
export type Landing = "idle" | "now";

/** What the app did with a text handed to a seat: a turn carries it already, or it waits, for the seat's turn to end or for the app to load a seat it has with no runtime. */
export type Handed = "dispatched" | "queued";

/** A text of the room's that the app reports as a prompt of a seat's turn: the id the room handed it under, and its length where the app reports its whole text, null where it does not; texts that waited for one turn are one prompt, joined by a blank line under the first one's id. */
export interface RoomPrompt {
  id: string;
  chars: number | null;
}

/** Where in a seat's history a turn of it ended: the history's `epoch`, the turn's last row and the app's own id of the turn. */
export interface TurnPlace {
  epoch: string;
  seq: number;
  turn: string;
}

/** The place of the last turn of a seat heard to end, with the app's ids of those heard shortly before it: a row may still come of any of them. */
export interface HeardPlace extends TurnPlace {
  earlier: readonly string[];
}

/** A turn of a seat that ended, as the seat's history holds it: begun and ended (ISO) as its first and last rows are dated, `text` its final words, `prompts` the room's texts among its prompts, `latest` whether the seat has run none since, so what the app shows of the seat's usage is this turn's. */
export interface PastTurn {
  id: string;
  startedAt: string;
  endedAt: string;
  outcome: TurnOutcome;
  text: string;
  events: TurnEvent[];
  prompts: RoomPrompt[];
  latest: boolean;
  place: TurnPlace;
}

/** What a seat's history holds past a place in it: the turns that ended, oldest first; `through` where the turn asked for ends, or, for a history the app replaced, where the new one does; `unread` when some of it could not be read, and `skipped` where in the history what was passed over in its middle ends, null for none; `seat` as the app showed it once it was read, null for one the app does not have, and `open` false for one archived. */
export interface Past {
  turns: PastTurn[];
  through: TurnPlace | null;
  skipped: TurnPlace | null;
  unread: boolean;
  seat: LiveSeat | null;
  open: boolean;
}

/** The names of the MCP servers the app saved with a seat at its creation, or why they cannot be known. */
export type SavedServers = { names: string[] } | { unknown: string };

/** Why the app refused a text for a seat: `gone` archived, unknown or one the app keeps for itself, `full` too many texts already wait for it, `long` past the size the app takes. */
type Refusal = "gone" | "full" | "long";

/** A text the app refused for a seat, by its reason. */
export class HandRefused extends Error {
  constructor(
    readonly reason: Refusal,
    message: string,
  ) {
    super(message);
  }
}

/** A text the app may have taken: it did not answer in time, or it answered that an earlier send under the same id has an outcome it does not know. */
export class MaybeTaken extends Error {}

/** A notification to the person's devices, opening the seat `agentId` when tapped; `key` names it, so the app keeps one of a burst under the same key. */
export interface OwnerNotification {
  title: string;
  body: string;
  key: string;
  agentId: string;
}

export interface Host {
  state(agentId: string): Promise<SeatState>;
  /** Hands text to a seat, to land as `when` says; the same `id` asked again while the first still waits is kept once. Throws HandRefused for a seat gone or a text the app will not hold. */
  deliver(agentId: string, text: string, when: Landing, id: string): Promise<Handed>;
  /** Hands text into a seat's running turn, as its agent CLI takes a person's message there, under the room's mark on `id`, which the app keeps once; resolves once the app took it, throws MaybeTaken where it may have, and any other error for one it refused. */
  steer(agentId: string, text: string, id: string): Promise<void>;
  /** Moves the app's own record of a seat's parent. */
  reparent(child: string, parent: string): Promise<void>;
  /** Shows a seat in the app under `title`, and sets these labels on it beside the app's own; a blank title leaves the app's own. */
  renameSeat(agentId: string, title: string, labels: Record<string, string>): Promise<void>;
  /** Opens a workspace of the app on a folder for seats to be started in, the one it has there or a new one, named `title` where one is given; its id. */
  openWorkspace(directory: string, title?: string): Promise<string>;
  /** The app's background workspaces in its project on the folder `project`, those its lists show only when asked for them: each one's id and folder. Throws where the app holds no project on `project`. */
  backgroundWorkspaces(project: string): Promise<{ id: string; directory: string }[]>;
  /** Makes a background workspace of the app on `directory`, in its project on the folder `project`, named `title`: one its lists show only when asked for it, which makes no project of its own; its id. Throws where the app holds no project on `project`. */
  makeBackgroundWorkspace(project: string, directory: string, title: string): Promise<string>;
  /** Makes a git worktree of the project at `project` on a new branch `branch`, where the app keeps its worktrees, with a workspace on it named `title`; the workspace's id and the worktree's folder. */
  makeWorktree(project: string, branch: string, title: string): Promise<{ workspaceId: string; directory: string }>;
  /** Archives the app's workspace on a worktree it made of `project` at `directory`, and with it the folder, keeping the branch, unless the app's checks or a plugin's warn, which blocks it; asked again, the app tries the folder again. Once the folder is gone, so is the app's folder for the project's worktrees if nothing else is in it and it is provably the app's. */
  dropWorktree(workspaceId: string, directory: string, project: string): Promise<Dropped>;
  /** Whether the room's own call to let a workspace go is under way, from the call to its answer, whatever the answer. */
  archiving(workspaceId: string): boolean;
  /** Every open seat, by id. */
  live(): Promise<Map<string, LiveSeat>>;
  /** The providers the app's config holds; null when the app does not answer. The app lists no closed seat of a provider out of its config. */
  configuredProviders(): Promise<ReadonlySet<string> | null>;
  /** A fresh read of one seat; null when it is archived or gone; throws when the app does not answer. */
  seat(agentId: string): Promise<LiveSeat | null>;
  /** When a seat was archived, as the app dates it, which names that archive; null for a seat it does not hold archived, one it does not know or whose provider is out of its config among them; throws when the app does not answer. */
  archivedAt(agentId: string): Promise<string | null>;
  create(seat: NewSeat): Promise<string>;
  /** The id a create under `key` gives its seat, known before the seat is made. */
  idOf(key: string): string;
  archive(agentId: string): Promise<void>;
  /** The prompts a seat was given among its last `limit` history entries, oldest first: words typed to it, messages other agents sent it, and the room's own texts; null when unread. */
  prompts(agentId: string, limit: number): Promise<string[] | null>;
  /** The turns of a seat that ended after `after` in its history, null for its start, and before the turn `until` by the app's id of it, null for all that ended; throws when the app does not answer, or the seat's turns kept changing under the read. */
  past(agentId: string, after: HeardPlace | null, until: string | null): Promise<Past>;
  /** The projects the app knows, by folder. */
  projects(): Promise<{ name: string; path: string }[]>;
  /** Where the app listens for programs on this machine: `host:port`, a port, or a socket path. */
  address(): string;
  /** Gives a seat a new system prompt, keeping its session and history: at once where it is at rest or closed; "running" where the app refused it for a turn under way, which a reload never cuts. */
  reload(agentId: string, systemPrompt: string): Promise<"reloaded" | "running">;
  /** The MCP servers the app saved with a seat at its creation, by name, read from the app's own files. */
  savedServers(agentId: string): SavedServers;
  /** Sends a notification to the person's devices; nothing where the app sends none; throws when the app refuses it or does not answer in time. */
  notify(notification: OwnerNotification): Promise<void>;
}
