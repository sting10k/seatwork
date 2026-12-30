import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { PluginNotificationSendInput, PluginNotifications } from "@getpaseo/plugin/server";
import type { PaseoApi } from "../../server/paseo/api";
import { PASEO_HOME } from "../../server/paths";
import { gitShell } from "../../server/programs";
import { AgentStreams } from "./agent-streams";
import { History, type HistoryRead } from "./history";

/** A stand-in of the Seatwork fork of Paseo as a plugin's client sees it, on the SDK's own types, each agent kept as a file: it takes the forms the fork takes and refuses those it refuses, keeps a plugin's texts for an agent in a turn until `settle` ends it and then hands them on in one turn, records each text that reaches a turn in the agent's history as the daemon does, and starts by key as the app does; a call can hang, answer late or be refused; each page of a history asked is kept in `reads`, `duringRead` runs between a page being read and its answer, and that answer leaves the agent as it is by then on the handle, as the SDK keeps it. */

type Api = PaseoApi;
type Agents = Api["agents"];
type Handle = ReturnType<Agents["ref"]>;
type Agent = NonNullable<ReturnType<Handle["current"]>>;
type WorkspaceHandle = ReturnType<Api["workspaces"]["ref"]>;
type ListResult = Awaited<ReturnType<Agents["list"]>>;
type TimelinePage = Awaited<ReturnType<Handle["timeline"]["refetch"]>>;

/** Some members of an SDK type, each with the SDK's own type, so a member the SDK renames or retypes fails to compile here. */
type Part<T> = { [K in keyof T]?: T[K] };

/** The SDK's answer of type T made of the members the room reads. */
const answerOf = <T>(part: Part<T>): T => part as T;

/** An agent as the stand-in keeps it: any of the SDK's fields. */
export type StandInAgent = Partial<Agent> & { id: string };

/** A call of the SDK the stand-in can make hang, answer late or refuse. */
export type Call =
  | "refresh"
  | "deliver"
  | "send"
  | "update"
  | "list"
  | "create"
  | "archive"
  | "timeline"
  | "projects"
  | "workspace"
  | "reload"
  | "config"
  | "notify";

/** The prompt of a turn a plugin's texts started: the texts as one, `now` when it ended the turn running, and the id of the first. */
export interface Arrival {
  agentId: string;
  text: string;
  when: Delivery["when"];
  id: string;
}

/** What `deliver` is asked. */
type Delivery = Parameters<Handle["deliver"]>[1];

/** What `send` is asked. */
type Sending = Parameters<Handle["send"]>[1];

/** A start as the app took it: the options as given, the folder and workspace it started in. */
export interface Start {
  key: string;
  id: string;
  request: Record<string, unknown>;
  cwd: string;
  workspaceId: string | null;
}

