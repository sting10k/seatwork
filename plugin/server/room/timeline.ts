import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import { narrates, rolesWhere, traits } from "../../shared/workflow";
import { ROOM_SENDER } from "../coordination/address";
import { WAKE } from "../signals";
import type { MailEngine, SeatRecord } from "../coordination/engine";
import type { Message } from "../coordination/store";
import { isInside, realOrSelf } from "../files";
import type { Host } from "../host";
import type { Knowledge } from "../knowledge/index";
import type { Operations } from "../operations/index";
import {
  loadRegistry,
  projectHomeOf,
  projectsNamed,
  projectSwitches,
  registeredRoots,
} from "../orchestration/registry";
import { toollessRefusal } from "../orchestration/runtimes";
import { parseSeat } from "../orchestration/seats";
import { PROJECT_FILES } from "../paths";
import type { RuntimePolicy } from "../policy";
import { Timeline, type SeatInfo, type TimelineMail } from "../timeline/index";
import type { ScribeHost } from "../timeline/scribe";
import type { MailItem } from "../timeline/episodes";
import { seatModelAt } from "./launch";

/** The Timeline district over the room's seats, mail, record and app: the narrator is started in its project's narrator folder and prompted through the app. */

const RECORD_MOST = 5000;
const NARRATOR: string | undefined = rolesWhere((role) => role.narrates === true)[0];
const REACHED = ["delivered", "read"];
const WAITING = ["queued", "sending"];

/** What the timeline is built on. */
interface TimelineRoom {
  host: Host;
  engine: MailEngine;
  knowledge: Knowledge;
  operations: Operations;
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
    received(seat, afterMs, untilMs, limit) {
      const store = own(seat);
      if (!store) return [];
      return store
        .deliveredTo(seat, new Date(afterMs).toISOString(), new Date(untilMs).toISOString(), limit)
        .map((mail) => {
          const wake =
            mail.signal === WAKE && mail.sender === ROOM_SENDER.agentId ? store.firedWake(mail.id, mail.at) : null;
          return { ...item(mail), ...(wake && wake.by === wake.seat && !wake.repeats ? { ownWake: true } : {}) };
        });
    },
    waiting: (seat, limit) => own(seat)?.queuedFirst(seat, limit).map(item) ?? [],
    sent: (seat, afterId, limit) => own(seat)?.sentAfter(seat, afterId, limit).map(item) ?? [],
    after: (root, afterId, limit) => engine.mailAfter(root, afterId, limit).map(item),
    posted: (root, afterId, before, limit) =>
      engine
        .mailStoreOf(root)
        ?.postedUntil(afterId, before, limit)
        .map((mail) => ({ ...item(mail), answered: mail.answeredAt !== null })) ?? [],
    reached(root, id) {
      const deliveries = engine.mailStoreOf(root)?.deliveries(id) ?? [];
      const seats = (be: (one: (typeof deliveries)[number]) => boolean) => deliveries.filter(be).map((one) => one.seat);
      return {
        reached: seats((one) => REACHED.includes(one.state)),
        waiting: seats((one) => one.held || WAITING.includes(one.state)),
      };
    },
    heir(root, id, seat) {
      const store = engine.mailStoreOf(root);
      if (!store) return null;
      return (
        store.deliveries(id).find((one) => store.replaced(one.seat).includes(seat))?.seat ?? store.passedFrom(id, seat)
      );
    },
    opened: (seat) => engine.handedTo(seat),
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
    whole: (body) => engine.showsWhole(body),
  };
}

/** The app as the narrator needs it: the model the table gives the narrating role at a project, a start in the project's narrator folder and the seat it makes, a prompt, an archive. */
function scribeHost(room: TimelineRoom): ScribeHost {
  const { host, engine } = room;
  const folderOf = (root: string): string | null => {
    const home = projectHomeOf(root);
    return home ? join(home, PROJECT_FILES.narrator) : null;
  };
  /** The app's background workspaces of the project at `root` that lie in its narrator folder, read from the app each time: the room keeps no copy. */
  const hiddenIn = async (root: string, folder: string): Promise<string[]> =>
    (await host.backgroundWorkspaces(root))
      .filter((one) => isInside(realOrSelf(one.directory), realOrSelf(folder)))
      .map((one) => one.id);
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
      // the narrator is the room's own: its workspace is one the person's lists do not show, in the project's own project of the app, so the app makes no project for this folder; the one made at the first start serves each after it
      const [made] = await hiddenIn(input.root, folder);
      const workspaceId = made ?? (await host.makeBackgroundWorkspace(input.root, folder, input.title));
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
    async placed(root, seat) {
      const live = await host.seat(seat);
      if (!live) return null;
      const folder = folderOf(root);
      // one in a workspace the person's lists show, as an earlier release started it, is let go for one in the room's own
      return folder !== null && live.workspaceId !== null && (await hiddenIn(root, folder)).includes(live.workspaceId);
    },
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
    ownMode: (root) => projectSwitches(root).timeline?.mode ?? null,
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
    record: (root, ref) => knowledge.entriesOfTurn(root, ref, RECORD_MOST),
    mail: timelineMail(engine),
    held: (root) => operations.holdsProject(root),
    scribe: scribeHost(room),
  });
  return timeline;
}

/** Whether a role's seats are woken by a project's timeline. */
export const watches = (role: string | undefined): boolean => traits(role).watches === true;
