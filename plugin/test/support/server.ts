import { isDeepStrictEqual } from "node:util";
import { CreateAgentRequestMessageSchema } from "@getpaseo/protocol/messages";
import { z } from "zod";
import "./no-probe";

export type Hook = (input: never, context: never) => unknown;

interface UsageSource {
  discover(scope: object): Promise<{ key: string }[]>;
  fetch(input: unknown): Promise<{ status: string; balances?: { limit?: number | null }[] }>;
}

/** The seams the Paseo fork advertises, as its packages/server/src/server/plugins/seams.ts lists them. */
export const FORK_SEAMS: readonly string[] = [
  "S1",
  "S2",
  "S3",
  "S4",
  "S5",
  "S6",
  "S7",
  "S8",
  "S9",
  "S10",
  "S11",
  "S12",
];

/** A request hook's request as the fork checks it, by hook, the fork's own schemas over its protocol's (plugins/lifecycle/index.ts); an opening's tools as the plugin's process holds them, definitions whose input is zod. */
const BEFORE = {
  "agent.create.before": CreateAgentRequestMessageSchema.pick({ config: true, env: true })
    .extend({
      agentId: z.string(),
      parentAgentId: z.string().nullable(),
      labels: z.record(z.string(), z.string()),
      notifyOnFinish: z.boolean(),
      finishReportedBy: z.string().min(1).max(64).optional(),
      promptSource: z.enum(["full", "id"]).optional(),
    })
    .strict(),
  "agent.open.before": z
    .object({
      agentId: z.string(),
      workspaceId: z.string().nullable(),
      provider: z.string(),
      cwd: z.string(),
      reason: z.enum(["create", "resume", "refresh", "import"]),
      purpose: z.enum(["interactive", "history"]),
      title: z.string().nullable(),
      labels: z.record(z.string(), z.string()),
      tools: z.array(z.custom<AgentTool>((tool) => typeof (tool as AgentTool)?.execute === "function")),
      env: z.record(z.string(), z.string()),
      mcpServers: z.record(z.string(), z.unknown()),
      persistEnv: z.array(z.string()).optional(),
    })
    .strict(),
};

/** An agent tool as a plugin defines it (the plugin kit's AgentToolDefinition). */
export interface AgentTool {
  name: string;
  description: string;
  alwaysLoad?: boolean;
  input: z.ZodType;
  execute(input: unknown, context: object): Promise<{ text?: string; isError?: boolean }>;
}

/** A tool's metadata as the plugin's process sends it to the daemon (plugins/agent-tools.ts serializeAgentTool): its input as the MCP SDK writes zod 4 out, which fails for a schema it cannot write. */
export function serialized(tool: AgentTool) {
  return {
    name: tool.name,
    description: tool.description,
    alwaysLoad: tool.alwaysLoad,
    inputSchema: z.toJSONSchema(tool.input, { target: "draft-7", io: "input" }) as Record<string, any>,
  };
}

type Before = keyof typeof BEFORE;
type Request = Record<string, unknown> & { env?: Record<string, string>; persistEnv?: string[] };

/** A hook's result as the fork takes it (validateBeforeResult): what Paseo added for hooks to read kept where the result leaves it out, the whole checked, the keys kept named in env, and only what the hook may change changed. */
function checked(name: Before, input: Request, output: unknown): Request {
  const kept =
    typeof output !== "object" || output === null
      ? output
      : name === "agent.create.before"
        ? {
            agentId: input.agentId,
            parentAgentId: input.parentAgentId,
            labels: input.labels,
            notifyOnFinish: input.notifyOnFinish,
            ...output,
          }
        : { persistEnv: input.persistEnv, ...output };
  const next = BEFORE[name].parse(kept) as Request;
  const missing = (next.persistEnv ?? []).filter((key) => !Object.hasOwn(next.env ?? {}, key));
  if (missing.length > 0) throw new Error(`persistEnv names keys missing from env: ${missing.join(", ")}`);
  const same = (keys: string[]) => keys.every((key) => isDeepStrictEqual(input[key], next[key]));
  if (
    name === "agent.open.before" &&
    !same(["agentId", "workspaceId", "provider", "cwd", "reason", "purpose", "title", "labels"])
  )
    throw new Error("agent.open.before hooks can only change env, tools, and mcpServers");
  if (name === "agent.open.before") for (const tool of next.tools as AgentTool[]) serialized(tool);
  if (name === "agent.create.before") {
    const cwd = (request: Request) => (request.config as { cwd: string }).cwd;
    if (cwd(input) !== cwd(next)) throw new Error("agent.create hooks cannot change the workspace directory");
    if (!same(["agentId", "parentAgentId", "labels"]))
      throw new Error("agent.create hooks cannot change the agent id, parent or labels");
  }
  return next;
}

let creates = 0;

/** An agent.create.before hook's input as the fork hands it: the id the agent will have, the agent creating it (null for a person or a plugin), the labels Paseo sets, and whether the creator hears of its finish. */
export function agentCreate(
  config: object,
  parentAgentId: string | null = null,
  agentId = `created-${(creates += 1)}`,
  labels: Record<string, string> = {},
) {
  return {
    request: {
      agentId,
      parentAgentId,
      labels: { ...labels, ...(parentAgentId ? { "paseo.parent-agent-id": parentAgentId } : {}) },
      notifyOnFinish: parentAgentId !== null,
      config,
      env: {},
    },
  };
}

/** A subscription's contract as the plugin defines it: its input and event schemas. */
type Subscription = {
  name: string;
  input: { parse(value: unknown): unknown };
  event: { parse(value: unknown): unknown };
};

/** A subscription's handler, as the plugin gives it to `handle`. */
type Served = (
  input: unknown,
  context: { paseo: unknown; push(event: unknown): Promise<void>; signal: AbortSignal },
) => unknown;

