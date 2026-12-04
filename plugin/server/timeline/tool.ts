import { join } from "node:path";
import table from "../../shared/timeline.json";
import { inRoom, traits } from "../../shared/workflow";
import { seatsNamed } from "../coordination/address";
import { PROJECT_FILES } from "../paths";
import type { NextCall } from "../refusal";
import type { Timeline } from "./index";
import { byTime, type Line } from "./store";

/** The seatwork_timeline tool: a watching seat reads its project's timeline; a seat at home in the room reads any project's. */

/** A call the timeline cannot do as asked; it reaches the seat as a refusal it can fix. */
export class TimelineRefused extends Error {
  readonly code = "BAD_REQUEST";
  readonly retryable = false;
  constructor(
    message: string,
    readonly next?: NextCall,
  ) {
    super(message);
  }
}

const READS = new Set(["read"]);
const SEVERAL_SHOWN = 4;
const READINGS: readonly string[] = table.readings;

const text = (value: unknown): string => (typeof value === "string" ? value.normalize("NFC").trim() : "");

/** A time given as ISO with its zone, or null for none; a time that does not parse is refused. */
function timeArg(value: unknown, key: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  const at = typeof value === "string" ? Date.parse(value) : NaN;
  if (!Number.isFinite(at))
    throw new TimelineRefused(`\`${key}\` is an ISO time with its zone, as 2026-05-01T09:00:00Z`);
  return new Date(at).toISOString();
}

/** A line as a reader is shown it: `by` the narrator when it tells the narrator's reading of a Lead's turn, the room when a fact the room holds. */
function shown(line: Line) {
  return {
    id: line.id,
    at: line.at,
    lead: line.name,
    seat: line.seat,
    text: line.text,
    by: READINGS.includes(line.kind) ? "narrator" : "room",
    tier: line.tier,
    ...(line.mergedCount > 1 ? { times: line.mergedCount } : {}),
    ...(line.truncated ? { truncated: true } : {}),
    sources: line.sources,
  };
}

/** One call of the tool by `me`. */
export function timelineTool(timeline: Timeline, me: string, args: Record<string, unknown>): unknown {
  const view = timeline.view;
  const { deps } = view;
  const caller = deps.seat(me);
  const act = text(args.do) || "read";
  if (!READS.has(act))
    throw new TimelineRefused(`\`do\` is one of ${[...READS].join(", ")}; ${JSON.stringify(act)} is none`);
  const watcher = traits(caller?.role).watches === true;
  if (!watcher && !inRoom(caller?.role))
    throw new TimelineRefused(
      `the timeline is read by the seat that watches a project, and a ${caller?.role} seat is none`,
    );

  const root = watcher ? caller?.project : projectArg(timeline, args.project);
  if (!root) throw new TimelineRefused("you sit in no project of the room, so no timeline is yours");
  const mode = timeline.modeAt(root);
  if (mode === "off")
    throw new TimelineRefused(
      deps.ownMode(root) === "off"
        ? `the timeline of ${deps.projectName(root)} is off in its own settings (\`timeline\` in ${join(deps.homeOf(root)!, PROJECT_FILES.settings)})`
        : "the timeline is off in this room's policy (timeline.mode)",
    );
  const project = view.project(root);
  if (!project) throw new TimelineRefused(`the project at ${root} has no home in the room, so no timeline`);
  const { store } = project;
  const seatArg = (value: unknown): string | null => {
    const word = text(value);
    if (!word) return null;
    const found = seatsNamed(
      word,
      deps.seatsOf(root).map((seat) => ({ agentId: seat.seat, name: seat.name })),
    );
    if (found.length === 0)
      throw new TimelineRefused(`no seat ${JSON.stringify(word)} in this project; seatwork_seats lists them`);
    if (found.length > 1)
      throw new TimelineRefused(
        `${JSON.stringify(word)} names ${found.length} seats of this project (${found
          .slice(0, SEVERAL_SHOWN)
          .map((seat) => seat.agentId)
          .join(", ")}${found.length > SEVERAL_SHOWN ? ", …" : ""}): give more of the id`,
      );
    return found[0].agentId;
  };

  const since = timeArg(args.since, "since");
  const seat = seatArg(args.seat);
  const q = text(args.q);
  const cursor = `timeline:read:${me}`;
  const plain = !since && !seat && !q;
  const from = since ? 0 : store.cursor(cursor);
  const newest = plain ? store.lastId() : 0;
  const lines = store.lines({
    afterId: from,
    ...(since ? { since } : {}),
    ...(seat ? { seat } : {}),
    ...(q ? { q } : {}),
    ...(plain ? { unshownTo: me } : {}),
    limit: table.readMost + 1,
  });
  const more = lines.length > table.readMost;
  const page = lines.slice(0, table.readMost);
  // what any read shows, its reader knows: a plain read passes what a narrowed one showed and goes on past all it saw
  if (plain) store.moveCursor(cursor, more ? page[page.length - 1].id : Math.max(newest, page.at(-1)?.id ?? 0));
  view.read(
    root,
    me,
    page.map((line) => line.id),
  );
  const degraded = view.degraded(root);
  return {
    project: deps.projectName(root),
    mode,
    lines: byTime(page).map(shown),
    ...(more
      ? {
          more: `more lines follow; call do=read again${seat || q || since ? " with the same filters and since set past the last line's at" : ""}`,
        }
      : {}),
    ...(degraded
      ? { degraded: `the narrator has failed since ${degraded.since}: read the seats and mail yourself` }
      : {}),
  };
}

/** The project a seat at home in the room names: its name or its folder. */
function projectArg(timeline: Timeline, value: unknown): string {
  const { deps } = timeline.view;
  const word = text(value);
  const found = word ? deps.projectsNamed(word) : [];
  if (found.length > 1) throw new TimelineRefused(`more than one project is named ${word}: give its folder`);
  if (!found.length)
    throw new TimelineRefused(
      `give \`project\`: one of ${
        deps
          .registered()
          .map((root) => deps.projectName(root))
          .join(", ") || "(none registered)"
      }`,
    );
  return found[0];
}
