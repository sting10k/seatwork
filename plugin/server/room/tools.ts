import { isAbsolute } from "node:path";
import { inRoom, owns, traits, unaware } from "../../shared/workflow";
import type { SeatRecord } from "../coordination/engine";
import { lastTurnFailed, type LiveSeat } from "../host";

import {
  appProjectOf,
  describeProjects,
  registerProject,
  unregisterProject,
  type OwnWords,
} from "../orchestration/onboard";
import { loadRegistry, type Registry } from "../orchestration/registry";
import { realOrSelf, samePath } from "../files";
import { retryNote, SEAT_CLOCKS } from "../orchestration/recovery";
import { handoffRequest } from "../orchestration/rotation";
import { appTitle } from "../orchestration/names";
import {
  describeHad,
  describeProjectSeats,
  describeSeats,
  type HadSeat,
  type ProjectSeats,
  type SeatRow,
} from "../orchestration/seats-view";
import { parseSeat } from "../orchestration/seats";
import { leftOut, TOOL_NAMES } from "./tool-table";
import { followsSwitchesOf, worksIn } from "./reloads";
import { refusal } from "../refusal";
import { WorkError } from "../work/store";
import { followups } from "../work/tool";
import { KnowledgeRefused } from "../knowledge/refused";
import { OperationsRefused } from "../operations/index";
import { TimelineRefused } from "../timeline/index";
import { StoreError } from "../sqlite";
import { errorText, fromRoom, namedSeat, ownedSeat, taskOf, type RoomContext } from "./context";
import { readInbox, refused, sendMail } from "./mail-tools";
import { seatSeen, seatShown } from "./owner";
import { decide } from "../../shared/knowledge.json";
import { ROOM_VALUE } from "../../shared/project-switches";
import { clip } from "../excerpt";
import { KEEP_LOG_DAYS } from "../gc";
import { listWorktrees, placeInWorktree, releaseWorktree } from "./worktrees";
import { openOnce } from "./open-cut";
import { successorRefusal } from "./launch";
import { OwnerAskRefused, projectGroups, seatTree, unlessUnwell } from "./status";
import { notifyAsked } from "./notify";

/** The room's tools, each answering for the seat that called it. */

const MOST_DEPTH = 16;
const MOST_WHY_CHARS = 600;

/** The code a refusal of a word that names no seat to take gives, by what is wrong with it. */
const SEAT_REFUSED = { none: "UNKNOWN_SEAT", "not yours": "NOT_YOUR_SEAT", several: "AMBIGUOUS_SEAT" } as const;

/** The seat a tool argument names, as `namedSeat` reads it for the caller `me`; a word that names none to take is refused with what is wrong with it, under `tool`. */
function seatOf(
  room: RoomContext,
  tool: string,
  word: string,
  me: string,
  mine: (seat: SeatRecord) => boolean,
  mineAre: string,
): string {
  const named = namedSeat(room, word, me, mine, mineAre);
  if ("seat" in named) return named.seat;
  throw new Error(refusal({ code: SEAT_REFUSED[named.wrong], message: `${tool}: ${named.said}`, retryable: false }));
}

/** A folder Paseo has no project for becomes one once a workspace is opened on it, which the app names itself. */
async function openedInApp(room: RoomContext, path: string): Promise<void> {
  const folder = path.trim();
  if (!isAbsolute(folder)) return;
  const real = realOrSelf(folder);
  if ((await room.host.projects()).some((project) => samePath(realOrSelf(project.path), real))) return;
  await room.host.openWorkspace(folder);
}

