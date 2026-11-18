import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { narrates, rolesWhere, traits } from "../../shared/workflow";
import { ROOM_SENDER } from "../coordination/address";
import type { MailEngine, SeatRecord } from "../coordination/engine";
import type { Message } from "../coordination/store";
import type { Host } from "../host";
import type { Knowledge } from "../knowledge/index";
import type { Operations } from "../operations/index";
import type { Safety } from "../safety/index";
import { loadRegistry, projectHomeOf, projectsNamed, registeredRoots } from "../orchestration/registry";
import { toollessRefusal } from "../orchestration/runtimes";
import { parseSeat } from "../orchestration/seats";
import { PROJECT_FILES } from "../paths";
import { CLOSES_WORK } from "../signals";
import type { RuntimePolicy } from "../policy";
import { isAsk } from "../timeline/facts";
import { Timeline, type SeatInfo, type TimelineMail } from "../timeline/index";
import type { ScribeHost } from "../timeline/scribe";
import type { MailItem } from "../timeline/episodes";
import { seatModelAt } from "./launch";

/** The Timeline district over the room's seats, mail, record and app: the narrator is started in its project's timeline folder and prompted through the app. */

const RECORD_MOST = 5000;
const SENT_READ = 50;
const ANSWER_CHARS = 400;
const NARRATOR: string | undefined = rolesWhere((role) => role.narrates === true)[0];
const REACHED = ["delivered", "read"];
const WAITING = ["kept", "queued", "sending"];

/** What the timeline is built on. */
interface TimelineRoom {
  host: Host;
  engine: MailEngine;
  knowledge: Knowledge;
  operations: Operations;
  safety: Safety;
  policy: RuntimePolicy;
  log(message: string): void;
  taskOf(seat: string): string;
}

/** A mail as the timeline reads it. */
const item = (mail: Message & { to?: string[] }): MailItem => ({
  id: mail.id,
  at: mail.at,
  sender: mail.sender,
  senderRole: mail.senderRole,
  signal: mail.signal,
  subject: mail.subject,
  body: mail.body,
  needs: mail.needs,
  to: mail.to ?? [],
});

/** A seat's name as a line names it: the name it drew, else its role and id. */
export function seatName(seat: Pick<SeatRecord, "agentId" | "role" | "name">): string {
  return seat.name?.trim() || `${seat.role} ${seat.agentId.slice(0, 8)}`;
}

/** The timeline's mail: read from the seats' stores, the wake posted from the room. */
function timelineMail(engine: MailEngine): TimelineMail {
  const own = (seat: string) => engine.storeOf(seat, false);
  return {
    received: (seat, afterMs, untilMs, limit) =>
      own(seat)?.deliveredTo(seat, new Date(afterMs).toISOString(), new Date(untilMs).toISOString(), limit).map(item) ??
      [],
    waiting: (seat, limit) => own(seat)?.queuedFirst(seat, limit).map(item) ?? [],
    sent: (seat, afterId, limit) => own(seat)?.sentAfter(seat, afterId, limit).map(item) ?? [],
    asks(seat, since, limit) {
      const store = own(seat);
      if (!store) return [];
      return store
        .sent(seat, SENT_READ, since)
        .filter((mail) => mail.needs !== "nothing" && isAsk(mail))
        .slice(0, limit)
        .reverse()
        .map((mail) => {
          const answer = mail.answeredBy ? store.get(mail.answeredBy) : null;
          return {
            id: mail.id,
            at: mail.at,
            signal: mail.signal,
            subject: mail.subject,
            to: store.deliveries(mail.id).map((delivery) => delivery.seat),
            answer: answer ? { id: answer.id, text: `${answer.subject}: ${answer.body}`.slice(0, ANSWER_CHARS) } : null,
          };
        });
    },
    after: (root, afterId, limit) => engine.mailAfter(root, afterId, limit).map(item),
    posted: (root, afterId, before, limit) =>
      engine
        .mailStoreOf(root)
        ?.postedUntil(afterId, before, limit)
        .map((mail) => ({ ...item(mail), answered: mail.answeredAt !== null })) ?? [],
    closedTo: (sender, reader) => own(reader)?.newestReached(sender, reader, [...CLOSES_WORK]) ?? null,
    reached(root, id) {
      const deliveries = engine.mailStoreOf(root)?.deliveries(id) ?? [];
      const seatsIn = (states: readonly string[]) =>
        deliveries.filter((one) => states.includes(one.state)).map((one) => one.seat);
      return { reached: seatsIn(REACHED), waiting: seatsIn(WAITING) };
    },
    heir(root, id, seat) {
      const store = engine.mailStoreOf(root);
      if (!store) return null;
      return (
        store.deliveries(id).find((one) => store.replaced(one.seat).includes(seat))?.seat ?? store.passedFrom(id, seat)
      );
    },
    replaced: (seat) => own(seat)?.replaced(seat) ?? [],
    post: async (to, subject, body) =>
      (
        await engine.post({
          from: ROOM_SENDER,
          to,
          priority: "fyi",
          signal: "TIMELINE",
          subject,
          body,
          needs: "nothing",
        })
      ).id,
    withdraw: (seat, id, why) => engine.withdraw(seat, id, why),
  };
}

