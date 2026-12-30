import type {
  PluginHookEvents,
  PluginHookRequests,
  PluginServerContext,
  PluginTurnCutCause,
} from "@getpaseo/plugin/server";
import limits from "../../shared/host.json";
import fork from "../../shared/seams.json";
import type { TurnCut, TurnEvent, TurnOutcome, TurnPlace } from "../host";
import { parseSeat } from "../orchestration/seats";
import { SPEC_LABEL } from "../../shared/workflow";
import type { Room, SeatEvent } from "../room/room";
import type { Changed } from "../screens";
import type { PaseoHost } from "./host";
import { eventsOf, otherPlugins, roomPrompts } from "./timeline";

/** Paseo's hooks and events, told to the room in its own words; the room never sees Paseo's shapes. */

type CreateRequest = PluginHookRequests["agent.create.before"];
type TurnResult = PluginHookEvents["agent.turn.after"]["result"];

const EARLIER_ENTRIES = 400;

const CUTS = fork.cuts satisfies Record<PluginTurnCutCause, string> as Record<PluginTurnCutCause, TurnCut>;

/** The agent Paseo's events carry. */
interface Agent {
  id: string;
  provider: string;
  title?: string | null;
  cwd: string;
  parentAgentId?: string | null;
}

/** A Paseo agent as the room's seat. */
const seatOf = (agent: Agent): SeatEvent => ({
  id: agent.id,
  provider: agent.provider,
  title: agent.title ?? null,
  cwd: agent.cwd,
  parentId: agent.parentAgentId ?? null,
});

/** A seat's create request with the room's start laid in, keeping of its creator's MCP servers only those the room saves with it. */
export async function seatRequest(room: Room, request: CreateRequest): Promise<CreateRequest> {
  const config = request.config;
  const spec = request.labels[SPEC_LABEL];
  const start = await room.launch({
    agentId: request.agentId,
    parentId: request.parentAgentId,
    provider: config.provider,
    ...(config.model ? { model: config.model } : {}),
    cwd: config.cwd,
    title: config.title ?? null,
    ...(spec ? { spec } : {}),
    ...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
    mcpServers: Object.keys(config.mcpServers ?? {}),
  });
  let providerOptions = config.providerOptions;
  if (start.claude) {
    const current = (providerOptions ?? {}) as { extraArgs?: Record<string, string | null> };
    providerOptions = { ...current, extraArgs: { ...(current.extraArgs ?? {}), ...start.claude.args } };
  }
  if (start.opencode) {
    const current = (providerOptions ?? {}) as { permission?: unknown };
    const asked = typeof current.permission === "object" && current.permission !== null ? current.permission : {};
    providerOptions = { ...current, permission: { ...asked, ...start.opencode.permission } };
  }
  if (start.acp) providerOptions = { ...(providerOptions ?? {}), ...start.acp };
  return {
    ...request,
    config: {
      ...config,
      modeId: start.mode,
      ...(start.model ? { model: start.model } : {}),
      ...(start.thinking !== undefined ? { thinkingOptionId: start.thinking ?? undefined } : {}),
      systemPrompt: start.systemPrompt,
      // its role's servers are given at each opening, never saved, so a change of the role's reaches it at its next
      mcpServers: Object.fromEntries(
        Object.entries(config.mcpServers ?? {}).filter(([name]) => start.saves.includes(name)),
      ),
      ...(providerOptions ? { providerOptions } : {}),
    },
  };
}

/** How a turn ended, in the room's words: a cut is read by its typed cause, never by the reason's text. */
function outcomeOf(outcome: PluginHookEvents["agent.turn.after"]["outcome"]): TurnOutcome {
  if (outcome.kind === "failed")
    return {
      kind: "failed",
      error: outcome.error.message,
      ...(outcome.error.code ? { code: outcome.error.code } : {}),
    };
  if (outcome.kind === "completed") return { kind: "completed" };
  const cut = outcome.cause ? CUTS[outcome.cause] : undefined;
  return cut ? { kind: "canceled", cut } : { kind: "canceled" };
}

/** Where in the seat's history an ended turn is, as its result names its rows; null for a turn with none. */
const placeOf = ({ turnId, result }: PluginHookEvents["agent.turn.after"]): TurnPlace | null =>
  turnId && result?.rows ? { epoch: result.rows.epoch, seq: result.rows.endSeq, turn: turnId } : null;

/** A turn's steps as its result holds them, the entries before those, EARLIER_ENTRIES at most, paged from the seat's timeline where the result left some out; null when they could not be read. */
async function stepsOf(host: PaseoHost, agentId: string, result: TurnResult): Promise<TurnEvent[] | null> {
  if (!result) return [];
  const plugins = otherPlugins(result.prompts);
  const first = result.items[0]?.seqStart;
  if (result.omittedItems === 0 || !result.rows || first === undefined) return eventsOf(result.items, false, plugins);
  const earlier = await host.turnRows(agentId, result.rows, first, EARLIER_ENTRIES);
  return earlier && eventsOf([...earlier, ...result.items], false, plugins);
}

