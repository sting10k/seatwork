import type { RunningTurns } from "./running";
import type { Finishes } from "./finishes";
import type { Awake } from "../awake";
import type { MailEngine } from "../coordination/engine";
import type { Host, SeatUsage } from "../host";
import type { Draws } from "../orchestration/names";
import type { Knowledge } from "../knowledge/index";

import type { Operations } from "../operations/index";
import type { QuotaReader, Recovery } from "../orchestration/recovery";
import type { ReviewGate } from "../orchestration/review-gate";
import type { Rotations } from "../orchestration/rotation";
import type { Rounds, SeatRounds } from "../orchestration/rounds";
import type { TaskKeys } from "../orchestration/task-keys";
import type { RuntimePolicy } from "../policy";
import type { Acceptance } from "../acceptance/index";
import type { Timeline } from "../timeline/index";
import type { OwedList } from "./status";
import type { WorkStores } from "../work/stores";
import { ROOM_SENDER, seatsNamed, type SeatRecord } from "../coordination/address";
import type { PromptReloads } from "./reloads";
import type { CutOpens } from "./open-cut";
import { clip } from "../excerpt";

/** What the parts of a running room share: the districts, the clock its liveness waits are counted on, the reloads of changed prompts, the app, the draws of seat names, each seat's turns since its last finish, per seat its mail up since then, last signal, last usage and brief, and whether a seat the room let start under a seat has yet to reach it. */
export interface RoomContext {
  host: Host;
  policy: RuntimePolicy;
  version: string;
  log(message: string): void;
  engine: MailEngine;
  works: WorkStores;
  rounds: Rounds;
  seatRounds: SeatRounds;
  taskKeys: TaskKeys;
  gate: ReviewGate;
  recovery: Recovery;
  quota: QuotaReader;
  running: RunningTurns;
  awake: Awake;
  finishes: Finishes;
  rotations: Rotations;
  draws: Draws;
  owed: OwedList;
  acceptance: Acceptance;
  knowledge: Knowledge;
  operations: Operations;
  timeline: Timeline;
  operators: Set<string>;
  mailedUp: Map<string, Set<string>>;
  lastUsage: Map<string, SeatUsage>;
  briefs: Map<string, string>;
  reloads: PromptReloads;
  cutOpens: CutOpens;
  addSeats(providers: string[]): Promise<void>;
  hasPendingSpawnUnder(ancestor: string): boolean;
}

export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The task a seat works on: its rotation chain's key. */
export function taskOf(room: Pick<RoomContext, "taskKeys">, seat: string): string {
  return room.taskKeys.of(seat);
}

/** What a tool argument names: the one seat it may name there, or what is wrong with the word: it names no seat of the room, names only seats it may not name there, or names several. */
export type SeatNamed = { seat: string } | { wrong: "none" | "not yours" | "several"; said: string };

const SEVERAL_SHOWN = 4;
const WORD_SHOWN_CHARS = 80;

/** The seat a tool argument names among the room's seats, as `seatsNamed` reads a word, for the seat `reader`, which a refusal names each seat to as it knows it; `mine` the seats it may name there, which `mineAre` says in words; `byTask` names a seat by its task's key too, the seats of one rotation chain standing for one task, by its newest. */
export function namedSeat(
  room: Pick<RoomContext, "engine" | "taskKeys">,
  word: string,
  reader: string,
  mine: (seat: SeatRecord) => boolean,
  mineAre: string,
  byTask = false,
): SeatNamed {
  const all = room.engine.allSeats();
  const key = byTask ? (seat: SeatRecord) => taskOf(room, seat.agentId) : undefined;
  const ours = seatsNamed(word, all.filter(mine), key);
  const chain = key !== undefined && ours.length > 1 && new Set(ours.map(key)).size === 1;
  if (ours.length === 1 || chain) return { seat: ours.at(-1)!.agentId };
  const shown = JSON.stringify(clip(word.trim(), WORD_SHOWN_CHARS));
  if (ours.length > 1) {
    const listed = ours
      .slice(0, SEVERAL_SHOWN)
      .map((seat) => room.engine.label(seat.agentId, reader))
      .join("; ");
    return {
      wrong: "several",
      said: `${shown} names ${ours.length} seats (${listed}${ours.length > SEVERAL_SHOWN ? "; …" : ""}): give more of the id`,
    };
  }
  if (seatsNamed(word, all, key).length > 0)
    return { wrong: "not yours", said: `${shown} names no seat that is ${mineAre}` };
  return { wrong: "none", said: `${shown} names no seat of the room` };
}

/** The seat `me` or one under it that `named` names, by its id, the start of its id, its name or title, or its task key. */
export function ownedSeat(room: Pick<RoomContext, "engine" | "taskKeys">, me: string, named: string): SeatNamed {
  const { engine } = room;
  return namedSeat(
    room,
    named,
    me,
    (seat) => seat.agentId === me || engine.isAncestor(me, seat.agentId),
    "you or a seat under you",
    true,
  );
}

export const fromRoom = ROOM_SENDER;