/** How the room's mail stands: unwell stores, answers to asks, refusals by code. */
export function mailHealth(room: RoomContext, since: string): string[] {
  const lines = room.engine
    .health()
    .map((ill) => `mail store ${ill.state} since ${ill.since.slice(0, 16)}: ${ill.folder}: ${ill.detail}`);
  const { minutes, open, refusals } = room.engine.answering(since);
  if (minutes.length > 0 || open > 0) {
    const sorted = [...minutes].sort((a, b) => a - b);
    const median = sorted.length ? Math.round(sorted[Math.floor(sorted.length / 2)]) : null;
    lines.push(
      `asks answered: ${minutes.length}${median === null ? "" : `, half within ${median} min`}; still open: ${open}`,
    );
  }
  if (refusals.size > 0)
    lines.push(
      `mail refused: ${[...refusals]
        .sort((a, b) => b[1] - a[1])
        .map(([code, n]) => `${code} ${n}`)
        .join(", ")}`,
    );
  return lines;
}

/** A work store call's answer; its refusal is said as JSON a seat can act on. */
async function answered<T>(run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof WorkError) throw new Error(refusal(error));
    throw error;
  }
}

/** The task key and open run card of the seat a follow-up came from: `named` by id or name, the caller or a seat under it; the caller where none is named. */
function followupFrom(
  room: RoomContext,
  me: string,
  named: string | null,
): { task: string; card: number | null; name: string | null; label: string | null } {
  const owned = named === null ? { seat: me } : ownedSeat(room, me, named);
  if (!("seat" in owned))
    throw new WorkError("VALIDATION_FAILED", `\`from\`: ${owned.said}: give its id or name, or leave it out`);
  const shown = seatShown(room, owned.seat);
  return {
    task: taskOf(room, owned.seat),
    card: room.operations.cards.cardOf(owned.seat),
    name: shown?.name ?? null,
    label: shown?.label ?? null,
  };
}

const said = (value: unknown) => String(value ?? "").trim();

/** seatwork_acceptance: a copy of the commit a turn of a writer's own last moved HEAD to, for the seat `me`. */
async function acceptanceTool(room: RoomContext, me: string, args: Record<string, unknown>): Promise<string> {
  const { engine } = room;
  const mine = (seat: SeatRecord) => {
    const owner = engine.parentOf(seat.agentId);
    return owner !== null && (owner === me || engine.parentOf(me) === owner);
  };
  const writeUnder = "a writer under you, or beside you under one Owner";
  const word = said(args.seat);
  const writer = word ? seatOf(room, "seatwork_acceptance", word, me, mine, writeUnder) : me;
  if (!word && !mine(engine.seat(me)!)) throw new Error(`seatwork_acceptance: give the \`seat\` of ${writeUnder}`);
  return room.acceptance.copy(writer);
}

/** The person's words a registration gives for its project's decisions, by kind, those given alone. */
const wordsGiven = (args: Record<string, unknown>): [kind: string, words: unknown][] =>
  [[decide.purposeKind, args.purpose] as [string, unknown], [decide.doneKind, args.done] as [string, unknown]].filter(
    ([, words]) => words !== undefined,
  );

/** Why the words `given` cannot be recorded for the project a registration names, or null, asked before anything of it changes; its scope's bound counts only where decisions will be on there with the switch the call gives. */
async function unfitWords(
  room: RoomContext,
  given: ReturnType<typeof wordsGiven>,
  path: string,
  decisions: unknown,
): Promise<string | null> {
  if (given.length === 0) return null;
  const root = (await appProjectOf(() => room.host.projects(), path))?.path ?? realOrSelf(path.trim());
  const on =
    decisions === undefined || decisions === ROOM_VALUE
      ? room.knowledge.decisionsOnAt(decisions === undefined ? root : null)
      : decisions === "on";
  return room.knowledge.unfit(on ? root : null, given);
}

