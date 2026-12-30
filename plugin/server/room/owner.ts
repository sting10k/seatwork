import { basename } from "node:path";
import vocabulary from "../../shared/work.json";
import { ROLES, traits } from "../../shared/workflow";
import type { Decision, EndedDecision } from "../knowledge/decisions-store";
import { projectRootOf, registeredRoots } from "../orchestration/registry";
import { redact } from "../redact";
import { WorkError, type Followup } from "../work/store";
import type { RoomContext } from "./context";

/** What the person's app asks of the room beyond its seats: a folder's decisions and follow-ups, the person's messages a decision was recorded on, and a person's end of either. */

/** A person closes with a reason or without: the length a seat's close needs asks a seat for its evidence. */
const PERSON_CLOSE = { minReasonChars: 0 };

/** What the app shows for a seat: the name it drew, null for one of a role that draws none, and its role's label; null where the room no longer holds the seat. */
export function seatShown(
  room: Pick<RoomContext, "engine">,
  seat: string,
): { name: string | null; label: string } | null {
  const record = room.engine.seat(seat);
  return record ? { name: record.name ?? null, label: traits(record.role).label || record.role } : null;
}

/** A seat a follow-up names as the seat `reader` knows it, by `MailEngine.knownAs`: `owner`, `unnamed` (shown by its id alone), by its `role` (its name or role label, `kept` where given, the room's where not), a `person`, or `unknown` where no role of the room has the label kept (its name alone, where it has one); null where neither the room nor `kept` names it. */
export function seatSeen(
  room: Pick<RoomContext, "engine">,
  seat: string,
  reader: string,
  kept?: { name: string | null; label: string | null },
): { as: "owner" | "unnamed" | "role" | "person" | "unknown"; shown: string | null } | null {
  if (seat === vocabulary.person) return { as: "person", shown: seat };
  const named = kept?.name || kept?.label ? kept : seatShown(room, seat);
  if (!named) return null;
  const role = room.engine.seat(seat)?.role ?? ROLES.find((one) => (traits(one).label || one) === named.label);
  if (role === undefined) return { as: "unknown", shown: named.name };
  const as = room.engine.knownAs(seat, reader, role);
  return { as, shown: as === "owner" ? "owner" : as === "unnamed" ? seat : (named.name ?? named.label) };
}

/** A seat as the app's sentence names it: by its name, or as "the" seat of its role's label, an all-capital label as it is. */
function seatWords(shown: { name: string | null; label: string | null } | null): string | null {
  if (shown?.name) return shown.name;
  if (!shown?.label) return null;
  return /^[A-Z]+$/.test(shown.label) ? shown.label : `the ${shown.label}`;
}

/** How a decision that was withdrawn ended, as the app shows it; null where a new version took its place. */
function withdrawal(room: RoomContext, { closedAt, withdrawnBy, withdrawnFor }: EndedDecision) {
  if (closedAt === null || withdrawnBy === null) return null;
  const byPerson = withdrawnBy === vocabulary.person;
  const by = byPerson ? null : seatWords(seatShown(room, withdrawnBy));
  return { at: closedAt, by, byPerson, reason: withdrawnFor || null };
}

/** A decision as the app shows it: whose word it is, whom it was told to by the role of the seat that recorded it, its detail where it was read, and its detail's size. */
function decisionView(room: RoomContext, decision: Decision, withdrawn: ReturnType<typeof withdrawal>) {
  const role = room.engine.seat(decision.recordedBy)?.role;
  return {
    id: decision.id,
    scope: decision.scopeKey === "room" ? ("room" as const) : ("project" as const),
    topic: decision.topic,
    statement: decision.statement,
    detail: decision.detail ?? "",
    detailSize: decision.detailSize,
    whose: decision.whose,
    version: decision.version,
    since: decision.createdAt,
    toldTo: role ? traits(role).label || role : null,
    state: decision.state,
    withdrawn,
  };
}

/** The decisions of a folder's project and of the room, for the app's panel; none while decisions are off there, with the project's settings file where its own value turns them off. */
export function folderDecisions(room: RoomContext, folder: string, ended: boolean) {
  const found = room.knowledge.decisionsAt(folder, ended);
  return {
    project: found.project ? basename(found.project) : null,
    off: !room.knowledge.decisionsOnAt(found.project),
    offBy: room.knowledge.decisionsOffBy(found.project),
    inForce: found.inForce.map((one) => decisionView(room, one, null)),
    earlier: found.ended,
    closed: found.endedList.map((one) => decisionView(room, one, withdrawal(room, one))),
  };
}

