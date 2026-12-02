import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { MailEngine, type EngineOptions, type SeatRecord } from "../../server/coordination/engine";
import type { LiveSeat } from "../../server/host";
import type { RoomContext } from "../../server/room/context";
import { Finishes } from "../../server/room/finishes";
import { RunningTurns } from "../../server/room/running";
import mailConfig from "../../shared/mail.json";
import { hostOf, MAIL_CHARS, MAIL_POLICY, PLUGIN_DIR, PROJECT, ROOM_HOME } from "./room";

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

/** The app's event that a seat's turn began, as the room tells the engine: the seat runs. */
export function turnBegins(engine: MailEngine, agentId: string): void {
  runningOf.get(engine)!.add(agentId);
}

/** The app's event that a seat's turn ended, as the room passes it to the engine. */
export function turnEnds(engine: MailEngine, agentId: string): void {
  runningOf.get(engine)!.delete(agentId);
}

/** The app's list of open seats: these, each at rest. */
export const openList = (ids: Iterable<string>) => async () =>
  new Map([...ids].map((id) => [id, { id, status: "idle", waiting: false } as LiveSeat]));

/** A room as the mail tools read it: `engine`, the app's list of open seats, and no task, round, seat's rejections, decision or run card of its own; `over` sets any part. */
export function mailRoom(engine: MailEngine, over: Record<string, unknown> = {}): RoomContext {
  return {
    engine,
    host: { live: openList([]) },
    mailedUp: new Map(),
    rounds: { rejected: () => 0, open: () => false, answered: () => 0, saved: () => () => {} },
    seatRounds: { rejected: () => 0, count: () => 0, lastAt: () => null, saved: () => () => {} },
    works: { existing: () => null },
    taskKeys: { of: (seat: string) => seat },
    running: new RunningTurns(),
    finishes: new Finishes(
      join(ROOM_HOME, "mail-room-finishes.json"),
      join(ROOM_HOME, "mail-room-at-work.json"),
      join(ROOM_HOME, "mail-room-left.json"),
    ),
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

/** Has `send`, a seat's mail tool, take a mail of `args` that names files so that the call takes it at the most a header may be: each refusal says by how far the names pass it, and they are shortened by that much; the files go when `t` ends. */
export async function atBound(
  t: TestContext,
  send: (args: Record<string, unknown>) => Promise<string>,
  args: Record<string, unknown>,
) {
  const dir = mkdtempSync(join(PROJECT, "at-bound-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const amps = Array.from({ length: mailConfig.namedMost }, () => 250);
  const plain = Array.from({ length: mailConfig.namedMost }, () => 4);
  for (let tries = 0; tries < 10; tries += 1) {
    const files = amps.map((count, n) => join(dir, `f${"&".repeat(count)}${"g".repeat(plain[n])}`));
    for (const file of files) writeFileSync(file, "");
    const answer = await send({ ...args, files }).catch((error: Error) => error);
    if (typeof answer === "string") return JSON.parse(answer);
    let over = Number(/is (\d+) characters too long/.exec(answer.message)?.[1]);
    if (!over) throw answer;
    // a "&" is written as five characters in a header, any other as one
    for (let n = amps.length - 1; n >= 0 && over >= 5; n -= 1) {
      const cut = Math.min(amps[n], Math.floor(over / 5));
      amps[n] -= cut;
      over -= 5 * cut;
    }
    for (let n = plain.length - 1; n >= 0 && over > 0; n -= 1) {
      const cut = Math.min(plain[n], over);
      plain[n] -= cut;
      over -= cut;
    }
  }
  throw new Error("the call never took the mail");
}
