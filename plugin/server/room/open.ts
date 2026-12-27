import { randomUUID } from "node:crypto";
import mailConfig from "../../shared/mail.json";
import { inRoom, named, routeOpen, traits, unaware } from "../../shared/workflow";
import { seatsOf, tiersOf, type RowSeat } from "../orchestration/models";
import { loadRegistry, projectsNamed } from "../orchestration/registry";
import { taskOf, type RoomContext } from "./context";
import { tableAt } from "./launch";
import { leaveRound } from "./turns";
import { ownWorktree } from "./worktrees";

/** The room's tool that opens a seat under its caller: the caller chooses the role, spec, row, worktree and words; the room fills the model, thinking, label, parent and workspace, and its create hook holds the seat to every other rule. */

/** A word of a call, trimmed; "" where it gave none. */
const word = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

const ROUND_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;

/** The refusal of a call the tool cannot resolve, before anything is opened or made. */
const refused = (why: string) => new Error(`seatwork_open refused: ${why}`);

/** The row of the table a seat of `role` takes: its seats in order, each with its level (a tier's one level for all its providers), and the tier it is when the role has tiers. */
function rowOf(
  models: ReturnType<typeof tableAt>["models"],
  role: string,
  asked: string,
): { seats: RowSeat[]; tier: string | null } {
  if (traits(role).models === "tiers") {
    const tiers = tiersOf(models, role)?.tiers ?? {};
    const names = Object.keys(tiers);
    if (!names.length) throw refused(`the table has no row for ${role}`);
    const tier = tiers[asked];
    if (!tier) throw refused(`give \`tier\`, one of ${names.join(", ")}`);
    return { seats: tier.providers.map((provider) => ({ provider, thinking: tier.thinking })), tier: asked };
  }
  if (asked) throw refused(`a ${role} has one row in the table and no tier: leave \`tier\` out`);
  const seats = seatsOf(models, role);
  if (!seats.length) throw refused(`the table has no row for ${role}`);
  return { seats, tier: null };
}

/** Where the seat opens: a worktree the caller made, by its name; else the caller's own workspace where its role briefs the seats under it, which share its tree; else the workspace on the project's root, found or made, never renamed. */
async function placeOf(
  room: RoomContext,
  me: string,
  root: string,
  name: string,
): Promise<{ cwd: string; workspaceId: string | null; where: string }> {
  const caller = room.engine.seat(me)!;
  if (name) {
    const tree = ownWorktree(room.works.of(root).store, taskOf(room, me), name);
    if ("own" in tree)
      throw refused(
        `you made no open worktree named ${name}; yours: ${tree.own.join(", ") || "none"} (seatwork_worktree makes one)`,
      );
    return { cwd: tree.folder, workspaceId: tree.workspaceId, where: `worktree ${name}, ${tree.folder}` };
  }
  if (traits(caller.role).briefs) {
    const live = await room.host.seat(me);
    const cwd = live?.cwd || caller.cwd || root;
    return { cwd, workspaceId: live?.workspaceId ?? null, where: `your tree, ${cwd}` };
  }
  return { cwd: root, workspaceId: null, where: `the workspace on the project's root, ${root}` };
}

/** A seat a call opened: its id, and the one-line answer that says what it is and where. */
export interface Opened {
  id: string;
  line: string;
}

/** Opens a seat under `me`; the seat and its one-line answer, or a refusal: the tool's own for what it cannot resolve, before anything is opened or made, else the create hook's sentence. */
export async function openSeat(room: RoomContext, me: string, args: Record<string, unknown>): Promise<Opened> {
  const caller = room.engine.seat(me)!;
  const role = word(args.role);
  const title = word(args.title);
  const brief = typeof args.brief === "string" ? args.brief : "";
  if (!title) throw refused("give `title`, the words after the role's tag");
  if (!brief.trim()) throw refused("give `brief`, the seat's first prompt");
  if (brief.length > mailConfig.bodyChars)
    throw refused(
      `the brief is ${brief.length} characters; ${mailConfig.bodyChars} at most: put the rest in a file and name it in the brief`,
    );
  const project = word(args.project);
  let root: string;
  if (inRoom(caller.role)) {
    const roots = project ? projectsNamed(project) : [];
    if (roots.length !== 1) {
      const names = loadRegistry()?.projects.map((one) => one.name) ?? [];
      throw refused(
        `${project ? `${project} names ${roots.length ? "several projects" : "no registered project"}` : "give `project`"}; registered: ${names.join(", ") || "none"}`,
      );
    }
    root = roots[0]!;
  } else {
    const own = room.engine.projectOf(me) ?? caller.cwd;
    if (!own) throw refused("the room knows no folder you work in");
    root = own;
    if (project && !projectsNamed(project).includes(root))
      throw refused(`you open seats in your own project, ${root}: leave \`project\` out`);
  }
  const { models } = tableAt(root, role);
  const row = rowOf(models, role, word(args.tier));
  const asked = word(args.provider);
  const seat = asked ? row.seats.find((one) => one.provider === asked) : row.seats[0];
  if (!seat) throw refused(`\`provider\` is one of ${row.seats.map((one) => one.provider).join(", ")}`);
  const provider = seat.provider;
  const round = word(args.round);
  if (round && !ROUND_NAME.test(round))
    throw refused("`round` is 1 to 64 letters, digits or `_ . : -`, the same for each seat of the round");
  if (round && !unaware(role))
    throw refused(`\`round\` is for a seat told nothing of the room: leave it out for a ${role}`);
  const place = await placeOf(room, me, root, word(args.worktree));
  const slash = provider.indexOf("/");
  const spec = word(args.spec);
  const workspaceId = place.workspaceId ?? (await room.host.openWorkspace(place.cwd));
  const tagged = `[${traits(role).label || role}] ${title}`;
  const key = randomUUID();
  // the seat is in its round before its create, so a first turn cannot end before the room knows it
  const joins = round && room.policy.mail.gatherReviews ? room.host.idOf(key) : null;
  if (joins) room.gate.joined(me, round, joins);
  const id = await room.host
    .create({
      key,
      provider: provider.slice(0, slash),
      model: provider.slice(slash + 1),
      ...(seat.thinking === "default" ? {} : { thinking: seat.thinking }),
      cwd: place.cwd,
      workspaceId,
      parent: me,
      title: tagged,
      ...(spec ? { spec } : {}),
      prompt: brief,
    })
    .catch(async (error: unknown) => {
      if (joins)
        await leaveRound(room, joins).catch((left) =>
          room.log(`the round of ${joins}, whose create failed, was not released: ${String(left)}`),
        );
      throw error;
    });
  const tier = row.tier ? ` (tier ${row.tier})` : "";
  const name = named(role) ? " The room names it: seatwork_seats and its mail show the name." : "";
  const report = routeOpen(role, caller.role) ? " Its report comes to you when it finishes." : "";
  return { id, line: `Opened ${role} ${id}, "${tagged}", on ${provider}${tier}, in ${place.where}.${name}${report}` };
}