/** Records the words `given` as decisions of the registered project at `root`, the person's, by the seat `me`, each as its own `decide` would; what the registration's answer says of them, a refusal's reason included, as the registration stands. */
function recordWords(room: RoomContext, me: string, root: string, given: ReturnType<typeof wordsGiven>): string {
  const kept: string[] = [];
  const same: string[] = [];
  const dropped: string[] = [];
  const left = new Map<string, string[]>();
  for (const [kind, statement] of given) {
    try {
      const { receipt, changed } = room.knowledge.record(
        me,
        { kind, statement, detail: null, whose: decide.byOwner, scope: "project", project: root },
        "decide",
      );
      (changed ? kept : same).push(`${kind} (v${String(receipt.version)})`);
      if (receipt.dropped) dropped.push(` Its ${kind}: ${String(receipt.dropped)}.`);
    } catch (error) {
      const why = errorText(error);
      left.set(why, [...(left.get(why) ?? []), kind]);
    }
  }
  const said = (kinds: string[]) => `${kinds.join(" and ")} ${kinds.length > 1 ? "are" : "is"}`;
  return [
    ...(kept.length ? [` Its ${said(kept)} recorded as your Owner's word.`] : []),
    ...dropped,
    ...(same.length ? [` Its ${said(same)} in force already in the same words: nothing recorded.`] : []),
    ...[...left].map(([why, kinds]) => ` Its ${said(kinds)} not recorded: ${why}.`),
  ].join("");
}

/** The seats of the project at `root` in the room's records, each under the seat it reports to where that seat is one of them, in the order the room registered them; open where `open` holds it. */
function hadRows(room: RoomContext, root: string, open: ReadonlySet<string>): HadSeat[] {
  const { engine } = room;
  const seats = engine.allSeats().filter((seat) => engine.projectOf(seat.agentId) === root);
  return seatTree(seats, (id) => engine.parentOf(id)).map(({ seat, depth }) => ({
    role: seat.role,
    ...(seat.name ? { name: seat.name } : {}),
    title: seat.title,
    depth,
    open: open.has(seat.agentId),
    ...(seat.archived ? { archived: seat.archived } : {}),
  }));
}

/** An open seat's line in a list of seats, at `depth`; what its mail store holds is left out where the store cannot be read. */
function rowOf(room: RoomContext, live: ReadonlyMap<string, LiveSeat>, seat: SeatRecord, depth: number): SeatRow {
  const { engine } = room;
  const now = live.get(seat.agentId)!;
  const usage = now.usage ?? room.lastUsage.get(seat.agentId);
  const retry = room.recovery.pending(seat.agentId);
  const held = unlessUnwell(() => engine.holding(seat.agentId));
  const failed = lastTurnFailed(now);
  return {
    agentId: seat.agentId,
    role: seat.role,
    ...(seat.name ? { name: seat.name } : {}),
    title: seat.title,
    depth,
    status: now.status,
    waiting: now.waiting,
    updatedAt: now.updatedAt || null,
    turnStartedAt: now.turnStartedAt,
    heldMail: held?.mails ?? 0,
    ...(held?.oldestAt ? { heldSince: held.oldestAt } : {}),
    ...(held?.later ? { heldForRound: { reports: held.later, dueAt: held.dueAt! } } : {}),
    owes: unlessUnwell(() => engine.owes(seat.agentId)),
    retry: retry ? retryNote(retry, SEAT_CLOCKS) : null,
    failed,
    error: failed ? (now.error ?? "").slice(0, 160) || null : null,
    contextTokens: usage?.contextWindowUsedTokens ?? null,
    lastSignal: room.finishes.lastSignal(seat.agentId) ?? null,
    rejected: room.rounds.rejected(taskOf(room, seat.agentId)),
    seatRejected: room.seatRounds.count(seat.agentId),
  };
}

