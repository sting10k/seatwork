import { existsSync } from "node:fs";
import { join } from "node:path";
import mailConfig from "../../shared/mail.json";
import table from "../../shared/timeline.json";
import { rolesWhere, traits } from "../../shared/workflow";
import { PROJECT_FILES } from "../paths";
import { QUIET } from "../signals";
import { checkAnswer, type Checked, type Outcome } from "./answer";
import {
  addressesOf,
  cutMark,
  fitItems,
  heardOf,
  knownTo,
  mailItem,
  promptOf,
  ROOM_LABEL,
  toldOf,
  turnItems,
  unreadOf,
  type Episode,
  type Item,
  type MailItem,
  type Named,
  type RawItem,
  type RecordEntry,
  type ShownFlag,
} from "./episodes";
import { factLines, isAsk, overdueLine } from "./facts";
import { ScribeSeat, type Job, type ScribeHost, type ScribeKept } from "./scribe";
import { byTime, TimelineStore, type Line, type NewLine, type Pace, type WaitingRow } from "./store";
import { timelineTool, TimelineRefused } from "./tool";
import {
  digestMail,
  pointerMail,
  ridingDigest,
  wakeMail,
  type Digest,
  type DigestLead,
  type DigestReports,
} from "./wakes";

/** The Timeline district: a narrator seat tells what each Lead and the seats under it did and answers fixed questions of each episode through its tool, the room adds the facts it holds, the watching seat is mailed the new lines it has not seen as a digest, and is woken at once only by a line that shows the work going other than its Lead said and that no mail of it already told it, as soon as the pace it set for that Lead says. */

export { TimelineRefused };

/** The policy's timeline key: see paseo/policy.json for what each number means. */
export interface TimelinePolicy {
  mode: "off" | "shadow" | "on";
  episodeChars: number;
  batchSeconds: number;
  scribeRotateTokens: number;
  queueMost: number;
  coalesceMinutes: number;
  digestLines: number;
  digestMinutes: number;
  quietMinutes: number;
  paceHoursMost: number;
  flagsShown: number;
  keepDays: number;
}

/** A seat as the timeline knows it: its name, role, the seat above it, its project, and whether the app still has it open. */
export interface SeatInfo extends Named {
  parent: string | null;
  project: string | null;
  open: boolean;
}

/** What the timeline reads of mail and sends: a seat's mail by when it was delivered, waiting or sent, a project's mail after an id or up to a time, the seats a project's mail reached and those it may still reach, the seat a delivery of it went on to when a successor took a seat's place or an adopter took the seat that sent it, the seats a seat replaced, its predecessor first, whether a text of the room's opened the seat's turn under way, the wake mail, a wake withdrawn while it still waits for its seat (false once it went), and whether a body it posts reaches the seat whole. */
export interface TimelineMail {
  received(seat: string, afterMs: number, untilMs: number, limit: number): MailItem[];
  waiting(seat: string, limit: number): MailItem[];
  sent(seat: string, afterId: number, limit: number): MailItem[];
  after(root: string, afterId: number, limit: number): MailItem[];
  posted(root: string, afterId: number, before: string, limit: number): (MailItem & { answered: boolean })[];
  reached(root: string, id: number): { reached: string[]; waiting: string[] };
  heir(root: string, id: number, seat: string): string | null;
  replaced(seat: string): string[];
  opened(seat: string): boolean;
  post(to: string, subject: string, body: string): Promise<number>;
  withdraw(seat: string, id: number, why: string): boolean;
  whole(body: string): boolean;
}

/** What the district takes from the room; `projects` the projects a seat sits in, `registered` every project of the room, `ownMode` the mode a project's own settings give its timeline (null for none), `projectsNamed` those a word names; `running` whether a seat is in a turn. */
export interface TimelineDeps {
  policy(): TimelinePolicy | undefined;
  log(line: string): void;
  busyTimeoutMs: number;
  now?(): Date;
  later?(ms: number, run: () => void): () => void;
  homeOf(root: string): string | null;
  projectName(root: string): string;
  projects(): string[];
  registered(): string[];
  ownMode(root: string): TimelinePolicy["mode"] | null;
  projectsNamed(word: string): string[];
  seat(id: string): SeatInfo | null;
  seatsOf(root: string): SeatInfo[];
  running(seat: string): boolean;
  record(root: string, ref: string): RecordEntry[];
  mail: TimelineMail;
  held(root: string): string | null;
  scribe: ScribeHost;
}

/** A Lead's turns since it last came to rest, as the last ended, or, `goesOn`, its turns so far while it has not, since they were last given: where the record keeps each, oldest first, with when it began and ended and, on the Lead's first, who wrote the prompt it was opened with, when the first began and when the last ended or, `goesOn`, the turn after began, until which its mail is taken, the mail the room sent up from the last one's final message as its report, null for none, and the report that went up with the room's lines under it, `quiet` when it went quiet, read with its reader's next mail, as progress replaced unread by the next, `closes` when it closed the Lead's work; none when no report went. */
export interface LeadTurn {
  seat: string;
  turns: readonly {
    ref: string;
    startedAt: string;
    endedAt: string;
    entries?: readonly RecordEntry[];
    opener?: string;
  }[];
  startedAt: string;
  endedAt: string;
  report: number | null;
  up?: { to: string[]; quiet?: boolean; closes?: boolean } | null;
  goesOn?: boolean;
}

/** A project's timeline as the district holds it: its store, its narrator, and since when an outage lasts; the turns an outage left unnarrated are in the store. */
interface Project {
  root: string;
  store: TimelineStore;
  scribe: ScribeSeat;
  degraded: { since: string } | null;
}

const BATCH_MOST = 6;
const MAIL_READ = 200;
const ADDRESSES_KEPT = 50;
const FLUSHED_KEPT = 200;
const WAKE_ITEMS = 200;
const DIGEST_READ = 200;
const RIDING_CHARS = 9_000;
const FLAGS_MOST = 20;
const WAKES_WITHDRAWN = 5;
const REPORTS_READ = 50;
const WAITING_READ = 1000;
const CLOSES_KEPT = 50;

