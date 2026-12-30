import { createHash, randomUUID } from "node:crypto";
import { acpAgent } from "../../shared/harness";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { git, repoWith } from "./git";
import { turnHeadNoted } from "./start";
import room from "../../shared/host.json";
import { acpAsksAt, harnessAsks } from "./harness-hooks";
import { acpHome } from "../../server/orchestration/runtimes";
import { History } from "./history";
import { PROJECT, registerProject } from "./room";
import { parseSeat } from "../../server/orchestration/seats";
import { SPEC_LABEL } from "../../shared/workflow";
import { agentCreate, serialized, type AgentTool, type fakeServer } from "./server";
import { deliveredRow, StartsByKey } from "./stand-in-app";
import { AgentStreams } from "./agent-streams";

/** A seat made through the plugin's hooks: its inbox and the system prompt it runs on now, a caller of the tools its opening attached, as Paseo calls them for it, the tools it is listed by name and as it is shown them, what seatwork_inbox hands it, and its hook's question to the room, as Claude asks it unless `cli` names another agent CLI. */
export interface TestSeat {
  agent: { id: string; parentAgentId: string | null; provider: string; cwd: string; title: string; workspaceId: null };
  inbox: string[];
  prompt: string;
  call(name: string, args: Record<string, unknown>): Promise<string>;
  cutCall(name: string, args: Record<string, unknown>): CutCall;
  listed(): Promise<string[]>;
  shown(): Promise<{ name: string; description: string; alwaysLoad?: boolean; inputSchema: any }[]>;
  mail(args: Record<string, unknown>): Promise<string>;
  held(): Promise<string>;
  adopt(agentId: string): Promise<string>;
  hook(tool: string, input: object, cwd?: string, cli?: string): Promise<string>;
  invocation(cli: string, invocationNum: number): Promise<string>;
}

/** A tool call Paseo gives up on at `cut`, as the fork's plugin tool call does when the seat's request to the daemon closes: its `answer` fails then with the reason, while the plugin's side runs on, its result dropped, until `ran`. */
export interface CutCall {
  answer: Promise<string>;
  ran: Promise<void>;
  cut(reason: unknown): void;
}

/** What the room asks the app to start a seat with, as `PaseoHost.create` asks it: no folder of its own in a workspace. */
export interface StartRequest {
  idempotencyKey: string;
  agentId: string;
  config: { provider: string; thinkingOptionId?: string };
  cwd?: string;
  title: string;
  labels?: Record<string, string>;
  prompt: string;
  clientMessageId?: string;
  background?: boolean;
}

/** What the room asks the app to make a workspace with, as `PaseoHost.makeBackgroundWorkspace` asks it. */
interface WorkspaceCreate {
  title?: string;
  background?: boolean;
  source: { kind: string; path: string; projectId?: string };
}

/** The id the app gives its project on a folder, which is not the folder. */
export const projectIdOf = (root: string): string =>
  `prj_${createHash("sha256").update(root).digest("hex").slice(0, 8)}`;

/** A start the app took: its key, the room's request, the workspace it was made in (null for none), the folder its seat works in, the agent config the create hook answered (null until it answers), the seat once it stands or the error it failed with (both null while it is under way), and the app's word that it was created, once given. */
export interface SeatStart {
  key: string;
  request: StartRequest;
  workspaceId: string | null;
  cwd: string;
  config: Record<string, unknown> | null;
  seat: TestSeat | null;
  error: Error | null;
  created: Promise<void>;
}

/** A test's say in the app's starts: `before` runs first at each new start, and may hold it or fail it by throwing; `heard`, where given, holds the app's word that the seat was created (`agent.create.after`) past the start's answer until it ends, as the fork may give its answer first; `answers`, where given, holds the start's answer past the seat's opening until it ends, as the answer crosses to the room after the seat was made. */
export interface StartSteps {
  before?(request: StartRequest): unknown;
  heard?(request: StartRequest): Promise<unknown>;
  answers?(request: StartRequest): Promise<unknown>;
}

const MESSAGE_RULE = "\n\n---\n\n";
const DELIVERY_CHARS = 32_000;
const TURN_PROMPTS = 20;

/** An item as the fork's turn result gives it (plugins/lifecycle/turns.ts normalizeItem): a message without Codex's rule, a failed shell call with the exit code its error names. */
function normalized(item: any): any {
  if (item?.type === "assistant_message" && typeof item.text === "string" && item.text.startsWith(MESSAGE_RULE))
    return { ...item, text: item.text.slice(MESSAGE_RULE.length) };
  if (item?.type !== "tool_call" || item.detail?.type !== "shell" || typeof item.detail.exitCode === "number")
    return item;
  const named = item.status === "failed" ? /^Exit code (\d+)\b/.exec(String(item.error?.content ?? "")) : null;
  return named ? { ...item, detail: { ...item.detail, exitCode: Number(named[1]) } } : item;
}

/** A turn as the fork's events name it, begun now: the provider's turn id with the time it began, unique for the seat's life. */
export function turnOf(providerTurnId: string) {
  const startedAt = new Date().toISOString();
  return { id: `${providerTurnId}@${startedAt}`, startedAt };
}

/** The provider's own id of a turn, which its events carry beside the turn's and its rows bear (plugins/lifecycle/turns.ts pluginTurnId). */
const providerTurn = (turn: { id: string }): string => turn.id.slice(0, turn.id.lastIndexOf("@"));