/** The person's messages a decision the app shows for a folder, in force or ended, names, or those in the turn that recorded it, or why there are none. */
export function decisionMessages(room: RoomContext, folder: string, id: number) {
  const { inForce, endedList } = room.knowledge.decisionsAt(folder, true);
  const decision = [...inForce, ...endedList].find((one) => one.id === id);
  if (!decision) throw new Error("this tab no longer shows that decision");
  const turn = room.knowledge.messagesOf(decision, null);
  if ("none" in turn) return turn;
  if ("named" in turn)
    return {
      named: turn.named.map((one) =>
        "none" in one ? { none: one.none } : { began: one.at, text: one.text, chars: one.chars, whole: one.whole },
      ),
    };
  const messages = turn.messages.map(({ text, chars, whole }) => ({ text, chars, whole }));
  return { began: turn.began, messages, more: turn.more };
}

/** The person strikes a decision in force the app shows for a folder, with their reason or none: kept as theirs, and each open seat it bound is told as at any change. */
export function personStrike(room: RoomContext, folder: string, id: number, reason: string) {
  const decision = room.knowledge.decisionsAt(folder, false).inForce.find((one) => one.id === id);
  if (!decision)
    throw new Error("it is no longer in force here: it was replaced or ended, or decisions were turned off");
  room.knowledge.strike(decision, vocabulary.person, redact(reason.normalize("NFC")));
  return {};
}

/** A follow-up as the app shows it: whole, the seat it came from by the name kept with it, and its closer, as the app's sentence names them. */
function followupView(room: RoomContext, one: Followup) {
  const byPerson = one.closed_by === vocabulary.person;
  return {
    id: one.id,
    title: one.title,
    text: one.text,
    kind: one.kind,
    from: seatWords({ name: one.from_name, label: one.from_label }),
    at: one.created_at,
    closedAt: one.closed_at,
    closedBy: one.closed_by === null || byPerson ? null : seatWords(seatShown(room, one.closed_by)),
    byPerson,
    reason: one.close_reason,
  };
}

/** The follow-ups of a folder's project for the app's tab: the open ones oldest first, and the closed ones newest closed first when asked; none in a folder of no project. */
export function folderFollowups(room: RoomContext, folder: string, closed: boolean) {
  const root = projectRootOf(folder);
  const store = room.works.existing(root);
  if (!root || !store)
    return { project: root ? basename(root) : null, open: [], openTotal: 0, closedTotal: 0, closed: [] };
  const open = store.list();
  const ended = store.list({ open: false, limit: closed ? undefined : 1 });
  return {
    project: basename(root),
    open: open.followups.map((one) => followupView(room, one)),
    openTotal: open.total,
    closedTotal: ended.total,
    closed: closed ? ended.followups.map((one) => followupView(room, one)) : [],
  };
}

/** The follow-up of exactly this id, open or closed, for the app: of a folder's project, or, where no folder is given or it lies in no project, of each project of the room that holds the id, since an id is one project's own, one whose store cannot be read passed over and logged; `project` the one looked in, null for all. */
export function namedFollowup(room: RoomContext, id: string, folder: string | null) {
  const root = folder === null ? null : projectRootOf(folder);
  const foundIn = (one: string) => {
    const followup = room.works.existing(one)?.find(id);
    return followup ? [{ project: basename(one), folder: one, followup: followupView(room, followup) }] : [];
  };
  if (root) return { project: basename(root), found: foundIn(root) };
  const found = registeredRoots().flatMap((one) => {
    try {
      return foundIn(one);
    } catch (error) {
      room.log(`work: looking up a follow-up in ${one} failed: ${(error as Error).message}`);
      return [];
    }
  });
  return { project: null, found };
}

/** A person closes a follow-up of a folder's project from the app, with their reason or none: kept as theirs, with no run card; no seat is mailed or woken. */
export function personClose(room: RoomContext, folder: string, id: string, reason: string) {
  const root = projectRootOf(folder);
  const store = room.works.existing(root);
  if (!store) throw new WorkError("NOT_FOUND", `no follow-up ${id}: ${folder} holds none`);
  const closed = store.closeFollowup(
    id,
    { reason: redact(reason.normalize("NFC")), by: vocabulary.person, card: null },
    PERSON_CLOSE,
  );
  return { followup: followupView(room, closed) };
}
