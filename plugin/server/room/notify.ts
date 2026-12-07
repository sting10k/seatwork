import { basename } from "node:path";
import cards from "../../shared/cards.json";
import { inRoom, traits } from "../../shared/workflow";
import type { OwnerNotification } from "../host";
import { appTitle } from "../orchestration/names";
import { PERSON_CLOCKS, retryNote, rowOf, type Retry } from "../orchestration/recovery";
import { loadRegistry, type Registry } from "../orchestration/registry";
import { realOrSelf } from "../files";
import { redact } from "../redact";
import { errorText, type RoomContext } from "./context";
import type { TurnEnd } from "./turns";

/** What the room tells the person's devices, where the policy has them notified: a question a seat asked them, a seat stopped by its quota, a turn failed for good of a seat nobody above reads, and a watched run whose Lead work all closed done. */

const SAID = {
  asked: "Decision needed",
  quota: "Quota limit",
  failed: "Turn failed",
  done: "Done",
  doneBody: "All work reported DONE.",
};

/** Sends a notification to the person's devices where the policy has them notified, its title and body with every secret hidden; one the app does not take is kept for the digest, waking nobody, as there is nothing a seat can mend in it. */
async function notifyOwner(room: RoomContext, notification: OwnerNotification): Promise<void> {
  if (!room.policy.owner.notify) return;
  try {
    await room.host.notify({
      ...notification,
      title: redact(notification.title.slice(0, 500)),
      body: redact(notification.body.slice(0, 1500)),
    });
  } catch (error) {
    room.operations.log(`notification was not sent: ${errorText(error)}`, false);
  }
}

/** The project a seat works in, by the name it is registered under, else its folder's; null for a seat at home in the room, or one the room does not hold. */
function projectOf(record: ReturnType<RoomContext["engine"]["seat"]>): string | null {
  if (!record || inRoom(record.role)) return null;
  let registry: Registry | null = null;
  try {
    registry = loadRegistry();
  } catch {
    // a registry that cannot be read names no project: the folder does
  }
  const entry = record.project ? registry?.projects.find((project) => project.cwd === record.project) : undefined;
  if (entry) return entry.name;
  return record.project ? basename(record.project) : record.cwd ? basename(realOrSelf(record.cwd)) : null;
}

/** A seat as a notification names it: as the room's screens show it, else by its role's label, after its project where its name does not hold it already; and the project, null for none. */
function notifyLabel(room: RoomContext, agentId: string): { label: string; project: string | null } {
  const record = room.engine.seat(agentId);
  const seat = appTitle(record) ?? (record ? traits(record.role).label || record.role : agentId);
  const project = projectOf(record);
  const label = project && !seat.toLowerCase().includes(project.toLowerCase()) ? `${project} · ${seat}` : seat;
  return { label, project };
}

/** A seat put a new question on its Owner's list. */
export function notifyAsked(room: RoomContext, agentId: string, key: string, question: string): Promise<void> {
  const { label } = notifyLabel(room, agentId);
  return notifyOwner(room, { title: `${label} · ${SAID.asked}`, body: question, key, agentId });
}

/** A seat's wait on its quota began, and no seat on the same sign-in was waiting already: one notification for one outage. */
export function notifyQuota(room: RoomContext, retry: Retry, row: string | null): Promise<void> {
  const { label } = notifyLabel(room, retry.agentId);
  return notifyOwner(room, {
    title: `${label} · ${SAID.quota}`,
    body: retryNote(retry, PERSON_CLOCKS),
    key: `${row ?? retry.agentId}:quota:${retry.since ?? 0}`,
    agentId: retry.agentId,
  });
}

/** Whether a seat on the sign-in of `provider` waits on its quota already. */
export function rowWaits(room: RoomContext, provider: string, id: string): boolean {
  const row = rowOf(provider);
  return room.recovery
    .outages()
    .some((one) => one.agentId === id || (row !== null && rowOf(room.engine.seat(one.agentId)?.provider) === row));
}

/** A seat nobody above reads stopped: its turn failed for good, or it was given up on its quota. */
export function notifyFailed(room: RoomContext, agentId: string, key: string, why: string): Promise<void> {
  const { label } = notifyLabel(room, agentId);
  return notifyOwner(room, { title: `${label} · ${SAID.failed}`, body: why, key, agentId });
}

/** Whether a seat is at work in the room's eyes: mail on its way to start a turn, a turn, or work held past it, until its finish, or a resume planned. A rotation asked is one of these until its successor starts, inside the old seat's own finish. */
function atWork(room: RoomContext, agentId: string): boolean {
  return room.engine.hasPendingTurn(agentId) || room.finishes.atWork(agentId) || room.recovery.holding(agentId);
}

/** A seat that watches Leads ended a turn with the work under it done: its Leads' cards all closed, the one closed last closed done since the person was last notified of its run; nothing of it or its open seats still at work, nothing on its way to start under it, and no question of its put to the Owner in the turn. Its run is marked notified before the notification goes, so that a later turn never tells it again; with notifications off it is marked all the same, so that turning them on tells nothing old. */
export async function notifyDone(room: RoomContext, end: TurnEnd, role: string): Promise<void> {
  const id = end.seat.id;
  if (end.outcome.kind !== "completed" || traits(role).watches !== true || room.owed.askedInTurn(id)) return;
  const below = room.engine.allSeats().filter((seat) => room.engine.isAncestor(id, seat.agentId));
  // only a Lead leads a card: the cards of the seats below are its Leads'
  const { openCount, latestClosed: card } = room.operations.leadCardsSummary(below.map((seat) => seat.agentId));
  if (openCount > 0 || !card || card.closedBy !== cards.words.closedBy.done) return;
  if (card.closedAt <= room.operations.doneWatermark(id)) return;
  if (!room.policy.owner.notify) return room.operations.markDoneNotified(id, card.closedAt);
  if (room.engine.hasPendingTurn(id) || room.hasPendingSpawnUnder(id)) return;
  const open = below.filter((seat) => room.engine.isOpen(seat.agentId));
  if (open.some((seat) => atWork(room, seat.agentId))) return;
  const live = await room.host.live().catch(() => null);
  if (!live) return;
  const busy = (agentId: string) => {
    const seat = live.get(agentId);
    return seat !== undefined && (seat.status === "running" || seat.status === "initializing" || seat.waiting);
  };
  if (busy(id) || open.some((seat) => busy(seat.agentId))) return;
  room.operations.markDoneNotified(id, card.closedAt);
  const { label, project } = notifyLabel(room, id);
  await notifyOwner(room, {
    title: `${project ?? label} · ${SAID.done}`,
    body: end.text.trim() || SAID.doneBody,
    key: `${id}:done:${card.id}`,
    agentId: id,
  });
}