/** The open seats under `me`, each once, below its Owner, in the order the room registered them. */
function seatRows(room: RoomContext, me: string, live: ReadonlyMap<string, LiveSeat>): SeatRow[] {
  const { engine } = room;
  const below = new Map<string | null, SeatRecord[]>();
  for (const seat of engine.allSeats()) {
    if (!live.has(seat.agentId)) continue;
    const owner = engine.parentOf(seat.agentId);
    below.set(owner, [...(below.get(owner) ?? []), seat]);
  }
  const rows: SeatRow[] = [];
  const seen = new Set([me]);
  const walk = (owner: string, depth: number) => {
    if (depth > MOST_DEPTH) return;
    for (const seat of below.get(owner) ?? []) {
      if (seen.has(seat.agentId)) continue;
      seen.add(seat.agentId);
      rows.push(rowOf(room, live, seat, depth));
      walk(seat.agentId, depth + 1);
    }
  };
  walk(me, 0);
  return rows;
}

/** What a seat that briefs is handed after the mail that opens its turn: the open seats directly under it as seatwork_seats shows them, marked as the room's; null for any other seat, or where fewer than two are open, read from the app only where two are registered. */
export async function openSeatsText(room: RoomContext, me: string): Promise<string | null> {
  const { engine } = room;
  if (traits(engine.seat(me)?.role).briefs !== true) return null;
  const below = engine.allSeats().filter((seat) => engine.parentOf(seat.agentId) === me && engine.isOpen(seat.agentId));
  if (below.length < 2) return null;
  const live = await room.host.live();
  const rows = below.filter((seat) => live.has(seat.agentId)).map((seat) => rowOf(room, live, seat, 0));
  return rows.length < 2 ? null : `[room] ${describeSeats(rows, Date.now())}`;
}

/** Every open seat of a project, by project in the registry's order and each project's as a tree; by the folder of the project fixed for it where projects.json cannot be read. */
function projectSeatGroups(room: RoomContext, live: ReadonlyMap<string, LiveSeat>): ProjectSeats[] {
  let registry: Registry | null = null;
  let unread = false;
  try {
    registry = loadRegistry();
  } catch {
    unread = true;
  }
  return projectGroups(live, room.engine, {
    registry,
    unread,
    includeRoom: false,
    mostDepth: MOST_DEPTH,
  }).map(({ name, seats }) => ({ name, rows: seats.map(({ seat, depth }) => rowOf(room, live, seat, depth)) }));
}

/** A seat asks its Owner a question on the app's list, or settles one it asked; an answer or refusal names the ones it has open. */
async function ownerTool(room: RoomContext, me: string, args: Record<string, unknown>): Promise<string> {
  const open = () => room.owed.asked(me).map((item) => ({ id: item.question, question: item.what }));
  if (args.do === "settle") {
    const id = Number(args.id);
    if (!room.owed.settle(me, id))
      throw new Error(
        refusal({
          code: "INVALID_ARGUMENT",
          message: `no question of yours numbered ${JSON.stringify(args.id ?? null)} waits on your Owner; \`fix.open\` lists those that do`,
          retryable: false,
          fix: { open: open() },
        }),
      );
    return JSON.stringify({ settled: id, open: open() });
  }
  try {
    const before = new Set(room.owed.asked(me).map((item) => item.key));
    const asked = room.owed.ask(me, appTitle(room.engine.seat(me)), String(args.question ?? ""));
    // a question open already was told when it was put on the list
    const added = room.owed.asked(me).find((item) => item.question === asked && !before.has(item.key));
    if (added) await notifyAsked(room, me, added.key, added.what);
    return JSON.stringify({ asked, open: open() });
  } catch (error) {
    if (error instanceof OwnerAskRefused)
      throw new Error(
        refusal({ code: "INVALID_ARGUMENT", message: error.message, retryable: false, fix: { open: open() } }),
      );
    throw error;
  }
}

/** A call of one of the room's tools by the seat `me`, answered as text; a refusal throws, with what the seat can act on; `signal` aborts once Paseo gives up on the call. */
export type ToolCall = (
  name: string,
  args: Record<string, unknown>,
  me: string,
  signal: AbortSignal,
) => Promise<string>;

