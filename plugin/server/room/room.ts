import { chmodSync, mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import callLimits from "../../shared/host.json";
import mailConfig from "../../shared/mail.json";
import fork from "../../shared/seams.json";
import {
  inRoom,
  maySpawn,
  named,
  narrates,
  ROLES,
  routeOpen,
  SPAWN,
  SPEC_LABEL,
  toldOf,
  traits,
  unaware,
} from "../../shared/workflow";
import { Awake } from "../awake";
import { INBOX_TOOL, MailEngine, ROOM_MAIL, type Mail, type SeatRecord } from "../coordination/engine";
import { Collector, KEEP_CLOSED_FOLLOWUPS_DAYS } from "../gc";
import { Scratch } from "../scratch";
import { toolNamesOf } from "./tool-table";
import { lastTurnFailed, type Host, type RoomPrompt, type TurnCut, type TurnPlace } from "../host";
import { openingServers, roleMcp, type SeatMcpServer } from "../orchestration/role-mcp";
import { RouteServer, serverToken, type Route } from "../http-routes";
import {
  findProject,
  loadRegistry,
  projectHomeOf,
  projectRootOf,
  projectSwitches,
  projectsNamed,
  registeredRoots,
  roomProjectDir,
} from "../orchestration/registry";
import { isInside, realOrSelf } from "../files";
import type { SettingsChanged } from "../orchestration/onboard";
import { findingLine, ProjectConfig, scanProjectConfig } from "../orchestration/project-config";
import PROJECT_CONFIG from "../../shared/project-config.json";
import { earliestTime, Recovery, resumeDue, rowOf, type CutCause, type QuotaReader } from "../orchestration/recovery";
import { ReviewGate } from "../orchestration/review-gate";
import { nextTitle, Rotations } from "../orchestration/rotation";
import { appTitle, Draws, drawName, shownTitle } from "../orchestration/names";
import { keepOperator, operatorState, type Keeping } from "../orchestration/operator";
import { Rounds, SeatRounds } from "../orchestration/rounds";
import { TaskKeys } from "../orchestration/task-keys";
import {
  claudeSkillsList,
  describeIsolation,
  ensureRuntime,
  envFor,
  keepOutOfCommits,
  layHomes,
  roleSkillNames,
  trustSeatFolder,
} from "../orchestration/runtimes";
import { cliOf, enabledSeats, parseSeat, type Seat } from "../orchestration/seats";
import { acpAgent, capabilitiesOf, hookNoteChars, steersIn } from "../../shared/harness";
import { HOOK_DIR, KNOWLEDGE_DIR, DECISIONS_DIR, OPERATIONS_DIR, ROOM_HOME, ACCEPTANCE_DIR } from "../paths";
import { decisionsOn, followOwned, knowledgeOn, loadPolicy, POLICY_FILE, type RuntimePolicy } from "../policy";
import { roomStats } from "../stats";
import { Operations, OperationsRefused, writePolicyKey } from "../operations/index";
import { addSkill, listSkills, removeSkill, SkillRefused, type SkillSource } from "../orchestration/local-skills";
import { timed, Vitals } from "../operations/vitals";
import { OwedList, roomStatus } from "./status";
import {
  decisionMessages,
  folderDecisions,
  folderFollowups,
  namedFollowup,
  personClose,
  personStrike,
  seatShown,
} from "./owner";
import type { Changed } from "../screens";
import { Knowledge } from "../knowledge/index";
import { notesOf, type DecisionsBlock } from "../knowledge/decisions";
import { Acceptance } from "../acceptance/index";
import { RoomHook } from "../hook/index";
import { render, SKILLS_ENV, type Cli } from "../hook/hooks";
import { WorkStores } from "../work/stores";
import { errorText, fromRoom, namedSeat, taskOf, type RoomContext } from "./context";
import { seatLabel } from "../coordination/envelope";
import { answeredWith, STOP } from "../signals";
import { RunningTurns } from "./running";
import { Finishes } from "./finishes";
import { CatchUp, HeardTurns } from "./heard";
import {
  fitAt,
  launch,
  ownAgentMode,
  decisionsMark,
  promptInForce,
  tableInForce,
  promptMark,
  type DecisionsAt,
  promptMarks,
  roomMark,
  type Launched,
  type SeatLaunch,
} from "./launch";
import { followsSwitchesOf, pageMoved, PromptReloads, worksIn, type OlderSeats } from "./reloads";
import { mailHealth, openSeatsText, roomTools, type ToolCall } from "./tools";
import { CutOpens } from "./open-cut";
import {
  endRounds,
  handOver,
  leaveRound,
  quotaGaveUp,
  quotaShown,
  recordNote,
  rotationFailed,
  startersOf,
  turnEnded,
  type SeatEvent,
  type TurnEnd,
  seatFinished,
  type Finish,
} from "./turns";
import { startTimeline } from "./timeline";
import { notifyFailed } from "./notify";
import { finishWorktrees } from "./worktrees";
import { archiveWarnings } from "./archive-check";

/** The running room: it wires the districts, answers the seats' calls of its tools, and reacts to the app's events. */

export type { SeatEvent, TurnEnd } from "./turns";

const OPERATOR_EVERY_MINUTES = 5;
const ASKED_MOST = 64;
const STOP_DRAIN_MS = 1500;
const NOTE_GAP = "\n\n";

/** A room seat about to be created: its start as the app asks for it, the id it will have, the agent creating it (null for none), and the names of the MCP servers its creator passed it. */
export interface SeatCreate extends SeatLaunch {
  agentId: string;
  parentId: string | null;
  mcpServers: string[];
}

/** A room seat's start as the room lays it out: its launch, and the names of its creator's MCP servers the app saves with it, which never include its role's, given at each opening instead. */
interface SeatStart extends Launched {
  saves: string[];
}

/** A seat's env at an opening: all of it, and the keys the app keeps with the seat; the room's hook address among them holds the room server's token, which only that address carries; and the MCP servers it opens with beside those the app saved with it. */
interface OpenedEnv {
  env: Record<string, string>;
  persist: string[];
  mcpServers: Record<string, SeatMcpServer>;
}

/** A room set up and running on this machine: the app hands it each seat's start, session, turns and archive, and asks what waits for the Owner, a folder's decisions, the decision provider and where it works; a start the room refuses throws, and its creator gets the error. */
export interface Room {
  policy: RuntimePolicy;
  launch(request: SeatCreate): Promise<SeatStart>;
  ownAgent(provider: string, parentId: string | null): string | undefined;
  opened(agentId: string, provider: string, cwd: string): OpenedEnv | null;
  callTool: ToolCall;
  created(seat: SeatEvent): Promise<void>;
  turnStarted(seat: SeatEvent, turn: { id: string; startedAt: string }, appTurn: string | null): Promise<void>;
  turnEnded(
    end: TurnEnd,
    startedAt: string,
    begun: boolean,
    prompts: RoomPrompt[],
    place: TurnPlace | null,
  ): Promise<void>;
  finished(seat: SeatEvent, finish: Finish): Promise<void>;
  turnCut(
    agentId: string,
    cut: TurnCut,
    prompts: RoomPrompt[] | null,
    startedAt: string | null,
    appTurn: string | null,
    place: TurnPlace | null,
  ): Promise<void>;
  archived(seat: SeatEvent, archivedAt: string): Promise<void>;
  permissionAsked(seat: SeatEvent, request: unknown): Promise<void>;
  permissionAnswered(agentId: string, requestId: string): void;
  olderSeats(): Promise<OlderSeats>;
  tableChanged(): void;
  switchesChanged(root: string, change: Omit<SettingsChanged, "models">): Promise<void>;
  ownSeat(): ReturnType<typeof operatorState>;
  projectConfig(): { project: string; lines: string[] }[];
  waiting(): Promise<{
    waiting: Awaited<ReturnType<OwedList["current"]>>;
    seats: string[];
  }>;
  decisions(folder: string, ended: boolean): ReturnType<typeof folderDecisions>;
  decisionMessages(folder: string, id: number): ReturnType<typeof decisionMessages>;
  strikeDecision(folder: string, id: number, reason: string): ReturnType<typeof personStrike>;
  followups(folder: string, closed: boolean): ReturnType<typeof folderFollowups>;
  followup(id: string, folder: string | null): ReturnType<typeof namedFollowup>;
  closeFollowup(folder: string, id: string, reason: string): ReturnType<typeof personClose>;
  status(): ReturnType<typeof roomStatus>;
  clean(): Promise<string[] | null>;
  /** The gone seats the room still needs: writers whose hand-in no verdict judged, while their Owner is open. */
  retainedSeats(): string[];
  /** What a person reads before archiving the app's workspace `workspaceId`: the seats of the room open in it, none once the room stops. */
  archiveWarnings(workspaceId: string, signal: AbortSignal): Promise<string[]>;
  stop(): Promise<void>;
}

/** Builds every enabled seat's runtime home; a seat whose home fails is logged and tried again at its start. Returns the seats whose home was not there. */
function buildRuntimes(policy: RuntimePolicy, version: string): string[] {
  try {
    const seats = enabledSeats();
    const { made, failed } = layHomes(seats, policy);
    for (const line of failed)
      console.error(`seatwork: a seat's home could not be laid, tried again at its start: ${line}`);
    console.log(
      `seatwork ${version}: ${seats.length} seats enabled (${seats.map((s) => s.provider).join(", ")}); runtimes under ${join(ROOM_HOME, "runtimes")}`,
    );
    console.log(`seatwork: isolation: ${describeIsolation()}`);
    return made;
  } catch (error) {
    console.error("seatwork: building runtimes failed; they will be retried per seat", error);
    return [];
  }
}

/** The Knowledge district over the room's seats, mail and work; `room` is read only when it is called on. */
function startKnowledge(
  engine: MailEngine,
  policy: RuntimePolicy,
  room: () => RoomContext,
  log: (message: string) => void,
  changed: Changed,
): Knowledge {
  return new Knowledge({
    roomDir: KNOWLEDGE_DIR,
    decisionsDir: DECISIONS_DIR,
    policy: () => policy.knowledge,
    decisions: () => policy.decisions,
    own: (root) => projectSwitches(root),
    projectOf: (id) => engine.projectOf(id),
    projects: registeredRoots,
    projectsNamed,
    mailAfter: (root, id, limit) => engine.mailAfter(root, id, limit),
    // the seats it replaced kept the record of its task
    seen: (reader) => engine.seenBy(reader)?.concat(room().taskKeys.before(reader)) ?? null,
    seatNamed: (word, reader) => {
      const named = namedSeat(room(), word, reader, () => true, "in the room");
      return "seat" in named ? named : named.wrong === "none" ? null : { refused: named.said };
    },
    isRoomSeat: (id) => inRoom(engine.seat(id)?.role),
    roleOf: (id) => engine.seat(id)?.role,
    decides: (id) => traits(engine.seat(id)?.role).decides ?? [],
    taskOf: (id) => taskOf(room(), id),
    rootOf: projectRootOf,
    homeOf: projectHomeOf,
    threadsOf: (id) => engine.threadsFor(id, 5),
    // only a seat whose role has the tool is told of its project's follow-ups
    followupsOpen: (id) => {
      const role = engine.seat(id)?.role;
      if (!role || !toolNamesOf(role).includes("seatwork_followups")) return 0;
      return room().works.existing(engine.projectOf(id))?.list({ limit: 1 }).total ?? 0;
    },
    busyTimeoutMs: policy.room.work.busyTimeoutMs,
    decided: (project) => changed("decisions", project),
    log,
  });
}

/** The worktree the room made that a writer's folder `cwd` lies in, read in any form its platform takes for the same folder, and whether the writer may still change it: at work, waiting on someone, its work going past its turn, a turn on its way, or a resume planned; null where the folder lies in none, or another seat the room or the app holds open works in it. */
async function writerWorktree(
  room: Pick<RoomContext, "host" | "engine" | "works" | "finishes" | "recovery">,
  writer: string,
  cwd: string,
): Promise<{ folder: string; busy: boolean } | null> {
  const { engine } = room;
  const store = room.works.existing(engine.projectOf(writer));
  const real = realOrSelf(cwd);
  const tree = store?.worktreesAll().find((one) => one.made_by !== null && isInside(real, realOrSelf(one.folder)));
  if (!tree) return null;
  const folder = realOrSelf(tree.folder);
  const inTree = (at: string) => isInside(realOrSelf(at), folder);
  const live = await room.host.live();
  const there = new Set([
    ...[...live.values()].filter((seat) => inTree(seat.cwd)).map((seat) => seat.id),
    ...engine
      .allSeats()
      .filter((seat) => !seat.archived && inTree(seat.cwd ?? ""))
      .map((seat) => seat.agentId),
  ]);
  if ([...there].some((id) => id !== writer)) return null;
  const seat = live.get(writer);
  const busy =
    engine.hasPendingTurn(writer) ||
    (seat !== undefined && (seat.status === "running" || seat.status === "initializing" || seat.waiting)) ||
    room.finishes.atWork(writer) ||
    room.recovery.holding(writer);
  return { folder, busy };
}

/** The acceptance district over the room's seats: the mode in force for a seat is its project's own where it gives one, else the room's; a writer's own worktree is read from the room, made after it. */
function startAcceptance(
  engine: MailEngine,
  policy: RuntimePolicy,
  room: () => RoomContext,
  log: (message: string) => void,
): Acceptance {
  return new Acceptance({
    dir: ACCEPTANCE_DIR,
    modeOf: (id) => {
      const root = id ? engine.projectOf(id) : null;
      return (root && projectSwitches(root).acceptance?.mode) || (policy.acceptance?.mode ?? "on");
    },
    seat: (id) => engine.seat(id) ?? null,
    log,
    projectOf: (id) => engine.projectOf(id),
    ownWorktree: (id, cwd) => writerWorktree(room(), id, cwd),
  });
}

/** The room's hook, laid where the policy's hook is on. */
function startHook(engine: MailEngine, policy: RuntimePolicy, log: (message: string) => void): RoomHook {
  const hook = new RoomHook({ dir: HOOK_DIR, policy: () => policy.hook, seat: (id) => engine.seat(id) ?? null, log });
  if (hook.on) hook.install();
  return hook;
}

/** The line that tells a seat in its turn that mail waits for it, on any carrier but a call of seatwork_inbox and its answer, where it fits the `most` characters the carrier takes beside the `beside` the room puts there already; none for a seat in a rotation's handoff, whose mail is its successor's. */
function waitingFor(room: RoomContext, seat: string, tool: string | undefined, beside: string, most: number) {
  if (tool?.endsWith(INBOX_TOOL) || room.rotations.get(seat)) return null;
  const note = room.engine.waitingNote(seat, most);
  return note && beside.length + (beside ? NOTE_GAP.length : 0) + note.text.length <= most ? note : null;
}

/** The room's hook route on its server: a seat's hook asks here at a tool call, and the room's lines for the seat ride on the answer, mail its sender marked for now first, then what else it should be told as far as what its CLI's hook carries leaves room beside that mail, then that mail waits for it, within what that hook carries. */
function gateRoute(hook: RoomHook, knowledge: Knowledge, room: RoomContext): Route {
  const { engine, log } = room;
  return async (body, request) => {
    const cli = (request.query.get("cli") ?? "") as Cli;
    try {
      const seat = request.header("x-seat") || null;
      // what a seat should be told rides on the answer to its next call, inside its turn, taken only by an answer that carries it
      const taken: {
        mail?: ReturnType<MailEngine["nowFor"]>;
        notices?: ReturnType<Knowledge["noticesFor"]>;
        waiting?: ReturnType<MailEngine["waitingNote"]>;
      } = {};
      const note = (tool?: string) => {
        if (!seat) return undefined;
        const most = hookNoteChars(capabilitiesOf(cli));
        taken.mail = engine.nowFor(seat, most);
        const mail = taken.mail ? taken.mail.text.length + NOTE_GAP.length : 0;
        taken.notices = knowledge.noticesFor(seat, false, (text) => mail + text.length <= most);
        const beside = [taken.mail?.text, taken.notices?.text].filter(Boolean).join(NOTE_GAP);
        taken.waiting = waitingFor(room, seat, tool, beside, most);
        return [beside, taken.waiting?.text].filter(Boolean).join(NOTE_GAP) || undefined;
      };
      const answered = hook.answer(cli, JSON.parse(body) as Record<string, unknown>, seat, note);
      if (answered.noted) taken.mail?.told();
      if (answered.noted) taken.notices?.told();
      if (answered.noted) taken.waiting?.told();
      return { type: answered.type, text: answered.text };
    } catch (error) {
      const reason = errorText(error);
      log(`the room's hook failed on a ${cli} call: ${reason}`);
      return render(cli, {});
    }
  };
}

/** A room tool's answer to a seat whose CLI takes mail for now on it (shared/harnesses.json, `roomToolResult`), with that mail, then what else the seat should be told as far as one delivery holds it beside the answer as returned and that mail, then that mail waits for it, after it, each marked told: once, whichever carrier comes first; a refusal carries none, as its words are the call's error. */
function withToldNow(room: RoomContext, knowledge: Knowledge, agentId: string, tool: string, answer: string): string {
  const { engine } = room;
  const seat = parseSeat(engine.seat(agentId)?.provider);
  if (!seat || !capabilitiesOf(cliOf(seat))?.carriers.includes("roomToolResult")) return answer;
  const mail = engine.nowFor(agentId);
  const held = answer.length + NOTE_GAP.length + (mail ? mail.text.length + NOTE_GAP.length : 0);
  const notices = knowledge.noticesFor(agentId, false, (text) => held + text.length <= mailConfig.deliveryChars);
  const beside = [mail?.text, notices?.text].filter(Boolean).join(NOTE_GAP);
  const waiting = waitingFor(room, agentId, tool, beside, mailConfig.deliveryChars);
  const note = [beside, waiting?.text].filter(Boolean).join(NOTE_GAP);
  if (!note) return answer;
  mail?.told();
  notices?.told();
  waiting?.told();
  return `${answer}\n\n${note}`;
}

/** Refuses an agent a seat of the room may not create: a seat of a role its creator's role does not list, or an agent that is no seat of the room (`role` undefined). */
function checkSpawn(engine: MailEngine, parentId: string | null, provider: string, role: string | undefined): void {
  const parent = parentId ? engine.seat(parentId) : undefined;
  if (!parent || (role !== undefined && maySpawn(parent.role, role))) return;
  const allowed = (SPAWN[parent.role] ?? []).join(", ") || "nothing";
  const what = role ? `a ${role} seat` : `an agent that is no seat of the room (provider ${provider})`;
  throw new Error(
    `seatwork: ${what} refused: a ${parent.role} may create only ${allowed}. Create only the roles your role allows, on the room's providers, and continue.`,
  );
}

/** Refuses the start of a seat in a project the budget holds; the room's own seats are in none. */
function checkBudget(operations: Operations, request: SeatLaunch): void {
  const seat = parseSeat(request.provider);
  if (!seat || inRoom(seat.role)) return;
  const project = projectRootOf(request.cwd);
  const held = operations.holdsProject(project);
  if (held) throw new Error(`seatwork: ${request.provider} refused: ${project} is held by the room's budget: ${held}`);
}

/** The room's loopback server: the hook's route, listening on the policy's port. */
function serve(room: RoomContext, hook: RoomHook, knowledge: Knowledge) {
  const routes = new RouteServer(serverToken(join(ROOM_MAIL, "token")));
  routes.route("gate", gateRoute(hook, knowledge, room));
  let port = room.policy.mail.port;
  let unbound: string | null = null;
  const started = routes
    .listen(port)
    .then((bound) => {
      port = bound;
      room.log(`the room's server on 127.0.0.1:${port}`);
    })
    .catch((error) => {
      unbound = errorText(error);
      room.log(`the room's server failed to listen on ${port}; no hook reaches the room: ${unbound}`);
    });
  return { routes, started, port: () => port, unbound: () => unbound };
}

/** A seat whose turn the app cut: one its session took is resumed like a passing fault, with nothing kept of its turns since its last finish, as the resume reports on its own, but the report it kept, which the resumed turn's finish sends, and what opened or cut into the cut turn, which that finish inherits; once the tries are used it leaves its round, clears any rotation whose handoff was cut (telling a different asker), and its Owner is told by mail, or the person by its line FAILED where no seat above reads it, the line waking the operator for a seat that is not its own; a turn another superseded goes on in that one. */
async function turnCut(
  room: RoomContext,
  agentId: string,
  why: TurnCut,
  wake: readonly Mail[],
  cutIn: readonly string[],
  startedAt: string | null,
): Promise<void> {
  const record = room.engine.seat(agentId);
  if (!record) {
    room.finishes.drop(agentId);
    return room.recovery.forget(agentId);
  }
  const prior = room.finishes.peek(agentId);
  const wakeIds = [...new Set([...(prior?.wake.map((mail) => mail.id) ?? []), ...wake.map((mail) => mail.id)])];
  const cutInFrom = [...new Set([...(prior?.cutInFrom ?? []), ...cutIn])];
  const since = earliestTime(prior?.startedAt, startedAt);
  const cause: CutCause = { wakeIds, ...(cutInFrom.length ? { cutInFrom } : {}), ...(since ? { since } : {}) };
  const cut = room.recovery.cut(agentId, why, Date.now(), cause);
  if (cut) room.finishes.drop(agentId);
  if (!cut || "retry" in cut) {
    if (cut) room.log(`the turn of ${agentId} was cut off when its session closed; the room resumes it`);
    return;
  }
  const to = room.engine.ownerOf(agentId);
  const asked = room.rotations.get(agentId);
  const abandonedRotation = asked && cut.abandoned?.wakeIds.includes(asked.mailId) ? asked : null;
  if (abandonedRotation) room.rotations.done(agentId);
  // a member of a round that will not report ends it, and its FAILED takes what the round held with it
  const left = room.gate.gone(agentId);
  room.operations.log(
    `turn of ${agentId} (${record.role}) failed (cut after ${cut.gaveUpAfter} tries): "its session closed in the middle of a turn"`,
    !to && !inRoom(record.role),
  );
  if (!to) {
    if (left) await room.engine.release(left.owner, left.round);
    const key = `${agentId}:${Date.now()}`;
    room.owed.set({ key, agentId, title: appTitle(record), what: "FAILED", at: new Date().toISOString() });
    await notifyFailed(
      room,
      agentId,
      key,
      `Its session closed in the middle of a turn (${cut.gaveUpAfter} times); work is stopped.`,
    );
  } else {
    await room.engine.post({
      from: fromRoom,
      to,
      priority: "blocking",
      signal: "FAILED",
      about: agentId,
      subject: `FAILED: ${seatLabel(record)}: its session closed in the middle of a turn, ${cut.gaveUpAfter} times`,
      body: "The room resumed it each time, and its work is stopped now: a mail to it starts it again, or archive it and brief a new seat.",
      needs: "decision",
      ...(left ? { round: left.round } : {}),
    });
  }
  if (abandonedRotation && abandonedRotation.by !== to)
    await rotationFailed(
      room,
      abandonedRotation.by,
      record,
      `its session closed in the middle of its handoff (${cut.gaveUpAfter} times)`,
    );
}

/** Starts again the failed seats whose retry has come due, a quota's mark reading the seat's quota first. */
async function resumeFailed(room: RoomContext): Promise<void> {
  await resumeDue(room.recovery, room.engine, Date.now(), room.log, {
    quota: room.quota,
    gaveUp: (agentId, why, taskSince) => quotaGaveUp(room, agentId, why, taskSince),
    noted: (retry) => quotaShown(room, retry),
  }).catch((error) => room.log(`resuming a failed seat did not work: ${String(error)}`));
}

/** A seat's turn completed on a sign-in: each seat waiting on a quota on the same CLI or ACP agent and model, whose turn failed before this one began, is resumed, the sign-in being shared. */
async function likeTurnWorked(room: RoomContext, end: TurnEnd, startedAt: string): Promise<void> {
  if (end.outcome.kind !== "completed") return;
  const row = rowOf(end.seat.provider);
  const began = Date.parse(startedAt);
  if (row === null || Number.isNaN(began)) return;
  const waiting = room.recovery
    .outages()
    .filter(
      (one) =>
        one.agentId !== end.seat.id && one.failedAt < began && rowOf(room.engine.seat(one.agentId)?.provider) === row,
    );
  if (waiting.length === 0) return;
  const live = await room.host.live();
  const model = live.get(end.seat.id)?.model ?? null;
  if (model === null) return;
  const now = Date.now();
  const woken = waiting.filter(
    (one) => live.get(one.agentId)?.model === model && room.recovery.wake(one.agentId, now, one.failedAt),
  );
  if (woken.length === 0) return;
  room.log(`a turn of ${end.seat.id} worked on its sign-in: ${woken.map((one) => one.agentId).join(", ")} resumed`);
  await resumeFailed(room);
  for (const one of woken) if (!room.recovery.holding(one.agentId)) await room.engine.deliver(one.agentId);
}

/** How the seat `reader` looks at a seat under it gone silent: its activity, where its role has Paseo's reader of it, else its line in seatwork_seats. */
function lookAt(room: RoomContext, reader: string): string {
  const role = room.engine.seat(reader)?.role ?? "";
  return (room.policy.paseoTools[role] ?? []).includes("get_agent_activity")
    ? "Read its activity (get_agent_activity)"
    : "Read its state, context and last signal in seatwork_seats";
}

/** Names to the seat above each seat whose running turn has brought no tool call, message or thought for `silentMinutes`, once a silence: it may be stuck, or in one long command; `told` holds the time each was last heard from when it was named. The app touches a seat at each event its turn streams, so its list is read once a pass, and only when a turn has been silent that long as far as the room has heard. */
async function nameSilentSeats(room: RoomContext, told: Map<string, number>): Promise<void> {
  const minutes = room.policy.room.recovery.silentMinutes ?? 0;
  if (minutes <= 0) return;
  for (const id of told.keys()) if (!room.running.has(id)) told.delete(id);
  const quiet = (heardAt: number) => room.awake.waited(heardAt) >= minutes * 60_000;
  const due = [...room.running.all()].filter(([, turn]) => quiet(turn.heardAt));
  if (!due.length) return;
  const live = await room.host.live();
  const now = Date.now();
  for (const [id, turn] of due) {
    room.running.heard(id, Date.parse(live.get(id)?.updatedAt ?? ""));
    const record = room.engine.seat(id);
    const owner = room.engine.parentOf(id);
    if (!record || !owner || told.get(id) === turn.heardAt || !quiet(turn.heardAt)) continue;
    const waited = room.awake.waited(turn.heardAt);
    const since = (at: number) => Math.max(now - at, waited);
    const silent = since(turn.heardAt);
    const awakeMinutes = Math.round(waited / 60_000);
    const gap =
      waited < silent && awakeMinutes > 0
        ? `, the last ${awakeMinutes} min of it since a gap in the room's clock, as when the computer sleeps`
        : "";
    told.set(id, turn.heardAt);
    await room.engine.post({
      from: fromRoom,
      to: owner,
      priority: "action",
      signal: "QUIET",
      about: id,
      subject: `QUIET: ${seatLabel(record)}: nothing new from it for ${Math.round(silent / 60_000)} min`,
      body: `No tool call, message or thought has come from its turn for that long${gap}; the turn began ${Math.round(since(Date.parse(turn.startedAt)) / 60_000)} min ago. It may be stuck, or in one long command. ${lookAt(room, owner)}, then let it run, or ${STOP} it.`,
      needs: "nothing",
    });
  }
}

/** The seats the app lists as running when the room did not see their turn begin, as after the plugin starts again in the middle of one: kept as running from the time the app names, the mail waiting for each then, and for a seat its background work holds, counted as not news. A seat with turns kept toward a finish that the app lists at rest finished while the room was down, as when the app restarted under the work that held it, and is reported now, once; one it no longer lists is dropped. One whose finish fails keeps it and keeps no other seat from its own; answers those, the only ones a later look, given them as `untold`, tries again. */
async function findRunning(room: RoomContext, untold: readonly string[] | null): Promise<string[]> {
  const live = await room.host.live();
  for (const [id, seat] of untold ? [] : live)
    if (seat.status === "running" && seat.turnStartedAt && room.engine.seat(id)) {
      room.running.found(id, seat.turnStartedAt);
      room.engine.markWaiting(id);
    }
  const failed: string[] = [];
  for (const id of room.finishes.open()) {
    if (untold && !untold.includes(id)) continue;
    const seat = live.get(id);
    if (!seat) room.finishes.drop(id);
    // a run its background work holds between turns counts mail waiting from here on, as one found in a turn does
    else if (seat.status === "running") {
      if (!untold) room.engine.markWaiting(id);
    } else
      await seatFinished(
        room,
        { id, provider: seat.provider, title: seat.title, cwd: seat.cwd, parentId: room.engine.parentOf(id) ?? null },
        lastTurnFailed(seat) ? { kind: "error", error: seat.error ?? "" } : { kind: "idle" },
      ).catch((error) => {
        if (!untold)
          room.operations.log(
            `the finish of ${id} was not told, and is tried again each minute: ${errorText(error)}`,
            false,
          );
        failed.push(id);
      });
  }
  return failed;
}

/** The room's timers: the look for due wake-ups each second, the minute's sweep and the collector, and the reloads of changed prompts, looked at once a start, at its first minute. */
function startTimers(
  room: RoomContext,
  gc: Collector,
  reloads: PromptReloads,
  catchUp: CatchUp,
): { stop(): void; keeping: Keeping } {
  const { engine, policy, log } = room;
  // a rotation left half-done by a stop of the plugin is said once, not repeated
  for (const [seat, asked] of room.rotations.interrupted) {
    const record = engine.seat(seat);
    if (record)
      void rotationFailed(
        room,
        asked.by,
        record,
        "the room stopped while it started the successor; seatwork_seats shows whether one stands",
      ).catch((error) => log(`the notice of an interrupted rotation was not sent: ${String(error)}`));
  }
  // the room's own seat is looked for at the first minute, then every few minutes, never on the app's poll
  const operator: Keeping = { at: 0, failed: null };
  const named = new Map<string, number>();
  let minutes = 0;
  let untold: string[] | null = null;
  const keep = () =>
    void keepOperator(
      {
        host: room.host,
        provider: () => enabledSeats().find((seat) => inRoom(seat.role))?.provider,
        fit: fitAt,
        folder: roomProjectDir(),
        waited: (at) => room.awake.waited(at),
        log,
      },
      room.operators,
      operator,
    ).catch((error) => log(`room: its own seat could not be kept: ${String(error)}`));
  let promptsLooked = false;
  const lookAtPrompts = () => {
    promptsLooked = true;
    void reloads.look().then(
      (reloaded) =>
        void (
          reloaded.length &&
          log(`reloaded ${reloaded.length} open seats on their changed prompt: ${reloaded.join(", ")}`)
        ),
      (error) => {
        log(`the open seats' prompts were not looked at: ${String(error)}`);
      },
    );
  };
  /** The minute's pass: the mail sweep, the due resumes and the look at what runs wait for the turns that ended unheard, as such a turn takes up the report its seat kept, ends the resume planned for one before it, and belongs to the finish of those kept before it. */
  const minute = () => {
    void room.operations.tick();
    if (!promptsLooked) lookAtPrompts();
    else void reloads.cold();
    if ((minutes += 1) % OPERATOR_EVERY_MINUTES === 1) keep();
    try {
      room.knowledge.tick();
    } catch (error) {
      log(`knowledge: the minute's pass failed: ${(error as Error).message}`);
    }
    void room.timeline.tick().catch((error) => log(`timeline: the minute's pass failed: ${String(error)}`));
    void catchUp.seedAll().catch((error) => log(`the places of the open seats' turns were not kept: ${String(error)}`));
    const caughtUp = catchUp.pass();
    void caughtUp.then(() => {
      void engine.sweep().catch((error) => log(`the mail sweep failed: ${String(error)}`));
      void resumeFailed(room);
    });
    if (untold === null || untold.length > 0)
      void caughtUp
        .then(() => findRunning(room, untold))
        .then(
          (failed) => (untold = failed),
          (error) => log(`the running seats were not listed: ${String(error)}`),
        );
    void nameSilentSeats(room, named).catch((error) => log(`silent seats were not looked at: ${String(error)}`));
    room.awake.waited(0);
    const expired = room.rotations.expired((at) => room.awake.waited(at), policy.room.rotation.answerMinutes);
    for (const [seat, asked] of expired) {
      const record = engine.seat(seat);
      if (record)
        void rotationFailed(room, asked.by, record, "it did not answer the handoff request in time").catch((error) =>
          log(`the notice of a failed rotation was not sent: ${String(error)}`),
        );
    }
  };
  const wake = () => void engine.wakeDue().catch((error) => log(`the look for due wake-ups failed: ${String(error)}`));
  const second = setInterval(() => timed("room", "the look for due wake-ups", log, wake), 1_000);
  const sweep = setInterval(() => timed("room", "the minute's pass", log, minute), 60_000);
  const collect = setInterval(() => void gc.run(), Math.max(1, policy.gc.everyMinutes) * 60_000);
  return {
    keeping: operator,
    stop() {
      clearInterval(second);
      clearInterval(sweep);
      clearInterval(collect);
    },
  };
}

/** An agent being created or just created: the agent creating it (null for none), its title and folder. */
interface NewAgent {
  parentId: string | null;
  title?: string | null;
  cwd: string;
}

/** The seat a rotation the room is starting replaces with `agent`: one under the same Owner, in the same folder, whose successor's title it bears. */
function predecessorOf(room: RoomContext, agent: NewAgent): SeatRecord | undefined {
  const { engine, rotations } = room;
  return engine
    .allSeats()
    .find(
      (old) =>
        rotations.get(old.agentId)?.state === "starting" &&
        engine.parentOf(old.agentId) === agent.parentId &&
        nextTitle(old.title) === agent.title &&
        old.cwd !== undefined &&
        realOrSelf(old.cwd) === realOrSelf(agent.cwd),
    );
}

/** Gives a new seat of a named role its name, its predecessor's or one no seat of its project the room still remembers held, a name and a number once all are, and has the app show it before the seat's task, its spec as a label. */
async function nameSeat(room: RoomContext, record: SeatRecord): Promise<void> {
  const { engine } = room;
  const name =
    record.name ??
    (await room.draws.run(async () => {
      const taken = engine
        .allSeats()
        .filter((one) => one.agentId !== record.agentId && one.project === record.project)
        .flatMap((one) => (one.name ? [one.name] : []));
      const drawn = drawName(new Set(taken));
      const now = engine.seat(record.agentId);
      if (now) engine.rememberSeat({ ...now, name: drawn });
      return drawn;
    }));
  try {
    await room.host.renameSeat(record.agentId, shownTitle(name, record.title), {
      ...(record.spec ? { [SPEC_LABEL]: record.spec } : {}),
    });
  } catch (error) {
    room.log(`the app was not given the name ${name} of ${record.agentId}: ${errorText(error)}`);
  }
}

/** The project a new seat is fixed in: a successor the room is starting takes its predecessor's, any other the one its folder lies in, which under a project seat must be that seat's; why not where it may not be placed. */
function placementOf(room: RoomContext, agent: NewAgent): ReturnType<MailEngine["placement"]> {
  const predecessor = predecessorOf(room, agent);
  return predecessor ? { project: predecessor.project } : room.engine.placement(agent.parentId, agent.cwd);
}

/** Refuses a seat whose folder lies outside its creator's project, or whose project cannot be told. */
function checkPlaced(provider: string, placed: ReturnType<MailEngine["placement"]>): void {
  if (!("refused" in placed)) return;
  throw new Error(
    placed.unread
      ? `seatwork: ${provider} refused: ${placed.refused}. Open it again once it can be read.`
      : `seatwork: ${provider} refused: its folder is outside your project: ${placed.refused}. Create it in your project's folder, or in a git worktree of your project, and continue.`,
  );
}

/** A new seat of the room, its start held to the spawn rules and its project at its create: the room remembers it with its spec, what its creator asked for, the marks of the prompt composed for it, measured then against the decisions in force, and the MCP servers the app saved with it, a worktree the room made where it starts is bound to it, the room notes where it starts, and a seat of a named role is named. A project refused here means projects.json changed since its start was held to it. */
async function seatCreated(
  room: RoomContext,
  agent: SeatEvent,
  { asked, spec, mcp }: Pick<SeatRecord, "asked" | "spec" | "mcp"> = {},
): Promise<void> {
  const seat = parseSeat(agent.provider);
  if (!seat) return;
  // its project is fixed here, once: a successor the room is starting takes its predecessor's
  const predecessor = predecessorOf(room, agent);
  const placed = predecessor ? { project: predecessor.project } : room.engine.placement(agent.parentId, agent.cwd);
  if ("refused" in placed) room.log(`${agent.id} is fixed in no project: ${placed.refused}`);
  const record: SeatRecord = {
    agentId: agent.id,
    parentAgentId: agent.parentId,
    role: seat.role,
    provider: seat.provider,
    title: agent.title,
    cwd: agent.cwd,
    project: "refused" in placed ? null : placed.project,
    ...room.reloads.startMarks(agent.id, () =>
      promptMarks({ provider: seat.provider, title: agent.title, cwd: agent.cwd, spec }, room.policy, (cwd, role) =>
        room.knowledge.promptFor(cwd, role),
      ),
    ),
    ...(spec ? { spec } : {}),
    ...(asked ? { asked } : {}),
    ...(mcp ? { mcp } : {}),
    // a successor goes on under its predecessor's name
    ...(predecessor?.name ? { name: predecessor.name } : {}),
    // a seat another opened starts on that seat's brief; a successor's rotation names the room as it records it
    ...(agent.parentId !== null ? { opener: agent.parentId } : {}),
  };
  room.engine.rememberSeat(record);
  room.reloads.standing(agent.id);
  // a worktree the room made belongs to the seat that starts in it
  try {
    const works = room.works.existing(record.project);
    if (works?.worktreeOf(agent.cwd)?.folder === agent.cwd) works.bindSeat(agent.cwd, agent.id);
  } catch (error) {
    room.log(`the worktree ${agent.cwd} was not bound to ${agent.id}: ${errorText(error)}`);
  }
  room.operations.cards.created(agent.id, predecessor?.agentId ?? null);
  try {
    await room.acceptance.started(agent.id, agent.cwd);
  } catch (error) {
    room.log(`the room did not note where a seat starts: ${String(error)}`);
  }
  if (named(seat.role)) await nameSeat(room, record);
}

/** The name a project is registered under, or its folder's where none is. */
const projectName = (root: string): string =>
  loadRegistry()?.projects.find((project) => project.cwd === root)?.name ?? basename(root);

/** What of its project's own config, as a new seat's agent CLI reads it in the seat's folder, works against the room: kept in the project's home for the screen, and what of it was never told, or told otherwise, mailed once to the seat that watches the project, where one is open yet; the seat is created whatever it finds. */
async function warnProjectConfig(
  room: RoomContext,
  configs: Map<string, ProjectConfig>,
  agentId: string,
): Promise<void> {
  const record = room.engine.seat(agentId);
  const seat = parseSeat(record?.provider ?? "");
  if (!record?.project || !record.cwd || !seat || narrates(seat.role)) return;
  const home = projectHomeOf(record.project);
  if (!home) return;
  const config = configs.get(home) ?? new ProjectConfig(home);
  configs.set(home, config);
  const roomSkills = new Set(ROLES.flatMap((role) => roleSkillNames(role)));
  const scanned = scanProjectConfig(record.cwd, seat.harness, room.policy, roomSkills);
  config.found(record.cwd, seat.harness, scanned.slice(0, PROJECT_CONFIG.mostFindings));
  const watcher = room.timeline.watcherOf(record.project);
  const fresh = watcher ? config.untold() : [];
  config.told(fresh);
  config.save();
  if (!watcher || !fresh.length) return;
  const name = projectName(record.project);
  await room.engine.post({
    from: fromRoom,
    to: watcher,
    priority: "action",
    signal: "PROJECT CONFIG",
    subject: `PROJECT CONFIG: ${fresh.length === 1 ? findingLine(fresh[0]) : `${fresh.length} keys of ${name}'s own config work against the room`}`,
    body: [
      ...(fresh.length > 1 ? fresh.map((finding) => `- ${findingLine(finding)}`) : []),
      "Their agent CLI reads the project's files; the room only warns. Tell your Owner, whose project it is.",
    ].join("\n"),
    needs: "nothing",
  });
}

/** An archived seat: what the room held for it is released, the rounds it was in or opened end, and whoever waited on it is told. */
async function seatArchived(room: RoomContext, gc: Collector, seat: SeatEvent): Promise<void> {
  const { engine } = room;
  const id = seat.id;
  engine.archived(id);
  room.owed.clear(id);
  room.cutOpens.closed(id);
  try {
    engine.settleAsksOf(id);
  } catch (error) {
    room.log(`the asks ${id} sent were not settled: ${String(error)}`);
  }
  room.mailedUp.delete(id);
  room.recovery.forget(id);
  // a rotation archives the seat it replaced itself, once the successor stands, and ends itself
  const asked = room.rotations.get(id);
  const replaced = asked?.state === "starting";
  if (!replaced) room.rotations.done(id);
  if (!replaced) room.operations.cards.archived(id);
  if (asked && !replaced && engine.seat(asked.by))
    await engine
      .post({
        from: fromRoom,
        to: asked.by,
        priority: "action",
        signal: "ROTATION FAILED",
        about: id,
        subject: `ROTATION FAILED: ${seat.title ?? id} was archived before its handoff`,
        body: `The seat you asked to replace was archived before it wrote its handoff. Nothing was started for it; brief a new seat if its work still matters.${recordNote(room, engine.seat(id))}`,
        needs: "nothing",
      })
      .catch((error) => room.log(`the notice of a failed rotation was not sent: ${String(error)}`));
  try {
    await leaveRound(room, id);
    await endRounds(room, id, true);
  } finally {
    // what the room held for the seat goes even when the step before failed
    await gc.onArchived(id);
  }
}

/** A seat waits for a permission: no mail for now is sent into its turn, as the app's send would deny the permission, until the permission is answered or the turn ends, though a stop order still goes and ends the turn; and its Owner is asked to answer, where the route up is open, and given the ids its answer takes. That mail is stored before anything here is awaited: the app may tell the answer as soon as it has asked, and an answer settles only a mail stored before it. */
async function permissionAsked(room: RoomContext, agent: SeatEvent, request: unknown): Promise<void> {
  const { engine } = room;
  const requestId = (request as { id?: unknown } | null)?.id;
  room.running.asks(agent.id, typeof requestId === "string" ? requestId : "");
  const seat = parseSeat(agent.provider);
  const parentId = engine.parentOf(agent.id) ?? agent.parentId;
  const parent = parentId ? engine.seat(parentId) : undefined;
  // where the route up is off, the parent looks at the room instead of being told
  if (!seat || !parent || !routeOpen(seat.role, parent.role)) return;
  const ids = `agentId ${agent.id}${typeof requestId === "string" ? `, requestId ${requestId}` : ""}`;
  await engine.post({
    from: { agentId: agent.id, role: seat.role },
    to: parent.agentId,
    priority: "blocking",
    signal: "PERMISSION",
    subject: `PERMISSION: ${seat.role} ${agent.title ?? agent.id} is waiting for approval`,
    body: JSON.stringify(request).slice(0, 2000),
    needs: "decision",
    why: `the seat is stopped until someone answers with ${answeredWith("PERMISSION")} (${ids})`,
  });
}

/** The newest seat of a project the app still has open that has no Owner inside it, its narrator aside. */
function topSeatOf(engine: MailEngine, project: string): string | null {
  const inside = (id: string | null) => id !== null && engine.projectOf(id) === project;
  return (
    engine
      .allSeats()
      .findLast(
        (seat) =>
          inside(seat.agentId) &&
          engine.isOpen(seat.agentId) &&
          !inside(engine.parentOf(seat.agentId)) &&
          !narrates(seat.role),
      )?.agentId ?? null
  );
}

/** A local skill's refusal as the operator's tool gives it. */
function refusedAs<T>(act: () => T): T {
  try {
    return act();
  } catch (error) {
    if (error instanceof SkillRefused) throw new OperationsRefused(error.message);
    throw error;
  }
}

/** The room's operations: its log and incidents told to the room's own seats, the policy those seats tune, and the budget of each project. */
function startOperations(
  policy: RuntimePolicy,
  version: string,
  seams: readonly string[],
  operators: ReadonlySet<string>,
  room: () => RoomContext,
): Operations {
  const budgetNow = followOwned(policy);
  return new Operations({
    dir: OPERATIONS_DIR,
    cards: {
      seat: (id) => {
        const { engine } = room();
        const seat = engine.seat(id);
        return seat
          ? {
              role: seat.role,
              parent: engine.parentOf(id) ?? null,
              project: seat.project ?? seat.cwd ?? null,
              provider: seat.provider,
              spec: seat.spec ?? null,
              promptMark: seat.prompt ?? null,
            }
          : null;
      },
      roomMark: (id) => {
        const seat = room().engine.seat(id);
        const root = room().engine.projectOf(id);
        return (seat && roomMark(seat, policy, root ? projectSwitches(root) : undefined)) ?? null;
      },
      version,
      seams,
      timeline: (project) => room().timeline.modeAt(project),
      wakes: (project, leads, since, most) => room().timeline.wakesAbout(project, leads, since, most),
    },
    busyTimeoutMs: policy.room.work.busyTimeoutMs,
    policy: () => (budgetNow(), policy as unknown as Record<string, unknown>),
    persist: (path, value) => writePolicyKey(POLICY_FILE, path, value),
    operators: () => [...operators],
    mail: (to, signal, subject, body, more) =>
      room().engine.post({
        from: fromRoom,
        to,
        priority: "action",
        signal,
        subject,
        body,
        needs: "nothing",
        ...more,
      }),
    // the room's own seats are in no project a cap reaches
    projectOf: (seat) => (inRoom(room().engine.seat(seat)?.role) ? null : room().engine.projectOf(seat)),
    topSeat: (project) => topSeatOf(room().engine, project),
    lifted: () => room().engine.sweep(),
    registered: (project) => {
      const registry = loadRegistry();
      return registry !== null && findProject(registry, project) !== null;
    },
    skills: {
      add: (by, args) =>
        refusedAs(() =>
          addSkill({
            role: String(args.role ?? ""),
            name: String(args.name ?? ""),
            files: (args.files ?? {}) as Record<string, string>,
            source: (args.source ?? {}) as SkillSource,
            why: String(args.reason ?? ""),
            by,
          }),
        ),
      remove: (role, name) => refusedAs(() => removeSkill(role, name)),
      list: listSkills,
    },
    readings: {
      knowledge: () => room().knowledge.reading(),
      skills: () => room().operations.skillReading(roleSkillNames, ROLES),
      mail: () =>
        roomStats(
          1,
          (since) => room().engine.posted(since),
          (since) => mailHealth(room(), since),
        ).split("\n"),
      seats: () => ({ retrying: room().recovery.waiting() }),
    },
    vitals: new Vitals(undefined, () => ({ "mail waiting": room().engine.backlog() })),
    echo: (line) => console.log(`seatwork: ${line}`),
  });
}

/** The variables naming a seat's temporary folder: TMPDIR, and on Windows also TEMP and TMP, which its programs read there. */
export function tempEnv(dir: string, platform: NodeJS.Platform = process.platform): Record<string, string> {
  return platform === "win32" ? { TMPDIR: dir, TEMP: dir, TMP: dir } : { TMPDIR: dir };
}

/** Starts the room on this machine's files, which are this version's, on a daemon that advertises `seams`: its districts, its loopback server and its timers; `addSeats` sets up seats the room lacks, as the app's own setup does, and `reread` has the app read again the seats whose home the room laid anew, which it may have read without one; `changed` hears each change of what the app's open screens show. */
export function startRoom(input: {
  host: Host;
  quota: QuotaReader;
  version: string;
  seams: readonly string[];
  addSeats(providers: string[]): Promise<void>;
  reread(providers: string[]): void;
  changed: Changed;
}): Room {
  const { host, version } = input;
  // the room home holds mail bodies and copies of the user's harness config: its owner only
  chmodSync(ROOM_HOME, 0o700);
  mkdirSync(ROOM_MAIL, { recursive: true });
  mkdirSync(roomProjectDir(), { recursive: true });
  const policy = loadPolicy();
  let operations: Operations | undefined;
  // every line of the room's log goes through its operations, to be kept and read for trouble; one said before they stand waits for them
  const early: string[] = [];
  const log = (message: string) => {
    if (operations) return operations.log(message);
    console.log(`seatwork: ${message}`);
    early.push(message);
  };
  const made = buildRuntimes(policy, version);
  if (made.length) input.reread(made);

  const engine = new MailEngine(host, policy.mail, log, {
    rootOf: projectRootOf,
    homeOf: projectHomeOf,
    projectsAt: (project) => (project === "all" ? registeredRoots() : projectsNamed(project)),
    mailChars: policy.room.params.mailChars,
  });
  // rounds are kept in memory: what one held before this start goes before any mail is handed
  const released = engine.releaseRounds();
  const knowledge = startKnowledge(engine, policy, () => room, log, input.changed);
  engine.appendix = (agentId, most) => knowledge.appendix(agentId, most);
  /** The decisions in force for a seat, null for a role told none; undefined where they cannot be read now. */
  const inForce = (seat: SeatRecord): DecisionsBlock | null | undefined => {
    if (toldOf(seat.role).length === 0) return null;
    return seat.cwd ? knowledge.blockFor(seat.cwd, seat.role) : undefined;
  };
  const cliCapabilities = (seat: Pick<SeatRecord, "provider">) => {
    const parsed = parseSeat(seat.provider);
    return parsed && capabilitiesOf(cliOf(parsed));
  };
  /** Whether a seat about to be created is given its page on its session's load alone. */
  const pageOnLoadAlone = (seat: Seat | null): boolean => {
    const role = seat?.agent ? acpAgent(seat.agent)?.role : undefined;
    return role?.channel === "meta" && role.onLoadOnly === true && input.seams.includes(fork.acpSystemPromptOnLoad);
  };
  // read from how the seat was created, never from the daemon's seams now: a daemon that lost the seam still replaces its page
  const stacksPage = (seat: Pick<SeatRecord, "provider" | "replacesPageOnLoad">) =>
    cliCapabilities(seat)?.pageStacksOnReload === true && seat.replacesPageOnLoad !== true;
  const reloads = new PromptReloads({
    host,
    engine,
    /** A seat's prompt in force, with the decisions in force as a new seat's has them. */
    prompt: (seat) => {
      const block = inForce(seat);
      if (block === undefined) return undefined;
      const now = promptInForce(seat, policy, () => block?.text ?? null);
      const laid = toldOf(seat.role).length > 0 ? { laid: decisionsMark(block?.text ?? null) } : {};
      const table = tableInForce(seat, policy);
      return (
        now && {
          mark: now.mark,
          base: now.base,
          tools: now.tools,
          page: now.page,
          ...laid,
          ...(table ? { table: table.mark } : {}),
          text: () => now.text,
        }
      );
    },
    table: (seat) => tableInForce(seat, policy),
    takesPage: (seat) => cliCapabilities(seat)?.pageLaidAgain === true || seat.replacesPageOnLoad === true,
    stacksPage,
    // where decisions are off at the seat's project none is in force, so a project turned on, off or back to the room's is followed as a recorded decision is
    decisions: (seat) => {
      if (toldOf(seat.role).length === 0) return undefined;
      const block = inForce(seat);
      return block === undefined
        ? undefined
        : {
            mark: decisionsMark(block?.text ?? null),
            laid: block?.details.map((one) => one.decision.id) ?? [],
            parts: () => notesOf(block),
          };
    },
    log,
  });
  const acceptance = startAcceptance(engine, policy, () => room, log);
  const hook = startHook(engine, policy, log);
  const operators = new Set<string>();
  operations = startOperations(policy, version, input.seams, operators, () => room);
  for (const line of early.splice(0)) operations.log(line);
  engine.holds = (seat) => operations.holds(seat);
  engine.stored = (mail, deliveries, about) => {
    operations.cards.posted({ sender: mail.sender, signal: mail.signal, about, deliveries });
    // mail that waits for a seat shows on the room screen as held
    input.changed("status");
  };
  engine.expired = () => input.changed("status");
  engine.refused = (seat, code) => operations.cards.refused(seat, code);
  const running = new RunningTurns();
  const finishes = new Finishes(
    join(ROOM_HOME, "finishes.json"),
    join(ROOM_HOME, "finishes-at-work.json"),
    join(ROOM_HOME, "finishes-left.json"),
    log,
  );
  const heard = new HeardTurns(join(ROOM_HOME, "heard-turns.json"), log);
  engine.runs = (seat) => running.has(seat) || finishes.atWork(seat);
  engine.steers = (seat) => {
    // the app's send into a turn denies the permission the turn waits on
    if (running.asking(seat)) return false;
    const parsed = parseSeat(engine.seat(seat)?.provider);
    return parsed !== null && steersIn(capabilitiesOf(cliOf(parsed)));
  };
  // a seat waiting on the model service or cut off takes only the room's resume until a turn of it works: a turn that fails would spend its mail, and its kept report waits for that turn's end
  engine.waits = (seat) => room.recovery.holding(seat);
  const awake = new Awake();
  const timeline = startTimeline({
    host,
    engine,
    knowledge,
    operations,
    policy,
    awake,
    log,
    taskOf: (seat) => taskOf(room, seat),
  });
  const configs = new Map<string, ProjectConfig>();
  const waitingChanged = () => {
    input.changed("waiting");
    input.changed("status");
  };
  const room: RoomContext = {
    host,
    policy,
    version,
    log,
    engine,
    // a follow-up from before names were kept is named by its seat, or the newest seat of its task, while the room still holds one
    works: new WorkStores(
      policy.room.work,
      projectHomeOf,
      log,
      (seat) =>
        seatShown(
          room,
          engine.seat(seat)
            ? seat
            : (engine.allSeats().findLast((one) => taskOf(room, one.agentId) === seat)?.agentId ?? seat),
        ),
      (root) => input.changed("followups", root),
    ),
    rounds: new Rounds(join(ROOM_HOME, "rounds.json"), log),
    seatRounds: new SeatRounds(join(ROOM_HOME, "seat-rounds.json"), log),
    taskKeys: new TaskKeys(join(ROOM_HOME, "task-keys.json"), log),
    gate: new ReviewGate(),
    // the word to the seat above of a seat's outage is taken back unread when the outage ends first
    recovery: new Recovery(
      join(ROOM_HOME, "recovery.json"),
      policy.room.recovery,
      (told) => {
        try {
          engine.withdraw(told.to, told.mail, "the seat no longer waits on its quota");
        } catch (error) {
          log(`mail: the quota word #${told.mail} to ${told.to} was not withdrawn: ${String(error)}`);
        }
      },
      waitingChanged,
      log,
    ),
    quota: input.quota,
    running,
    awake,
    finishes,
    rotations: new Rotations(join(ROOM_HOME, "rotations.json"), log),
    draws: new Draws(),
    owed: new OwedList(join(ROOM_HOME, "owed.json"), waitingChanged, (id) => room.recovery.stoppedReset(id), log),
    acceptance,
    knowledge,
    operations,
    timeline,
    operators,
    mailedUp: new Map(),
    lastUsage: new Map(),
    briefs: new Map(),
    reloads,
    cutOpens: new CutOpens(),
    addSeats: input.addSeats,
    // a start the app has not made within its own time is not on its way
    hasPendingSpawnUnder: (ancestor) => {
      const since = Date.now() - callLimits.startSeconds * 1000;
      return [...asked.values()].some(
        (one) =>
          one.at >= since &&
          one.parent !== null &&
          (one.parent === ancestor || engine.isAncestor(ancestor, one.parent)),
      );
    },
  };

  engine.quota = room.recovery;
  const asked = new Map<string, Pick<SeatRecord, "asked" | "spec" | "mcp"> & { parent: string | null; at: number }>();
  /** The MCP servers a seat opens with beside those the app saved with it: its role's present ones, less every name it saved, as the room recorded them at its creation or, for a seat an earlier version created, as the app's files hold them; none where they cannot be known, so it opens on its saved ones alone. What it is given anew or no more is logged, and kept with its record. */
  const serversAt = (agentId: string, role: string): Record<string, SeatMcpServer> => {
    const record = engine.seat(agentId);
    const starting = record ? undefined : asked.get(agentId);
    const known = record?.mcp ?? starting?.mcp;
    let saved = known?.saved;
    if (!saved) {
      const read = host.savedServers(agentId);
      if ("unknown" in read) {
        log(
          `mcp: ${agentId} opens with no server of its role added: what the app saved with it cannot be known: ${read.unknown}`,
        );
        return {};
      }
      saved = read.names;
    }
    const servers = openingServers(roleMcp(policy.mcp, role, log), saved);
    const given = Object.keys(servers);
    const before = known?.given ?? [];
    const gained = given.filter((name) => !before.includes(name));
    const lost = before.filter((name) => !given.includes(name));
    // a seat's first opening, at its creation, had no opening before it to differ from
    if (!starting && (gained.length || lost.length))
      log(
        `mcp: ${agentId} opens with ${[
          ...(gained.length ? [`${gained.join(", ")} given anew`] : []),
          ...(lost.length ? [`${lost.join(", ")} no more`] : []),
        ].join(" and ")}`,
      );
    if (starting) starting.mcp = { saved, given };
    else if (record && (!record.mcp || gained.length || lost.length))
      engine.rememberSeat({ ...record, mcp: { saved, given } });
    return servers;
  };
  knowledge.follow = {
    decided: (agentId, before, recorded) => reloads.changed(agentId, before, recorded),
    compacted: (agentId) => reloads.compacted(agentId),
    laidOf: (agentId) => reloads.laidOf(agentId),
    owed: (agentId, opening) => reloads.owed(agentId, opening),
  };
  // the table's note rides only the text that opens a turn, never a call inside one
  knowledge.alsoTells = (agentId, opening) =>
    [timeline.ridingAt(agentId, opening), opening ? reloads.tableOwed(agentId) : null].filter((one) => one !== null);
  reloads.reckon();
  /** The seats the room holds open. */
  const openSeatIds = () =>
    engine
      .allSeats()
      .filter((seat) => engine.isOpen(seat.agentId))
      .map((seat) => seat.agentId);
  /** The tasks of the seats the room holds open. */
  const openOwnerTasks = () => [...new Set(openSeatIds().map((id) => room.taskKeys.of(id)))];
  /** The gone writers whose hand-in no verdict judged and whose Owner, open, may still judge it. */
  const retainedWriters = () =>
    acceptance.unjudgedWriters(openOwnerTasks()).filter((writer) => {
      const parent = engine.parentOf(writer);
      return parent !== null && engine.isOpen(parent);
    });
  /** What the room and each district hold for an archived seat goes: its rounds, usage, brief and records. */
  const forget = (agentId: string) => {
    // the rounds of a task go with its last seat, not with one that a successor replaced
    const task = room.taskKeys.forget(agentId);
    if (task) room.rounds.forget(task);
    room.seatRounds.forget(agentId);
    room.lastUsage.delete(agentId);
    room.quota.forget(agentId);
    room.briefs.delete(agentId);
    acceptance.forget(agentId);
    knowledge.forget(agentId);
    operations.forget(agentId);
    timeline.forget(agentId);
    operators.delete(agentId);
    reloads.forget(agentId);
    asked.delete(agentId);
    finishes.forget(agentId);
    heard.forget(agentId);
    engine.unmarkWaiting(agentId);
  };
  const scratch = new Scratch({
    host,
    awaitsVerdict: (seat, open) => {
      // an open seat whose key is lost would be asked for under the wrong task
      if (room.taskKeys.incomplete) throw new Error("task keys were not read whole");
      return acceptance.awaitsVerdict(seat, [...new Set(open.map((id) => room.taskKeys.of(id)))]);
    },
    floorGiB: policy.gc.scratchFreeFloorGiB,
    log,
  });
  const gc = new Collector(
    host,
    engine,
    policy.gc,
    log,
    forget,
    retainedWriters,
    scratch,
    policy.mail.keepDays,
    policy.mail.expireUnreadDays,
    [
      { what: "seat starts", expire: (before) => acceptance.expire(before, openSeatIds(), retainedWriters()) },
      { what: "acceptance worktrees", expire: (before) => acceptance.expireControls(before) },
      {
        what: "verdict records (accepts, hand-ins)",
        expire: () => acceptance.expireGates(new Date(), openOwnerTasks()),
      },
      { what: "knowledge record", expire: () => knowledge.expire(openSeatIds()) },
      { what: "closed decisions", expire: () => knowledge.expireDecisions() },
      { what: "task rounds", expire: (before) => room.rounds.expire(before, new Set(openOwnerTasks())) },
      { what: "seat rounds", expire: (before) => room.seatRounds.expire(before, new Set(openSeatIds())) },
      { what: "task keys", expire: () => room.taskKeys.expire((seat) => engine.seat(seat) !== undefined) },
      {
        what: "closed follow-ups",
        keepDays: KEEP_CLOSED_FOLLOWUPS_DAYS,
        expire: (before) => room.works.expire(before, engine.swept()),
      },
      { what: "operations rows (log, spend, holds)", expire: () => operations.expire() },
      // a card open past its days is closed stale first
      {
        what: "run cards (with their seats and counts)",
        expire: () => operations.cards.expire(),
      },
      {
        what: "timeline (lines, wakes, turns waiting, lines waiting for unread reports)",
        expire: () => timeline.expire(),
      },
      { what: "worktree folders the app had left on disk", went: "are removed", expire: () => finishWorktrees(room) },
    ],
  );
  // set before the first pass, so a turn the reports released at the start open is handed what any turn opens with
  engine.opensWith = (agentId) => openSeatsText(room, agentId);
  const served = serve(room, hook, knowledge);
  let stopping = false;
  /** Tells the seat above of the turns of a seat that ended unheard, as their own finish would have, before one that was stopped or cut joins them: a run sends up what its last turn does, and that one sends nothing; the next turn having begun, nothing of them waits on the Owner. */
  const unheardTold = async (agentId: string): Promise<void> => {
    if (!finishes.peek(agentId)?.unheard) return;
    const live = await host.seat(agentId).catch(() => null);
    if (!live || stopping) return;
    const { provider, title, cwd } = live;
    const seat = { id: agentId, provider, title, cwd, parentId: engine.parentOf(agentId) ?? null };
    await seatFinished(room, seat, { kind: "idle" });
    room.owed.turnStarted(agentId);
  };
  /** Takes an ended turn of a seat, the room's texts among its `prompts`, and keeps its `place`, once the app has shown the seat; false for one left to the next start, the room stopping meanwhile, which finds only one with a place, of a seat the room keeps one of. */
  const turnTaken = async (
    end: TurnEnd,
    startedAt: string,
    prompts: RoomPrompt[],
    place: TurnPlace | null,
  ): Promise<boolean> => {
    const { id } = end.seat;
    if (end.outcome.kind === "canceled") await unheardTold(id);
    const live = await host.seat(id).catch(() => null);
    if (stopping && place && heard.leaves(id, place)) return false;
    turnEnded(room, end, startedAt, prompts, live);
    if (place) heard.ended(id, place);
    await likeTurnWorked(room, end, startedAt).catch((error) =>
      log(`the seats waiting on the sign-in of ${id} were not looked at: ${String(error)}`),
    );
    return true;
  };
  /** Takes a seat come to rest. */
  const rested = async (seat: SeatEvent, finish: Finish): Promise<void> => {
    running.ended(seat.id);
    engine.unmarkWaiting(seat.id);
    await reloads
      .finished(seat.id)
      .catch((error) => log(`the changed prompt of ${seat.id} was not reloaded: ${String(error)}`));
    await seatFinished(room, seat, finish);
  };
  const catchUp = new CatchUp(room, heard, {
    turnEnded: (end, turn) => turnTaken(end, turn.startedAt, turn.prompts, turn.place),
    finished: rested,
  });
  const timers = startTimers(room, gc, reloads, catchUp);
  for (const seat of released)
    void engine.deliver(seat).catch((error) => log(`a report released at the start did not go: ${String(error)}`));
  const ownedNow = followOwned(policy);
  const pending = new Set<Promise<unknown>>();
  /** Work an event of the app or a seat's tool call started, kept until it ends so the room's stop waits for it. */
  const tracked = <T>(work: Promise<T>): Promise<T> => {
    const done = () => void pending.delete(work);
    pending.add(work);
    work.then(done, done);
    return work;
  };
  const call = roomTools(room);

  return {
    policy,
    async launch(request) {
      await served.started;
      const unbound = served.unbound();
      if (unbound)
        throw new Error(
          `seatwork: the room's server could not listen on 127.0.0.1:${served.port()} (${unbound}); no seat starts until the room is started again`,
        );
      const seat = parseSeat(request.provider);
      checkSpawn(engine, request.parentId, request.provider, seat?.role);
      checkPlaced(request.provider, placementOf(room, request));
      checkBudget(operations, request);
      ownedNow();
      const launched = await launch(request, policy, log);
      // the decisions in force its role's prompt carries reach a seat at its start, whoever opens it
      const decisions = narrates(seat?.role) ? null : knowledge.promptFor(request.cwd, seat?.role);
      if (decisions) launched.systemPrompt = `${launched.systemPrompt}\n\n${decisions}`;
      const onLoadAlone = pageOnLoadAlone(seat);
      if (onLoadAlone) launched.acp = { systemPromptMetaOnLoadOnly: true };
      reloads.composedFor(request.agentId, {
        ...promptMarks({ ...request, title: request.title ?? null }, policy, () => decisions),
        ...(onLoadAlone ? { replacesPageOnLoad: true } : {}),
      });
      // a seat told nothing of the room keeps none of its creator's servers: one, under any name, could carry the creator's own authority
      const role = seat ? roleMcp(policy.mcp, seat.role, log) : {};
      const saves = unaware(seat?.role) ? [] : request.mcpServers.filter((name) => !Object.hasOwn(role, name));
      if (asked.size >= ASKED_MOST) asked.delete(asked.keys().next().value!);
      asked.set(request.agentId, {
        ...(request.systemPrompt ? { asked: request.systemPrompt } : {}),
        ...(request.spec ? { spec: request.spec } : {}),
        mcp: { saved: saves, given: [] },
        parent: request.parentId ?? null,
        at: Date.now(),
      });
      return { ...launched, saves };
    },
    ownAgent(provider, parentId) {
      checkSpawn(engine, parentId, provider, undefined);
      return ownAgentMode(provider, policy);
    },
    /** A seat opens: a runtime home removed since it started is built again first, and all it is given is kept with it, so one the app reopens while the room is down still runs on its homes and, once the room is back, with its hook, whose address holds across a reload; each opening lays it all anew, with its role's MCP servers as the policy has them now. */
    opened(agentId, provider, cwd) {
      const seat = parseSeat(provider);
      if (!seat) return null;
      gc.seatOpens(agentId, provider);
      if (inRoom(seat.role)) operators.add(agentId);
      ensureRuntime(seat, policy);
      trustSeatFolder(seat, cwd, policy.codex.projectTrust);
      // what an ACP agent writes into a seat's folder stays out of its commits, by the clone's own exclude
      if (seat.agent)
        try {
          keepOutOfCommits(seat.agent, cwd);
        } catch (error) {
          room.log(`the local exclude of ${cwd} was not written for ${agentId}: ${errorText(error)}`);
        }
      // a temporary directory per seat: one seat's cleanup cannot take another seat's files
      const env = {
        ...envFor(seat, policy),
        ...tempEnv(scratch.folderFor(agentId)),
        ...(seat.harness === "claude" ? { [SKILLS_ENV]: claudeSkillsList(seat.role) } : {}),
        ...hook.env(agentId, served.routes.routeUrl(served.port(), "gate")),
      };
      ownedNow();
      return { env, persist: Object.keys(env), mcpServers: serversAt(agentId, seat.role) };
    },
    /** A seat's tool call; once the room stops, none starts, and the seat is told to call again. */
    callTool(name, args, me, signal) {
      if (stopping) return Promise.reject(new Error(`${name}: the room is restarting; call it again in a moment`));
      return tracked(call(name, args, me, signal).then((answer) => withToldNow(room, knowledge, me, name, answer)));
    },
    created(agent) {
      const own = asked.get(agent.id);
      asked.delete(agent.id);
      if (parseSeat(agent.provider)) heard.opened(agent.id);
      return tracked(
        seatCreated(room, agent, own).then(() =>
          warnProjectConfig(room, configs, agent.id).catch((error) =>
            room.log(`the project config of ${agent.id} was not read: ${errorText(error)}`),
          ),
        ),
      );
    },
    /** A turn of a seat began: each turn is kept on record but a narrator's, the timeline's to read, and a seat's turns kept to the bound go to it now; the districts that read a seat's work from its start are told only of a turn that opens it, not one its background work woke, and acceptance never of a narrator's. */
    async turnStarted(seat, turn, appTurn) {
      const missed = catchUp.before(seat.id, appTurn);
      if (missed) await missed;
      void catchUp.seed(seat.id, appTurn);
      if (!running.started(seat.id, turn)) return;
      const opens = finishes.began(seat.id);
      finishes.handOver(seat.id, (records) => handOver(room, seat.id, records, turn.startedAt));
      reloads.turnStarted(seat.id);
      const narrator = narrates(parseSeat(seat.provider)?.role);
      if (!narrator) knowledge.turnStarted(seat.id);
      if (!opens) return;
      engine.markWaiting(seat.id);
      operations.cards.turnStarted(seat.id);
      room.owed.turnStarted(seat.id);
      operations.turnStarted(seat.id);
      timeline.turnStarted(seat.id);
      if (narrator) return;
      acceptance.turnStarted(seat.id);
    },
    /** A turn of a seat ended, with the room's texts the app reports among its prompts; one that never began, as when its process died between turns, is kept toward no finish: a seat at rest hears none, and a held seat's finish reports the turns it ran; one the room took from the seat's history already is not taken again. */
    async turnEnded(end, startedAt, begun, prompts, place) {
      const missed = begun ? catchUp.before(end.seat.id, place?.turn ?? null) : null;
      if (missed) await missed;
      running.ended(end.seat.id);
      if (!begun || (place && heard.has(end.seat.id, place))) return;
      await turnTaken(end, startedAt, prompts, place);
    },
    /** A seat finished: one that waits for its changed prompt is reloaded before mail can start another turn, and its turns since the last finish are reported once. */
    async finished(seat, finish) {
      const missed = catchUp.before(seat.id, null);
      if (missed) await missed;
      await rested(seat, finish);
    },
    /** The app cut a seat's turn: the mail of the room's texts its result names is kept as its cause, with no result (`prompts` null) the seat's texts are marked as maybe read and those not queued behind another turn kept, and the turn is mended; of a turn its restart cut the app names no `place`: it ends where its rows do. */
    async turnCut(agentId, cut, prompts, startedAt, appTurn, place) {
      const missed = catchUp.before(agentId, appTurn);
      const read = missed && (await missed);
      running.ended(agentId);
      await unheardTold(agentId);
      room.mailedUp.delete(agentId);
      const wake = prompts ? engine.takeWake(agentId, prompts) : engine.maybeRead(agentId);
      const cutIn = startersOf(room, agentId, engine.takeCutIn(agentId));
      knowledge.turnLost(agentId);
      await turnCut(room, agentId, cut, wake, cutIn, startedAt).catch((error) =>
        log(`a turn cut off in ${agentId} was not mended: ${String(error)}`),
      );
      const ended = place ?? read;
      if (ended) heard.ended(agentId, ended);
    },
    async archived(seat, archivedAt) {
      const missed = catchUp.before(seat.id, null);
      if (missed) await missed;
      heard.forget(seat.id);
      running.ended(seat.id);
      finishes.drop(seat.id);
      scratch.archived(seat.id, archivedAt);
      return seatArchived(room, gc, seat);
    },
    permissionAsked: (agent, request) => permissionAsked(room, agent, request),
    permissionAnswered(agentId, requestId) {
      running.answered(agentId, requestId);
      engine.settlePermission(agentId);
    },
    ownSeat: () =>
      operatorState(
        {
          host,
          provider: () => enabledSeats().find((seat) => inRoom(seat.role))?.provider,
          waited: (at) => room.awake.waited(at),
          stopped: (id) => room.owed.hasFailedTurn(id),
        },
        timers.keeping,
      ),
    /** Each registered project whose own config works against the room, by name, a line a finding. */
    projectConfig() {
      return (loadRegistry()?.projects ?? []).flatMap(({ name, cwd }) => {
        const home = projectHomeOf(cwd);
        const lines = home ? (configs.get(home) ?? new ProjectConfig(home)).current().map(findingLine) : [];
        return lines.length ? [{ project: name, lines }] : [];
      });
    },
    /** A project's table of models changed with no restart of the room. */
    tableChanged: () => reloads.tableChanged(),
    /** A project's own switches changed with no restart of the room: where its knowledge or decisions turned, its open seats and the room's own are laid the tools and prompt in force now, a seat in a turn at its end, and where its decisions turned, they reach its open seats as a recorded decision does and its open Decisions screens; where its law presets changed, its open seats alone are laid the prompt in force the same way; its timeline follows its mode now. */
    async switchesChanged(root, change) {
      const turned = (on: boolean, off: boolean) => on !== off;
      const knowledge = turned(knowledgeOn(policy, change.beforeKnowledge), knowledgeOn(policy, change.afterKnowledge));
      const decisions = turned(decisionsOn(policy, change.beforeDecisions), decisionsOn(policy, change.afterDecisions));
      if (knowledge || decisions) await reloads.switchesChanged(followsSwitchesOf(root));
      else if (change.lawPresets) await reloads.switchesChanged(worksIn(root));
      if (decisions) {
        reloads.changed("");
        input.changed("decisions", root);
      }
      if (change.timeline) await timeline.modeChanged(root);
    },
    /** The open seats on an older prompt, but those the room reloads at its start or turn end; one whose reload stacks its page keeps the older where its tools stand, and is on an older one only where more of its page moved than its decisions and the model table, which notes tell it. */
    async olderSeats() {
      const older: OlderSeats = { reload: [], kept: [] };
      for (const seat of (await host.live()).values()) {
        const record = engine.seat(seat.id);
        if (!record?.prompt || reloads.pending(seat.id)) continue;
        const decisions: DecisionsAt = (cwd, role) => knowledge.promptFor(cwd, role);
        const mark = promptMark(record, policy, decisions);
        if (mark === undefined || mark === record.prompt) continue;
        const now = stacksPage(record) ? promptMarks(record, policy, decisions) : null;
        const name = seat.title ?? seat.id;
        if (!now || (record.tools !== undefined && record.tools !== now.tools)) older.reload.push(name);
        else if (pageMoved(record, now)) older.kept.push(name);
      }
      return older;
    },
    async waiting() {
      return {
        waiting: await room.owed.current(() => host.live()),
        seats: engine.allSeats().map((seat) => seat.agentId),
      };
    },
    decisions: (folder, ended) => folderDecisions(room, folder, ended),
    decisionMessages: (folder, id) => decisionMessages(room, folder, id),
    strikeDecision: (folder, id, reason) => personStrike(room, folder, id, reason),
    followups: (folder, closed) => folderFollowups(room, folder, closed),
    followup: (id, folder) => namedFollowup(room, id, folder),
    closeFollowup: (folder, id, reason) => personClose(room, folder, id, reason),
    status: async () => roomStatus(await host.live(), engine, room.owed),
    clean: () => gc.run(),
    retainedSeats: () => retainedWriters(),
    archiveWarnings: (workspaceId, signal) => archiveWarnings(room, workspaceId, signal, () => stopping),
    /** The room stops: its stores close last, and what still waits on the app then is left to the next start. */
    async stop() {
      stopping = true;
      timers.stop();
      catchUp.stop();
      const swept = gc.stop();
      // the stores close last: no tool call or hook question starts more work, a tool call, a seat's start or a garbage collection pass under way ends, and a server still binding is closed too
      await served.started;
      await served.routes.close();
      await Promise.allSettled(pending);
      await swept;
      finishes.close();
      room.recovery.close();
      room.works.close();
      engine.close();
      acceptance.close();
      knowledge.close();
      timeline.close();
      operations.close();
      // a control worktree being deleted is waited on last, within the time the app gives a plugin to stop
      await acceptance.drain(STOP_DRAIN_MS);
    },
  };
}
