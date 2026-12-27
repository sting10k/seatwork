import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import callLimits from "../../shared/host.json";
import { SPEC_LABEL } from "../../shared/workflow";
import {
  HandRefused,
  MaybeTaken,
  type ArchiveBlock,
  type Dropped,
  type Handed,
  type Host,
  type Landing,
  type LiveSeat,
  type NewSeat,
  type OwnerNotification,
  type Past,
  type SeatState,
  type SeatUsage,
  type HeardPlace,
} from "../host";
import { pastTurns, type HistoryRow } from "./past-turns";
import { agentMessageOf, deliveryId, openingId, type TurnEntry } from "./timeline";
import { PASEO_HOME, USER_HOME } from "../paths";
import type { PaseoApi } from "./api";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { parseJson } from "../persisted";
import { savedServers } from "./agent-record";
import { realOrSelf, samePath } from "../files";
import { clip } from "../excerpt";

/** The room's Host on Paseo: the plugin's own client, which Paseo hands it at start. */

interface Agent {
  id: string;
  provider?: string;
  title?: string | null;
  cwd?: string;
  workspaceId?: string | null;
  status?: string;
  updatedAt?: string;
  archivedAt?: string | null;
  providerUnavailable?: boolean;
  pendingPermissions?: unknown[] | null;
  activeTurn?: { turnId?: string; startedAt?: string | null } | null;
  lastError?: string | null;
  lastUsage?: SeatUsage | null;
  model?: string | null;
  currentModeId?: string | null;
  thinkingOptionId?: string | null;
  effectiveThinkingOptionId?: string | null;
}

const LIST_PAGE_SIZE = 200;
const LIST_PAGES = 20;
const TURN_PAGE = 200;
const PAST_PAGES = 10;
const PAST_TRIES = 3;

/** A page of a seat's history as Paseo's timeline read answers: `reset` when it read from the tail because the cursor given was of another epoch or before the oldest row kept. */
interface HistoryPage {
  epoch?: string;
  reset?: boolean;
  hasNewer?: boolean;
  endCursor?: { seq: number } | null;
  entries: HistoryRow[];
}

/** The rows a turn holds in a seat's timeline, as Paseo names them at its end. */
export interface TurnRows {
  epoch: string;
  startSeq: number;
  endSeq: number;
}

const REFUSALS: Record<string, "gone" | "full" | "long"> = {
  agent_not_found: "gone",
  agent_archived: "gone",
  agent_internal: "gone",
  queue_full: "full",
  text_too_long: "long",
};

const OUTCOME_UNKNOWN = "agent_request_outcome_unknown";

const PARENT_LABEL = "paseo.parent-agent-id";

/** A text with the opening bracket of Paseo's own tags written as an entity, so that Paseo hands it on as it is, as no one's message. */
const withoutPaseoTags = (text: string): string => text.replace(/<(paseo-(?:message|system))\b/g, "&lt;$1");

const HOOK_REFUSED = new RegExp(`^Plugin ${callLimits.pluginId} agent\\.create\\.before failed: ([\\s\\S]+)$`);

/** How long each kind of call to the app may take, in seconds. */
type HostLimits = Pick<typeof callLimits, "readSeconds" | "historySeconds" | "writeSeconds" | "startSeconds">;

/** A call the app did not answer in its time. */
class Late extends Error {}

const BLOCKS: Record<string, "uncommitted" | "running"> = {
  "worktree.uncommitted_changes": "uncommitted",
  "agents.running": "running",
};

/** How Paseo 0.13 names the folder that holds one project's worktrees: the first 8 base-36 digits of a hash of the project. */
const PROJECT_WORKTREES = /^[0-9a-z]{8}$/;

/** A path with its links and short names resolved; null for one that is not there. */
function realOrNull(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    return null;
  }
}

/** Whether `inner` is `outer` or lies in it, by name, as the file system compares names. */
function holds(outer: string, inner: string): boolean {
  const [a, b] = process.platform === "win32" ? [outer.toLowerCase(), inner.toLowerCase()] : [outer, inner];
  return a === b || b.startsWith(a.endsWith(sep) ? a : a + sep);
}