/** The app as the narrator needs it: the model the table gives the narrating role at a project, a start in the project's timeline folder and the seat it makes, a prompt, an archive. */
function scribeHost(room: TimelineRoom): ScribeHost {
  const { host, engine } = room;
  const folderOf = (root: string): string | null => {
    const home = projectHomeOf(root);
    return home ? join(home, PROJECT_FILES.timeline) : null;
  };
  return {
    model(root) {
      const folder = folderOf(root);
      return folder && NARRATOR ? seatModelAt(folder, NARRATOR) : null;
    },
    refused(model) {
      const seat = parseSeat(model.provider);
      return seat ? toollessRefusal(seat.role, seat.harness) : `${model.provider} is no seat of the room`;
    },
    seatOf: (key) => host.idOf(key),
    async start(input) {
      const folder = folderOf(input.root);
      if (!folder) throw new Error(`the project at ${input.root} has no home in the room home`);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      // started with no workspace, the app would make one beside the project's for this folder each time
      const workspaceId = await host.openWorkspace(folder, input.title);
      return host.create({
        key: input.key,
        provider: input.provider,
        model: input.model,
        ...(input.thinking ? { thinking: input.thinking } : {}),
        cwd: folder,
        workspaceId,
        title: input.title,
        prompt: input.prompt,
        // the narrator is the room's own: the person reads its lines through the room, not its seat
        background: true,
      });
    },
    send: async (seat, text, id) => {
      await host.deliver(seat, text, "idle", id);
    },
    archive: (seat) => host.archive(seat),
    alive: async (seat) => (await host.seat(seat)) !== null,
    narrators: (root) =>
      engine
        .allSeats()
        .filter((seat) => narrates(seat.role) && engine.projectOf(seat.agentId) === root)
        .map((seat) => seat.agentId),
  };
}

/** The Timeline district of a running room. */
export function startTimeline(room: TimelineRoom): Timeline {
  const { engine, knowledge, operations, policy, log } = room;
  const info = (seat: SeatRecord): SeatInfo => ({
    seat: seat.agentId,
    name: seatName(seat),
    role: seat.role,
    parent: engine.parentOf(seat.agentId),
    project: engine.projectOf(seat.agentId),
    open: engine.isOpen(seat.agentId),
  });
  const timeline = new Timeline({
    policy: () => policy.timeline,
    log,
    busyTimeoutMs: policy.room.work.busyTimeoutMs,
    homeOf: projectHomeOf,
    projectName(root) {
      try {
        return loadRegistry()?.projects.find((entry) => entry.cwd === root)?.name ?? basename(root);
      } catch {
        return basename(root);
      }
    },
    projects: () => engine.projects(),
    registered: registeredRoots,
    projectsNamed,
    seat(id) {
      const record = engine.seat(id);
      return record ? info(record) : null;
    },
    seatsOf: (root) =>
      engine
        .allSeats()
        .filter((seat) => engine.projectOf(seat.agentId) === root && !narrates(seat.role))
        .map(info),
    running: (seat) => engine.runs?.(seat) === true,
    record: (root, ref) =>
      knowledge
        .storeOf(root)
        .slice("turn", ref, 0, RECORD_MOST)
        .map((entry) => ({ ordinal: entry.ordinal, kind: entry.kind, text: entry.text })),
    mail: timelineMail(engine),
    held: (root) => operations.holdsProject(root),
    scribe: scribeHost(room),
  });
  return timeline;
}

/** Whether a role's seats are woken by a project's timeline. */
export const watches = (role: string | undefined): boolean => traits(role).watches === true;