/** A seat's turn ended, told to the room with its last words, never the prompt that opened it, and the room's texts among its prompts: a turn the app cut is mended, with those its result names, one it holds nothing of never began, and the steps are read where the result left some out. */
async function turnEnded(room: Room, host: PaseoHost, event: PluginHookEvents["agent.turn.after"]): Promise<void> {
  const outcome = outcomeOf(event.outcome);
  const prompts = event.result?.prompts ?? [];
  const given = () => eventsOf(event.result?.items ?? [], false, otherPlugins(prompts));
  if (outcome.kind === "canceled" && outcome.cut)
    return room.turnCut(
      event.agent.id,
      outcome.cut,
      event.result && roomPrompts(given(), prompts),
      event.turn?.startedAt || null,
      event.turnId,
      placeOf(event),
    );
  const events = await stepsOf(host, event.agent.id, event.result);
  if (!events) console.error(`seatwork: the earlier steps of ${event.agent.id}'s ended turn could not be read`);
  const steps = events ?? given();
  await room.turnEnded(
    {
      seat: seatOf(event.agent),
      turnId: event.turn.id,
      outcome,
      text: event.result?.finalText ?? "",
      events: steps,
    },
    event.turn.startedAt,
    event.result !== null,
    roomPrompts(steps, prompts),
    placeOf(event),
  );
}

/** Runs each agent's events one after another, in the order Paseo sent them, so a finish is read after the turn it ends; an agent's queue is let go once it drains. */
function serial(): (agentId: string, run: () => unknown) => Promise<void> {
  const tails = new Map<string, Promise<void>>();
  return (agentId, run) => {
    const tail = (tails.get(agentId) ?? Promise.resolve()).then(async () => {
      await run();
    });
    const kept = tail.catch(() => undefined);
    tails.set(agentId, kept);
    void kept.then(() => {
      if (tails.get(agentId) === kept) tails.delete(agentId);
    });
    return tail;
  };
}

/** Wires Paseo's events to a running room; returns what takes them back. A turn the app cut is mended, not reported, since its seat did not end it; what a seat's work sends up goes at its finish, once its turns and the work they left running are over, not at each turn's end; `changed` hears each change of a seat an open screen shows. */
export function connect(
  server: Pick<PluginServerContext, "addHook">,
  room: Room,
  host: PaseoHost,
  changed: Changed,
): () => void {
  const inOrder = serial();
  // a seat opened or archived changes the room's seats as well as their states
  const seatsChanged = (agent: { provider: string }) => {
    if (!parseSeat(agent.provider)) return;
    changed("status");
    changed("waiting");
  };
  const off = [
    server.addHook("agent.create.after", async (event) => {
      await room.created(seatOf(event.agent));
      seatsChanged(event.agent);
    }),
    // the app runs the user's own agents too: only the room's seats are the room's business
    server.addHook("agent.turn.before", async (event) => {
      if (!parseSeat(event.agent.provider)) return;
      await inOrder(event.agent.id, () => room.turnStarted(seatOf(event.agent), event.turn, event.turnId));
      changed("status");
    }),
    server.addHook("agent.turn.after", async (event) => {
      if (!parseSeat(event.agent.provider)) return;
      await inOrder(event.agent.id, () => turnEnded(room, host, event));
      changed("status");
    }),
    server.addHook("agent.finish.after", async (event) => {
      if (!parseSeat(event.agent.provider)) return;
      const { outcome } = event;
      const finish = outcome.kind === "error" ? { kind: "error" as const, error: outcome.error.message } : outcome;
      await inOrder(event.agent.id, () => room.finished(seatOf(event.agent), finish));
      changed("status");
    }),
    server.addHook("agent.archive.after", async (event) => {
      if (!parseSeat(event.agent.provider)) return;
      await room.archived(seatOf(event.agent), event.archivedAt);
      seatsChanged(event.agent);
    }),
    // Paseo shows the person the request only once this answers, and takes a decision it returns as the person's: it starts the room's work and answers nothing
    server.addHook("agent.permission.before", async (event) => {
      if (!parseSeat(event.agent.provider)) return;
      room
        .permissionAsked(seatOf(event.agent), event.request)
        .catch((error) => console.error(`seatwork: ${event.agent.id}'s permission request was not passed up:`, error));
      changed("status");
    }),
    // a permission answered in Paseo, by anyone, settles the PERMISSION mail that asked for it
    server.addHook("agent.permission.after", async (event) => {
      room.permissionAnswered(event.agent.id, event.requestId);
    }),
  ];
  return () => {
    for (const remove of off) remove();
  };
}