const WAITING_MOST = 50;
const DISPATCHED_KEPT = 50;
const TEXT_MOST = 32_000;
const BUSY = new Set(["running", "initializing"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TITLE_MOST = 200;
const KEY_MOST = 512;
export const PAGE_MOST = 200;

const never = () => new Promise<never>(() => {});
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

/** A path as a sh script names it: on Windows with forward slashes, which Git for Windows' sh reads as they are. */
export const shPath = (path: string) => (process.platform === "win32" ? path.replace(/\\/g, "/") : path);

/** Writes a sh script as a program to run at `file`, and returns its path: the script itself, or on Windows, which runs no file without an extension, `<file>.sh` behind a `<file>.cmd` that hands it to Git for Windows' sh. */
export function shProgram(file: string, script: string): string {
  if (process.platform !== "win32") {
    writeFileSync(file, script, { mode: 0o755 });
    return file;
  }
  const sh = gitShell();
  if (!sh) throw new Error("the tests need Git for Windows' sh.exe to run a stand-in program");
  writeFileSync(`${file}.sh`, script);
  writeFileSync(`${file}.cmd`, `@"${sh}" "${file}.sh" %*\r\n`);
  return `${file}.cmd`;
}

/** The fork's rule for an agent's start under an idempotency key (its client's and its daemon's creation/index.ts): the same request under a kept key is the same start, made once; another request under it is refused; a start that failed is made anew when asked again; and a new start under an agent id the app already has is refused. */
export class StartsByKey<T> {
  private readonly kept = new Map<string, { print: string; made: T }>();

  /** The start under `key` of `request`: the one kept, else the one `make` makes, kept unless it fails; `taken` says the app already has the agent id asked. */
  start(key: string | undefined, request: unknown, taken: boolean, make: () => T): T {
    const print = JSON.stringify(request, (_field, value: unknown) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
        : value,
    );
    const kept = key === undefined ? undefined : this.kept.get(key);
    if (kept && kept.print !== print) throw new Error("agent_request_key_conflict");
    if (kept) return kept.made;
    if (taken) throw new Error("agent_id_conflict");
    const made = make();
    if (key === undefined) return made;
    this.kept.set(key, { print, made });
    if (made instanceof Promise)
      made.catch(() => {
        if (this.kept.get(key)?.made === made) this.kept.delete(key);
      });
    return made;
  }
}

/** A refusal as the fork's client throws it: `code` names it. */
export class DeliveryRefused extends Error {
  constructor(
    readonly agentId: string,
    readonly code: string,
  ) {
    super(`Plugin delivery to ${agentId} refused: ${code}`);
    this.name = "PaseoAgentDeliveryError";
  }
}

export class StandInApp {
  readonly hang = new Set<Call>();
  readonly refuse = new Set<Call>();
  readonly late = new Map<Call, number[]>();
  /** The warnings by which the app refuses to archive a workspace, by its id: as upstream's archive answers a check or a plugin that warns (server session.ts, handleArchiveWorkspaceRequest, its blocked outcome), before it changes anything. */
  readonly archiveWarnings = new Map<
    string,
    { message: string; code?: string; plugin?: { id: string; name: string } }[]
  >();
  /** Each prompt the app reloaded a seat on, in order. */
  readonly reloads: { agentId: string; systemPrompt: string }[] = [];
  /** Every text a plugin asked to deliver, as asked, also those the app refused or kept as one it holds. */
  readonly deliveries: { agentId: string; text: string; options: Delivery }[] = [];
  /** Every text a plugin asked to send, as asked. */
  readonly sends: { agentId: string; text: string; options: Sending }[] = [];
  endless = false;
  /** The providers taken out of the app's config, which holds every other provider of its agents. */
  readonly unconfigured = new Set<string>();
  /** Whether a send fails once its text reached the agent, as a provider's error after the fork wrote its receipt. */
  sendFailsLate = false;
  /** Every notification the app took, as the plugin sent it. */
  readonly notified: PluginNotificationSendInput[] = [];
  private readonly receipts = new Map<string, "pending" | "completed">();
  private readonly ids = new Set<string>();
  private readonly history = new Map<string, History>();
  private readonly arrivals: Arrival[] = [];
  private readonly waiting = new Map<string, { id: string; text: string }[]>();
  private readonly dispatched = new Map<string, string[]>();
  private readonly starts: Start[] = [];
  private readonly keyed = new StartsByKey<string>();
  private projectList: { name: string; path: string }[] = [];
  /** The workspaces opened or made, by id: the folder and the name given; a made worktree's project and branch, the id of the project one made on a folder is in, whether it was archived, and whether it is a background one, which the app's lists hide unless asked. */
  readonly workspaces = new Map<
    string,
    {
      directory: string;
      title: string | null;
      worktree?: { project: string; branch: string };
      projectId?: string;
      archived?: true;
      background?: true;
    }
  >();
  private pages = 0;
  private made = 0;
  private readonly streams = new AgentStreams();

  constructor(readonly dir: string) {
    mkdirSync(join(dir, "agents"), { recursive: true });
  }

  /** Puts an agent in the app, or changes the one there; a field set to undefined is removed. */
  put(agent: StandInAgent): this {
    const now = { ...this.agent(agent.id), ...agent };
    this.ids.add(agent.id);
    writeFileSync(this.fileOf(agent.id), JSON.stringify(now));
    // the daemon emits the agent's state at each change of it, and sends it on to each subscription
    this.streams.send((background) => ({
      type: "agent_update",
      payload: this.listed(now, background)
        ? { kind: "upsert", agent: { ...now } }
        : { kind: "remove", agentId: now.id },
    }));
    return this;
  }

  /** An agent as the app has it now, after what the SDK and the CLI did to it. */
  agent(id: string): StandInAgent | undefined {
    const file = this.fileOf(id);
    return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as StandInAgent) : undefined;
  }

  private fileOf(id: string): string {
    return join(this.dir, "agents", `${id}.json`);
  }

  /** Sets the entries of an agent's history, oldest first. */
  timeline(id: string, entries: { item: unknown; timestamp?: string; turnId?: string }[]): this {
    this.historyOf(id).reset(entries);
    return this;
  }

  readonly reads: ({ agentId: string } & HistoryRead)[] = [];
  duringRead: ((agentId: string) => void) | null = null;

  /** An agent's history, as the app pages it. */
  historyOf(id: string): History {
    if (!this.history.has(id)) this.history.set(id, new History());
    return this.history.get(id)!;
  }

  /** A person types into an agent: the app records the prompt with the id its client made up. */
  type(agentId: string, text: string): this {
    this.historyOf(agentId).append([{ type: "user_message", text, clientMessageId: randomUUID() }]);
    return this;
  }

  /** The agent's turn ends and it is at rest, unless the texts the app kept for it start the next one. */
  settle(agentId: string): this {
    this.put({ id: agentId, status: "idle" });
    this.flush(agentId);
    return this;
  }

  /** The texts kept for an agent at rest go in one turn, as the fork's flush sends them: the first, then each while their length stays within its limit; the rest wait for that turn's end. */
  private flush(agentId: string): void {
    const kept = this.waiting.get(agentId) ?? [];
    const batch: typeof kept = [];
    let chars = 0;
    for (const one of kept) {
      if (batch.length > 0 && chars + one.text.length > TEXT_MOST) break;
      batch.push(one);
      chars += one.text.length;
    }
    if (batch.length === 0) return;
    if (batch.length < kept.length) this.waiting.set(agentId, kept.slice(batch.length));
    else this.waiting.delete(agentId);
    this.start(agentId, batch, "idle");
  }

  /** A closed agent the app opens to hand it the texts it kept: at rest once open, and then they go. */
  private load(agentId: string): void {
    const agent = this.agent(agentId);
    if (agent && !agent.archivedAt && agent.status === "closed") this.settle(agentId);
  }

  projects(list: { name: string; path: string }[]): this {
    this.projectList = list;
    return this;
  }

  /** The id the app gives its project on `path`, which is not its folder. */
  projectIdOf(path: string): string {
    return `prj_${createHash("sha256").update(path).digest("hex").slice(0, 8)}`;
  }

  /** What reached each agent's turns, in order. */
  received(): Arrival[] {
    return [...this.arrivals];
  }

  /** The time a call takes: forever when it hangs, else the next of its late answers; a refused one fails with nothing done. */
  private async answer<T>(call: Call, effect: () => T): Promise<T> {
    if (this.hang.has(call)) return never();
    if (this.refuse.has(call)) throw new Error(`the daemon refused ${call}`);
    const done = effect();
    const delay = this.late.get(call)?.shift();
    if (delay) await wait(delay);
    return done;
  }

  /** The handle of one agent: a snapshot read by `refresh`, as the SDK keeps one, `made` when the handle comes of a start; a reload never cuts a turn, so one in a turn or asking a permission is refused, an update keeps a name trimmed and sets the labels given beside the app's own, and an archive drops the texts kept for the agent and the ids it had. */
  private handle(id: string, made: StandInAgent | null = null): Handle {
    let seen = made && { ...made };
    const timeline: Part<Handle["timeline"]> = {
      refetch: (options) =>
        this.answer("timeline", () => {
          if (!this.agent(id)) throw new Error(`Agent not found: ${id}`);
          this.reads.push({ agentId: id, ...(options as HistoryRead) });
          const page = this.historyOf(id).read(options as HistoryRead) as unknown as TimelinePage;
          this.duringRead?.(id);
          seen = this.agent(id) ?? null;
          return page;
        }),
    };
    return answerOf<Handle>({
      id,
      current: () => (seen ? ({ ...seen } as Agent) : null),
      refresh: () =>
        this.answer("refresh", () => {
          seen = this.agent(id) ?? null;
          return seen && { agent: { ...seen } as Agent, project: null };
        }),
      deliver: (text, options) => this.answer("deliver", () => this.deliver(id, text, options)),
      send: (text, options) => this.answer("send", () => this.send(id, text, options)),
      // the fork's agent.reload, which the room calls with a prompt; upstream's refresh overload the room never calls
      reload: (({ systemPrompt }: { systemPrompt: string }) =>
        this.answer("reload", () => {
          const agent = this.agent(id);
          if (!agent) throw new Error(`Agent not found: ${id}`);
          const stored = agent.status === "closed" || Boolean(agent.archivedAt);
          if (!stored && (BUSY.has(String(agent.status)) || agent.pendingPermissions?.length))
            throw Object.assign(new Error(`Agent ${id} is running`), {
              name: "PaseoAgentReloadError",
              agentId: id,
              code: "agent_running",
            });
          this.reloads.push({ agentId: id, systemPrompt });
          return { appliedTo: stored ? "stored_agent" : "live_session" };
        })) as never,
      update: (options) =>
        this.answer("update", () => {
          const agent = this.agent(id);
          if (!agent || agent.archivedAt) throw new Error(`Agent not found: ${id}`);
          const title = options.title?.trim();
          this.put({
            id,
            ...(title ? { title } : {}),
            ...(options.labels ? { labels: { ...agent.labels, ...options.labels } } : {}),
          });
        }),
      archive: () =>
        this.answer("archive", () => {
          const agent = this.agent(id);
          if (!agent) throw new Error(`Request failed: Agent not found: ${id}`);
          if (!agent.archivedAt) this.put({ id, archivedAt: new Date().toISOString() });
          this.waiting.delete(id);
          this.dispatched.delete(id);
          return { archivedAt: this.agent(id)!.archivedAt! };
        }),
      timeline: timeline as Handle["timeline"],
    });
  }

  /** A plugin's text the fork takes: an id it has had answered as it was first, and never taken again; refused for a missing or archived agent, past its length or a full queue; `now` starts a turn at once, ending one running; `idle` starts one on an agent at rest, waits for a running turn's end, and on a closed agent waits while the app opens it after it answers. */
  private deliver(agentId: string, text: string, options: Delivery) {
    this.deliveries.push({ agentId, text, options });
    const id = options.messageId;
    if (id && this.dispatched.get(agentId)?.includes(id)) return { messageId: id, status: "dispatched" as const };
    if (id && this.waiting.get(agentId)?.some((one) => one.id === id))
      return { messageId: id, status: "queued" as const };
    if (text.length > TEXT_MOST) throw new DeliveryRefused(agentId, "text_too_long");
    const agent = this.agent(agentId);
    if (!agent) throw new DeliveryRefused(agentId, "agent_not_found");
    if (agent.archivedAt) throw new DeliveryRefused(agentId, "agent_archived");
    const messageId = options.messageId ?? randomUUID();
    if (options.when === "now") {
      this.start(agentId, [{ id: messageId, text }], "now");
      return { messageId, status: "dispatched" as const };
    }
    const kept = this.waiting.get(agentId) ?? [];
    if (kept.length >= WAITING_MOST) throw new DeliveryRefused(agentId, "queue_full");
    this.waiting.set(agentId, [...kept, { id: messageId, text }]);
    if (agent.status === "closed") setImmediate(() => this.load(agentId));
    else if (!BUSY.has(String(agent.status))) this.flush(agentId);
    const queued = this.waiting.get(agentId)?.some((one) => one.id === messageId) ?? false;
    return { messageId, status: queued ? ("queued" as const) : ("dispatched" as const) };
  }

  /** Upstream's send as the fork answers a plugin's, asked to steer and naming no source agent: refused for an agent the app does not have or has archived, which the fork opens again; under an id it completed, answered at once with nothing sent, and under one whose send failed after its text reached the agent, refused as of an outcome it does not know (`message-receipts`); into an agent's running turn, recorded in its history at once under the text's id, as the app records a steer it accepted, the turn going on; on an agent at rest a turn starts on it. */
  private send(agentId: string, text: string, options: Sending): void {
    this.sends.push({ agentId, text, options });
    const agent = this.agent(agentId);
    if (!agent || agent.archivedAt) throw new Error(`Agent not found: ${agentId}`);
    const id = options?.messageId ?? randomUUID();
    const key = `${agentId}\n${id}`;
    if (this.receipts.get(key) === "completed") return;
    if (this.receipts.get(key) === "pending") throw new Error("agent_request_outcome_unknown");
    this.receipts.set(key, "pending");
    if (this.sendFailsLate) throw new Error(`the provider of ${agentId} failed`);
    if (!BUSY.has(String(agent.status))) this.start(agentId, [{ id, text }], "idle");
    else this.historyOf(agentId).append([{ ...deliveredRow(id, text), messageId: id }]);
    this.receipts.set(key, "completed");
  }

  /** A turn starts on these texts, as the fork starts it: they are one prompt joined by a blank line under the first one's id, shown in the history as a plain user message, and the agent is in the turn. */
  private start(agentId: string, texts: readonly { id: string; text: string }[], when: Delivery["when"]): void {
    const id = texts[0].id;
    const text = texts.map((one) => one.text).join("\n\n");
    this.arrivals.push({ agentId, text, when, id });
    const ids = [...(this.dispatched.get(agentId) ?? []), ...texts.map((one) => one.id)];
    this.dispatched.set(agentId, ids.slice(-DISPATCHED_KEPT));
    this.historyOf(agentId).append([deliveredRow(id, text)]);
    this.put({ id: agentId, status: "running" });
  }

  /** The open agents a page at a time, as `agents.list` gives them, a background agent and those of a background workspace only when asked, as the fork answers a client that declares it knows background agents; an endless list never says it is done; with `subscribe`, the first page and the daemon's stream of updates over it. */
  private list(options?: Parameters<Agents["list"]>[0]): Promise<ListResult> {
    return this.answer("list", () => {
      const limit = options?.page?.limit ?? PAGE_MOST;
      if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_MOST)
        throw new Error(`Invalid input: page.limit is a whole number from 1 to ${PAGE_MOST}`);
      if (this.endless) {
        this.pages += 1;
        return answerOf<ListResult>({
          entries: [{ agent: { id: `endless-${this.pages}`, provider: "claude-peer" } }] as ListResult["entries"],
          pageInfo: { hasMore: true, nextCursor: `page-${this.pages}`, prevCursor: null },
        });
      }
      return options?.subscribe ? this.subscribed(options) : this.pageOf(options);
    });
  }

  /** Whether the list shows an agent: not archived, and a background one, or one of a background workspace, only when asked. */
  private listed(agent: StandInAgent, background: boolean): boolean {
    return (
      !agent.archivedAt &&
      (background || (!agent.background && !(agent.workspaceId && this.workspaces.get(agent.workspaceId)?.background)))
    );
  }

  private pageOf(options?: Parameters<Agents["list"]>[0]): ListResult {
    const limit = options?.page?.limit ?? PAGE_MOST;
    const background = options?.filter?.includeBackground === true;
    const open = [...this.ids].map((id) => this.agent(id)!).filter((agent) => this.listed(agent, background));
    const from = Number(options?.page?.cursor ?? 0);
    const next = from + limit;
    return answerOf<ListResult>({
      entries: open.slice(from, next).map((agent) => ({ agent: { ...agent } })) as ListResult["entries"],
      pageInfo: {
        hasMore: next < open.length,
        nextCursor: next < open.length ? String(next) : null,
        prevCursor: from > 0 ? String(from) : null,
      },
    });
  }

  /** A subscription to the agents' updates over the first page, as the fork's client holds one; a reconnect lists the page anew. */
  private subscribed(options: Parameters<Agents["list"]>[0]): ListResult {
    const background = options?.filter?.includeBackground === true;
    return this.streams.subscribe(this.pageOf(options), background, () => this.pageOf(options)) as never;
  }

  /** The plugin's client reconnects: each subscription is opened anew, and its observers get a fresh snapshot, or the daemon's refusal where `refusal` is given. */
  reconnect(refusal?: Error): void {
    this.streams.reconnect(refusal);
  }

  /** How many subscriptions to the agents' updates the plugin holds. */
  streaming(): number {
    return this.streams.count();
  }

  /** A start, kept by its key, checked as the SDK checks it: the same request again is the same agent, another request under the key is refused, and so is an agent id the app has; in a workspace the agent works in the workspace's folder, whatever folder it was given; one asked as background is one for good, in a workspace too. */
  private create(options: Parameters<Agents["create"]>[0] | Record<string, unknown>, workspaceId: string | null) {
    return this.answer("create", () => {
      const { idempotencyKey: key, ...request } = options as { idempotencyKey?: string } & Record<string, unknown>;
      const config = (request.config ?? {}) as { provider?: string };
      const title = typeof request.title === "string" ? request.title.trim() : undefined;
      if (!/^[^/]+\/.+$/.test(config.provider ?? ""))
        throw new Error('Expected config.provider in "provider/model" format');
      if (request.agentId !== undefined && !UUID.test(String(request.agentId)))
        throw new Error("Invalid input: agentId is a UUID");
      if (title !== undefined && (title.length === 0 || title.length > TITLE_MOST))
        throw new Error(`Invalid input: a title is 1 to ${TITLE_MOST} characters`);
      if (key !== undefined && (key.length === 0 || key.length > KEY_MOST))
        throw new Error(`Invalid input: an idempotency key is 1 to ${KEY_MOST} characters`);
      const cwd = workspaceId === null ? String(request.cwd) : this.folderOf(workspaceId);
      if (!cwd) throw new Error(`Workspace ${workspaceId} has no available directory`);
      const taken = request.agentId !== undefined && Boolean(this.agent(String(request.agentId)));
      const id = this.keyed.start(key, { request, workspaceId }, taken, () => {
        const made = String(request.agentId ?? `agent-${(this.made += 1)}`);
        this.put({
          id: made,
          provider: config.provider,
          cwd,
          title,
          status: "idle",
          ...(workspaceId && { workspaceId }),
          ...(request.background === true && { background: true }),
        });
        if (key) this.starts.push({ key, id: made, request, cwd, workspaceId });
        return made;
      });
      return this.handle(id, this.agent(id) ?? null);
    });
  }

  /** The folder of a workspace the app has and has not archived, else null. */
  private folderOf(id: string): string | null {
    const kept = this.workspaces.get(id);
    return kept && !kept.archived ? kept.directory : null;
  }

  /** A workspace's handle, with its folder as the app knows it; a name is kept trimmed, a blank one as none. */
  private workspace(id: string): WorkspaceHandle {
    return answerOf<WorkspaceHandle>({
      id,
      directory: this.folderOf(id),
      agents: { create: (options) => this.create(options, id) },
      setTitle: async (title) => {
        const kept = this.workspaces.get(id);
        if (!kept) throw new Error(`Workspace not found: ${id}`);
        kept.title = title?.trim() || null;
        return { title: kept.title };
      },
    });
  }

  /** The notifications Paseo hands a plugin at start: it refuses what Paseo's checks refuse, a blank title, a key blank or past 128 characters, a seat to open blank or past 256, and keeps the rest as sent. */
  notifications(): PluginNotifications {
    return {
      send: (input) =>
        this.answer("notify", () => {
          if (!input.title.trim()) throw new Error("Plugin notification title is required");
          const key = input.key?.trim();
          if (key !== undefined && (!key || key.length > 128))
            throw new Error("Plugin notification key must be 1 to 128 characters");
          const open = input.open?.type === "agent" ? input.open.agentId.trim() : undefined;
          if (open !== undefined && (!open || open.length > 256))
            throw new Error("Plugin notification open.agentId must be 1 to 256 characters");
          this.notified.push(structuredClone(input));
          return { status: "sent" as const, notificationId: `n-${this.notified.length}` };
        }),
    };
  }

  /** The SDK as Paseo hands it to a plugin, over these agents. */
  client(): PaseoApi {
    const agents: Part<Agents> = {
      ref: (agent) => this.handle(typeof agent === "string" ? agent : agent.id),
      list: ((options?: Parameters<Agents["list"]>[0]) => this.list(options)) as Agents["list"],
      create: (options) => this.create(options, null),
    };
    const workspaces: Part<Api["workspaces"]> = {
      ref: (workspace) => this.workspace(typeof workspace === "string" ? workspace : workspace.id),
      open: (input) =>
        this.answer("workspace", () => {
          const directory = typeof input === "string" ? input : input.cwd;
          const standing = [...this.workspaces.keys()].find((id) => this.folderOf(id) === directory);
          if (standing) return this.workspace(standing);
          const id = `ws-${this.workspaces.size + 1}`;
          this.workspaces.set(id, { directory, title: null });
          return this.workspace(id);
        }),
      list: ((options?: Parameters<Api["workspaces"]["list"]>[0]) =>
        this.answer("workspace", () => {
          const limit = options?.page?.limit ?? PAGE_MOST;
          if (this.endless) {
            this.pages += 1;
            return answerOf<Awaited<ReturnType<Api["workspaces"]["list"]>>>({
              entries: [],
              pageInfo: { hasMore: true, nextCursor: `page-${this.pages}`, prevCursor: null },
            });
          }
          const filter = options?.filter;
          const shown = [...this.workspaces]
            .filter(
              ([id, one]) =>
                !one.archived &&
                (!one.background || filter?.includeBackground === true || filter?.query === id) &&
                (!filter?.projectId || one.projectId === filter.projectId),
            )
            .map(([id, one]) => ({
              id,
              projectId: one.projectId ?? "",
              workspaceDirectory: one.directory,
              ...(one.background ? { background: true } : {}),
            }));
          const from = Number(options?.page?.cursor ?? 0);
          const entries = shown.slice(from, from + limit);
          const hasMore = from + limit < shown.length;
          return answerOf<Awaited<ReturnType<Api["workspaces"]["list"]>>>({
            entries: entries as Awaited<ReturnType<Api["workspaces"]["list"]>>["entries"],
            pageInfo: { hasMore, nextCursor: hasMore ? String(from + limit) : null, prevCursor: null },
          });
        })) as Api["workspaces"]["list"],
      create: ({ title, source, background }) =>
        this.answer("workspace", () => {
          if (source.kind === "directory") {
            const named = source.projectId;
            if (named && !this.projectList.some((one) => this.projectIdOf(one.path) === named))
              throw new Error(`unknown_project: ${named}`);
            const id = `ws-${this.workspaces.size + 1}`;
            this.workspaces.set(id, {
              directory: source.path,
              title: title?.trim() || null,
              ...(named ? { projectId: named } : {}),
              ...(background ? { background: true as const } : {}),
            });
            return this.workspace(id);
          }
          if (source.kind === "managed_directory")
            throw new Error("the stand-in makes no managed directory: the room asks for none");
          if (!source.cwd) throw new Error("cwd or projectId is required for a worktree-backed workspace");
          const id = `ws-${this.workspaces.size + 1}`;
          const branch = source.branchName ?? `worktree-${id}`;
          // where Paseo 0.13 makes it: in its worktrees root, in the folder named for the project
          const named = createHash("sha256").update(source.cwd).digest("hex").slice(0, 8);
          const directory = join(PASEO_HOME, "worktrees", named, branch.replace(/\//g, "-"));
          mkdirSync(directory, { recursive: true });
          const worktree = { project: source.cwd, branch };
          this.workspaces.set(id, { directory, title: title ?? null, worktree });
          return this.workspace(id);
        }),
      archive: (workspace) =>
        this.answer("workspace", () => {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          const warnings = this.archiveWarnings.get(id);
          if (warnings?.length)
            return {
              requestId: "r",
              workspaceId: id,
              archivedAt: null,
              // upstream's formatArchiveWarningsSummary (workspace-archive/internal/checks.ts)
              error: `${warnings[0].plugin ? `${warnings[0].plugin.name}: ` : ""}${warnings[0].message}${warnings.length > 1 ? ` (+${warnings.length - 1} more warning${warnings.length === 2 ? "" : "s"})` : ""}`,
              warnings,
            };
          const one = this.workspaces.get(id);
          if (one) one.archived = true;
          // Paseo removes a worktree it made before it answers, and keeps its folder for the project
          if (one?.worktree) rmSync(one.directory, { recursive: true, force: true });
          return {
            requestId: "r",
            workspaceId: id,
            archivedAt: one ? new Date().toISOString() : null,
            error: one ? null : `Workspace not found: ${id}`,
          };
        }),
    };
    const projects: Part<Api["projects"]> = {
      list: () =>
        this.answer("projects", () =>
          answerOf<Awaited<ReturnType<Api["projects"]["list"]>>>({
            projects: this.projectList.map((one) => ({
              projectId: this.projectIdOf(one.path),
              projectDisplayName: one.name,
              projectRootPath: one.path,
            })) as Awaited<ReturnType<Api["projects"]["list"]>>["projects"],
          }),
        ),
      remove: (projectId) =>
        this.answer("projects", () => {
          this.projectList = this.projectList.filter((one) => this.projectIdOf(one.path) !== projectId);
          return { status: "removed" as const, removedWorkspaceIds: [] };
        }),
    };
    const config: Part<Api["config"]> = {
      get: () =>
        this.answer("config", () => {
          const providers = [...this.ids].flatMap((id) => this.agent(id)?.provider ?? []);
          const kept = providers.filter((provider) => !this.unconfigured.has(provider));
          return answerOf<Awaited<ReturnType<Api["config"]["get"]>>>({
            config: { providers: Object.fromEntries(kept.map((provider) => [provider, {}])) },
          } as never);
        }),
    };
    return answerOf<PaseoApi>({
      agents: agents as Agents,
      workspaces: workspaces as Api["workspaces"],
      projects: projects as Api["projects"],
      config: config as Api["config"],
    });
  }

  /** Each start the app made, in order: its key, the agent, the options as given, and where it started. */
  started(): Start[] {
    return [...this.starts];
  }
}

/** A plugin's delivered text as the fork's timeline shows it: the text as it was given, in a plain user message under the delivery's id. */
export function deliveredRow(id: string, text: string) {
  return { type: "user_message", text, clientMessageId: id };
}