/** The room's tools, each run for the seat that called it, which must be one the room registered. */
export function roomTools(room: RoomContext): ToolCall {
  const { engine } = room;
  const unknown = (tool: string) => new Error(`${tool}: this session is not a registered room seat (unknown caller)`);
  const handlers = new Map<
    string,
    (args: Record<string, unknown>, me: string, signal: AbortSignal) => Promise<string>
  >();
  const add = (
    name: string,
    run: (args: Record<string, unknown>, me: string, signal: AbortSignal) => Promise<string> | string,
  ) =>
    handlers.set(name, async (args, me, signal) => {
      if (!engine.seat(me)) throw unknown(name);
      return run(args, me, signal);
    });

  for (const [name, run] of [
    ["seatwork_mail", sendMail],
    ["seatwork_inbox", readInbox],
  ] as const)
    handlers.set(name, async (args, me) => {
      try {
        if (!engine.seat(me)) throw unknown(name);
        return await run(room, me, args);
      } catch (error) {
        throw refused(room, me, error);
      }
    });

  /** The work store and rules of a seat's project, and the seat as the store knows it. */
  const workOf = (tool: string, me: string) => {
    const root = engine.projectOf(me);
    if (!root)
      throw new Error(
        `${tool}: ${engine.seat(me)?.cwd} lies in no project of the room; a work store belongs to a project`,
      );
    return { root, me: { id: me, owner: owns(engine.seat(me)?.role) }, ...room.works.of(root) };
  };
  add("seatwork_followups", async (args, me) => {
    const { store, rules } = workOf("seatwork_followups", me);
    const call = {
      by: me,
      card: room.operations.cards.cardOf(me),
      from: (named: string | null) => followupFrom(room, me, named),
      seen: (seat: string, kept?: { name: string | null; label: string | null }) => seatSeen(room, seat, me, kept),
    };
    return JSON.stringify(await answered(() => followups(store, rules, call, args)));
  });
  add("seatwork_worktree", async (args, me) => {
    const { root, me: caller, store } = workOf("seatwork_worktree", me);
    const maker = { ...caller, task: taskOf(room, me) };
    if (args.do === "list") return JSON.stringify(await answered(() => listWorktrees(store, args)));
    if (args.do === "done") {
      return JSON.stringify(await answered(() => releaseWorktree(room, store, maker, root, args)));
    }
    const placed = await answered(() => {
      if (args.do !== "make") throw new WorkError("VALIDATION_FAILED", "`do` is make, done or list");
      return placeInWorktree(room, store, maker, root, args);
    });
    return JSON.stringify(placed);
  });

  /** A call of the knowledge district's tools, its refusals said as the room says one. */
  const knowledgeCall = async (act: () => unknown): Promise<string> => {
    try {
      return JSON.stringify(await act());
    } catch (error) {
      if (error instanceof KnowledgeRefused) throw new Error(refusal(error));
      if (error instanceof StoreError)
        throw new Error(
          refusal({ code: error.code, message: error.message, retryable: error.code === "DATABASE_LOCKED" }),
        );
      throw error;
    }
  };
  add("seatwork_knowledge", async (args, me) => knowledgeCall(() => room.knowledge.actKnowledge(me, args)));
  add("seatwork_decisions", async (args, me) => knowledgeCall(() => room.knowledge.actDecisions(me, args)));

  add("seatwork_acceptance", (args, me) => acceptanceTool(room, me, args));

  add("seatwork_timeline", (args, me) => {
    try {
      return JSON.stringify(room.timeline.act(me, args));
    } catch (error) {
      if (error instanceof TimelineRefused) throw new Error(refusal(error));
      if (error instanceof StoreError)
        throw new Error(
          refusal({ code: error.code, message: error.message, retryable: error.code === "DATABASE_LOCKED" }),
        );
      throw error;
    }
  });

  add("seatwork_narrate", async (args, me) => {
    try {
      return await room.timeline.narrate(me, args);
    } catch (error) {
      if (error instanceof TimelineRefused) throw new Error(refusal(error));
      throw error;
    }
  });

  add("seatwork_owner", (args, me) => ownerTool(room, me, args));

  add("seatwork_open", async (args, me, signal) => withTable(room, me, await openOnce(room, me, args, signal)));

  add("seatwork_seats", async (_args, me) => {
    const reader = room.engine.seat(me)?.role ?? "";
    const live = await room.host.live();
    if (inRoom(reader)) return describeProjectSeats(projectSeatGroups(room, live), Date.now());
    return describeSeats(seatRows(room, me, live), Date.now());
  });

  add("seatwork_rotate", async (args, me) => {
    const word = said(args.agent_id);
    if (!word)
      throw new Error("seatwork_rotate: give agent_id, the id of a seat under you (seatwork_seats lists them)");
    const target = seatOf(room, "seatwork_rotate", word, me, (one) => engine.isAncestor(me, one.agentId), "under you");
    const seat = engine.seat(target)!;
    const status = await engine.recipientStatus(target);
    if (status === "gone") throw new Error(`seatwork_rotate refused: ${target} is archived or gone`);
    if (room.rotations.get(target))
      return withTable(
        room,
        me,
        `${seat.role} ${target} was already asked for its handoff; the notice comes when it answers.`,
      );
    // a successor that cannot start would leave a handoff written for nothing
    const named = said(args.provider);
    const cannot = await successorRefusal(room.host, room.policy, seat, named);
    if (cannot) throw new Error(`seatwork_rotate refused: ${cannot}`);
    const plain = unaware(seat.role);
    const asked = await engine.post({
      from: fromRoom,
      to: target,
      priority: "action",
      signal: "HANDOFF",
      subject: "HANDOFF: write your handoff; a fresh seat continues your work",
      body: handoffRequest(clip(said(args.why), MOST_WHY_CHARS), plain),
      needs: "reply",
      plain: true,
    });
    room.rotations.ask(target, me, asked.id, Date.now(), named);
    return withTable(
      room,
      me,
      `asked ${seat.role} ${target} for its handoff${status === "running" ? "; it reads the request when its turn ends" : ""}. When it answers, the room starts its successor, hands its open seats over and archives it. You get one notice with the new seat's id.`,
    );
  });

  add("seatwork_adopt", async (args, me) => {
    const word = said(args.agent_id);
    if (!word) throw new Error("seatwork_adopt: give agent_id");
    const child = seatOf(room, "seatwork_adopt", word, me, () => true, "in the room");
    const result = await engine.adopt(me, child);
    if (!result.ok) throw new Error(`seatwork_adopt refused: ${result.reason}`);
    room.acceptance.adopted(taskOf(room, child), taskOf(room, me));
    const seat = engine.seat(child)!;
    if (result.previous !== me && !unaware(seat.role))
      await engine.post({
        from: fromRoom,
        to: child,
        priority: "fyi",
        signal: "OWNER CHANGED",
        subject: "OWNER CHANGED: you were handed over",
        body: "You report to a new Owner now. Your brief stands until it writes: continue your current work.",
        needs: "nothing",
      });
    const handed = result.handed.length
      ? ` ${result.handed.length} of its mails its old Owner never read wait for you: ${result.handed.map((id) => `#${id}`).join(", ")}.`
      : "";
    return `adopted ${seat.role} ${child} (${seat.title ?? ""}); it now reports to you.${handed} Mail it its brief and your disposition of its last signal.`;
  });

  const projects = () => room.host.projects();
  add("seatwork_projects", () => describeProjects(projects));
  add("seatwork_register_project", async (args, me) => {
    const rawPath = String(args.path ?? "");
    const given = wordsGiven(args);
    const unfit = await unfitWords(room, given, rawPath, args.decisions);
    if (unfit) throw new Error(unfit);
    await openedInApp(room, rawPath);
    let recorded = "";
    const answer = await registerProject(
      projects,
      {
        path: rawPath,
        name: args.name ? String(args.name) : undefined,
        law: args.law ? String(args.law) : undefined,
        lawPresets: (args.lawPresets ?? undefined) as string[] | undefined,
        models: args.models ?? undefined,
        timeline: args.timeline as OwnWords["timeline"],
        acceptance: args.acceptance as OwnWords["acceptance"],
        knowledge: args.knowledge as OwnWords["knowledge"],
        decisions: args.decisions as OwnWords["decisions"],
      },
      room.addSeats,
      // its open seats and the room's own are laid the tools in force, the words recorded first so that one prompt holds both, and its decisions reach them as a recorded decision does
      async (root) => {
        recorded = recordWords(room, me, root, given);
        const switched = args.decisions !== undefined || args.knowledge !== undefined;
        if (!switched && args.lawPresets === undefined) return;
        // a seat long at rest is being laid the words already: its reload ends first, or the switch would lay it the same prompt again
        if (given.length) await room.reloads.cold();
        await room.reloads.switchesChanged(switched ? followsSwitchesOf(root) : worksIn(root));
        if (switched) room.knowledge.follow.decided(me);
      },
    );
    if (args.models !== undefined) room.reloads.tableChanged();
    return `${answer}${recorded}`;
  });
  add("seatwork_unregister_project", async (args) => {
    let listed: ReadonlySet<string> = new Set();
    const answer = await unregisterProject(
      String(args.project ?? ""),
      async () => {
        const live = await room.host.live();
        listed = new Set(live.keys());
        return [...live.values()]
          .filter((seat) => parseSeat(seat.provider) && seat.cwd)
          .map((seat) => ({ title: seat.title ?? seat.id, cwd: seat.cwd }));
      },
      // the narrator works in the room home, not the project's folder, so the room lets it go itself
      async (root, name) => {
        const gone = await room.timeline.retire(root);
        room.knowledge.retire(root);
        room.acceptance.retireProject(root);
        const one = gone.length === 1;
        const scribes = gone.length
          ? ` Its Scribe${one ? "" : "s"} ${gone.join(", ")} ${one ? "is" : "are"} archived.`
          : "";
        try {
          const open = new Set([...listed].filter((id) => !gone.includes(id)));
          return `${scribes}\n${describeHad(name, hadRows(room, root, open), Date.now(), KEEP_LOG_DAYS)}`;
        } catch (error) {
          room.log(`the seats of ${name} were not listed at its removal: ${errorText(error)}`);
          return scribes;
        }
      },
    );
    // the room's own seat may have been offered a tool for that project alone
    await room.reloads.switchesChanged((record) => inRoom(record.role), listed);
    return answer;
  });
  add("seatwork_room", (args, me) => {
    try {
      return JSON.stringify(room.operations.act(me, args));
    } catch (error) {
      if (error instanceof OperationsRefused) throw new Error(refusal(error));
      if (error instanceof StoreError)
        throw new Error(
          refusal({ code: error.code, message: error.message, retryable: error.code === "DATABASE_LOCKED" }),
        );
      throw error;
    }
  });

  for (const name of TOOL_NAMES)
    if (!handlers.has(name))
      throw new Error(`seatwork: shared/tools.json defines ${name}, which the room does not serve`);
  return async (name, args, me, signal) => {
    const run = handlers.get(name);
    if (!run) throw new Error(`seatwork: the room serves no tool ${name}`);
    return run(leftOut(name, args), me, signal);
  };
}

/** The answer of a room tool that uses the model table, with the part of the caller's page the table in force fills where it is owed it, marked told. */
function withTable(room: RoomContext, me: string, answer: string): string {
  const owed = room.reloads.tableOwed(me);
  if (!owed) return answer;
  owed.told();
  return `${answer}\n\n${owed.line}`;
}