/** Where Paseo keeps worktrees, as Paseo 0.13 settles it: config.json's worktrees.root, `~` for the home and a relative one in Paseo's home, else worktrees in Paseo's home; null while config.json cannot be read. */
function paseoWorktreesRoot(): string | null {
  let set: unknown;
  try {
    set = existsSync(join(PASEO_HOME, "config.json"))
      ? parseJson(readFileSync(join(PASEO_HOME, "config.json"), "utf8"))?.worktrees?.root
      : undefined;
  } catch {
    return null;
  }
  const root = typeof set === "string" ? set.trim() : "";
  if (!root) return join(PASEO_HOME, "worktrees");
  const home = process.env.HOME || homedir();
  const expanded = root === "~" ? home : root.startsWith("~/") ? root.replace("~", home) : root;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(PASEO_HOME, expanded);
}

/** The folder of the worktree at `directory` when it is provably Paseo's folder for one project's worktrees, by real paths: directly in Paseo's worktrees root, named as Paseo names it, and neither a drive root nor the home, `project`, or a folder that holds one; null for any other. */
function projectWorktreesOf(directory: string, project: string): string | null {
  if (!isAbsolute(directory)) return null;
  const root = paseoWorktreesRoot();
  const realRoot = root === null ? null : realOrNull(root);
  const parent = realOrNull(dirname(resolve(directory)));
  if (!realRoot || !parent || dirname(parent) === parent || !PROJECT_WORKTREES.test(basename(parent))) return null;
  if (!holds(realRoot, dirname(parent)) || !holds(dirname(parent), realRoot)) return null;
  const kept = [USER_HOME, project].map((path) => realOrNull(path) ?? resolve(path));
  return kept.some((path) => holds(parent, path)) ? null : parent;
}