/** Paseo's side of a plugin as far as the room uses it: the seams the daemon advertises, the client it hands the plugin at its start (`client`, which a test fills in; usage off on the host until a test fills that in), the notifications the plugin sent (`notified`), the hooks the plugin added, and a way to fire one; a request hook is handed a copy of the request, an opening's with no tools of other plugins, and its result is checked as the fork checks it. */
export function fakeServer(seams: readonly string[] = FORK_SEAMS) {
  const client: Record<string, any> = {
    agents: { ref: () => undefined, list: async () => ({ entries: [] }) },
    projects: { list: async () => ({ projects: [] }), remove: async () => ({ removedWorkspaceIds: [] }) },
    workspaces: {
      list: async () => ({ entries: [] }),
      open: async () => ({ id: "ws-room", setTitle: async () => ({ title: null }) }),
    },
    providers: {
      listUsageReports: async () => {
        throw new Error("Usage is off on this host.");
      },
    },
  };
  const registered = new Map<string, Hook[]>();
  const subscriptions = new Map<string, { contract: Subscription; handler: Served }>();
  const served = new Set<AbortController>();
  const turns = new Map<string, { id: string; startedAt: string }>();
  const notified: unknown[] = [];
  const startupTasks: (() => void | Promise<void>)[] = [];
  let usage: UsageSource | undefined;
  const add = (key: string, hook: Hook) => {
    registered.set(key, [...(registered.get(key) ?? []), hook]);
    return () =>
      void registered.set(
        key,
        (registered.get(key) ?? []).filter((kept) => kept !== hook),
      );
  };
  const server = {
    seams,
    paseo: client,
    beforeReady: (task: () => void | Promise<void>) => void startupTasks.push(task),
    registerSettings: () => ({
      read: async () => ({ status: "ready", revision: "missing", values: {} }),
      subscribe: () => () => {},
    }),
    addHook: (name: string, hook: Hook) => add(name, hook),
    registerUsageSource: (source: UsageSource) => void (usage = source),
    notifications: {
      send: async (input: unknown) => {
        notified.push(structuredClone(input));
        return { status: "sent", notificationId: `n-${notified.length}` };
      },
    },
    handle: (contract: { name: string; event?: unknown }, handler: Hook | Served) =>
      void ("event" in contract
        ? subscriptions.set(contract.name, { contract: contract as Subscription, handler: handler as Served })
        : registered.set(`rpc ${contract.name}`, [handler as Hook])),
  };
  return {
    server: server as never,
    client,
    /** The turn each seat runs, as the events fired so far say. */
    turns,
    notified,
    usage: () => usage,
    /** Runs every startup task the plugin registered via server.beforeReady, in order. */
    async flushBeforeReady(): Promise<void> {
      for (const task of startupTasks.splice(0)) await task();
    },
    /** A screen subscribes as the daemon serves it (its plugins/subscription-handlers.ts): one handler call per subscriber with its input parsed, each event checked against the contract and sent only once the subscription is acknowledged and while it is held; a handler that throws refuses it, one whose promise settles closes it. */
    subscribe(name: string, input: unknown): { events: unknown[]; release(): void } {
      const entry = subscriptions.get(name);
      if (!entry) throw new Error(`Unknown subscription: ${name}`);
      const parsed = entry.contract.input.parse(input);
      const controller = new AbortController();
      const { signal } = controller;
      served.add(controller);
      signal.addEventListener("abort", () => void served.delete(controller), { once: true });
      const events: unknown[] = [];
      let acknowledge = () => {};
      const acknowledged = new Promise<void>((resolve) => (acknowledge = resolve));
      const push = async (event: unknown) => {
        if (signal.aborted) return;
        entry.contract.event.parse(event);
        await acknowledged;
        if (!signal.aborted) events.push(event);
      };
      let result: unknown;
      try {
        result = entry.handler(parsed, { paseo: client, push, signal });
      } catch (error) {
        controller.abort();
        throw error;
      }
      acknowledge();
      if (result instanceof Promise)
        result.then(
          () => controller.abort(),
          () => controller.abort(),
        );
      return { events, release: () => controller.abort() };
    },
    /** How many subscriptions the daemon still serves. */
    served: () => served.size,
    /** The plugin stops: the daemon releases every subscription before it runs the plugin's cleanup. */
    releaseAll(): void {
      for (const controller of [...served]) controller.abort();
    },
    /** Every hook the plugin still has registered, by name. */
    names: () =>
      [...registered]
        .filter(([, hooks]) => hooks.length > 0)
        .map(([name]) => name)
        .sort(),
    async call(name: string, input: unknown, context: unknown = {}): Promise<unknown> {
      const hooks = registered.get(name) ?? [];
      const event = input as { agent?: { id: string }; turn?: { id: string; startedAt: string } };
      if (name === "agent.turn.before" && event.agent && event.turn) turns.set(event.agent.id, event.turn);
      if (name === "agent.turn.after" && event.agent) turns.delete(event.agent.id);
      if (!Object.hasOwn(BEFORE, name)) {
        let result: unknown;
        for (const hook of hooks) result = await hook(input as never, context as never);
        return result;
      }
      const opening = name === "agent.open.before";
      const given = (input as { request: Record<string, unknown> }).request;
      let request = BEFORE[name as Before].parse(
        opening ? { title: null, labels: {}, env: {}, ...given, tools: [], mcpServers: {} } : given,
      ) as Request;
      for (const one of hooks) {
        const copy = opening
          ? { ...structuredClone({ ...request, tools: [] }), tools: request.tools }
          : structuredClone(request);
        const result = await one({ request: copy } as never, context as never);
        if (result !== undefined) request = checked(name as Before, request, result);
      }
      return request;
    },
  };
}
