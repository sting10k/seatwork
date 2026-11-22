import { realpathSync } from "node:fs";
import { join } from "node:path";
import { MailEngine, type EngineOptions, type SeatRecord } from "../../server/coordination/engine";
import type { LiveSeat } from "../../server/host";
import type { RoomContext } from "../../server/room/context";
import { RunningTurns } from "../../server/room/running";
import { hostOf, MAIL_CHARS, MAIL_POLICY, PLUGIN_DIR } from "./room";

/** The mail tests' stand-ins: the app's handles of seats, the seats the engine keeps, an engine over them, and a room as the mail tools read it. */

/** A handle's `deliver` as the fork's: `take` has the text, and the app says a turn carries it; a throw of `take` is the app's failure. */
export const delivered =
  (take: (text: string) => unknown = () => {}) =>
  async (text: string, options: { messageId?: string } = {}) => {
    await take(text);
    return { messageId: options.messageId ?? "m", status: "dispatched" as const };
  };

/** What the daemon takes in one plugin delivery, read from the fork tree the plugin's @getpaseo packages link to, as its daemon is built. */
export const DAEMON_CHARS: number = require(
  join(
    realpathSync(join(PLUGIN_DIR, "node_modules", "@getpaseo", "protocol")),
    "..",
    "server",
    "dist",
    "server",
    "server",
    "agent",
    "plugin-delivery",
    "index.js",
  ),
).PLUGIN_DELIVERY_LIMITS.textChars;

/** The fork's refusal of a text, by its code. */
export const refusal = (code: string) => Object.assign(new Error(`Plugin delivery refused: ${code}`), { code });

export const IDLE = {
  refresh: async () => {},
  current: () => ({ status: "idle" }),
  deliver: delivered(),
  update: async () => {},
};
export const GONE = {
  refresh: async () => null,
  current: () => null,
  deliver: async () => Promise.reject(refusal("agent_not_found")),
};

let cases = 0;

/** Seat ids `<role>-<tag>-<n>` no other case of this process uses: the engines of one file share the room home's store. */
export function namesOf<T extends string>(tag: string, ...roles: T[]): Record<T, string> {
  cases += 1;
  return Object.fromEntries(roles.map((role) => [role, `${role}-${tag}-${cases}`])) as Record<T, string>;
}

/** A seat as the engine keeps it, its provider and title made from its role. */
export function seatRecord(
  agentId: string,
  role: string,
  parentAgentId: string | null = null,
  more: Partial<SeatRecord> = {},
): SeatRecord {
  return {
    agentId,
    parentAgentId,
    role,
    provider: `claude-${role}`,
    title: `[${role}] ${agentId}`,
    project: null,
    ...more,
  };
}

const runningOf = new WeakMap<MailEngine, Set<string>>();

/** An engine over these handles of the app, any other id a seat the daemon no longer has; a seat runs from the event that its turn began to the one that it ended, as the room tells the engine. */
export function engineOver(
  handles: Record<string, object>,
  options: Partial<EngineOptions> = {},
  policy: ConstructorParameters<typeof MailEngine>[1] = MAIL_POLICY,
): MailEngine {
  const paseo = { agents: { ref: (id: string) => handles[id] ?? GONE } };
  const engine = new MailEngine(hostOf(paseo), policy, () => {}, { mailChars: MAIL_CHARS, ...options });
  const running = new Set<string>();
  runningOf.set(engine, running);
  engine.runs = (id) => running.has(id);
  return engine;
}

/** The app's event that a seat's turn began, as the room passes it to the engine. */
export function turnBegins(engine: MailEngine, agentId: string): void {
  runningOf.get(engine)!.add(agentId);
  engine.turnStarted(agentId);
}

/** The app's event that a seat's turn ended, as the room passes it to the engine. */
export function turnEnds(engine: MailEngine, agentId: string): void {
  runningOf.get(engine)!.delete(agentId);
}

/** The app's list of open seats: these, each at rest. */
export const openList = (ids: Iterable<string>) => async () =>
  new Map([...ids].map((id) => [id, { id, status: "idle", waiting: false } as LiveSeat]));

/** A room as the mail tools read it: `engine`, the app's list of open seats, and no task, round, decision or run card of its own; `over` sets any part. */
export function mailRoom(engine: MailEngine, over: Record<string, unknown> = {}): RoomContext {
  return {
    engine,
    host: { live: openList([]) },
    mailedUp: new Map(),
    lastSignal: new Map(),
    rounds: { rejected: () => 0, open: () => false, answered: () => 0 },
    works: { existing: () => null },
    taskKeys: { of: (seat: string) => seat },
    running: new RunningTurns(),
    acceptance: {
      judged: () => {},
      accepted: async () => {},
      unreadUp: () => ({ lines: [], from: [] }),
      rode: () => {},
    },
    operations: { cards: { replayed: () => {}, waived: () => {}, verdict: () => {} } },
    ...over,
  } as unknown as RoomContext;
}