/** The prompt of a start as the app shows it in the seat's first turn: under the id the start gave it, or one of the app's own where it gave none, as the fork's create gives one (create-agent/create.ts resolveSessionCreateAgent). */
export const openingRow = ({ prompt, clientMessageId }: StartRequest) => ({
  type: "user_message",
  text: prompt,
  clientMessageId: clientMessageId ?? randomUUID(),
});

/** The seats of a room served through a stand-in Paseo: the app's handles of them, the context the hooks are given, and the verbs a test needs; a handle's reload, as the fork's, never cuts a turn under way, a pending permission included, and its refusal carries its code. As the fork's agent.backgroundHold, a seat whose turn ends with work still running in the background stays running, its idle texts kept, until a turn ends with none or a person stops it; then it finishes once. As the fork's turn.result and agent.deliver, a text of the room's that opens a turn heads that turn's result as its prompt under the delivery's id, waiting texts open one turn joined by a blank line under the first one's id, and a seat the app has with no runtime answers its texts queued and begins a turn on them once loaded, with no finish before it. As the fork's agent manager is read, not recorded (agent-manager.ts openActiveTurn at a turn's acceptance and at a turn the agent starts itself, applyActiveTurnTerminal at a turn's end), a seat lists its active turn from its turn's start to its end, and none while its work holds it. */
export function roomSeats({ call, client, turns }: Pick<ReturnType<typeof fakeServer>, "call" | "client" | "turns">) {
  const agents: Record<string, object> = {};
  const histories = new Map<string, History>();
  /** A seat's history in the app, made at its first use. */
  const history = (id: string): History => {
    if (!histories.has(id)) histories.set(id, new History());
    return histories.get(id)!;
  };
  /** When the daemon last touched each seat, as it does at a turn's start and end and at each event a running turn streams: a tool call, a message or a thought. */
  const touched = new Map<string, string>();
  /** What the daemon lists of the stand-in agents: every one not archived, touched last at its turn's start or later, and at its finish. */
  const page = () => ({
    entries: Object.entries(agents).flatMap(([id, handle]) => {
      const now = (handle as { current?: () => { archivedAt?: string } | null }).current?.();
      const updatedAt = [touched.get(id) ?? "", turns.get(id)?.startedAt ?? ""].sort().at(-1);
      return now && !now.archivedAt ? [{ agent: { id, updatedAt, ...now } }] : [];
    }),
  });
  const streams = new AgentStreams();
  /** The list, and with `subscribe` the daemon's stream of agent updates over it. */
  const listed = async (options?: { subscribe?: object }) =>
    options?.subscribe ? streams.subscribe(page(), true, page) : page();
  client.agents = { ...client.agents, ref: (id: string) => agents[id], list: listed };
  /** The daemon emits an agent's state, as it does at each change of it (`agent-manager.ts` `emitState`, sent on by `agent-updates-service.ts`): each subscription gets it as listed now, or its removal once it is archived or gone. */
  const shows = (id: string) => {
    const entry = page().entries.find((one) => one.agent.id === id);
    const payload = entry ? { kind: "upsert", agent: entry.agent } : { kind: "remove", agentId: id };
    streams.send(() => ({ type: "agent_update", payload }));
  };
  /** The plugin's client reconnects: each subscription is opened anew, and its observers get a fresh snapshot, or the daemon's refusal where `refusal` is given. */
  const reconnect = (refusal?: Error) => streams.reconnect(refusal);
  /** How many subscriptions to the agents' updates the plugin holds. */
  const streaming = () => streams.count();
  /** How many of them an observer of the plugin's follows. */
  const followed = () => streams.followed();
  client.projects ??= { list: async () => ({ projects: [] }) };
  const context = { paseo: client };
  /** What the app shows of each seat: its title and labels, as the room's updates leave them. */
  const looks = new Map<string, { title: string; labels: Record<string, string> }>();
  /** The texts each seat was handed, the texts the app keeps for its turn end, the rows of the texts its next turn opens with, the answer it gave each id it took, and the plugin of each prompt a delivery started, by seat and id. */
  const inboxes = new Map<string, string[]>();
  const waiting = new Map<string, { id: string; text: string }[]>();
  const openers = new Map<string, object[]>();
  const answered = new Map<string, Map<string, "queued" | "dispatched">>();
  const plugins = new Map<string, string>();
  /** Each text the room sent a seat by Paseo's own send, as asked; the seats whose send the app refuses; the seats whose send fails once its text reached the agent; the seats whose send, or whose delivery, the app answers only once what is set settles; the rows a send into a running turn left in it, as the app records a steer it took; the app's receipt of each send under an id, by seat and id, and the send under each still going. */
  const sends: {
    agentId: string;
    text: string;
    options: { activeTurnBehavior?: string; messageId?: string; sourceAgentId?: string };
  }[] = [];
  const refusesSend = new Set<string>();
  const losesSend = new Set<string>();
  const sendWaits = new Map<string, Promise<void>>();
  const deliverWaits = new Map<string, Promise<void>>();
  const steeredRows = new Map<string, object[]>();
  const receipts = new Map<string, "pending" | "completed">();
  const sendsGoing = new Map<string, Promise<void>>();
  const background = new Set<string>();
  const holding = new Set<string>();
  const died = new Set<string>();
  const errors = new Map<string, string>();
  const written = new Map<string, number>();
  /** The seats the app has with no runtime, and those whose turn it began on its waiting texts before it told the begin. */
  const closed = new Set<string>();
  const beginning = new Set<string>();
  /** Each seat's opening as Paseo keeps it to open the seat again, and where its new tools go; the seats a plugin start left on a stopped instance's tools. */
  const openings = new Map<string, { request: Record<string, unknown>; attach(tools: AgentTool[]): void }>();
  const stale = new Set<string>();
  let made = 0;
  /** Whether the app shows the seat running: in a turn, begun or told, or held by its work. */
  const busy = (id: string) => turns.has(id) || beginning.has(id) || holding.has(id);
  /** A text a turn of the seat opens with, as the fork's timeline shows it (`deliveredRow`): it heads the result of the seat's next turn. */
  const opens = (id: string, messageId: string, text: string) => {
    plugins.set(`${id}\n${messageId}`, room.pluginId);
    openers.set(id, [...(openers.get(id) ?? []), deliveredRow(messageId, text)]);
    inboxes.get(id)?.push(text);
  };

  /** A seat made and opened through the plugin's hooks, and the app's word that it was created, as one. */
  async function seat(
    id: string,
    provider: string,
    parent: string | null,
    title: string,
    cwd = PROJECT,
    spec?: string | Record<string, string>,
  ): Promise<TestSeat> {
    const made = await openedSeat(id, provider, parent, title, cwd, spec);
    await created(made);
    return made;
  }

  /** The app's word that a seat was created, as it fires `agent.create.after`. */
  const created = async (made: TestSeat) => void (await call("agent.create.after", { agent: made.agent }, context));

  /** A seat the app made and opened through the plugin's hooks, not yet said to be created. */
  async function openedSeat(
    id: string,
    provider: string,
    parent: string | null,
    title: string,
    cwd: string,
    spec?: string | Record<string, string>,
    started?: { config: Record<string, unknown>; workspaceId: string | null; hooked(config: object): void },
  ): Promise<TestSeat> {
    const labels = typeof spec === "string" ? { [SPEC_LABEL]: spec } : (spec ?? {});
    const asked = agentCreate({ provider, ...started?.config, cwd, title }, parent, id, labels);
    // the fork's plugin runtime words a create hook's throw for whoever asked the create
    const made = (await call("agent.create.before", asked).catch((error: Error) => {
      if (!started) throw error;
      throw new Error(`Plugin ${room.pluginId} agent.create.before failed: ${error.message}`);
    })) as { env: Record<string, string>; config: { systemPrompt: string } };
    started?.hooked(made.config);
    const opening = {
      agentId: id,
      workspaceId: null,
      provider,
      cwd,
      reason: "create",
      purpose: "interactive",
      env: made.env,
    };
    const opened = (await call("agent.open.before", { request: opening }, context)) as {
      env: Record<string, string>;
      tools: AgentTool[];
    };
    let attached = opened.tools;
    openings.set(id, { request: opening, attach: (tools) => void (attached = tools) });
    const inbox: string[] = [];
    inboxes.set(id, inbox);
    openers.delete(id);
    closed.delete(id);
    let systemPrompt = made.config.systemPrompt;
    looks.set(id, { title, labels: {} });
    agents[id] = {
      refresh: async () => {},
      current: () => ({
        status: busy(id) ? "running" : died.has(id) || errors.has(id) ? "error" : closed.has(id) ? "closed" : "idle",
        activeTurn: turns.has(id)
          ? { turnId: providerTurn(turns.get(id)!), startedAt: turns.get(id)!.startedAt }
          : undefined,
        lastError: turns.has(id) ? undefined : errors.get(id),
        provider,
        cwd,
        workspaceId: started?.workspaceId ?? null,
        ...looks.get(id),
      }),
      deliver: async (text: string, options: { when?: string; messageId?: string }) => {
        await deliverWaits.get(id);
        const messageId = options.messageId ?? randomUUID();
        const ids = answered.get(id) ?? new Map<string, "queued" | "dispatched">();
        answered.set(id, ids);
        const first = ids.get(messageId);
        if (first) return { messageId, status: first };
        const status = options.when !== "now" && (busy(id) || closed.has(id)) ? "queued" : "dispatched";
        if (status === "queued") waiting.set(id, [...(waiting.get(id) ?? []), { id: messageId, text }]);
        else {
          closed.delete(id);
          opens(id, messageId, text);
        }
        ids.set(messageId, status);
        return { messageId, status };
      },
      // the fork's receipts: a send under an id waits for one going under it, then one completed answers at once and sends nothing, and one whose send failed after its text reached the agent is refused as of an outcome the app does not know
      send: async (text: string, options: (typeof sends)[number]["options"] = {}) => {
        sends.push({ agentId: id, text, options });
        const messageId = options.messageId ?? randomUUID();
        const key = `${id}\n${messageId}`;
        const before = sendsGoing.get(key);
        const going = (async () => {
          await before?.catch(() => {});
          if (receipts.get(key) === "completed") return;
          if (receipts.get(key) === "pending") throw new Error("agent_request_outcome_unknown");
          if (refusesSend.has(id)) throw new Error(`Agent ${id} did not take the message`);
          receipts.set(key, "pending");
          await sendWaits.get(id);
          if (losesSend.has(id)) throw new Error(`The provider of ${id} failed after it was handed the message`);
          plugins.set(key, room.pluginId);
          if (!busy(id)) inbox.push(text);
          else
            steeredRows.set(id, [
              ...(steeredRows.get(id) ?? []),
              { type: "user_message", text, clientMessageId: messageId, messageId },
            ]);
          receipts.set(key, "completed");
        })();
        sendsGoing.set(key, going);
        return going;
      },
      update: async (options: { title?: string; labels?: Record<string, string> }) => {
        const look = looks.get(id)!;
        if (options.title) look.title = options.title;
        if (options.labels) look.labels = { ...look.labels, ...options.labels };
      },
      timeline: { refetch: async (options?: object) => history(id).read(options) },
      reload: async (options: { systemPrompt: string }) => {
        const now = (agents[id] as { current(): { status?: string; pendingPermissions?: unknown[] } | null }).current();
        if (now?.status === "running" || now?.pendingPermissions?.length)
          throw Object.assign(new Error(`Agent ${id} is running a turn; reload it once the turn ends`), {
            name: "PaseoAgentReloadError",
            agentId: id,
            code: "agent_running",
          });
        systemPrompt = options.systemPrompt;
        // as the fork's reload: a live session is opened again at once, its tools the ones its opening answers; a closed one at its next opening
        if (closed.has(id)) {
          stale.add(id);
          return { appliedTo: "stored_agent" };
        }
        await reopen(id);
        return { appliedTo: "live_session" };
      },
    };
    const agent = { id, parentAgentId: parent, provider, cwd, title, workspaceId: null };
    const post = (to: string, body: object, headers: Record<string, string> = {}) =>
      fetch(to, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    // as the plugin's process runs a call (the fork's `PluginAgentTools.call`): the tool attached to this seat, its input parsed by its schema, the call's signal handed over, a result after it aborted dropped for the abort, a throw its error text
    const tool = async (name: string, args: Record<string, unknown>, signal = new AbortController().signal) => {
      const one = attached.find((each) => each.name === name);
      if (!one) throw new Error(`Agent tool not attached: ${name}`);
      const result = await one
        .execute(await one.input.parseAsync(args), { agent, paseo: client, signal })
        .then((answer) => (signal.throwIfAborted(), answer))
        .catch((error: Error) => ({ isError: true, text: error.message }));
      if (result.isError) throw new Error(result.text);
      return result.text ?? "";
    };
    // as the daemon's side of the call (the fork's `PluginRuntime.request`): it fails at the abort, and the plugin's process is told to cancel
    const cutCall = (name: string, args: Record<string, unknown>): CutCall => {
      const controller = new AbortController();
      const cut = new Promise<never>((_, reject) =>
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true }),
      );
      const running = tool(name, args, controller.signal);
      return {
        answer: Promise.race([running, cut]),
        ran: running.then(
          () => {},
          () => {},
        ),
        cut: (reason) => controller.abort(reason),
      };
    };
    const gate = opened.env.SEATWORK_GATE_URL;
    return {
      agent,
      inbox,
      get prompt() {
        return systemPrompt;
      },
      call: (name, args) => tool(name, args),
      cutCall,
      listed: async () => attached.map((one) => one.name),
      shown: async () => attached.map(serialized),
      mail: (args) => tool("seatwork_mail", args),
      held: () => tool("seatwork_inbox", {}),
      adopt: (agentId) => tool("seatwork_adopt", { agent_id: agentId }),
      // the harness asks the room only where the hook the room laid in the seat's home names the tool
      // an ACP agent's hook sends what Antigravity CLI's ACP server gave a PreToolUse command at a run (report-cli.md, R3-3)
      hook: async (tool_name, tool_input, at = cwd, cli = "claude") =>
        harnessAsks(cli, parseSeat(provider)?.role ?? "", tool_name)
          ? (
              await post(
                `${gate}?cli=${cli}`,
                acpAgent(cli)
                  ? {
                      hookEventName: "PreToolUse",
                      toolCall: { id: "call-1", name: tool_name, args: tool_input },
                      conversationId: id,
                      cwd: at,
                      workspacePaths: [at],
                      artifactDirectoryPath: join(acpHome(cli), "antigravity-cli", "brain", id),
                    }
                  : { tool_name, tool_input, cwd: at },
                { "x-seat": id },
              )
            ).text()
          : "",
      // as Antigravity CLI's ACP server asks before each model call of a turn, where the room laid a hook for it
      invocation: async (cli, invocationNum) =>
        acpAsksAt(cli, "PreInvocation")
          ? (
              await post(
                `${gate}?cli=${cli}`,
                { hookEventName: "PreInvocation", invocationNum, conversationId: id, cwd, workspacePaths: [cwd] },
                { "x-seat": id },
              )
            ).text()
          : "",
    };
  }

  /** The texts the app kept for a seat's turn end go once it ends, as the fork's flush sends them (plugin-delivery/index.ts dispatchIdle): as many as fit its length open the next turn, one prompt of their texts joined by a blank line under the first one's id, and the rest wait for that turn's end. */
  const flush = (who: { agent: { id: string } }) => {
    const [first, ...rest] = batches(waiting.get(who.agent.id) ?? []);
    if (rest.length) waiting.set(who.agent.id, rest.flat());
    else waiting.delete(who.agent.id);
    if (first) opens(who.agent.id, first[0].id, first.map((one) => one.text).join("\n\n"));
  };

  /** Waiting texts as the fork's `fitted` takes them into turns: the first, then each while their texts together stay within its length. */
  const batches = (kept: readonly { id: string; text: string }[]) => {
    const out: { id: string; text: string }[][] = [];
    for (const one of kept) {
      const batch = out.at(-1);
      if (batch && [...batch, one].map((each) => each.text).join("").length <= DELIVERY_CHARS) batch.push(one);
      else out.push([one]);
    }
    return out;
  };

  /** The app has the seat with no runtime, as after its daemon restarted: a text handed to it waits, answered queued, while the app loads it (`loads`). */
  const closes = (who: { agent: { id: string } }) => void closed.add(who.agent.id);

  /** The app has loaded a seat with no runtime and begins a turn on the texts that waited, as the fork's flush does for a closed agent (plugin-delivery/index.ts deliver and dispatchIdle): with no finish before it, its first batch one prompt joined by a blank line under the first text's id, the rest kept for that turn's end; `meanwhile` runs once the turn is under way, before the app tells its begin, the seat running to any text handed then. */
  const loads = async (who: { agent: { id: string } }, meanwhile?: () => unknown) => {
    const id = who.agent.id;
    closed.delete(id);
    const [first, ...rest] = batches(waiting.get(id) ?? []);
    if (!first) return;
    if (rest.length) waiting.set(id, rest.flat());
    else waiting.delete(id);
    opens(id, first[0].id, first.map((one) => one.text).join("\n\n"));
    beginning.add(id);
    try {
      await meanwhile?.();
    } finally {
      beginning.delete(id);
    }
    const turn = turnOf(`turn-${(made += 1)}`);
    await call("agent.turn.before", { agent: who.agent, turnId: providerTurn(turn), turn }, context);
  };

  /** A turn's prompts as the fork's result lists them (plugins/lifecycle/turns.ts summarize and addPrompt): the latest TURN_PROMPTS, a user message a plugin's where a delivery of that plugin started it under its id, else a person's, and another agent's message that agent's. */
  const promptsOf = (agentId: string, entries: readonly { item: any; timestamp: string }[]) =>
    entries.flatMap(({ item, timestamp }) => {
      if (item?.type === "user_message") {
        const pluginId = item.clientMessageId ? plugins.get(`${agentId}\n${item.clientMessageId}`) : undefined;
        const source = pluginId ? { kind: "plugin", pluginId } : { kind: "person" };
        return [{ text: item.text, messageId: item.clientMessageId ?? null, source, timestamp }];
      }
      if (item?.type !== "tool_call" || !item.agentMessage) return [];
      const { text, sender, event } = item.agentMessage;
      return [{ text, messageId: null, source: { kind: "agent", agentId: sender.id, event }, timestamp }];
    });

  /** A turn's result as the fork's turn.result gives it at the end of a live turn, whatever its outcome: its items go into the seat's history. */
  const resultOf = (who: { agent: { id: string } }, given: object[], turnId: string) => {
    const items = [...(openers.get(who.agent.id) ?? []), ...(steeredRows.get(who.agent.id) ?? []), ...given];
    openers.delete(who.agent.id);
    steeredRows.delete(who.agent.id);
    const kept = history(who.agent.id).append(items, turnId);
    const rows = items.length + (written.get(who.agent.id) ?? 0);
    written.delete(who.agent.id);
    const page = kept.read({ limit: Math.max(rows, 1) });
    const entries = (rows ? page.entries : []).map((entry) => ({ ...entry, item: normalized(entry.item) }));
    const said = [...entries].reverse().find((entry) => entry.item?.type === "assistant_message")?.item as
      { text?: string } | undefined;
    return {
      finalText: said?.text ?? null,
      prompts: promptsOf(who.agent.id, entries).slice(-TURN_PROMPTS),
      items: entries,
      omittedItems: 0,
      rows: entries.length
        ? { epoch: page.epoch, startSeq: entries[0].seqStart, endSeq: entries.at(-1)!.seqEnd }
        : null,
    };
  };

  /** The seat's running turn writes these into its history now, behind the texts that opened it, as the fork records each as it comes. */
  const writes = (who: { agent: { id: string } }, items: object[]) => {
    const id = who.agent.id;
    const rows = [...(openers.get(id) ?? []), ...items];
    openers.delete(id);
    history(id).append(rows, providerTurn(turns.get(id)!));
    written.set(id, (written.get(id) ?? 0) + rows.length);
  };

  /** A turn the app runs and ends as the fork does: a turn the test began goes on, else one begins now; its items go into the seat's history, and its end carries them in its result. */
  const endTurn = async (
    who: { agent: { id: string } },
    items: object[],
    turnId: string | null = null,
    outcome: object = { kind: "completed" },
  ) => {
    let turn = turns.get(who.agent.id);
    if (!turn || (turnId && !turn.id.startsWith(`${turnId}@`))) {
      turn = turnOf(turnId ?? `turn-${(made += 1)}`);
      await call("agent.turn.before", { agent: who.agent, turnId: providerTurn(turn), turn }, context);
    }
    const result = resultOf(who, items, providerTurn(turn));
    const how = outcome as { kind: string; error?: { message: string } };
    if (how.kind === "completed") history(who.agent.id).completed(providerTurn(turn));
    if (how.kind === "failed") {
      history(who.agent.id).failed(how.error!.message);
      errors.set(who.agent.id, how.error!.message);
    } else errors.delete(who.agent.id);
    const ended = await call(
      "agent.turn.after",
      {
        agent: who.agent,
        turnId: providerTurn(turn),
        outcome,
        turn: { ...turn, endedAt: new Date().toISOString() },
        result,
      },
      context,
    );
    const failed = how.kind === "failed";
    if (!failed && background.has(who.agent.id)) holding.add(who.agent.id);
    else await finish(who, failed ? { kind: "error", error: how.error } : { kind: "idle" });
    return ended;
  };

  /** The seat leaves running, as the fork reports it once and touches it, then the texts kept for it, the first of which Paseo opens a seat a plugin start left stale for. */
  const finish = async (who: { agent: { id: string } }, outcome: object) => {
    holding.delete(who.agent.id);
    if ((outcome as { kind: string }).kind !== "error") died.delete(who.agent.id);
    touched.set(who.agent.id, new Date().toISOString());
    await call("agent.finish.after", { agent: who.agent, outcome }, context);
    if (stale.has(who.agent.id)) await reopen(who.agent.id);
    flush(who);
  };

  /** A person's words begin a turn of the seat, which the app tells once the turn is under way: `meanwhile` runs before it tells the begin, the seat running to any text handed then, as to one the room did not see begin. */
  const typed = async (who: { agent: { id: string } }, text: string, meanwhile?: () => unknown) => {
    const id = who.agent.id;
    openers.set(id, [...(openers.get(id) ?? []), { type: "user_message", text, clientMessageId: randomUUID() }]);
    beginning.add(id);
    try {
      await meanwhile?.();
    } finally {
      beginning.delete(id);
    }
    const turn = turnOf(`turn-${(made += 1)}`);
    await call("agent.turn.before", { agent: who.agent, turnId: providerTurn(turn), turn }, context);
  };

  /** The seat starts work that runs in the background past its turns, as a Claude shell or Monitor does; `settled` ends it, so the turn it wakes is the last. */
  const inBackground = (who: { agent: { id: string } }, running = true) => {
    if (running) background.add(who.agent.id);
    else background.delete(who.agent.id);
  };

  /** The seat's Claude process dies with no turn of it running, as the fork reports it (claude/agent.ts handleRuntimeExit, plugins/lifecycle/turns.ts end, agent-manager.ts onStreamTurnFailed and checkAndSetAttention): a failed turn no live turn owns, with no turn before it, no id of the provider's, no result and the exit code as its code, the seat in error after it; one its background work held finishes in error, one at rest hears no finish. */
  const dies = async (who: { agent: { id: string } }, exitCode = 1) => {
    const message = `Claude stopped unexpectedly (exit code ${exitCode}). Any background shells, monitors or other work it had running were terminated with it.`;
    const held = holding.has(who.agent.id);
    background.delete(who.agent.id);
    holding.delete(who.agent.id);
    died.add(who.agent.id);
    errors.set(who.agent.id, message);
    const endedAt = new Date().toISOString();
    await call(
      "agent.turn.after",
      {
        agent: who.agent,
        turnId: null,
        outcome: { kind: "failed", error: { message, code: String(exitCode) } },
        turn: { id: `${randomUUID()}@${endedAt}`, startedAt: endedAt, endedAt },
        result: null,
      },
      context,
    );
    if (held) await finish(who, { kind: "error", error: { message } });
  };

  /** The daemon restarts under a seat its background work held: the work and the hold die with it, and no finish is reported, as the fork keeps neither across a restart. */
  const holdLost = (who: { agent: { id: string } }) => {
    background.delete(who.agent.id);
    holding.delete(who.agent.id);
  };

  /** The seat is stopped, as the fork reports a person's Stop and a seat's cancel alike: a running turn ends canceled with its result, as any turn the fork owns, and a held seat is let go at once, its finish stopped. */
  const stops = async (who: { agent: { id: string } }) => {
    const turn = turns.get(who.agent.id);
    if (turn) {
      errors.delete(who.agent.id);
      await call(
        "agent.turn.after",
        {
          agent: who.agent,
          turnId: providerTurn(turn),
          outcome: { kind: "canceled", reason: "stopped by the user" },
          turn: { ...turn, endedAt: new Date().toISOString() },
          result: resultOf(who, [], providerTurn(turn)),
        },
        context,
      );
    }
    if (turn || holding.has(who.agent.id)) await finish(who, { kind: "stopped" });
  };

  /** The app cuts the seat's running turn, as the fork does when its runtime closes under it, the daemon restarts, or a reload takes it: the turn ends canceled with its typed cause, with its result but for a restart's, which the fork holds none of, and a reload, a Stop to the fork, finishes the seat stopped; a seat in no turn hears nothing. */
  const cutTurn = async (who: { agent: { id: string } }, cause: string) => {
    const turn = turns.get(who.agent.id);
    if (!turn) return;
    await call(
      "agent.turn.after",
      {
        agent: who.agent,
        turnId: providerTurn(turn),
        outcome: { kind: "canceled", reason: cause, cause },
        turn: { ...turn, endedAt: new Date().toISOString() },
        result: cause === "daemon_restarted" ? null : resultOf(who, [], providerTurn(turn)),
      },
      context,
    );
    holding.delete(who.agent.id);
    openers.delete(who.agent.id);
    if (cause === "agent_reloaded") await finish(who, { kind: "stopped" });
    else flush(who);
  };

  /** The seat's running turn is canceled as the fork reports a provider's or a person's cancel, with no cause, as when a delivery for now takes its place, with the result of what it did: no finish comes, and the text that took its place opens the next turn. */
  const interrupted = async (who: { agent: { id: string } }, items: object[] = []) => {
    const turn = turns.get(who.agent.id);
    if (!turn) return;
    await call(
      "agent.turn.after",
      {
        agent: who.agent,
        turnId: providerTurn(turn),
        outcome: { kind: "canceled", reason: "interrupted" },
        turn: { ...turn, endedAt: new Date().toISOString() },
        result: resultOf(who, items, providerTurn(turn)),
      },
      context,
    );
  };

  /** The seat's running turn streams an event now: the daemon touches it. */
  const moves = (who: { agent: { id: string } }) => void touched.set(who.agent.id, new Date().toISOString());

  const turnEnds = (who: TestSeat, text: string) => endTurn(who, [{ type: "assistant_message", text }]);

  let changes = 0;
  /** A turn that ends with `text`; with `dir`, its seat's work there committed in the turn, once the room noted the HEAD the turn began on: what a Peer hands in. */
  const handsIn = async (who: TestSeat, text: string, dir?: string) => {
    if (!dir) return turnEnds(who, text);
    if (!turns.get(who.agent.id)) {
      const turn = turnOf(`turn-${(made += 1)}`);
      await call("agent.turn.before", { agent: who.agent, turnId: providerTurn(turn), turn }, context);
    }
    await turnHeadNoted(who.agent.id);
    writeFileSync(join(dir, `work-${(changes += 1)}.js`), `export const change = ${changes};\n`);
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", text);
    return endTurn(who, [{ type: "assistant_message", text }]);
  };

  /** Ends `who`'s turn failed with `message`, as Paseo hands such a turn over (upstream's Claude provider, `buildTurnFailedEvent` and `trackTurnError`): its `code` the number after "code" in the words where there is one, else the error's kind where its harness names one. */
  const fails = (who: TestSeat, message: string, kind?: string) => {
    const code = /\bcode\s+(\d+)\b/i.exec(message)?.[1] ?? kind;
    return endTurn(who, [], null, { kind: "failed", error: { message, ...(code ? { code } : {}) } });
  };

  const keyed = new StartsByKey<Promise<{ id: string }>>();
  /** The folder of each workspace the app opened or made, by id. */
  const folders = new Map<string, string>();
  /** The background workspaces the app made, by id: the project each is in. */
  const hiddenWorkspaces = new Map<string, string>();
  /** Each workspace the app made on a folder, in order: its id, name, whether a background one, and its project. */
  const workspacesMade: { id: string; title: string | null; background: boolean; projectId: string }[] = [];

  /** The app starts the seats the room asks for, as the fork's agent create starts an agent: kept by its key (`StartsByKey`), a seat of the room made and opened through the plugin's hooks before the start answers, under the id, provider, title and labels asked, its parent the one Paseo's parent label names, in the folder asked or its workspace's, with the test's `steps`. A start's prompt is kept on the start, not run: a test runs the seat's turns. The starts this call answers, in order, until a later call takes over. */
  const startsSeats = ({ before = () => {}, heard, answers }: StartSteps = {}): SeatStart[] => {
    const starts: SeatStart[] = [];
    const start = (request: StartRequest, workspaceId: string | null): Promise<{ id: string }> => {
      const { idempotencyKey: key, ...asked } = request;
      return keyed.start(key, { asked, workspaceId }, Object.hasOwn(agents, request.agentId), async () => {
        const cwd = workspaceId === null ? String(request.cwd) : folders.get(workspaceId);
        if (!cwd) throw new Error(`Workspace ${workspaceId} has no available directory`);
        const one: SeatStart = {
          key,
          request,
          workspaceId,
          cwd,
          config: null,
          seat: null,
          error: null,
          created: Promise.resolve(),
        };
        starts.push(one);
        try {
          await before(request);
          // the app's client hands the hook the provider and its model apart, as it parses them
          const [provider, model] = request.config.provider.split("/");
          const config = { ...request.config, provider, ...(model ? { model } : {}) };
          const made = await openedSeat(
            request.agentId,
            provider,
            request.labels?.["paseo.parent-agent-id"] ?? null,
            request.title,
            cwd,
            { ...request.labels },
            { config, workspaceId, hooked: (answered) => void (one.config = answered as Record<string, unknown>) },
          );
          one.created = heard ? heard(request).then(() => created(made)) : created(made);
          if (!heard) await one.created;
          one.seat = made;
          await answers?.(request);
          return { id: made.agent.id };
        } catch (error) {
          one.error = error as Error;
          throw error;
        }
      });
    };
    client.agents = { ...client.agents, create: (request: StartRequest) => start(request, null) };
    client.workspaces = {
      ...client.workspaces,
      // as the fork's open by folder: it finds and makes only a workspace the person's lists show
      open: async ({ cwd }: { cwd: string }) => {
        const id =
          [...folders].find(([id, folder]) => folder === cwd && !hiddenWorkspaces.has(id))?.[0] ??
          `ws-${folders.size + 1}`;
        folders.set(id, cwd);
        return { id, setTitle: async () => ({ title: null }) };
      },
      // as the fork's create on a folder: always a fresh workspace, in the project named, which the app must hold; a background one only as asked
      create: async ({ title, background: hidden, source }: WorkspaceCreate) => {
        if (source.kind !== "directory") throw new Error("stand-in: only a workspace made on a folder is modeled here");
        const held = (await client.projects.list()).projects as { projectId?: string }[];
        if (!source.projectId || !held.some((one) => one.projectId === source.projectId))
          throw new Error(
            `stand-in: a workspace on ${source.path} in no project the app holds would make one of its own`,
          );
        const id = `ws-${folders.size + 1}`;
        folders.set(id, source.path);
        if (hidden) hiddenWorkspaces.set(id, source.projectId);
        workspacesMade.push({ id, title: title ?? null, background: hidden === true, projectId: source.projectId });
        return { id };
      },
      // as the fork's list: open workspaces, a background one only when asked, narrowed to a project where one is named
      list: async ({ filter }: { filter?: { projectId?: string; includeBackground?: boolean } } = {}) => ({
        entries: [...hiddenWorkspaces]
          .filter(([, projectId]) => filter?.includeBackground && (!filter.projectId || filter.projectId === projectId))
          .map(([id, projectId]) => ({ id, projectId, workspaceDirectory: folders.get(id), background: true })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
      ref: (id: string) => ({ id, agents: { create: (request: StartRequest) => start(request, id) } }),
    };
    // as the app holds a project on each folder a seat of it works in with no workspace named, as it makes one for such a seat, and on each folder a workspace the person's lists show was opened on
    client.projects.list = async () => {
      const roots = new Set<string>();
      for (const handle of Object.values(agents)) {
        const now = (handle as { current?: () => { cwd?: string; workspaceId?: string | null } | null }).current?.();
        if (now?.cwd && !now.workspaceId) roots.add(now.cwd);
      }
      for (const [id, folder] of folders) if (!workspacesMade.some((one) => one.id === id)) roots.add(folder);
      return {
        projects: [...roots].map((root) => ({
          projectId: projectIdOf(root),
          projectDisplayName: basename(root),
          projectRootPath: root,
        })),
      };
    };
    return starts;
  };

  /** Lets the app start the successor of `who` (`startsSeats`), and read and archive `who`, as a rotation needs; the successor, once started. */
  const rotatable = (who: TestSeat, cwd: string) => {
    const starts = startsSeats();
    const successor = () => starts.find((one) => one.seat)?.seat ?? undefined;
    Object.assign(agents[who.agent.id], {
      current: () => ({
        status: "idle",
        provider: who.agent.provider,
        model: "claude-sonnet-5-5",
        cwd,
        ...looks.get(who.agent.id),
      }),
      archive: async () => {},
    });
    return successor;
  };

  /** What the app shows of a seat. */
  const shownAs = (id: string) => looks.get(id) ?? { title: "", labels: {} };

  /** Paseo opens the seat's session again, as it does one a plugin start left stale at its next prompt: its opening goes to the hook again, and its tools are the ones that answers. */
  const reopen = async (id: string) => {
    const { request, attach } = openings.get(id)!;
    stale.delete(id);
    const result = (await call("agent.open.before", { request: { ...request, reason: "refresh" } }, context)) as {
      tools: AgentTool[];
    };
    attach(result.tools);
  };

  /** The plugin started again: a seat at rest is opened again on the new instance, as at its next prompt; a seat at work has none of the room's tools until it leaves running, as Paseo drops a stopped instance's tools and opens a session again only between turns. */
  const restarted = async () => {
    for (const [id, { attach }] of openings)
      if (busy(id)) {
        attach([]);
        stale.add(id);
      } else await reopen(id);
  };

  return {
    agents,
    sends,
    refusesSend,
    losesSend,
    sendWaits,
    deliverWaits,
    shows,
    reconnect,
    streaming,
    followed,
    context,
    history,
    seat,
    endTurn,
    writes,
    cutTurn,
    interrupted,
    turnEnds,
    moves,
    handsIn,
    fails,
    startsSeats,
    workspacesMade,
    rotatable,
    shownAs,
    restarted,
    inBackground,
    closes,
    loads,
    typed,
    holdLost,
    dies,
    stops,
  };
}

/** A folder registered as a project of its own, so its seats share one work store. */
export function projectFolder(name: string): string {
  const folder = join(PROJECT, "..", name);
  registerProject(folder, name);
  return folder;
}

/** A git repository beside the project with a nine-line source file and a test, committed: where the seats start. */
export function parserRepo(name: string): string {
  return repoWith(join(PROJECT, "..", name), {
    "src/parse.js": Array.from({ length: 9 }, (_, i) => `const n${i} = ${i};`).join("\n") + "\n",
    "test/a.test.ts": 'test("a", () => expect(1).toBe(1));\n',
  });
}