/** The id a start under `key` gives its seat: the same for the same key, in the app's UUID form. */
function agentIdOf(key: string): string {
  const hex = createHash("sha256").update(key).digest("hex");
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** Waits for `call` at most `seconds`; past that the call fails like an app that cannot be reached, and its late answer is dropped. */
async function within<T>(seconds: number, what: string, call: () => Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Late(`Paseo did not answer ${what} within ${seconds} seconds`)),
      seconds * 1000,
    );
  });
  try {
    return await Promise.race([call(), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** What the room reads of a seat's usage: its output tokens and context held, each where the app reports it; null where it reports none. */
function usageOf(usage: SeatUsage | null | undefined): SeatUsage | null {
  if (!usage) return null;
  const { outputTokens, contextWindowUsedTokens } = usage;
  return {
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(contextWindowUsedTokens !== undefined ? { contextWindowUsedTokens } : {}),
  };
}

/** A Paseo agent as the room reads a seat. */
function liveSeat(agent: Agent): LiveSeat {
  const waiting = Array.isArray(agent.pendingPermissions) && agent.pendingPermissions.length > 0;
  return {
    id: agent.id,
    provider: agent.provider ?? "",
    title: agent.title ?? null,
    cwd: agent.cwd ?? "",
    workspaceId: agent.workspaceId ?? null,
    status: agent.status ?? "unknown",
    state: stateOf({ status: agent.status, archived: false, waiting }),
    waiting,
    updatedAt: agent.updatedAt ?? "",
    turnStartedAt: agent.activeTurn?.startedAt ?? null,
    error: agent.lastError ?? null,
    usage: usageOf(agent.lastUsage),
    model: agent.model ?? null,
    thinking: agent.thinkingOptionId ?? agent.effectiveThinkingOptionId ?? null,
  };
}

/** A seat's state from what the daemon says of it; null is an agent the daemon answered it does not have. */
function stateOf(agent: { status?: string; archived?: boolean; waiting: boolean } | null): SeatState {
  if (!agent || agent.archived) return "gone";
  if (agent.waiting) return "permission";
  if (agent.status === "running") return "running";
  if (agent.status === "idle" || agent.status === "closed" || agent.status === "error") return "idle";
  // initializing: its session is still opening
  return "unknown";
}

/** Text on one line: its runs of white space and control characters one space, trimmed. */
function oneLine(text: string): string {
  return text.replace(/[\s\u0000-\u001f\u007f]+/g, " ").trim();
}

/** What blocks an archive, from the warnings the app refused it with: its own for changes not committed and for running agents by their code, any other, a plugin's named by the plugin, as the app shows it. */
function blockOf(warnings: readonly { message: string; code?: string; plugin?: { name: string } }[]): ArchiveBlock {
  const block: ArchiveBlock = { uncommitted: false, running: false, other: [], more: 0 };
  for (const warning of warnings) {
    const own = !warning.plugin && warning.code !== undefined && Object.hasOwn(BLOCKS, warning.code);
    if (own) block[BLOCKS[warning.code!]] = true;
    else if (block.other.length === callLimits.archiveBlockShown) block.more += 1;
    else
      block.other.push(
        clip(
          oneLine(warning.plugin ? `${warning.plugin.name}: ${warning.message}` : warning.message),
          callLimits.archiveBlockChars,
        ),
      );
  }
  return block;
}

export class PaseoHost implements Host {
  private configuring: Promise<void> | null = null;
  private readonly ownArchives = new Map<string, number>();
  private readonly readers = new Set<Promise<unknown>>();

  constructor(
    private readonly paseo: PaseoApi,
    private readonly limits: HostLimits = callLimits,
    private readonly notifications?: PluginServerContext["notifications"],
  ) {}

  /** Runs `work`, a change of the app's providers, once the reads of open seats and providers under way have ended; a read asked meanwhile waits for it, so none sees the app between two parts of one change. */
  whileConfiguring<T>(work: () => Promise<T>): Promise<T> {
    const done = (this.configuring ?? Promise.resolve()).then(() => Promise.allSettled([...this.readers])).then(work);
    const gate: Promise<void> = done.then(
      () => this.opened(gate),
      () => this.opened(gate),
    );
    this.configuring = gate;
    return done;
  }

  /** Lets reads through once the last change queued has ended. */
  private opened(gate: Promise<void>): void {
    if (this.configuring === gate) this.configuring = null;
  }

  /** Runs a read of open seats or providers once no change of the app's providers is under way, and holds the next change until it ends. */
  private async reading<T>(read: () => Promise<T>): Promise<T> {
    while (this.configuring) await this.configuring;
    const running = read();
    this.readers.add(running);
    try {
      return await running;
    } finally {
      this.readers.delete(running);
    }
  }

  savedServers(agentId: string) {
    return savedServers(agentId);
  }

  /** The daemon's listen address the way Paseo settles it: PASEO_LISTEN, then config.json, then PORT on 127.0.0.1. */
  address(): string {
    const set = process.env.PASEO_LISTEN?.trim();
    if (set) return set;
    try {
      const listen = parseJson(readFileSync(join(PASEO_HOME, "config.json"), "utf8"))?.daemon?.listen;
      if (typeof listen === "string" && listen.trim()) return listen.trim();
    } catch {
      // no config, or one being written: Paseo's default stands
    }
    return `127.0.0.1:${process.env.PORT ?? 6767}`;
  }

  async state(agentId: string): Promise<SeatState> {
    const handle = this.paseo.agents.ref(agentId);
    try {
      await within(this.limits.readSeconds, `the state request for ${agentId}`, () => handle.refresh());
    } catch {
      // a lost connection or a timeout proves nothing about the seat
      return "unknown";
    }
    const agent = handle.current() as Agent | null;
    return stateOf(agent && { ...liveSeat(agent), archived: !!agent.archivedAt });
  }

  /** Paseo keeps the text until it lands and refuses one for an agent archived or gone, so no seat is woken from its archive; the text goes under the room's mark on its id, so the seat's timeline shows it as the room's; a refusal is read by its code, as REFUSALS names it in the room's words. */
  async deliver(agentId: string, text: string, when: Landing, id: string): Promise<Handed> {
    const handle = this.paseo.agents.ref(agentId);
    try {
      const receipt = await within(this.limits.writeSeconds, `the text for ${agentId}`, () =>
        handle.deliver(text, { when, messageId: deliveryId(id) }),
      );
      return receipt.status;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      const reason = typeof code === "string" ? REFUSALS[code] : undefined;
      if (reason) throw new HandRefused(reason, error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /** Paseo's own send, asked to steer and naming no source agent, which waits for the app's answer: one that names a source goes by a queue that holds it and may lose it with a line in the daemon's log only. Where the agent's provider cannot steer, Paseo replaces the running turn with the text. Paseo keeps a receipt of each id: a send under an id it completed answers at once and sends nothing, and one under an id whose earlier send failed after it reached the provider is refused as OUTCOME_UNKNOWN, read with a send past its time as one the app may have taken. */
  async steer(agentId: string, text: string, id: string): Promise<void> {
    const handle = this.paseo.agents.ref(agentId);
    try {
      await within(this.limits.writeSeconds, `the text steered into ${agentId}`, () =>
        handle.send(text, { activeTurnBehavior: "steer", messageId: deliveryId(id) }),
      );
    } catch (error) {
      if (error instanceof Late || (error instanceof Error && error.message === OUTCOME_UNKNOWN))
        throw new MaybeTaken(error.message);
      throw error;
    }
  }

  async reparent(child: string, parent: string): Promise<void> {
    // Paseo's parent link is a label; moving it keeps the parent's archive from cascading to the adopted child
    const handle = this.paseo.agents.ref(child);
    await within(this.limits.writeSeconds, `the parent of ${child}`, () =>
      handle.update({ labels: { [PARENT_LABEL]: parent } }),
    );
  }

  /** The app shows a title on one line: a title or label from any text is taken with its breaks as spaces. */
  async renameSeat(agentId: string, title: string, labels: Record<string, string>): Promise<void> {
    const name = oneLine(title);
    labels = Object.fromEntries(Object.entries(labels).map(([key, value]) => [key, oneLine(value)]));
    if (!name && Object.keys(labels).length === 0) return;
    const handle = this.paseo.agents.ref(agentId);
    await within(this.limits.writeSeconds, `the name of ${agentId}`, () =>
      handle.update({ ...(name ? { name } : {}), labels }),
    );
  }

  async openWorkspace(directory: string, title?: string): Promise<string> {
    const paseo = this.paseo;
    const workspace = await within(this.limits.writeSeconds, `the workspace on ${directory}`, () =>
      paseo.workspaces.open({ cwd: directory }),
    );
    if (title === undefined) return workspace.id;
    // a name only helps the person find it: a workspace without one still serves
    await within(this.limits.writeSeconds, `the name of the workspace on ${directory}`, () =>
      workspace.setTitle(title),
    ).catch(() => {});
    return workspace.id;
  }

  /** The id of the app's project on the folder `project`, read from its list as the app names each by its root. */
  private async projectIdOf(project: string): Promise<string> {
    const paseo = this.paseo;
    const { projects } = await within(this.limits.readSeconds, "the list of projects", () => paseo.projects.list());
    const real = realOrSelf(project);
    const found = projects.find((one) => samePath(realOrSelf(one.projectRootPath), real));
    // a workspace made with no project would make one of its own, named for its folder, in the person's list
    if (!found) throw new Error(`the app holds no project on ${project}`);
    return found.projectId;
  }

  /** Read page by page, narrowed to the project, so its cost follows the project's open workspaces, not the app's history. */
  async backgroundWorkspaces(project: string): Promise<{ id: string; directory: string }[]> {
    const paseo = this.paseo;
    const projectId = await this.projectIdOf(project);
    const out: { id: string; directory: string }[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < LIST_PAGES; page += 1) {
      const result = await within(this.limits.readSeconds, `the workspaces of ${project}`, () =>
        paseo.workspaces.list({
          filter: { projectId, includeBackground: true },
          page: { limit: LIST_PAGE_SIZE, ...(cursor ? { cursor } : {}) },
        }),
      );
      for (const one of result.entries)
        if (one.background === true && one.workspaceDirectory)
          out.push({ id: one.id, directory: one.workspaceDirectory });
      cursor = result.pageInfo?.hasMore && result.pageInfo.nextCursor ? result.pageInfo.nextCursor : undefined;
      if (!cursor) return out;
    }
    // a workspace missing from a cut list would read as none, and a second would be made
    throw new Error(`Paseo lists more than ${LIST_PAGES * LIST_PAGE_SIZE} workspaces in ${project}`);
  }

  async makeBackgroundWorkspace(project: string, directory: string, title: string): Promise<string> {
    const paseo = this.paseo;
    const projectId = await this.projectIdOf(project);
    const workspace = await within(this.limits.writeSeconds, `the background workspace on ${directory}`, () =>
      paseo.workspaces.create({ title, background: true, source: { kind: "directory", path: directory, projectId } }),
    );
    return workspace.id;
  }

  async makeWorktree(
    project: string,
    branch: string,
    title: string,
  ): Promise<{ workspaceId: string; directory: string }> {
    const paseo = this.paseo;
    const workspace = await within(this.limits.startSeconds, `the worktree of ${project}`, () =>
      paseo.workspaces.create({
        title,
        source: { kind: "worktree", cwd: project, action: "branch-off", branchName: branch },
      }),
    );
    // the handle the app gives back for a workspace it made always names its folder
    if (!workspace.directory)
      throw new Error(`the app made workspace ${workspace.id} on ${project} but named no folder for it`);
    return { workspaceId: workspace.id, directory: workspace.directory };
  }

  async dropWorktree(workspaceId: string, directory: string, project: string): Promise<Dropped> {
    const paseo = this.paseo;
    this.ownArchives.set(workspaceId, (this.ownArchives.get(workspaceId) ?? 0) + 1);
    try {
      // Paseo removes the folder before it answers, trying a held one for a few seconds and only logging one it could not; it refuses before it changes anything where a check or a plugin warns
      const result = await within(this.limits.writeSeconds, `the archive of workspace ${workspaceId}`, () =>
        paseo.workspaces.archive(workspaceId),
      ).catch((error) => {
        if (error instanceof Late) return null;
        throw error;
      });
      if (!result) return "unknown";
      if (result.warnings?.length) return { blocked: blockOf(result.warnings) };
      if (result.error) throw new Error(`the app did not archive workspace ${workspaceId}: ${result.error}`);
    } finally {
      const left = (this.ownArchives.get(workspaceId) ?? 1) - 1;
      if (left) this.ownArchives.set(workspaceId, left);
      else this.ownArchives.delete(workspaceId);
    }
    if (existsSync(directory)) return "left";
    // Paseo keeps each project's worktrees in a folder of their own, which it makes and never removes
    const emptied = projectWorktreesOf(directory, project);
    try {
      if (emptied) rmdirSync(emptied);
    } catch {
      // another worktree of the project is still in it
    }
    return "gone";
  }

  archiving(workspaceId: string): boolean {
    return this.ownArchives.has(workspaceId);
  }

  /** Follows the open agents, background ones too, through the daemon's own stream of agent updates, the one the app follows: its snapshot at the start and after each reconnect of the plugin's client, then each upsert, and a removal for an agent archived or deleted; a list or a subscription after a reconnect the daemon refuses ends it, which the client has released, with one line in the log; stopped, the subscription is released, also one still being opened. */
  follow(
    listed: (agents: readonly LiveSeat[]) => void,
    updated: (id: string, agent: LiveSeat | null) => void,
    lost: () => void,
  ): () => void {
    let stopped = false;
    const end = (error: unknown) => {
      if (stopped) return;
      console.error(`seatwork: the agents' updates are not followed: ${String(error)}`);
      lost();
    };
    let release: (() => Promise<void>) | null = null;
    void this.paseo.agents
      .list({
        filter: { includeArchived: false, includeBackground: true },
        page: { limit: LIST_PAGE_SIZE },
        subscribe: {},
      })
      .then(({ subscription }) => {
        release = () => subscription.release();
        if (stopped) return release();
        subscription.subscribe({
          snapshot: (page) => listed(page.entries.map((entry) => liveSeat((entry as { agent: Agent }).agent))),
          update: (message) => {
            if (message.type !== "agent_update") return;
            const change = message.payload;
            if (change.kind === "upsert") updated(change.agent.id, liveSeat(change.agent as Agent));
            else updated(change.agentId, null);
          },
          error: end,
        });
        return undefined;
      })
      .catch(end);
    return () => {
      stopped = true;
      void release?.().catch(() => undefined);
    };
  }

  async live(): Promise<Map<string, LiveSeat>> {
    return this.reading(() =>
      within(this.limits.readSeconds, "the list of open seats", () => this.listOpen(this.paseo)),
    );
  }

  async configuredProviders(): Promise<ReadonlySet<string> | null> {
    try {
      const { config } = await this.reading(() =>
        within(this.limits.readSeconds, "the configured providers", () => this.paseo.config.get()),
      );
      return new Set(Object.keys((config.providers ?? {}) as Record<string, unknown>));
    } catch {
      return null;
    }
  }

  /** Every open agent, background ones and those of background workspaces too, page by page. */
  private async listOpen(paseo: PaseoApi): Promise<Map<string, LiveSeat>> {
    const out = new Map<string, LiveSeat>();
    let cursor: string | undefined;
    for (let page = 0; page < LIST_PAGES; page += 1) {
      const result = await paseo.agents.list({
        // a background seat, or one in a background workspace, is the room's as much as any: the app's lists hide those unless asked
        filter: { includeArchived: false, includeBackground: true },
        page: { limit: LIST_PAGE_SIZE, ...(cursor ? { cursor } : {}) },
      });
      for (const entry of result.entries) {
        const agent = (entry as { agent: Agent }).agent;
        out.set(agent.id, liveSeat(agent));
      }
      const info = (result as { pageInfo?: { nextCursor?: string | null; hasMore?: boolean } }).pageInfo;
      cursor = info?.hasMore && info.nextCursor ? info.nextCursor : undefined;
      if (!cursor) return out;
    }
    // a seat missing from a cut list would read as gone
    throw new Error(`Paseo lists more than ${LIST_PAGES * LIST_PAGE_SIZE} open agents`);
  }

  async seat(agentId: string): Promise<LiveSeat | null> {
    const handle = this.paseo.agents.ref(agentId);
    await within(this.limits.readSeconds, `the seat request for ${agentId}`, () => handle.refresh());
    const agent = handle.current() as Agent | null;
    return agent && !agent.archivedAt ? liveSeat(agent) : null;
  }

  /** Paseo answers a short id with the one agent it begins, so the answer's own id is checked. */
  async archivedAt(agentId: string): Promise<string | null> {
    const handle = this.paseo.agents.ref(agentId);
    await within(this.limits.readSeconds, `the archive of ${agentId}`, () => handle.refresh());
    const agent = handle.current() as Agent | null;
    return agent?.id === agentId && !agent.providerUnavailable ? (agent.archivedAt ?? null) : null;
  }

  /** A start cut off is asked once more under its key, the same request: the app hands back the seat it was starting, never a second; a create hook's refusal is its own sentence, without the app's words around it. The parent is named by Paseo's parent label, not as the create's caller, so Paseo writes no sender into the brief. */
  async create(seat: NewSeat): Promise<string> {
    const labels = {
      ...(seat.parent ? { [PARENT_LABEL]: seat.parent } : {}),
      ...(seat.spec ? { [SPEC_LABEL]: seat.spec } : {}),
    };
    const options = {
      idempotencyKey: seat.key,
      agentId: agentIdOf(seat.key),
      config: {
        provider: `${seat.provider}/${seat.model}`,
        ...(seat.thinking ? { thinkingOptionId: seat.thinking } : {}),
      },
      cwd: seat.cwd,
      title: seat.title,
      ...(Object.keys(labels).length > 0 ? { labels } : {}),
      ...(seat.background ? { background: true } : {}),
      prompt: withoutPaseoTags(seat.prompt),
      clientMessageId: openingId(seat.key),
    };
    const start = () =>
      within(this.limits.startSeconds, `the start of "${seat.title}"`, () => {
        if (!seat.workspaceId) return this.paseo.agents.create(options);
        const { cwd: _folder, ...inWorkspace } = options;
        return this.paseo.workspaces.ref(seat.workspaceId).agents.create(inWorkspace);
      });
    const created = await start()
      .catch((error: unknown) => {
        if (error instanceof Late) return start();
        throw error;
      })
      .catch((error: unknown) => {
        const said = error instanceof Error ? HOOK_REFUSED.exec(error.message) : null;
        throw said ? new Error(said[1]) : error;
      });
    return created.id;
  }

  idOf(key: string): string {
    return agentIdOf(key);
  }

  async archive(agentId: string): Promise<void> {
    const handle = this.paseo.agents.ref(agentId);
    await within(this.limits.writeSeconds, `the archive of ${agentId}`, () => handle.archive());
  }

  /** The prompts among the last entries: words typed or sent to the seat, the room's own texts among them, and messages other agents sent it; not Paseo's word that an agent finished. A history holds no word of which plugin delivered a text, so another plugin's reads as typed. */
  async prompts(agentId: string, limit: number): Promise<string[] | null> {
    try {
      const page = await this.history(agentId, { direction: "tail", limit });
      return page.entries.flatMap(({ item }) => {
        const entry = item as { type?: unknown; text?: unknown };
        if (entry.type === "user_message") return typeof entry.text === "string" ? [entry.text] : [];
        const message = agentMessageOf(item);
        return message?.event === "message" ? [message.text] : [];
      });
    } catch {
      return null;
    }
  }

  /** The entries of a turn's rows from its first, up to `most` of them and short of `before` (the first row the turn's result holds), page by page; null when unread, or when a page is of another epoch, since the timeline was replaced. */
  async turnRows(agentId: string, rows: TurnRows, before: number, most: number): Promise<TurnEntry[] | null> {
    const out: TurnEntry[] = [];
    let cursor = { epoch: rows.epoch, seq: rows.startSeq - 1 };
    try {
      while (out.length < most && cursor.seq + 1 < Math.min(before, rows.endSeq + 1)) {
        const page = await this.history(agentId, {
          direction: "after",
          cursor,
          limit: Math.min(TURN_PAGE, most - out.length),
        });
        if (page.reset || page.epoch !== rows.epoch) return null;
        const taken = page.entries.filter(
          (entry) => (entry.seqStart ?? -1) > cursor.seq && (entry.seqStart ?? -1) < before,
        );
        out.push(...taken);
        const last = page.entries.at(-1)?.seqEnd ?? page.entries.at(-1)?.seqStart;
        if (typeof last !== "number" || last <= cursor.seq || !page.hasNewer) break;
        cursor = { epoch: rows.epoch, seq: last };
      }
      return out.slice(0, most);
    } catch {
      return null;
    }
  }

  /** A page of a seat's history; refused for a seat archived or gone, which Paseo's read would open again. */
  private async history(
    agentId: string,
    options: { direction: "tail" | "after"; cursor?: { epoch: string; seq: number }; limit: number },
  ): Promise<HistoryPage> {
    const handle = this.paseo.agents.ref(agentId);
    await within(this.limits.readSeconds, `the state request for ${agentId}`, () => handle.refresh());
    const agent = handle.current() as Agent | null;
    if (!agent || agent.archivedAt) throw new Error(`${agentId} is archived or gone`);
    return this.page(agentId, handle, options);
  }

  /** A page of a seat's history, which leaves on its handle the seat as the app showed it once the page was read. */
  private async page(
    agentId: string,
    handle: ReturnType<PaseoApi["agents"]["ref"]>,
    options: { direction: "tail" | "after"; cursor?: { epoch: string; seq: number }; limit: number },
  ): Promise<HistoryPage> {
    return (await within(this.limits.historySeconds, `the history request for ${agentId}`, () =>
      handle.timeline.refetch({ projection: "projected", ...options }),
    )) as HistoryPage;
  }

  /** The app shows a seat's running turn beside its history, never both at one moment: the rows are read between two looks at the seat, again where a turn began or ended between them. An archived seat is read only past a turn heard of it, as the app then keeps its history and opens nothing to read it. */
  async past(agentId: string, after: HeardPlace | null, until: string | null): Promise<Past> {
    const handle = this.paseo.agents.ref(agentId);
    const look = () => handle.current() as Agent | null;
    for (let tried = 1; ; tried += 1) {
      await within(this.limits.readSeconds, `the seat request for ${agentId}`, () => handle.refresh());
      const before = look();
      const open = !!before && !before.archivedAt;
      const none: Past = {
        turns: [],
        through: null,
        skipped: null,
        unread: false,
        seat: before && liveSeat(before),
        open,
      };
      if (!before || (!open && !after)) return none;
      const { rows, epoch, end, replaced, unread, skipped } = await this.rowsAfter(agentId, handle, after);
      if (replaced)
        return { ...none, unread: true, through: end && { epoch, seq: end.seq, turn: rows.at(-1)?.turnId ?? "" } };
      const now = look() ?? before;
      const active = now.activeTurn?.turnId ?? null;
      const still =
        active === (before.activeTurn?.turnId ?? null) && (active !== null || now.updatedAt === before.updatedAt);
      if (until === null && !still) {
        if (tried < PAST_TRIES) continue;
        throw new Error(`the turns of ${agentId} changed while its history was read`);
      }
      const seat = liveSeat(now);
      const turns = pastTurns(rows, seat, {
        epoch,
        heard: after ? [...after.earlier, after.turn] : [],
        until,
        active,
        unread,
      });
      const told = until === null ? undefined : rows.findLast((row) => row.turnId === until);
      const through = told ? { epoch, seq: told.seqEnd ?? told.seqStart ?? 0, turn: until! } : null;
      return {
        turns,
        through,
        skipped: skipped === null ? null : { epoch, seq: skipped, turn: "" },
        unread: unread !== null,
        seat,
        open,
      };
    }
  }

  /** The rows of a seat's history past `after`, PAST_PAGES pages at most and then its last page: `unread` the seq after which some were left out and `skipped` the one before the last page, null for none; `replaced` with the last rows only where the history is no longer the one `after` was in. */
  private async rowsAfter(agentId: string, handle: ReturnType<PaseoApi["agents"]["ref"]>, after: HeardPlace | null) {
    const rows: HistoryRow[] = [];
    let cursor = after && { epoch: after.epoch, seq: after.seq };
    for (let read = 1; ; read += 1) {
      const page = await this.page(agentId, handle, {
        direction: "after",
        ...(cursor ? { cursor } : {}),
        limit: TURN_PAGE,
      });
      const epoch = page.epoch ?? "";
      const end = page.endCursor ?? null;
      if (page.reset) return { rows: page.entries, epoch, end, replaced: true, unread: null, skipped: null };
      const from = cursor?.seq ?? 0;
      rows.push(...page.entries.filter((row) => (row.seqStart ?? 0) > from));
      if (!page.hasNewer || !end || end.seq <= from)
        return { rows, epoch, end, replaced: false, unread: null, skipped: null };
      cursor = { epoch, seq: end.seq };
      if (read < PAST_PAGES) continue;
      const last = await this.page(agentId, handle, { direction: "tail", limit: TURN_PAGE });
      const newer = last.entries.filter((row) => (row.seqStart ?? 0) > end.seq);
      const skipped = newer.length ? (newer[0].seqStart ?? 0) - 1 : end.seq;
      return { rows: [...rows, ...newer], epoch, end, replaced: false, unread: end.seq, skipped };
    }
  }

  async projects(): Promise<{ name: string; path: string }[]> {
    const paseo = this.paseo;
    const { projects } = await within(this.limits.readSeconds, "the list of projects", () => paseo.projects.list());
    return projects.map((project) => ({ name: project.projectDisplayName, path: project.projectRootPath }));
  }

  /** Paseo refuses a reload mid-turn with a PaseoAgentReloadError, read by its code: the plugin has no @getpaseo/client to import the class from. */
  async reload(agentId: string, systemPrompt: string): Promise<"reloaded" | "running"> {
    const handle = this.paseo.agents.ref(agentId);
    try {
      await within(this.limits.writeSeconds, `the reload of ${agentId}`, () => handle.reload({ systemPrompt }));
      return "reloaded";
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "agent_running") return "running";
      throw error;
    }
  }

  /** Cut to what Paseo takes before it crosses to the daemon: a title of at most 160 characters, a body of 500, a key of 128 (a longer one keeps its head and a hash of the whole, so two never meet on a shared head), and an open target only for an id Paseo accepts. */
  async notify({ title, body, key, agentId }: OwnerNotification): Promise<void> {
    const notifications = this.notifications;
    if (!notifications) return;
    const heading = oneLine(title.slice(0, 500)).slice(0, 160) || "Seatwork";
    const named = key.trim();
    const target = agentId.trim();
    await within(this.limits.writeSeconds, `the notification "${heading}"`, () =>
      notifications.send({
        title: heading,
        body: oneLine(body.slice(0, 1500)).slice(0, 500),
        ...(named
          ? {
              key:
                named.length > 128
                  ? `${named.slice(0, 111)}:${createHash("sha1").update(named).digest("hex").slice(0, 16)}`
                  : named,
            }
          : {}),
        ...(target.length > 0 && target.length <= 256 ? { open: { type: "agent" as const, agentId: target } } : {}),
      }),
    );
  }
}