/** The largest count from 1 to `most` that `fits`, in a few tries, trying all first, as fewer may add a note of what is left; 0 when one does not fit. */
function fitted(most: number, fits: (count: number) => boolean): number {
  if (most < 1) return 0;
  if (fits(most)) return most;
  let low = 0;
  let high = most;
  while (high - low > 1) {
    const middle = Math.floor((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle;
  }
  return low;
}

const NARRATOR = rolesWhere((role) => role.narrates === true)[0];
const LIMITS = {
  linesMost: table.linesMost,
  lineChars: table.lineChars,
  quoteChars: table.quoteChars,
  courseChars: table.courseChars,
};
const OBJECTION_DONE: Record<Outcome, string> = {
  taken: "took it",
  "set aside": "set it aside",
  open: "has not settled it",
};
const READING = table.reading;

const hhmm = (at: string): string => at.slice(11, 16);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

const RIDES = "it came with a turn that opened";

const CURSOR = {
  facts: "timeline:facts",
  overdue: "timeline:overdue",
  wokeLines: "timeline:woke:lines",
  received: (seat: string) => `timeline:received:${seat}`,
  sent: (seat: string) => `timeline:sent:${seat}`,
  read: (seat: string) => `timeline:read:${seat}`,
  digest: (seat: string) => `timeline:digest:${seat}`,
  plan: (seat: string) => `timeline:plan:${seat}`,
};

/** The district: one store and narrator per project, the facts read each minute, the wakes and digests it sends or, in shadow, records. */
export class Timeline {
  private readonly projects = new Map<string, Project>();
  private readonly opening = new Set<string>();
  private readonly gone = new Set<string>();
  private readonly letGone = new Set<string>();
  private readonly evaluating = new Set<string>();
  private readonly evaluateAgain = new Set<string>();
  private closed = false;

  constructor(private readonly deps: TimelineDeps) {}

  /** The mode in force: off without a timeline key or a narrator role. */
  get mode(): TimelinePolicy["mode"] {
    const mode = this.deps.policy()?.mode;
    return NARRATOR && (mode === "shadow" || mode === "on") ? mode : "off";
  }

  private get policy(): TimelinePolicy {
    return this.deps.policy()!;
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private later(ms: number, run: () => void): () => void {
    if (this.deps.later) return this.deps.later(ms, run);
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  }

  /** Runs `work`, a failure said in the log under `what`. */
  private attempt<T>(what: string, work: () => T): T | undefined {
    try {
      return work();
    } catch (error) {
      this.deps.log(`timeline: ${what}: ${(error as Error).message}`);
      return undefined;
    }
  }

  /** The mode a project's own settings give its timeline, which replaces the room's there; null for none, and where the room has no timeline key or narrator role to run one on. */
  private ownMode(root: string | null): TimelinePolicy["mode"] | null {
    return NARRATOR && root && this.deps.policy() ? this.deps.ownMode(root) : null;
  }

  /** The mode in force at a project: its own where its settings give one, else the room's. */
  modeAt(root: string | null): TimelinePolicy["mode"] {
    return this.ownMode(root) ?? this.mode;
  }

  /** Whether the timeline runs at the project at `root`, narrating or on: what the turns of its Leads are read for. */
  activeAt(root: string | null): boolean {
    return root !== null && this.modeAt(root) !== "off";
  }

  /** Whether a Lead's report of progress in the project at `root` goes up quiet: the timeline keeps it, and wakes the watching seat for what matters. */
  silencesStatus(root: string | null): boolean {
    return this.modeAt(root) === "on";
  }

  /** A seat by id as a narration names it: the owner and the room by those words, a seat the room does not know by its id. */
  named(seat: string): Named {
    if (seat === "owner" || seat === "human") return { seat, name: "the owner", role: "owner" };
    if (seat === "room") return { seat, name: "the room", role: ROOM_LABEL };
    const info = this.deps.seat(seat);
    return info ? { seat, name: info.name, role: info.role } : { seat, name: seat.slice(0, 8), role: "seat" };
  }

  /** The Lead a seat works under, itself when it is one: the nearest seat above that briefs others. */
  leadOf(seat: string): Named | null {
    let at: string | null = seat;
    for (let depth = 0; at && depth < 16; depth += 1) {
      const info = this.deps.seat(at);
      if (!info) return null;
      if (traits(info.role).briefs) return { seat: at, name: info.name, role: info.role };
      at = info.parent;
    }
    return null;
  }

  /** Whether `seat` sits under `ancestor`. */
  private below(ancestor: string, seat: string): boolean {
    let at = this.deps.seat(seat)?.parent ?? null;
    for (let depth = 0; at && depth < 16; depth += 1) {
      if (at === ancestor) return true;
      at = this.deps.seat(at)?.parent ?? null;
    }
    return false;
  }

  /** The seat a project's timeline wakes: its newest seat whose role watches that the app still has open; none while none is, and its lines wait. */
  watcherOf(root: string): string | null {
    return this.deps.seatsOf(root).findLast((seat) => seat.open && traits(seat.role).watches === true)?.seat ?? null;
  }

  /** A project's timeline, opened on first use; null for a project with no home in the room home, and for one whose mode is off, which is let go once. */
  project(root: string): Project | null {
    if (this.closed) return null;
    if (this.modeAt(root) === "off") {
      void this.letGo(root);
      return null;
    }
    this.letGone.delete(root);
    const known = this.projects.get(root);
    if (known) return known;
    const home = this.deps.homeOf(root);
    if (!home) return null;
    const store = new TimelineStore(join(home, PROJECT_FILES.timeline), this.deps.busyTimeoutMs, () => this.now());
    const project: Project = {
      root,
      store,
      scribe: this.narrator(root),
      degraded: null,
    };
    // an outage the last run left open is still one: its back line comes with the next answer
    const last = this.attempt("the last outage was not read", () => store.lastOfKinds(["degraded", "back"]));
    if (last?.kind === "degraded") project.degraded = { since: last.at };
    this.projects.set(root, project);
    // the turns the last run gave the narrator and did not see told are this run's to narrate
    const kept = this.attempt("the turns waiting for the narrator were not read", () =>
      this.keptOf(store.waiting(WAITING_READ)),
    );
    if (kept) project.scribe.restore(kept);
    return project;
  }

  /** A project's own timeline mode was changed in its settings: turned off, it is let go now, not at its next use; turned on, it opens at its next. */
  async modeChanged(root: string): Promise<void> {
    if (this.modeAt(root) === "off") await this.letGo(root);
  }

  /** A project whose mode is off: closed as one that left the registry, its narrator seats archived, once while it stays off. */
  private letGo(root: string): Promise<unknown> {
    if (this.letGone.has(root)) return Promise.resolve();
    this.letGone.add(root);
    return this.retire(root).then(
      (seats) => seats.length && this.deps.log(`timeline: the timeline of ${root} is off; let go ${seats.join(", ")}`),
      (error) => this.deps.log(`timeline: the narrators of ${root} were not let go: ${error}`),
    );
  }

  /** The narrator's work as the last run left it: the newest prompt sent is the one in flight, and every other turn not told waits in the queue, oldest first. */
  private keptOf(rows: readonly WaitingRow[]): ScribeKept {
    for (const row of rows) if (row.gone) this.markGone(row.lead);
    const job = Math.max(0, ...rows.map((row) => row.sent?.job ?? 0));
    const sent = rows.filter((row) => row.sent?.job === job);
    const waiting = (row: WaitingRow) => ({ id: row.id, episode: JSON.parse(row.episode) as Episode });
    return {
      queue: rows.filter((row) => !sent.includes(row)).map(waiting),
      flight: sent.length
        ? {
            job: { episodes: sent.map((row) => waiting(row).episode), ids: sent.map((row) => row.id) },
            seat: sent[0].sent!.narrator,
            key: sent[0].sent!.key,
          }
        : null,
    };
  }

  /** A Lead the timeline forgot: an answer still owed for its turns keeps no course for it. */
  private markGone(seat: string): void {
    if (this.gone.size >= FLUSHED_KEPT * 10) this.gone.clear();
    this.gone.add(seat);
  }

  /** Keeps an episode given to the narrator until it is told; its row. */
  private waitFor(store: TimelineStore, episode: Episode): number {
    return store.wait({
      lead: episode.lead.seat,
      at: this.now().toISOString(),
      episode: JSON.stringify(episode),
      sources: addressesOf([episode]),
    });
  }

  /** The narrator seat of a project, with what it does with an answer and a failure. */
  private narrator(root: string): ScribeSeat {
    return new ScribeSeat(root, {
      host: this.deps.scribe,
      title: `${traits(NARRATOR).label || NARRATOR} - ${this.deps.projectName(root)}`,
      limits: () => ({
        batchSeconds: this.policy.batchSeconds,
        queueMost: this.policy.queueMost,
        rotateTokens: this.policy.scribeRotateTokens,
        answerMinutes: table.answerMinutes,
        batchMost: BATCH_MOST,
        promptChars: mailConfig.deliveryChars,
      }),
      now: () => this.now().getTime(),
      later: (ms, run) => this.later(ms, run),
      log: this.deps.log,
      prompt: (job) => this.promptFor(root, job),
      failed: (job, reason) => this.failed(root, job, reason),
      overflowed: (job) => this.overflowed(root, job),
      sent: (job, seat, key) => this.sentTo(root, job, seat, key),
      held: () => this.deps.held(root),
    });
  }

  /** A Lead came to rest, whatever its turns' outcomes, or goes on past the turns the room holds toward its finish: its report up, and only that, is known to whom it went, once it reached them where it went quiet, its course is closed when that report closed its work, and its episode, each turn's steps under that turn with the mail it sent in it, and the mail it got since its last episode, but reports from below given before, by when it came against when each turn began, goes to the narrator; turns whose records hold no item and that sent no mail go nowhere, and the mail they got waits for the next. */
  leadTurnEnded(turn: LeadTurn): void {
    const info = this.deps.seat(turn.seat);
    const root = info?.project;
    if (!info || !root || !traits(info.role).briefs) return;
    const project = this.project(root);
    if (!project) return;
    if (turn.up) this.reportedUp(project, turn.seat, turn.up);
    this.attempt(`the turn of ${turn.seat} was not given to the narrator`, () => {
      const { store } = project;
      const lead = this.named(turn.seat);
      const until = Date.parse(turn.endedAt);
      const since = store.cursor(CURSOR.received(turn.seat));
      const got = this.deps.mail.received(turn.seat, since, until, MAIL_READ);
      const flushed = store.flushed(
        turn.seat,
        got.map((mail) => mail.id),
      );
      const received = got.filter((mail) => !flushed.has(mail.id));
      const sentAll = this.deps.mail.sent(turn.seat, store.cursor(CURSOR.sent(turn.seat)), MAIL_READ);
      // the report the room wrote from the final message is the turn's last words: a mail of the turn, kept once
      const reports = new Set(sentAll.filter((mail) => mail.id === turn.report));
      const reportedTo = [...new Set([...reports].flatMap((mail) => mail.to))];
      const quiet = turn.up?.quiet === true;
      const turns = turn.turns;
      // a mail the Lead sent is of the last turn begun by its time; one sent before any is of the first
      const sentIn = (mail: MailItem) =>
        Math.max(
          turns.findLastIndex((one) => Date.parse(one.startedAt) <= Date.parse(mail.at)),
          0,
        );
      const sent = (mail: MailItem, ref?: string): RawItem => ({
        ...this.item(mail, ref, reports.has(mail)),
        ...(quiet && reports.has(mail) ? { unread: true } : {}),
      });
      const parts = turns.map((one, index) => [
        // a turn the record did not keep carries the steps a narration reads itself
        ...turnItems(
          lead,
          one.ref,
          one.entries ?? this.deps.record(root, one.ref),
          one.startedAt,
          index === turns.length - 1 && reportedTo.length > 0,
          one.entries !== undefined,
          one.opener === undefined ? null : this.named(one.opener),
        ),
        ...sentAll.filter((mail) => sentIn(mail) === index).map((mail) => sent(mail, one.ref)),
      ]);
      const loose = turns.length ? [] : sentAll.map((mail) => sent(mail));
      const shown = parts.flatMap((items, index) =>
        items.length ? [{ items, at: Date.parse(turns[index].startedAt) }] : [],
      );
      const own = shown.length > 0 || loose.length > 0;
      // a mail the Lead got stands after each shown turn begun by its time, before the next
      const gotAfter = (mail: MailItem) => shown.filter((one) => one.at <= Date.parse(mail.at)).length;
      const gotIn = (after: number) =>
        received.filter((mail) => gotAfter(mail) === after).map((mail) => this.item(mail));
      const raw: RawItem[] = own
        ? [...gotIn(0), ...shown.flatMap((one, index) => [...one.items, ...gotIn(index + 1)]), ...loose]
        : [];
      const span = {
        startedAt: turn.startedAt,
        endedAt: turn.endedAt,
        closes: turn.up?.closes === true,
        // the episode keeps where each turn is and when, not its steps, which its items hold
        turns: turns.map(({ ref, startedAt, endedAt }) => ({ ref, startedAt, endedAt })),
        ...(turn.goesOn ? { goesOn: true } : {}),
      };
      const episode = raw.length ? this.episode(project, lead, raw, span, false) : null;
      // the turn is kept with the cursors that took its mail, so a restart narrates it rather than skips it
      const id = store.atomically(() => {
        if (own) store.moveCursor(CURSOR.received(turn.seat), until);
        if (own && flushed.size) store.dropFlushed(turn.seat, [...flushed]);
        if (sentAll.length) store.moveCursor(CURSOR.sent(turn.seat), sentAll[sentAll.length - 1].id);
        if (turn.up?.closes) store.closeCourse(turn.seat, turn.endedAt, CLOSES_KEPT);
        return episode ? this.waitFor(store, episode) : null;
      });
      if (episode && id !== null) project.scribe.enqueue({ id, episode });
    });
  }

  /** A Lead's report went up: a watching seat it reached, unless quiet, knows what it told, and no wake waiting for it says that again. */
  private reportedUp(project: Project, seat: string, up: NonNullable<LeadTurn["up"]>): void {
    if (up.quiet) return;
    this.attempt(`the report of ${seat} was not kept as told`, () => {
      const watcher = this.watcherOf(project.root);
      if (watcher && up.to.includes(watcher))
        this.withdrawKnown(project, watcher, "a report that reached you told its lines");
    });
  }

  /** A mail as an episode's item; `turn` the turn it was sent in, `report` whether it carries that turn's last words. */
  private item(mail: MailItem, turn?: string, report = false): RawItem {
    return mailItem(mail, (seat) => this.named(seat), turn, report);
  }

  /** An episode of a Lead from its items, at its turn or, for reports alone, at `at`: cut to size; its course is read when its prompt is built. */
  private episode(
    project: Project,
    lead: Named,
    raw: RawItem[],
    at: string | NonNullable<Episode["turn"]>,
    flushed: boolean,
  ): Episode {
    const episode: Episode = {
      lead,
      at: typeof at === "string" ? at : at.startedAt,
      turn: typeof at === "string" ? null : at,
      refs: [...new Set(raw.map((item) => item.address.replace(/#\d+$/, "")))],
      items: [],
      course: null,
      closed: null,
      flushed,
    };
    episode.items = fitItems(raw, Math.min(this.policy.episodeChars, this.itemsRoom(episode, raw)));
    return episode;
  }

  /** What a prompt of this episode alone leaves its items within one delivery: past its own words, with a course at its longest and no flag, and each item's cut mark. */
  private itemsRoom(episode: Episode, raw: RawItem[]): number {
    const blank = {
      ...episode,
      course: "c".repeat(table.courseChars),
      items: raw.map((item) => ({ ...item, text: "", truncated: false })),
    };
    const words = promptOf([blank], { flags: [], bounds: LIMITS }).length;
    const marks = raw.reduce((sum, item) => sum + cutMark(item).length, 0);
    return mailConfig.deliveryChars - words - marks;
  }

  /** The newest flags of a project, shown to the narrator as what not to write. */
  private flagsFor(project: Project): ShownFlag[] {
    const most = Math.max(0, Math.min(FLAGS_MOST, this.policy.flagsShown));
    if (most === 0) return [];
    return project.store.flags(most).map((flag) => ({
      kind: flag.kind,
      text: flag.kind === "wrong" ? `"${flag.lineText ?? `line ${flag.lineId}`}"` : (flag.source ?? ""),
      why: flag.why,
    }));
  }

  /** A job's prompt: each episode shows its Lead's course as recorded now, which its answer is held to, or none once a report closed it, with the newest such close before it, and the newest flags, of which a prompt of one episode shows as many as fit one delivery. */
  private promptFor(root: string, job: Job): string {
    const project = this.project(root)!;
    const before = new Map<string, { until: string; closed: string | null }>();
    for (const episode of job.episodes) {
      const seat = episode.lead.seat;
      const kept = project.store.course(seat);
      const until = episode.turn?.endedAt ?? episode.at;
      const last = before.get(seat);
      const closes = project.store.closes(seat, last?.until ?? kept?.since ?? "", until);
      episode.closed = closes.at(-1) ?? last?.closed ?? null;
      episode.course = episode.closed ? null : (kept?.now ?? null);
      before.set(seat, { until, closed: episode.closed });
    }
    const flags = this.flagsFor(project);
    let prompt = promptOf(job.episodes, { flags, bounds: LIMITS });
    // an episode alone always goes, its items fitted to one delivery when it was made: the flags give way, oldest first, where they would pass it
    while (job.episodes.length === 1 && flags.length > 0 && prompt.length > mailConfig.deliveryChars) {
      flags.pop();
      prompt = promptOf(job.episodes, { flags, bounds: LIMITS });
    }
    return prompt;
  }

  /** Opens the project of a narrator `seat`, where a prompt the last run sent it may wait though nothing of this run opened it yet. */
  private openOf(seat: string): void {
    const home = this.deps.seat(seat)?.project;
    if (home) this.project(home);
  }

  /** The narrator `seat` calls its tool with its answer to the prompt in flight: held to the prompt's episodes and kept whole, or refused with what to fix and nothing kept. */
  async narrate(seat: string, args: Record<string, unknown>): Promise<string> {
    this.openOf(seat);
    const project = [...this.projects.values()].find((one) => one.scribe.awaiting(seat));
    const job = project?.scribe.awaiting(seat);
    if (!project || !job) throw new TimelineRefused("no episodes wait for your answer: end your turn");
    const read = checkAnswer(args, job.episodes, { limits: LIMITS });
    if ("problems" in read)
      throw new TimelineRefused(
        `nothing of this answer was kept. Fix each of these and call again with the whole answer: ${read.problems.join("; ")}`,
      );
    project.scribe.took();
    this.recovered(project);
    this.attempt(`the narration of ${project.root} was not kept`, () => this.keepNarration(project, job, read.checked));
    await this.evaluate(project.root);
    const { lines, courses, objections } = read.checked;
    return `taken: ${plural(lines.length, "line")}, ${plural(courses.length, "course")}, ${plural(objections.length, "objection")}. End your turn.`;
  }

  /** Keeps a narration whole, with its turns told: its lines, each course stated, each objection as a line of its own; new work set after a Lead's work closed with no mail from above, and an objection set aside, are what may wake the watching seat, while a change of course the narrator read waits for a digest, as a retelling does, and a Lead's first course after new work from above, its plan, is marked for a digest at once. A course is a change of the one its episode showed, or of one this answer stated before it since a report last closed its Lead's work, in a turn that sent the report closing its Lead's work too; a Lead the timeline forgot gets none. */
  private keepNarration(project: Project, job: Job, checked: Checked): void {
    project.store.atomically(() => {
      this.keepLines(project, job, checked);
      project.store.dropWaiting(job.ids);
    });
  }

  /** Whether no mail from a seat above a Lead, or a seat one of them replaced, beyond a word that starts no turn, was delivered to it from `closed`, mail waiting for the turn that closed it to end, and by `until`; false for a Lead with no seat above, or whose mail cannot be read. */
  private unaskedSince(seat: string, closed: string, until: string): boolean {
    const asked = this.attempt(`the mail ${seat} got since its work closed was not read`, () => {
      const above = new Set<string>();
      let at = this.deps.seat(seat)?.parent ?? null;
      for (let depth = 0; at && depth < 16; depth += 1) {
        above.add(at);
        for (const old of this.deps.mail.replaced(at)) above.add(old);
        at = this.deps.seat(at)?.parent ?? null;
      }
      if (above.size === 0) return true;
      return this.deps.mail
        .received(seat, Date.parse(closed) - 1, Date.parse(until), MAIL_READ)
        .some((mail) => !QUIET.has(mail.signal) && above.has(mail.sender));
    });
    return asked === false;
  }

  /** The lines, courses and objections of a narration; a line its episode's quiet report tells waits for that report to reach the seats it went to, a course among them for those seats whatever other mail of the episode they had. */
  private keepLines(project: Project, job: Job, checked: Checked): void {
    const { store } = project;
    const model = this.modelOf(project.root);
    const at = this.now().toISOString();
    const keep = (
      episode: Episode,
      line: Pick<NewLine, "at" | "text" | "sources" | "kind" | "tier"> & Partial<NewLine>,
      known: (reached: readonly string[]) => string[],
    ) => {
      const knownTo = known([]);
      const id = store.addLine({
        seat: episode.lead.seat,
        name: episode.lead.name,
        role: episode.lead.role,
        byCode: false,
        truncated: false,
        model,
        ...line,
        knownTo,
      }).id;
      const unread = unreadOf(episode);
      if (unread)
        store.awaitReport(
          unread.mail,
          known(unread.to).filter((seat) => !knownTo.includes(seat)),
          [id],
          at,
        );
      return id;
    };
    for (const line of checked.lines) {
      const episode = job.episodes[line.episode];
      keep(
        episode,
        {
          at: line.items.reduce((latest, item) => (item.at > latest ? item.at : latest), "") || episode.at,
          text: line.text,
          sources: line.sources,
          kind: "narrated",
          tier: "store",
          truncated: line.truncated,
        },
        (reached) => knownTo(line.items, reached),
      );
    }
    const heldTo = new Map<string, string | null>();
    const closed = new Map<string, string>();
    for (const course of checked.courses) {
      const episode = job.episodes[course.episode];
      const lead = episode.lead;
      if (this.gone.has(lead.seat)) continue;
      // a course stated before a report closed its Lead's work is not what new work after it changes
      if (episode.closed && closed.get(lead.seat) !== episode.closed) {
        closed.set(lead.seat, episode.closed);
        heldTo.delete(lead.seat);
      }
      const before = heldTo.has(lead.seat) ? heldTo.get(lead.seat)! : episode.course;
      heldTo.set(lead.seat, course.now);
      if (before === course.now) continue;
      // the first course after a report closed the Lead's work is a change when no seat above it wrote to it since
      const unasked =
        !before &&
        !!episode.closed &&
        this.unaskedSince(lead.seat, episode.closed, episode.turn?.endedAt ?? episode.at);
      // beside the narrator's reading the line says only what the room holds: the Lead's own words, claiming no cause
      const reason = course.quote ? ` Its words: "${course.quote}".` : "";
      const since = episode.at;
      const id = keep(
        episode,
        {
          at: since,
          text: before
            ? `${lead.name} may have changed course, ${READING}: ${before} → ${sentence(course.now)}${reason}`
            : unasked
              ? `${lead.name}'s work closed with its report at ${hhmm(episode.closed!)} and no mail from above reached it since; it set a new course, ${READING}: ${sentence(course.now)}${reason}`
              : `${lead.name} set its course, ${READING}: ${sentence(course.now)}${reason}`,
          sources: addressesOf([episode]).slice(0, 10),
          byCode: true,
          kind: "course",
          tier: unasked ? "now" : "store",
        },
        (reached) => {
          const seats = (before || unasked ? toldOf : heardOf)(episode.items, reached);
          // a seat the turn's quiet report goes to learns the course from that report, once it reached it
          const report = unreadOf(episode);
          return report ? seats.filter((seat) => !report.to.includes(seat) || reached.includes(seat)) : seats;
        },
      );
      store.setCourse(lead.seat, course.now, since, id);
      // the first course after new work came from above is the Lead's plan, which a digest brings at once
      if (!before && !unasked) store.moveCursor(CURSOR.plan(lead.seat), id);
    }
    for (const objection of checked.objections) {
      const { item, what, outcome } = objection;
      const episode = job.episodes[objection.episode];
      keep(
        episode,
        {
          at: item.at,
          text: `${item.from.name} objected in m${item.address.slice(5, -2)} and ${episode.lead.name} ${OBJECTION_DONE[outcome]}, ${READING}: ${sentence(what)}`,
          sources: [item.address],
          kind: "objection",
          tier: outcome === "set aside" ? "now" : "store",
          truncated: item.truncated,
        },
        (reached) => knownTo([item], reached),
      );
    }
  }

  /** The narrator's model in force at a project, as `provider/model`. */
  private modelOf(root: string): string | null {
    const model = this.deps.scribe.model(root);
    return model ? `${model.provider}/${model.model}` : null;
  }

  /** A line the room writes; a failure to keep it is said in the log. */
  private write(project: Project, line: NewLine): number | null {
    return this.attempt(`a line of ${project.root} was not kept`, () => project.store.addLine(line).id) ?? null;
  }

  /** A line for turns that went unnarrated, by Lead, with where they are. */
  private missed(root: string, episodes: readonly Episode[], why: string): void {
    const project = this.project(root);
    if (!project) return;
    const byLead = new Map<string, Episode[]>();
    for (const episode of episodes) byLead.set(episode.lead.seat, [...(byLead.get(episode.lead.seat) ?? []), episode]);
    for (const [, own] of byLead) {
      const lead = own[0].lead;
      this.write(project, {
        at: this.now().toISOString(),
        seat: lead.seat,
        name: lead.name,
        role: lead.role,
        text: `${plural(own.length, "turn")} of ${lead.name} not narrated: ${why}`,
        sources: addressesOf(own).slice(0, ADDRESSES_KEPT),
        byCode: true,
        kind: "missed",
        tier: "store",
        truncated: false,
        model: null,
      });
    }
  }

  /** Turns past the narrator's queue: said not narrated, and kept no more. */
  private overflowed(root: string, job: Job): void {
    const project = this.project(root);
    if (!project) return;
    this.attempt(`the turns past the queue of ${root} were not said`, () =>
      project.store.atomically(() => {
        this.missed(root, job.episodes, "the narrator's queue was full");
        project.store.dropWaiting(job.ids);
      }),
    );
  }

  /** A job's prompt went to the narrator `seat`, started under `key` or standing: kept, so a restart waits for its answer. */
  private sentTo(root: string, job: Job, seat: string, key: string | null): void {
    const project = this.project(root);
    if (!project) return;
    const turns = job.episodes.map((episode, at) => ({ id: job.ids[at], episode: JSON.stringify(episode) }));
    this.attempt(`the prompt to the narrator of ${root} was not kept`, () =>
      project.store.sendWaiting(turns, seat, key),
    );
  }

  /** A job that could not be narrated: the first failure of an outage writes the line that wakes the watching seat, once; the turns are kept, counted for the line that says it is back. */
  private failed(root: string, job: Job, reason: string): void {
    const project = this.project(root);
    if (!project) return;
    this.deps.log(`timeline: ${root}: ${reason}`);
    this.attempt(`the turns the narrator of ${root} failed were not kept`, () => project.store.failWaiting(job.ids));
    if (!project.degraded) {
      const since = this.now().toISOString();
      project.degraded = { since };
      const watcher = this.watcherOf(root);
      this.write(project, {
        at: since,
        seat: watcher ?? "room",
        name: watcher ? this.named(watcher).name : "the room",
        role: watcher ? this.named(watcher).role : "room",
        text: `timeline degraded since ${hhmm(since)}: ${reason}. Until it is back, read seatwork_seats, the work graph and your mail yourself.`,
        sources: [],
        byCode: true,
        kind: "degraded",
        tier: "now",
        truncated: false,
        model: null,
      });
    }
    void this.evaluate(root);
  }

  /** The narrator answered: an outage ends with a line that says what it did not narrate, before this run too. */
  private recovered(project: Project): void {
    if (!project.degraded) return;
    project.degraded = null;
    const at = this.now().toISOString();
    const watcher = this.watcherOf(project.root);
    const { store } = project;
    this.attempt(`the end of the outage of ${project.root} was not kept`, () =>
      store.atomically(() => {
        const { turns, sources } = store.unnarrated(ADDRESSES_KEPT);
        store.addLine({
          at,
          seat: watcher ?? "room",
          name: watcher ? this.named(watcher).name : "the room",
          role: watcher ? this.named(watcher).role : "room",
          text: `timeline back at ${hhmm(at)}; ${plural(turns, "turn")} ${turns === 1 ? "was" : "were"} not narrated${sources.length ? "; their sources are listed with this line" : ""}.`,
          sources,
          byCode: true,
          kind: "back",
          tier: "store",
          truncated: false,
          model: null,
        });
        store.dropUnnarrated();
      }),
    );
  }

  /** The narrator ended a turn, opened by the room's prompts handed under `prompts`; false when it is no project's narrator. */
  async scribeEnded(
    seat: string,
    failure: string | null,
    contextTokens: number | null,
    prompts: readonly string[],
  ): Promise<boolean> {
    this.openOf(seat);
    for (const project of this.projects.values())
      if (await project.scribe.ended(seat, failure, contextTokens, prompts)) return true;
    return false;
  }

  /** A watching seat's turn ended, `askedOwner` when it put a question on its Owner's list: a wake or digest it was started by is marked acted on when the turn mailed a Lead a word that starts its turn, or asked the owner; a digest held while the turn ran goes now. */
  watcherEnded(
    seat: string,
    woke: readonly { id: number; signal: string; subject: string }[],
    askedOwner: boolean,
  ): void {
    const root = this.deps.seat(seat)?.project;
    const project = root ? this.project(root) : null;
    if (!root || !project) return;
    this.attempt(`the wakes of ${seat} were not marked`, () => {
      for (const mail of woke) {
        const wakes = mail.signal === "TIMELINE" ? project.store.wakesByMail(mail.id) : [];
        if (wakes.length === 0) continue;
        const acted = askedOwner || this.acted(seat, mail.id);
        for (const wake of wakes) project.store.setActed(wake.id, acted);
      }
    });
    void this.evaluate(root).catch((error) => this.deps.log(`timeline: the digest of ${root} was not read: ${error}`));
  }

  /** Whether a watching seat mailed a Lead a word that starts its turn after the mail that woke it. */
  private acted(seat: string, after: number): boolean {
    return this.deps.mail
      .sent(seat, after, MAIL_READ)
      .some(
        (mail) => !QUIET.has(mail.signal) && mail.to.some((to) => traits(this.deps.seat(to)?.role).briefs === true),
      );
  }

  /** The minute's pass over every project: the facts of new mail, asks owed past their time, the reports from below not yet narrated, the narrator's lateness and the wakes. */
  async tick(): Promise<void> {
    for (const root of this.deps.projects()) {
      const project = this.attempt(`the timeline of ${root} was not opened`, () => this.project(root));
      if (!project) continue;
      this.attempt(`the facts of ${root} were not read`, () => this.readFacts(project));
      this.attempt(`the asks of ${root} were not read`, () => this.readOverdue(project));
      this.attempt(`the reports waiting in ${root} were not read`, () => this.flush(project));
      await project.scribe.tick().catch((error) => this.deps.log(`timeline: the narrator of ${root}: ${error}`));
      await this.evaluate(root);
    }
  }

  /** The fact lines of the mail posted in a project since the last read. */
  private readFacts(project: Project): void {
    const { store } = project;
    const mails = this.deps.mail.after(project.root, store.cursor(CURSOR.facts), MAIL_READ);
    if (mails.length === 0) return;
    const lines = factLines(mails, {
      at: this.now().toISOString(),
      named: (seat) => this.named(seat),
      leadOf: (seat) => this.leadOf(seat),
    });
    for (const line of lines) this.write(project, line);
    store.moveCursor(CURSOR.facts, mails[mails.length - 1].id);
  }

  /** A line for each ask a Lead sent up that waited unanswered past its time, once. */
  private readOverdue(project: Project): void {
    const { store } = project;
    const now = this.now().getTime();
    const before = new Date(now - table.overdueAskMinutes * 60_000).toISOString();
    const posted = this.deps.mail.posted(project.root, store.cursor(CURSOR.overdue), before, MAIL_READ);
    for (const mail of posted) {
      if (mail.answered || mail.needs === "nothing" || !isAsk(mail)) continue;
      const lead = this.leadOf(mail.sender);
      if (!lead || lead.seat !== mail.sender || mail.to.every((to) => this.below(lead.seat, to))) continue;
      const to = mail.to.map((seat) => this.named(seat).name).join(", ");
      const minutes = Math.round((now - Date.parse(mail.at)) / 60_000);
      this.write(project, overdueLine(mail, lead, to, minutes, this.now().toISOString()));
    }
    if (posted.length) store.moveCursor(CURSOR.overdue, posted[posted.length - 1].id);
  }

  /** The reports from below to each Lead still open that the narrator was not given yet, whether its Lead took them in a turn still running or they wait for it, narrated on their own as they came: the Lead's turn that takes them is told without them; an archived Lead's mail bounced, and what it took the timeline forgot. */
  private flush(project: Project): void {
    const until = this.now().getTime();
    for (const seat of this.deps.seatsOf(project.root)) {
      if (!traits(seat.role).briefs || !seat.open) continue;
      const since = project.store.cursor(CURSOR.received(seat.seat));
      const came = new Map<number, MailItem>();
      for (const mail of [
        ...this.deps.mail.received(seat.seat, since, until, MAIL_READ),
        ...this.deps.mail.waiting(seat.seat, MAIL_READ),
      ])
        if (this.below(seat.seat, mail.sender)) came.set(mail.id, mail);
      const flushed = project.store.flushed(seat.seat, [...came.keys()]);
      const reports = [...came.values()].filter((mail) => !flushed.has(mail.id)).sort((a, b) => a.id - b.id);
      if (reports.length === 0) continue;
      const lead = this.named(seat.seat);
      const episode = this.episode(
        project,
        lead,
        reports.map((mail) => this.item(mail)),
        reports[0].at,
        true,
      );
      const id = project.store.atomically(() => {
        project.store.addFlushed(
          seat.seat,
          reports.map((mail) => mail.id),
          FLUSHED_KEPT,
        );
        return this.waitFor(project.store, episode);
      });
      project.scribe.enqueue({ id, episode });
    }
  }

  /** How long a line that wakes waits under its Lead's pace, so that lines close in time go in one wake. */
  private waitMs(pace: Pace["pace"] | undefined): number {
    if (pace === "close") return 0;
    return (pace === "quiet" ? this.policy.quietMinutes : this.policy.coalesceMinutes) * 60_000;
  }

  /** Whether a Lead is in a turn. */
  private inTurn(seat: string): boolean {
    return traits(this.deps.seat(seat)?.role).briefs === true && this.deps.running(seat);
  }

  /** The quiet reports lines wait for, as the mail store has them now: a seat a report reached knows the lines it told, and one it never will reach (it bounced or expired) is owed them again; a report that went on to a seat's successor, or to the seat that adopted its sender, waits for that one with the lines that rest on it alone, the others its news; the seats that learnt a line. */
  private reportsRead(project: Project): Set<string> {
    const learnt = new Set<string>();
    const { store } = project;
    for (const { mail, seats } of store.awaitedReports(REPORTS_READ)) {
      const now = this.deps.mail.reached(project.root, mail);
      for (const asked of seats) {
        const held = now.reached.includes(asked) || now.waiting.includes(asked);
        const seat = held ? asked : (this.deps.mail.heir(project.root, mail, asked) ?? asked);
        if (seat !== asked) this.passOn(store, mail, asked, seat);
        if (now.waiting.includes(seat)) continue;
        const reached = now.reached.includes(seat);
        const ended = store.reportReached(mail, seat, reached);
        if (reached && ended.length) learnt.add(seat);
        else if (!reached) this.owe(store, seat, ended);
      }
    }
    return learnt;
  }

  /** The report `mail` went on from `from` to `to`: the lines that rest on it alone wait for it to reach `to`; a line that rests on more waits no more, as `to` holds no more than the report, and is its news as any line it does not know. */
  private passOn(store: TimelineStore, mail: number, from: string, to: string): void {
    const report = `mail:${mail}#0`;
    const alone = store
      .linesById(store.waitingOn(mail, from))
      .filter((line) => line.sources.every((source) => source === report))
      .map((line) => line.id);
    store.passReport(mail, from, to, alone);
  }

  /** Lines no longer wait for a report to reach `seat`: its digest's place goes back before the first of them, so a digest shows them, and the lines shown since, which it knows, it shows not again. */
  private owe(store: TimelineStore, seat: string, lines: readonly number[]): void {
    if (lines.length === 0) return;
    const first = Math.min(...lines);
    if (store.cursor(CURSOR.digest(seat)) >= first) store.moveBack(CURSOR.digest(seat), first - 1);
  }

  /** One pass of `mailWatcher` at a time for a project: a call while one runs asks for one more right after it, so no two passes move its places at once. */
  async evaluate(root: string): Promise<void> {
    if (this.closed) return;
    if (this.evaluating.has(root)) {
      this.evaluateAgain.add(root);
      return;
    }
    this.evaluating.add(root);
    try {
      await this.mailWatcher(root);
    } finally {
      this.evaluating.delete(root);
      if (this.evaluateAgain.delete(root))
        void this.evaluate(root).catch((error) => this.deps.log(`timeline: a second pass of ${root} failed: ${error}`));
    }
  }

  /** Mails the watching seat: a wake with the lines that show the work going other than a Lead said, that it does not know from mail or a read, once one of them is as old as its Lead's pace asks, carrying the lines that wait with it; else a digest of those lines when one is due, and where every line due waits for a quiet report to reach it, a pointer to those reports; each of only as many lines as its reader is handed whole, the rest left for the next, and all of them where its mail could not be posted. In shadow, each is only recorded. A report that reached it first tells it what it told, and a wake of only such lines still waiting for it is withdrawn. */
  private async mailWatcher(root: string): Promise<void> {
    if (this.closed) return;
    const project = this.project(root);
    const watcher = this.watcherOf(root);
    if (!project || !watcher) return;
    const { store } = project;
    const learnt = this.attempt(`the reports read in ${root} were not read`, () => this.reportsRead(project));
    if (learnt?.has(watcher)) this.withdrawKnown(project, watcher, "a report that reached you told its lines");
    const now = this.now().getTime();
    const due = this.attempt(`the wakes of ${root} were not read`, () => {
      const read = store.wakingAfter(store.cursor(CURSOR.wokeLines), WAKE_ITEMS);
      const paces = new Map(store.paces(this.now().toISOString()).map((pace) => [pace.seat, pace.pace]));
      const seen = store.cursor(CURSOR.read(watcher));
      const open = read.filter((line) => line.id > seen && !line.knownTo.includes(watcher));
      // lines that wake for nothing are passed, so they never hold the place of those that wake
      const passed = read.filter((line) => line.id < (open[0]?.id ?? Infinity)).at(-1);
      if (passed) store.moveCursor(CURSOR.wokeLines, passed.id);
      const ripe = open.some((line) => {
        const pace = paces.get(line.seat);
        const age = now - Date.parse(line.at);
        const wait = this.waitMs(pace);
        // a Lead in a turn reads mail only when it ends, and the report that ends it may tell the line
        const held = pace !== "close" && age < wait + table.heldMinutes * 60_000 && this.inTurn(line.seat);
        return age >= wait && !held;
      });
      return ripe ? { lines: open, last: read[read.length - 1].id } : null;
    });
    const digest = this.attempt(`the digest of ${root} was not read`, () =>
      this.digestOf(project, watcher, due?.lines ?? null),
    );
    if (!due && !digest) return;
    const at = this.now().toISOString();
    const reasons = due ? [...new Set(due.lines.map((line) => line.kind))] : [];
    // what goes is what its reader is handed whole: a wake's own lines first, then the digest's first lines that fit beside them, else it waits
    const whole = (mail: { body: string }) => this.deps.mail.whole(mail.body);
    const woke = due
      ? Math.max(
          1,
          fitted(due.lines.length, (count) => whole(wakeMail(due.lines, reasons, null, count))),
        )
      : 0;
    // a digest whose lines all wait for reports carries nothing with a wake, and goes alone as a pointer to those reports
    const pointer = !due && digest && digest.lines.length === 0 ? digest : null;
    const carried = digest?.lines.length
      ? due
        ? fitted(digest.lines.length, (count) => whole(wakeMail(due.lines, reasons, digest.first(count), woke)))
        : Math.max(
            1,
            fitted(digest.lines.length, (count) => whole(digestMail(digest.first(count)))),
          )
      : 0;
    const shown = digest && carried ? digest.first(carried) : null;
    // the places move before the mail goes, so a digest riding on a turn of the watcher that opens meanwhile, its own mail's among them, shows none of it again
    const from = { woke: store.cursor(CURSOR.wokeLines), digest: store.cursor(CURSOR.digest(watcher)) };
    if (due) store.moveCursor(CURSOR.wokeLines, due.last);
    if (shown) store.moveCursor(CURSOR.digest(watcher), shown.last);
    if (pointer) store.moveCursor(CURSOR.digest(watcher), pointer.last);
    let mailId: number | null = null;
    if (this.modeAt(root) === "on") {
      const mail = due
        ? wakeMail(due.lines, reasons, shown, woke)
        : shown
          ? digestMail(shown)
          : pointerMail(pointer!.reports, pointer!.why);
      mailId = await this.deps.mail.post(watcher, mail.subject, mail.body).catch((error) => {
        this.deps.log(`timeline: the ${due ? "wake" : "digest"} of ${watcher} was not sent: ${error}`);
        return null;
      });
      // lines whose mail did not go are owed still: their places go back, and a digest that rode meanwhile marked its own lines shown
      if (mailId === null)
        this.attempt(`the places of ${watcher} were not given back`, () => {
          if (due) store.moveBack(CURSOR.wokeLines, from.woke);
          if (shown || pointer) store.moveBack(CURSOR.digest(watcher), from.digest);
        });
      // what a digest showed is seen: it wakes no more and no read or digest shows it again
      if (mailId !== null && shown)
        this.attempt(`the lines shown to ${watcher} were not marked`, () =>
          store.show(
            shown.lines.map((line) => line.id),
            watcher,
          ),
        );
    }
    this.attempt(`the mail of ${watcher} was not recorded`, () => {
      const kept = { at, sent: mailId !== null, seat: watcher, mailId };
      if (due)
        store.addWake({ ...kept, tier: "now", reason: reasons.join(", "), lineIds: due.lines.map((line) => line.id) });
      if (shown)
        store.addWake({
          ...kept,
          tier: "digest",
          reason: shown.why ?? "carried by a wake",
          lineIds: shown.lines.map((line) => line.id),
        });
      // a pointer is kept as the digest that went, with no line, as it showed none
      if (pointer)
        store.addWake({
          ...kept,
          tier: "digest",
          reason: pointer.why ?? "",
          lineIds: [],
        });
    });
  }

  /** The digest due for `watcher`, carried by the wake of `woke` when one goes, or by a turn of it that opens anyway when `riding`, whatever the count and though its turn runs, with the place past the lines it shows and those that wait, and before the first it leaves, and `first` the same digest of fewer lines; null while none is due. A digest holds the lines the watcher has not seen about a Lead still open, its closed work too, the first digestMost written, shown by their time, the rest first in the next, and goes when a Lead's plan, or digestLines lines, have gathered for coalesceMinutes, or the oldest has waited digestMinutes; never while the watcher's turn runs, as the mail would wait for its end. A line that waits for a quiet report to reach the watcher counts toward when a digest goes but is not in it, as the report tells it, unless `waiting` (a turn no report came with); `reports` the reports such lines wait for, by Lead, which a digest of no line of its own points to. */
  private digestOf(
    project: Project,
    watcher: string,
    woke: readonly Line[] | null,
    riding = false,
    waiting = false,
  ): (Digest & { last: number; reports: DigestReports; first(count: number): Digest & { last: number } }) | null {
    const { store } = project;
    const from = store.cursor(CURSOR.digest(watcher));
    if (store.lastId() <= from) return null;
    const after = Math.max(from, store.cursor(CURSOR.read(watcher)));
    const rows = store.lines({ afterId: after, limit: DIGEST_READ });
    const last = rows.at(-1)?.id ?? after;
    const waking = new Set(woke?.map((line) => line.id));
    const woken = store.cursor(CURSOR.wokeLines);
    const lines = rows.filter((line) => {
      if (waking.has(line.id) || line.knownTo.includes(watcher) || (line.tier === "now" && line.id <= woken))
        return false;
      const lead = this.deps.seat(line.seat);
      return !!lead?.open && traits(lead.role).briefs === true;
    });
    // a window with nothing waiting is passed
    if (lines.length === 0) {
      store.moveCursor(CURSOR.digest(watcher), last);
      return null;
    }
    const now = this.now().getTime();
    const age = (line: Line) => now - Date.parse(line.at);
    const gathered = (line: Line | undefined) => !!line && age(line) >= this.policy.coalesceMinutes * 60_000;
    const why = ((): string | null => {
      if (woke) return null;
      if (riding) return RIDES;
      const plan = lines.find(
        (line) => line.kind === "course" && gathered(line) && store.cursor(CURSOR.plan(line.seat)) === line.id,
      );
      if (plan) return `${plan.name} stated its course for new work from above`;
      if (gathered(lines[this.policy.digestLines - 1])) return `${plural(lines.length, "line")} waited`;
      const oldest = Math.max(...lines.map(age));
      if (oldest >= this.policy.digestMinutes * 60_000)
        return `the oldest line waited ${Math.round(oldest / 60_000)} minutes, before your cache goes cold`;
      return "";
    })();
    if (why === "" || (!woke && !riding && this.deps.running(watcher))) {
      // the lines before the first that waits never wait again: the next pass reads from it
      store.moveCursor(CURSOR.digest(watcher), lines[0].id - 1);
      return null;
    }
    // a line its report will tell waits for it, by the wait the store holds; the place passes it, and goes back for it if the report never reaches the watcher
    const waits = store.waits(
      watcher,
      lines.map((line) => line.id),
    );
    const told = waiting ? lines : lines.filter((line) => !waits.has(line.id));
    const reports = new Map<string, Set<number>>();
    for (const line of lines)
      for (const mail of waits.get(line.id) ?? [])
        reports.set(line.name, (reports.get(line.name) ?? new Set()).add(mail));
    // the first lines written go, by their time; the place stops before the first left, so it is first in the next
    const first = (count: number) => {
      const shown = byTime(told.slice(0, count));
      const place = count < told.length ? told[count].id - 1 : last;
      return { lines: shown, left: told.length - count, leads: this.leadsOf(project, shown), why, last: place };
    };
    return {
      ...first(Math.min(told.length, table.digestMost)),
      first,
      reports: [...reports].map(([lead, mails]) => ({ lead, mails: [...mails].sort((a, b) => a - b) })),
    };
  }

  /** The Leads of a digest's lines, in the order they first appear: whether each is in a turn and how many seats under it are open, as the room holds them, and its course as the narrator read it, none while its work stands closed. */
  private leadsOf(project: Project, lines: readonly Line[]): DigestLead[] {
    const seats = this.deps.seatsOf(project.root);
    const until = this.now().toISOString();
    return [...new Map(lines.map((line) => [line.seat, line.name])).entries()].map(([seat, name]) => {
      const course = project.store.course(seat);
      const closed = course ? project.store.closes(seat, course.since, until).length > 0 : true;
      return {
        name,
        atWork: this.deps.running(seat),
        open: seats.filter((one) => one.open && this.below(seat, one.seat)).length,
        course: closed ? null : course!.now,
      };
    });
  }

  /** A turn of a seat began: a watching seat's first call in it may carry the digest of what waits. */
  turnStarted(seat: string): void {
    const info = this.deps.seat(seat);
    if (!traits(info?.role).watches || this.modeAt(info?.project ?? null) !== "on") return;
    if (this.opening.size >= FLUSHED_KEPT * 10) this.opening.clear();
    this.opening.add(seat);
  }

  /** The digest a watching seat is owed where a turn of it opens for another reason (`opening`: in the text that opens it, its mail; else at its first call in a turn that began since), while the timeline is on: the lines a digest would hold, whatever their count, the newest left for the next past RIDING_CHARS so a hook's answer carries it whole; with the call that marks them shown, as a mailed digest's are, and moves the place past them. A mailed digest moved the place before it went, so its lines ride on nothing. A line that waits for a quiet report rides only at the first call of a turn no text of the room's opened, as no report came with it. */
  ridingAt(seat: string, opening: boolean): { line: string; told(): void } | null {
    if (this.closed) return null;
    if (!opening && !this.opening.has(seat)) return null;
    const root = this.deps.seat(seat)?.project;
    const project = root && this.watcherOf(root) === seat && this.modeAt(root) === "on" ? this.project(root) : null;
    const digest = project
      ? this.attempt(`the digest of ${seat} was not read`, () =>
          this.digestOf(project, seat, null, true, !opening && !this.deps.mail.opened(seat)),
        )
      : null;
    // lines that only wait for reports are told by those reports, which a turn's opening brings
    if (!project || !digest || digest.lines.length === 0) {
      this.opening.delete(seat);
      return null;
    }
    const count = fitted(digest.lines.length, (count) => ridingDigest(digest.first(count)).length <= RIDING_CHARS);
    const shown = digest.first(Math.max(1, count));
    const { store } = project;
    return {
      line: ridingDigest(shown),
      told: () => {
        this.opening.delete(seat);
        this.attempt(`the digest told to ${seat} was not marked`, () => {
          const ids = shown.lines.map((line) => line.id);
          store.moveCursor(CURSOR.digest(seat), shown.last);
          store.show(ids, seat);
          const at = this.now().toISOString();
          store.addWake({ at, tier: "digest", reason: RIDES, lineIds: ids, sent: true, seat, mailId: null });
        });
      },
    };
  }

  /** A seat was shown lines of its project's timeline: it knows them, and each recent wake still waiting for it whose lines it has all read or been shown is withdrawn unread. */
  read(root: string, seat: string, shown: readonly number[]): void {
    const project = this.project(root);
    if (!project) return;
    project.store.show(shown, seat);
    this.withdrawKnown(project, seat, "you read its lines in the timeline before it came");
  }

  /** Withdraws unread each recent wake still waiting for `seat` whose lines it has all read or knows. */
  private withdrawKnown(project: Project, seat: string, why: string): void {
    const { store } = project;
    const seen = store.cursor(CURSOR.read(seat));
    for (const wake of store.sentWakes(seat, WAKES_WITHDRAWN)) {
      if (wake.mailId === null || wake.lineIds.length === 0) continue;
      const after = wake.lineIds.filter((id) => id > seen);
      if (after.length && store.linesById(after).some((line) => !line.knownTo.includes(seat))) continue;
      if (this.deps.mail.withdraw(seat, wake.mailId, why))
        this.deps.log(`timeline: the wake m${wake.mailId} of ${seat} was withdrawn: ${why}`);
    }
  }

  /** One call of the timeline tool by `me`; a watching seat reads and keeps its own project's, the room's seat reads any. */
  act(me: string, args: Record<string, unknown>): unknown {
    return timelineTool(this, me, args);
  }

  /** The tool's view of the district. */
  get view() {
    return {
      deps: this.deps,
      policy: () => this.policy,
      now: () => this.now(),
      project: (root: string) => this.project(root),
      named: (seat: string) => this.named(seat),
      model: (root: string) => this.modelOf(root),
      degraded: (root: string) => this.project(root)?.degraded ?? null,
      read: (root: string, seat: string, shown: readonly number[]) => this.read(root, seat, shown),
    };
  }

  /** An archived seat: a narrator is replaced at its next prompt, a Lead's course, pace and places are dropped, and a course an answer still owes for it is not kept, after a restart too. */
  forget(seat: string): void {
    // its project is opened first, so a prompt the last run sent it is there to be given up
    const root = this.deps.seat(seat)?.project;
    const project = root ? this.project(root) : null;
    for (const one of this.projects.values()) one.scribe.gone(seat);
    this.opening.delete(seat);
    this.markGone(seat);
    if (!project) return;
    this.attempt(`what the timeline kept of ${seat} was not dropped`, () => {
      project.store.dropCourse(seat);
      project.store.dropPace(seat);
      project.store.dropFlushed(seat);
      project.store.dropCursors([
        CURSOR.received(seat),
        CURSOR.sent(seat),
        CURSOR.read(seat),
        CURSOR.digest(seat),
        CURSOR.plan(seat),
      ]);
      project.store.waitingGone(seat);
    });
  }

  /** A project left the registry: its timeline is closed, so nothing of it is narrated, and every narrator seat of it that still stands is archived, one its narrator was starting included; the seats archived. */
  async retire(root: string): Promise<string[]> {
    const project = this.projects.get(root);
    if (project) {
      this.projects.delete(root);
      await project.scribe.stop();
      project.store.close();
    }
    const { scribe } = this.deps;
    const archived: string[] = [];
    for (const seat of scribe.narrators(root)) {
      if (!(await scribe.alive(seat).catch(() => false))) continue;
      await scribe
        .archive(seat)
        .then(() => archived.push(seat))
        .catch((error) => this.deps.log(`timeline: the narrator ${seat} of ${root} was not archived: ${error}`));
    }
    return archived;
  }

  /** The wakes since `since` caused by lines about any of `leads` in a project's timeline, the first `most`; none where it keeps none. */
  wakesAbout(
    root: string,
    leads: readonly string[],
    since: string,
    most: number,
  ): ReturnType<TimelineStore["wakesAbout"]> {
    return this.project(root)?.store.wakesAbout(leads, since, most) ?? [];
  }

  /** Drops what is past `keepDays` in every project's timeline whose mode, the room's or its own, is not off, a registered one with no seat open included, and the paces that lapsed; the GC calls it. */
  expire(): number {
    if (!this.deps.policy()) return 0;
    const before = new Date(this.now().getTime() - this.policy.keepDays * 86_400_000);
    let gone = 0;
    for (const root of new Set([...this.deps.projects(), ...this.deps.registered()]))
      if (this.mode !== "off" || this.modeAt(root) !== "off")
        gone += this.attempt(`the timeline of ${root} was not expired`, () => this.expireAt(root, before)) ?? 0;
    return gone;
  }

  /** Expires one project's timeline: through the project when it is open, else on its store alone, where one exists, so no narrator starts for it. */
  private expireAt(root: string, before: Date): number {
    const open = this.projects.get(root);
    if (open) return open.store.expire(before);
    const home = this.deps.homeOf(root);
    if (this.closed || !home || !existsSync(join(home, PROJECT_FILES.timeline, "timeline.db"))) return 0;
    const store = new TimelineStore(join(home, PROJECT_FILES.timeline), this.deps.busyTimeoutMs, () => this.now());
    try {
      return store.expire(before);
    } finally {
      store.close();
    }
  }

  /** Stops the narrators' timers and closes every store. */
  close(): void {
    this.closed = true;
    for (const project of this.projects.values()) {
      void project.scribe.stop();
      project.store.close();
    }
    this.projects.clear();
  }
}

/** A text ended as a sentence: a period added unless it ends with a stop or the ellipsis of a cut. */
function sentence(text: string): string {
  return /[.!?…]$/.test(text) ? text : `${text}.`;
}
