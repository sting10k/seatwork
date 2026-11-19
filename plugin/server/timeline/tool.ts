import { join } from "node:path";
import table from "../../shared/timeline.json";
import { inRoom, traits } from "../../shared/workflow";
import { seatsNamed } from "../coordination/address";
import { PROJECT_FILES } from "../paths";
import type { NextCall } from "../refusal";
import type { Timeline } from "./index";
import { byTime, type Line } from "./store";

/** The seatwork_timeline tool: a watching seat reads its project's timeline, flags it and paces its Leads; a seat at home in the room reads any project's. */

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

const READS = new Set(["read", "course", "stats"]);
const WRITES = new Set(["pace", "flag"]);
const PACES = ["close", "quiet", "normal"];
const COURSES_MOST = 40;
const STATS_DAYS = 7;
const STATS_DAYS_MOST = 90;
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
  if (!READS.has(act) && !WRITES.has(act))
    throw new TimelineRefused(`\`do\` is one of ${[...READS, ...WRITES].join(", ")}; ${JSON.stringify(act)} is none`);
  const watcher = traits(caller?.role).watches === true;
  if (!watcher && !inRoom(caller?.role))
    throw new TimelineRefused(
      `the timeline is read by the seat that watches a project, and a ${caller?.role} seat is none`,
    );
  if (!watcher && WRITES.has(act))
    throw new TimelineRefused(`do=${act} belongs to the seat that watches the project; you read it only`, {
      tool: "seatwork_timeline",
      args: { do: "read" },
    });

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
  const policy = view.policy();
  const now = view.now().toISOString();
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
  const paces = () =>
    store
      .paces(now)
      .map((pace) => ({ lead: view.named(pace.seat).name, seat: pace.seat, pace: pace.pace, until: pace.until }));

  switch (act) {
    case "read": {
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
      const paced = paces();
      return {
        project: deps.projectName(root),
        mode,
        lines: byTime(page).map(shown),
        ...(paced.length ? { paces: paced } : {}),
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
    case "pace": {
      const seat = seatArg(args.seat);
      if (!seat) throw new TimelineRefused("do=pace needs `seat`: the Lead to pace, by id or name");
      const lead = view.named(seat).name;
      if (!traits(deps.seat(seat)?.role).briefs)
        throw new TimelineRefused(`${lead} is no Lead: a pace is set for a seat that briefs others`);
      const pace = text(args.pace);
      if (!PACES.includes(pace)) throw new TimelineRefused(`\`pace\` is one of ${PACES.join(", ")}`);
      if (pace === "normal") {
        store.dropPace(seat);
        return { lead, seat, pace };
      }
      const hours = Number(args.hours);
      if (args.hours === undefined || args.hours === null || !Number.isFinite(hours) || hours <= 0)
        throw new TimelineRefused(
          `do=pace ${pace} needs \`hours\`: how long it holds, at most ${policy.paceHoursMost}; it lapses by itself`,
        );
      if (hours > policy.paceHoursMost)
        throw new TimelineRefused(`a pace holds at most ${policy.paceHoursMost} hours; ${hours} is more`);
      const until = new Date(view.now().getTime() + hours * 3_600_000).toISOString();
      store.setPace({ seat, pace: pace as "close" | "quiet", until, by: me, at: now });
      return { lead, seat, pace, until };
    }
    case "course": {
      const seat = seatArg(args.seat);
      const kept = store.courses(COURSES_MOST).filter((course) => !seat || course.seat === seat);
      return {
        courses: kept.map((course) => ({
          lead: view.named(course.seat).name,
          seat: course.seat,
          course: course.now,
          since: course.since,
          ...(course.closedAt ? { closed: course.closedAt } : {}),
        })),
        changes: store.courseLines(seat ?? "", COURSES_MOST).map(shown),
      };
    }
    case "flag": {
      const kind = text(args.kind);
      if (kind !== "wrong" && kind !== "missing")
        throw new TimelineRefused(
          "do=flag needs `kind`: wrong (a line misreads its sources) or missing (a source no line tells)",
        );
      const why = text(args.why).slice(0, table.flagChars);
      if (!why) throw new TimelineRefused("do=flag needs `why`: what the record says that the line does not");
      const lineId = Number(args.line);
      const line = Number.isInteger(lineId) && lineId > 0 ? store.line(lineId) : null;
      const source = text(args.source);
      if (kind === "wrong" && !line) throw new TimelineRefused("a wrong line is named by `line`, its id in do=read");
      if (kind === "missing" && !source && !line)
        throw new TimelineRefused("a missing story is named by `source`, the record address it is in");
      const id = store.addFlag({
        lineId: line?.id ?? null,
        source: source || null,
        kind,
        why,
        by: me,
        at: now,
        scribeModel: line?.model ?? view.model(root),
      });
      return { flag: id, shown: `the narrator is shown the newest ${policy.flagsShown} flags with each prompt` };
    }
    case "stats": {
      const days = Math.min(STATS_DAYS_MOST, Math.max(1, Number(args.days) || STATS_DAYS));
      const since = new Date(view.now().getTime() - days * 86_400_000).toISOString();
      return {
        mode,
        days,
        ...store.stats(since),
        paces: paces(),
        note: "tier now: lines that woke you; digest: the new lines told you, mailed alone or with a wake, or with a turn that opened anyway; another tier (heartbeat, soft): a wake only an older room sent. sent: delivered as mail; rode: carried by a turn that opened anyway; scheduled: a heartbeat a still older room set for later, not known to be delivered; shadow: only recorded. acted: the turn it opened mailed a Lead a word that starts its turn, or asked the owner; it informs, it tunes nothing",
      };
    }
  }
  throw new TimelineRefused(`do=${act} is not served`);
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
