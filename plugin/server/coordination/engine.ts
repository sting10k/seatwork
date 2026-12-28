import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import callLimits from "../../shared/host.json";
import config from "../../shared/mail.json";
import { PROJECT_FILES, REGISTRY_LOG, ROOM_HOME } from "../paths";
import { HandRefused, MaybeTaken, type Handed, type Landing, type RoomPrompt } from "../host";
import { isObject, readEntries, readPersisted, writeJson } from "../persisted";
import type { MailPolicy } from "../policy";
import { inRoom, maySpawn, routeOpen, shownAs, SPAWN, unaware } from "../../shared/workflow";
import { NOT_BY_MAIL, QUIET, READ_WHOLE, STOP, verdictOf } from "../signals";
import { loggedBrief } from "../orchestration/brief";
import { type Directory, MailError, mayWrite, over, ROOM_SENDER, type SeatRecord } from "./address";
import { appendThread, countFiles, dropFiles, forgetSettled, readArchive, readSettled, writeMessage } from "./archive";
import { blockBody, seatLabel, writing, written, type Shown, type Writing } from "./envelope";
import {
  CANCELED,
  DRAFT,
  GONE,
  IN_TURN,
  MailStore,
  NOW,
  PASSED,
  READ_FIRST,
  REFUSED,
  STEERED,
  STEERED_CUT,
  TAKEN,
  type Delivery,
  type FiredWake,
  type Held,
  type Kind,
  type Message,
  type Needs,
  type PostedLine,
  type Priority,
  type WakeAdded,
  type WakeUp,
} from "./store";
import { dueOf, nextDue, noteOf, repeatLine, repeatOf, wakeBody, wakeMail, type WakeAsk } from "./wakeup";

/** The room's mail: kept per project, checked against the routes, handed to a seat at rest, or inside its turn for a stop or a mail marked for now. */

export type { SeatRecord } from "./address";
export type { Needs, Priority } from "./store";

/** The seat a mail comes from, and its role. */
interface Sender {
  agentId: string;
  role: string;
}

/** A mail to post; `id` names a kept report that now goes out; `signal` the one its seat gave, or the name of the room's own notice; `about` the seat a room notice speaks of. */
export interface NewMail {
  id?: number;
  from: Sender;
  to: string | readonly string[];
  cc?: readonly string[];
  kind?: Kind;
  priority: Priority;
  signal: string;
  subject: string;
  body: string;
  needs: Needs;
  why?: string;
  quiet?: boolean;
  urgent?: boolean;
  round?: string | null;
  heldUntil?: string | null;
  thread?: string;
  replyTo?: number;
  files?: string[];
  key?: string;
  plain?: boolean;
  about?: string;
  now?: boolean;
}

/** A mail as its first recipient holds it. */
export type Mail = Held;

/** How much of a mail that starts a turn, or of a seat's report to the seat it is addressed to, is shown; how long a key counts; how long a write waits. */
interface MailLimits {
  mailChars: number;
  keyHours: number;
  busyTimeoutMs: number;
}

/** Where the projects of seats lie: `rootOf` the root of the project a folder lies in, null for none, read when a seat is recorded; `homeOf` the home a project keeps its mail in, null where it has none; `projectsAt` the roots of the room's projects a reader names, a seat in them or not, every one for `all`. Without them no seat is in a project, and its mail stays in the room home. */
interface Projects {
  rootOf?(cwd: string): string | null;
  homeOf?(root: string): string | null;
  projectsAt?(project: string): string[];
}

export type EngineOptions = Partial<Omit<MailLimits, "mailChars">> &
  Pick<MailLimits, "mailChars"> &
  Projects & { now?(): Date };

/** `idle` is any seat a message starts a turn in: at rest, closed, or after a failed turn. */
type Status = "idle" | "running" | "permission" | "unknown" | "gone";

/** What mail needs from the app that runs the seats: a seat's status, a text handed to it to land when it is at rest or `now`, ending a running turn (the same `id` again while the first waits is one; refused with `HandRefused`), a text handed into its running turn, which resolves once the app took it, its parent moved. */
interface MailHost {
  state(agentId: string): Promise<Status>;
  deliver(agentId: string, text: string, when: Landing, id: string): Promise<Handed>;
  steer(agentId: string, text: string, id: string): Promise<void>;
  reparent(child: string, parent: string): Promise<void>;
}

/** What a delivery pass hands over: the text's id, the mails it carries, its words, whether it ends a running turn, and what another district added to it. */
interface Attempt {
  id: string;
  ids: number[];
  text: string;
  now: boolean;
  mails: Mail[];
  extra: Addition | null;
}

/** What another district adds to a delivery: its text, `told` once the text went with the mail, `unsent` where the pass left it out, so it waits for a later one. */
interface Addition {
  text: string;
  told(): void;
  unsent(): void;
}

/** A text the room handed a seat that no turn of it has named yet: its id, its mails, its length, the app's receipt once it came, absent before, and `maybeRead` true once a turn of the seat the app cut, reporting nothing of it, may have carried it. */
interface Handing {
  id: string;
  ids: number[];
  chars: number;
  receipt?: Handed;
  maybeRead?: true;
}

export const ROOM_MAIL = join(ROOM_HOME, "mail");
const ADOPTIONS_FILE = join(ROOM_MAIL, "adoptions.json");
const TASKS_FILE = join(ROOM_MAIL, "tasks.json");
const WAKES_FILE = join(ROOM_MAIL, "wakes.json");
const DEFAULTS: Omit<MailLimits, "mailChars"> = {
  keyHours: 24,
  busyTimeoutMs: 5000,
};
const PRIORITY_RANK: Record<Priority, number> = { blocking: 0, action: 1, fyi: 2 };
const MORE_CHARS = 100;
const WAITING_NAMED = 3;
export const INBOX_TOOL = "seatwork_inbox";
const BETWEEN = "\n\n";
const CUT_LINE_CHARS = 100;

/** How much a mail tells its reader, for which of a seat's unread mail goes on first: an open ask, then one that starts a turn, then the rest. */
const telling = (mail: Pick<Mail, "needs" | "answeredAt" | "quiet">) =>
  mail.needs !== "nothing" && mail.answeredAt === null ? 2 : mail.quiet ? 0 : 1;

/** Whether a mail is held until a time after `now`. */
const heldAt = (mail: { heldUntil?: string | null }, now: number) =>
  !!mail.heldUntil && now < Date.parse(mail.heldUntil);

/** A text handed into a seat's running turn that the app has not answered, or may have taken: its mail, its words, the id it goes again under, how many times it was sent, and whether the turn it was sent into ended meanwhile. */
interface Steering {
  ids: number[];
  text: string;
  id: string;
  tries: number;
  ended?: boolean;
}

/** What the room remembers of a seat's hand-ins, kept on disk: the ids of the newest few reports that handed work in. */
interface SeatTasks {
  handIns: number[];
}

/** Whether a value read from the file is a list of mail ids. */
const isIds = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every((one) => typeof one === "number");

/** Whether a value read from the file is what the room remembers of a seat's hand-ins. */
const isSeatTasks = (value: unknown): value is SeatTasks => isObject(value) && isIds(value.handIns);

/** Whether a value read back is a list of names. */
const names = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((name) => typeof name === "string");

/** Whether a value read from the file is a text handed and not yet named. */
const isHanding = (value: unknown): value is Handing => {
  const one = value as Partial<Handing> | null;
  return (
    typeof one?.id === "string" &&
    isIds(one.ids) &&
    typeof one.chars === "number" &&
    (one.receipt === undefined || one.receipt === "dispatched" || one.receipt === "queued") &&
    (one.maybeRead === undefined || one.maybeRead === true)
  );
};

/** The marks of a seat's decisions as its logged record holds them, each kept where it is a string. */
const marksOf = (held: Record<string, unknown>): NonNullable<SeatRecord["decisions"]> =>
  Object.fromEntries(
    (["laid", "told"] as const).flatMap((key) => (typeof held[key] === "string" ? [[key, held[key]]] : [])),
  );

/** What a seat's logged record holds of the decisions it reads: its marks, and the block being told it with how many of its notes were handed over, kept where each is of its kind. */
const decisionsOf = (held: Record<string, unknown>): NonNullable<SeatRecord["decisions"]> => ({
  ...marksOf(held),
  ...(typeof held.telling === "string" && Number.isInteger(held.handed) && (held.handed as number) > 0
    ? { telling: held.telling, handed: held.handed as number }
    : {}),
});
const HAND_INS_KEPT = 8;
const WAKES_KEPT = 32;
const JOINED_BY = "\n\n";
const REPLIES_READ = 16;
const PASSED_MOST = 16;
const CAME_IN_TURN = "[This mail came while your turn runs: read it, and your turn goes on.]";
const CAME_IN_TURN_PLAIN = "(This came while you work: read it, and go on.)";
const sum = (counts: readonly number[]) => counts.reduce((total, count) => total + count, 0);
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const hashOf = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);

/** The room's mail: its seats, its stores and delivery to a seat at rest; `appendix`, `opensWith`, `holds`, `runs`, `steers`, `waits`, `stored`, `expired` and `refused` are hooks other districts set, `opensWith` the text the room puts last in a delivery that opens a seat's turn, read before the pass decides anything, null for none, `runs` naming a seat in a turn, whose kept report the sweep leaves, `steers` one whose app takes a text into its running turn now, `waits` one that takes only urgent mail, and whose kept report the sweep leaves, until a turn of it works, `stored` hearing each mail as it is stored, before it is handed to anyone, `expired` that unread mail was withdrawn as expired, and `refused` each text the app refused for a seat, by its code. */
export class MailEngine implements Directory {
  appendix: ((agentId: string, most: number) => Addition | null) | null = null;
  opensWith: ((agentId: string) => Promise<string | null>) | null = null;
  holds: ((agentId: string) => string | null) | null = null;
  runs: ((agentId: string) => boolean) | null = null;
  steers: ((agentId: string) => boolean) | null = null;
  waits: ((agentId: string) => boolean) | null = null;
  quota: {
    stopped(agentId: string): boolean;
    trial(agentId: string, mailId: number, now: number): boolean;
    trialRefused(agentId: string, ids: readonly number[], now: number): void;
  } | null = null;
  stored: ((mail: Mail, deliveries: readonly Delivery[], about: string | undefined) => void) | null = null;
  expired: (() => void) | null = null;
  refused: ((agentId: string, code: string) => void) | null = null;

  private readonly seats = new Map<string, SeatRecord>();
  private readonly adoptions = new Map<string, string>();
  private readonly stores = new Map<string, MailStore>();
  private closed = false;
  private readonly delivering = new Set<string>();
  private readonly again = new Set<string>();
  private readonly reading = new Set<string>();
  private readonly firing = new Set<MailStore>();
  private looked = false;
  private readonly wakeTurns = new Map<MailStore, number[]>();
  private readonly unsettled = new Map<string, number>();
  private readonly handing = new Map<string, Handing[]>();
  private readonly forNow = new Map<string, number[]>();
  private readonly cutIn = new Map<string, number[]>();
  private readonly steeredIn = new Map<string, number[]>();
  private readonly unsteered = new Map<string, number[]>();
  private readonly steering = new Map<string, Steering>();
  private readonly unsure = new Map<string, Attempt>();
  private readonly listedAt = new Map<string, number>();
  private readonly paused = new Set<string>();
  private readonly toldWaiting = new Map<string, Set<number>>();
  private readonly tasks = new Map<string, SeatTasks>();
  private readonly unwell = new Map<
    string,
    { state: "damaged" | "rebuilt" | "drifted"; since: string; detail: string }
  >();
  private readonly limits: MailLimits;
  private readonly now: () => Date;

  constructor(
    private readonly host: MailHost,
    private readonly policy: MailPolicy,
    private readonly log: (message: string) => void,
    private readonly options: EngineOptions,
  ) {
    this.limits = {
      ...DEFAULTS,
      ...Object.fromEntries(Object.entries(options).filter(([, v]) => typeof v === "number")),
      mailChars: options.mailChars,
    };
    this.now = options.now ?? (() => new Date());
    mkdirSync(ROOM_MAIL, { recursive: true });
    this.loadAdoptions();
    this.loadTasks();
    this.loadWakes();
    this.loadSeats();
  }

  /** A seat's project, as the room fixed it when it recorded the seat; null for none, and for a seat the room does not know. */
  projectOf(agentId: string): string | null {
    return this.seats.get(agentId)?.project ?? null;
  }

  /** The project a new seat under `parent` in `cwd` is fixed in: the one its folder lies in, which under a project seat must be that seat's; why not where it lies outside or projects.json cannot be read (`unread`). */
  placement(parent: string | null, cwd: string): { project: string | null } | { refused: string; unread: boolean } {
    let own: string | null;
    try {
      own = this.options.rootOf?.(cwd) ?? null;
    } catch (error) {
      this.log(`mail: the project of ${cwd} could not be read: ${(error as Error).message}`);
      return { refused: `projects.json cannot be read, so the project ${cwd} lies in is unknown`, unread: true };
    }
    const above = parent ? this.seats.get(parent) : undefined;
    if (!above || inRoom(above.role) || own === above.project) return { project: own };
    return {
      refused: `${cwd} lies in ${own ?? "no registered project"}, and its Owner's tree works in ${above.project ?? "no registered project"}`,
      unread: false,
    };
  }

  /** The folder of a seat's mail: its project's, the room home's for a seat in no project, or null when its registered project has no resolvable home. */
  private dirForSeat(agentId: string): string | null {
    return this.mailDirOf(this.projectOf(agentId));
  }

  /** The folder of a seat's mail: its project's, or the room home's for a seat in no project; throws when a registered project's home cannot be resolved. */
  folderOf(agentId: string): string {
    const dir = this.dirForSeat(agentId);
    if (!dir)
      throw new MailError(
        "STORE_UNAVAILABLE",
        `mail store for ${agentId} is unavailable: its project home cannot be resolved`,
      );
    return dir;
  }

  /** The home of the project at `root`, where its files lie; null where it has none. */
  homeOf(root: string): string | null {
    return this.options.homeOf?.(root) ?? null;
  }

  /** The folder of a project's mail, by its root, in its home; the room home's for `null`; null for a registered project with no home. */
  private mailDirOf(root: string | null): string | null {
    if (root === null) return ROOM_MAIL;
    const home = this.homeOf(root);
    return home ? join(home, PROJECT_FILES.mail) : null;
  }

  /** The store of a folder, opened once; null where none exists and `create` is off. A lost or damaged one is read back from the files. Once the engine is closed none opens again, so work still under way at a stop holds no file open. */
  private open(dir: string, create: boolean): MailStore | null {
    if (this.closed && !create) return null;
    if (this.closed) throw new Error("mail: the engine is closed: the room stopped");
    const known = this.stores.get(dir);
    if (known) return known;
    // a folder that holds mail files and no store lost its store: opening it reads the files back
    if (!create && !existsSync(join(dir, "mail.db")) && !existsSync(join(dir, ".gitignore"))) return null;
    const since = this.now().toISOString();
    // only a store that is new on disk was lost: one that merely holds no mail now has had its mail pruned
    const fresh = !existsSync(join(dir, "mail.db"));
    let store: MailStore | undefined;
    try {
      store = new MailStore(dir, this.limits.busyTimeoutMs, this.now);
      this.settleOpening(store, dir, fresh, since);
      this.stores.set(dir, store);
      return store;
    } catch (error) {
      store?.close();
      this.unwell.set(dir, { state: "damaged", since, detail: (error as Error).message });
      throw error;
    }
  }

  /** What a store just opened gets: its mail back from the files when it lost its file, reports taken by a stopped process kept again, a check against the files. */
  private settleOpening(store: MailStore, dir: string, fresh: boolean, since: string): void {
    this.unwell.delete(dir);
    if ((fresh || store.startedOver) && store.count() === 0) {
      const archived = readArchive(dir);
      if (archived.length > 0) {
        const back = store.restore(archived, readSettled(dir));
        this.log(`mail: rebuilt ${back} mails of ${dir} from their files`);
        this.unwell.set(dir, {
          state: "rebuilt",
          since,
          detail: `${store.startedOver ? "its database was damaged and set aside" : "its database was gone"}; ${back} mails were read back from their files`,
        });
      }
      const woken = store.restoreWakeUps(this.log);
      if (woken > 0) this.log(`mail: ${woken} wake-ups of ${dir} read back from their copy`);
    }
    const taken = store.keepTaken();
    if (taken > 0) this.log(`mail: ${taken} reports taken to go out when the room stopped are kept for the next pass`);
    const files = countFiles(dir);
    if (files > store.count())
      this.unwell.set(dir, {
        state: "drifted",
        since,
        detail: `${files} mail files and ${store.count()} mails in the store: mail written to its file never reached the store`,
      });
  }

  /** The mail that went out after `id` in a project's store, or the room home's for `null`; none where no store exists. */
  mailAfter(root: string | null, id: number, limit: number): (Message & { to: string[] })[] {
    const dir = this.mailDirOf(root);
    return dir ? (this.open(dir, false)?.after(id, limit) ?? []) : [];
  }

  /** A project's mail store, or the room home's for `null`; null where none exists. */
  mailStoreOf(root: string | null): MailStore | null {
    const dir = this.mailDirOf(root);
    return dir ? this.open(dir, false) : null;
  }

  /** The stores a reader of every project asks for: `all`, or the registered project it names; null for a project with no mail yet. */
  storesAt(project: string): { folder: string; store: MailStore | null; error?: string }[] {
    const roots = this.options.projectsAt?.(project) ?? [];
    return roots.map((root) => {
      const dir = this.mailDirOf(root);
      if (!dir) return { folder: root, store: null, error: "project home unavailable" };
      try {
        return { folder: root, store: this.open(dir, false) };
      } catch (error) {
        return { folder: root, store: null, error: (error as Error).message };
      }
    });
  }

  /** A successor's view of a seat's mail: its threads and what is owed there, each read through the inbox by its name. */
  threadsFor(seat: string, limit = 8): string[] {
    const store = this.storeOf(seat, false);
    if (!store) return [];
    const owes = store.owedBy(seat);
    const awaits = store.owedTo(seat);
    return store.threadsOf(seat, limit).map(({ thread, last, count }) => {
      const open = [
        ...owes.filter((ask) => ask.thread === thread).map((ask) => `it owes an answer to #${ask.id}`),
        ...awaits.filter((ask) => ask.thread === thread).map((ask) => `it waits for the answer to #${ask.id}`),
      ];
      return `- ${thread}: ${count} mail${count === 1 ? "" : "s"}, the last #${last.id} "${last.subject}" from ${this.label(last.sender, seat)}${open.length ? `; ${open.join("; ")}` : ""}.`;
    });
  }

  /** The project folders of the seats the room knows. */
  projects(): string[] {
    return [...new Set([...this.seats.keys()].map((id) => this.projectOf(id)))].filter((root) => root !== null);
  }

  /** The project folders whose stores and files the room sweeps: its seats' and every registered one, a seat in it or not. */
  swept(): string[] {
    return [...new Set([...this.projects(), ...(this.options.projectsAt?.("all") ?? [])])];
  }

  /** The stores that are not well: damaged, read back from their files, or short of their files. */
  health(): { folder: string; state: "damaged" | "rebuilt" | "drifted"; since: string; detail: string }[] {
    return [...this.unwell].map(([folder, ill]) => ({ folder, ...ill }));
  }

  /** Withdraws unread mail sent only to be read, before `before`, in every store. */
  expire(before: string): number {
    const expired = sum(this.across("expiring unread mail", (store) => store.expire(before)));
    if (expired > 0) this.expired?.();
    return expired;
  }

  /** How the room answers its asks since `since`, and the refusals of its mail tools by code. */
  answering(since: string): { minutes: number[]; open: number; refusals: Map<string, number> } {
    const out = { minutes: [] as number[], open: 0, refusals: new Map<string, number>() };
    for (const { replies, refusals } of this.across("counting the answers", (store) => ({
      replies: store.replies(since),
      refusals: store.refusals(since),
    }))) {
      out.minutes.push(...replies.minutes);
      out.open += replies.open;
      for (const [code, n] of refusals) out.refusals.set(code, (out.refusals.get(code) ?? 0) + n);
    }
    return out;
  }

  /** Whether `seat` has the newest notice the room posted it under `key`: "had" once handed over, "waiting" while it waits for a turn, null where there is none or it was withdrawn unread. */
  roomNotice(seat: string, key: string): "had" | "waiting" | null {
    const state = this.storeOf(seat, false)?.keyedState(ROOM_SENDER.agentId, key, seat) ?? null;
    if (state === "delivered" || state === "read") return "had";
    return state === "queued" || state === "sending" ? "waiting" : null;
  }

  /** The store a seat's mail lives in; null when `create` is off and none was ever written or its project home cannot be resolved. */
  storeOf(agentId: string, create = true): MailStore | null {
    const dir = create ? this.folderOf(agentId) : this.dirForSeat(agentId);
    return dir ? this.open(dir, create) : null;
  }

  /** Every store that holds mail of a seat the room knows. */
  private known(): MailStore[] {
    const dirs = new Set([ROOM_MAIL, ...this.swept().flatMap((root) => this.mailDirOf(root) ?? [])]);
    return [...dirs].flatMap((dir) => {
      try {
        return this.open(dir, false) ?? [];
      } catch (error) {
        this.log(`mail: the store of ${dir} cannot be opened: ${(error as Error).message}`);
        return [];
      }
    });
  }

  /** The result of `work` on each store; a store where it fails is said in the log and passed over. */
  private across<T>(what: string, work: (store: MailStore) => T): T[] {
    return this.known().flatMap((store) => {
      try {
        return [work(store)];
      } catch (error) {
        this.log(`mail: ${what} failed in one store: ${errorText(error)}`);
        return [];
      }
    });
  }

  /** Runs `work` for each item in turn; one that fails is said in the log and the rest still run. */
  private async each<T>(items: Iterable<T>, what: string, work: (item: T) => Promise<void>): Promise<void> {
    for (const item of items)
      try {
        await work(item);
      } catch (error) {
        this.log(`mail: ${what} failed: ${errorText(error)}`);
      }
  }

  /** Closes every open store; a later call opens it again. */
  close(): void {
    this.closed = true;
    for (const store of this.stores.values()) store.close();
    this.stores.clear();
  }

  /** Reads the seats' hand-ins the room knew before this start from their file; one it cannot read leaves them unknown. */
  private loadTasks(): void {
    for (const [seat, { handIns }] of readEntries(TASKS_FILE, isSeatTasks, this.log)) this.tasks.set(seat, { handIns });
  }

  /** Which mails the seats' turns take, by id, as the file keeps them beside the texts handed and not yet named: those their senders marked for now that wait to be handed inside its running turn, those handed there inside its running turn, and of these those the app took into it as its own message. */
  private wakeLists(): [string, Map<string, number[]>][] {
    return [
      ["forNow", this.forNow],
      ["cutIn", this.cutIn],
      ["steeredIn", this.steeredIn],
    ];
  }

  /** Reads which mails the seats' turns take, and the texts handed and not yet named, from their file, so a restart between a hand and its turn's end keeps them; one it cannot read leaves none. */
  private loadWakes(): void {
    const kept = readPersisted<Record<string, Record<string, unknown> | null>>(WAKES_FILE, {}, this.log);
    for (const [name, held] of this.wakeLists())
      for (const [seat, ids] of Object.entries(kept[name] ?? {})) if (isIds(ids)) held.set(seat, ids);
    for (const [seat, texts] of Object.entries(kept.handing ?? {}))
      if (Array.isArray(texts) && texts.every(isHanding)) this.handing.set(seat, texts);
  }

  /** Keeps which mails the seats' turns take, and the texts handed and not yet named, on disk, the newest few of each seat's. */
  private keepWakes(): void {
    try {
      writeJson(WAKES_FILE, {
        ...Object.fromEntries(this.wakeLists().map(([name, held]) => [name, Object.fromEntries(held)])),
        handing: Object.fromEntries(this.handing),
      });
    } catch (error) {
      this.log(
        `mail: ${WAKES_FILE} was not written; a restart before the turn ends forgets its mail: ${errorText(error)}`,
      );
    }
  }

  /** Keeps a seat's hand-ins, on disk too; none drops them. */
  private keepTasks(seat: string, kept: SeatTasks | null): void {
    if (kept) this.tasks.set(seat, kept);
    else if (!this.tasks.delete(seat)) return;
    try {
      writeJson(TASKS_FILE, Object.fromEntries(this.tasks));
    } catch (error) {
      this.log(
        `mail: ${TASKS_FILE} was not written; the seats' hand-ins hold until the room starts again: ${errorText(error)}`,
      );
    }
  }

  /** Reads the handovers made before this start from their file; a seat whose handover it cannot read is under the Owner its record names. */
  private loadAdoptions(): void {
    const isId = (value: unknown): value is string => typeof value === "string";
    for (const [child, parent] of readEntries(ADOPTIONS_FILE, isId, this.log)) this.adoptions.set(child, parent);
  }

  /** Reads the seats the room registered from its log, the last line of a seat standing, with the brief an earlier one logged. */
  private loadSeats(): void {
    if (!existsSync(REGISTRY_LOG)) return;
    for (const line of readFileSync(REGISTRY_LOG, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line) as SeatRecord;
        const earlier = this.seats.get(rec.agentId);
        const logged = loggedBrief(rec.brief);
        this.seats.set(rec.agentId, {
          agentId: rec.agentId,
          parentAgentId: rec.parentAgentId ?? null,
          role: rec.role,
          provider: rec.provider,
          title: rec.title ?? null,
          ...(rec.cwd ? { cwd: rec.cwd } : {}),
          project: typeof rec.project === "string" ? rec.project : null,
          ...(rec.prompt ? { prompt: rec.prompt } : {}),
          ...(typeof rec.base === "string" ? { base: rec.base } : {}),
          ...(typeof rec.tools === "string" ? { tools: rec.tools } : {}),
          ...(typeof rec.page === "string" ? { page: rec.page } : {}),
          ...(rec.decisions && typeof rec.decisions === "object"
            ? { decisions: decisionsOf(rec.decisions as Record<string, unknown>) }
            : {}),
          ...(rec.table && typeof rec.table === "object"
            ? { table: marksOf(rec.table as Record<string, unknown>) }
            : {}),
          ...(rec.replacesPageOnLoad === true ? { replacesPageOnLoad: true } : {}),
          ...(typeof rec.name === "string" ? { name: rec.name } : {}),
          ...(typeof rec.spec === "string" ? { spec: rec.spec } : {}),
          ...(names(rec.mcp?.saved) && names(rec.mcp?.given)
            ? { mcp: { saved: rec.mcp.saved, given: rec.mcp.given } }
            : {}),
          ...(typeof rec.archived === "string" ? { archived: rec.archived } : {}),
          ...(typeof rec.opener === "string" ? { opener: rec.opener } : {}),
          ...(logged ? { brief: logged } : earlier?.brief ? { brief: earlier.brief } : {}),
        });
      } catch {
        // a torn line
      }
    }
  }

  /** Records a seat with the project fixed for it, and logs it so the next start reads it back; its brief is logged only when it is new, and read back from that line. */
  rememberSeat(seat: SeatRecord): void {
    const { brief, ...rest } = seat;
    const fresh = brief !== undefined && this.seats.get(seat.agentId)?.brief !== brief;
    this.seats.set(seat.agentId, seat);
    this.logSeats([{ at: this.now().toISOString(), ...rest, ...(fresh ? { brief } : {}) }]);
  }

  /** Who wrote the prompt a seat was opened with, taken once, as its first turn ends: its record keeps it no more; null where none is kept. */
  takeOpener(agentId: string): string | null {
    const seat = this.seats.get(agentId);
    if (seat?.opener === undefined) return null;
    const { opener, ...rest } = seat;
    this.rememberSeat(rest);
    return opener;
  }

  /** Appends these lines to the room's log of seats; a failure is said and passed over. */
  private logSeats(lines: readonly object[]): void {
    if (lines.length === 0) return;
    try {
      appendFileSync(REGISTRY_LOG, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
    } catch (error) {
      this.log(`cannot append registry log: ${String(error)}`);
    }
  }

  /** A registered seat's record; undefined for an id the room never registered or has forgotten. */
  seat(agentId: string): SeatRecord | undefined {
    return this.seats.get(agentId);
  }

  /** The app said it archived the seat, or has it no more: kept with its record until the app lists it again. */
  archived(agentId: string): void {
    if ([this.forNow, this.cutIn, this.steeredIn].filter((list) => list.delete(agentId)).length > 0) this.keepWakes();
    // the app opens an archived agent again for a send
    this.steering.delete(agentId);
    const seat = this.seats.get(agentId);
    if (seat && !seat.archived) this.rememberSeat({ ...seat, archived: this.now().toISOString() });
  }

  /** Whether the app still has the seat open, as far as the room was told: registered, and not archived since. */
  isOpen(agentId: string): boolean {
    const seat = this.seats.get(agentId);
    return !!seat && !seat.archived;
  }

  /** Every seat registered and not forgotten, oldest first. */
  allSeats(): SeatRecord[] {
    return [...this.seats.values()];
  }

  /** Forgets the seats `listed`, the app's whole list of open seats, has lacked for `keepMs`, save those the room still needs: mail waiting, a seat below, the newest of a project; a seat it lacks that an earlier pass knew is archived and handed to `onArchived`, one it holds open; a seat open on a provider out of `configured`, the app's config, which the app does not list, is held open as it was, and a `retained` seat, gone but still needed, stays; returns how many. */
  forgetGone(
    listed: ReadonlySet<string>,
    keepMs: number,
    onArchived: (agentId: string) => void,
    options: { configured: ReadonlySet<string>; retained: ReadonlySet<string> },
  ): number {
    const now = this.now().getTime();
    const ids = [...this.seats.keys()];
    const known = new Set(this.listedAt.keys());
    const unlisted = (id: string) => {
      const seat = this.seats.get(id)!;
      return !seat.archived && !options.configured.has(seat.provider);
    };
    for (const id of ids) if (listed.has(id) || !this.listedAt.has(id) || unlisted(id)) this.listedAt.set(id, now);
    for (const id of ids) {
      const { archived, ...seat } = this.seats.get(id)!;
      // a seat registered since the last pass may not be listed yet
      if (!archived && !listed.has(id) && known.has(id) && options.configured.has(seat.provider)) {
        this.archived(id);
        onArchived(id);
      } else if (archived && listed.has(id)) this.rememberSeat(seat);
    }
    const newest = new Map<string, string>();
    for (const id of ids) {
      const root = this.projectOf(id);
      if (root) newest.set(root, id);
    }
    const kept = new Set(newest.values());
    const waiting = (id: string) => {
      try {
        return (this.storeOf(id, false)?.queued(id).length ?? 0) > 0;
      } catch {
        return true;
      }
    };
    const gone = new Set(
      ids.filter(
        (id) =>
          !listed.has(id) &&
          !kept.has(id) &&
          !options.retained.has(id) &&
          now - this.listedAt.get(id)! >= keepMs &&
          !waiting(id),
      ),
    );
    const above = new Set<string>();
    for (const id of ids)
      if (!gone.has(id))
        for (let up = this.parentOf(id); up && !above.has(up); up = this.parentOf(up)) {
          above.add(up);
          gone.delete(up);
        }
    for (const id of gone) {
      this.seats.delete(id);
      this.listedAt.delete(id);
      for (const held of [this.handing, this.unsure, this.forNow, this.cutIn, this.steeredIn]) held.delete(id);
      this.unsteered.delete(id);
      this.steering.delete(id);
      this.keepWakes();
      this.keepTasks(id, null);
      this.paused.delete(id);
    }
    if ([...gone].filter((id) => this.adoptions.delete(id)).length > 0)
      writeJson(ADOPTIONS_FILE, Object.fromEntries(this.adoptions));
    return gone.size;
  }

  /** The seat a seat reports to: its adopter when adopted, else the parent its record names. */
  parentOf(agentId: string): string | null {
    return this.adoptions.get(agentId) ?? this.seats.get(agentId)?.parentAgentId ?? null;
  }

  /** The seat a seat answers as its Owner: the seat it reports to, where its route up is open; null for none. */
  ownerOf(agentId: string): string | null {
    const parent = this.parentOf(agentId);
    const role = this.seats.get(agentId)?.role;
    const above = parent ? this.seats.get(parent)?.role : undefined;
    return parent && role && above && routeOpen(role, above) ? parent : null;
  }

  /** True when `ancestor` is the parent, grandparent, ... of `agentId`. */
  isAncestor(ancestor: string, agentId: string): boolean {
    let cursor = this.parentOf(agentId);
    for (let i = 0; cursor && i < 16; i += 1) {
      if (cursor === ancestor) return true;
      cursor = this.parentOf(cursor);
    }
    return false;
  }

  /** Whether a seat may write to another: the workflow's routes and the tree both allow it. */
  canWrite(from: string, to: string, viaReply = false): { ok: true } | { ok: false; reason: string } {
    return mayWrite(this, from, to, viaReply);
  }

  /** The seats whose mail a seat may read: itself, the seats it replaced and every seat under it; null for all. */
  seenBy(agentId: string): string[] | null {
    if (inRoom(this.seats.get(agentId)?.role)) return null;
    return [
      agentId,
      ...(this.storeOf(agentId, false)?.replaced(agentId) ?? []),
      ...this.allSeats().flatMap((seat) => (this.isAncestor(agentId, seat.agentId) ? [seat.agentId] : [])),
    ];
  }

  /** How a seat reads to a reader: `owner` for the seat the reader answers as its Owner, or one of the role it answers so, `room`, its id alone for a seat above that role, else its role, short id and title. */
  label(sender: string, reader: string): string {
    if (sender === "room" || sender === "human") return sender;
    const seat = this.seats.get(sender);
    const as = this.knownAs(sender, reader);
    return as === "owner" ? "owner" : as === "unnamed" || !seat ? sender : seatLabel(seat);
  }

  /** How a reader knows a seat, the rule `label` names it by: `owner`, `unnamed` for its id alone, else by its `role`, the one the room holds of it unless given for a seat it no longer holds. */
  knownAs(seat: string, reader: string, role = this.seats.get(seat)?.role): "owner" | "unnamed" | "role" {
    if (seat === this.ownerOf(reader)) return "owner";
    return role === undefined ? "role" : shownAs(role, this.seats.get(reader)?.role ?? "");
  }

  /** A handoff: `adopter` becomes `child`'s owner for mail, reports and permissions, once that owner is gone or `adopter` is the seat that replaced it. */
  async adopt(
    adopter: string,
    child: string,
  ): Promise<
    { ok: true; previous: string | null; linkMoved: boolean; handed: number[] } | { ok: false; reason: string }
  > {
    const a = this.seats.get(adopter);
    const c = this.seats.get(child);
    if (!a) return { ok: false, reason: `adopter ${adopter} is not a room seat` };
    if (!c) return { ok: false, reason: `${child} is not a room seat` };
    if (adopter === child) return { ok: false, reason: "a seat does not adopt itself" };
    if (this.isAncestor(child, adopter)) return { ok: false, reason: `${child} is above you` };
    if (!maySpawn(a.role, c.role))
      return {
        ok: false,
        reason: `a ${a.role} may own only ${(SPAWN[a.role] ?? []).join(", ") || "nothing"}, not this ${shownAs(c.role, a.role) === "role" ? c.role : "seat"}`,
      };
    // under a seat at home in the room each seat keeps its own project
    const placed = c.cwd && !inRoom(a.role) ? this.placement(adopter, c.cwd) : null;
    if (placed && "refused" in placed) return { ok: false, reason: placed.refused };
    const previous = this.parentOf(child);
    if (previous === adopter) return { ok: true, previous, linkMoved: true, handed: [] };
    if ((await this.host.state(child)) === "gone") return { ok: false, reason: `${child} is archived or gone` };
    // an open owner waits on its seat: only the seat that replaced it takes it over
    const open = previous !== null && (await this.host.state(previous)) !== "gone";
    if (open && !(this.storeOf(adopter, false)?.replaced(adopter) ?? []).includes(previous)) {
      const held = this.label(previous, adopter);
      return {
        ok: false,
        reason: `${child} reports to ${held === "owner" ? "your Owner" : held}, which is open and waits on it; taken from it, the seat would answer it no more. Mail ${held === "owner" ? "your Owner" : "that seat"} for what you need of it, or ask your Owner`,
      };
    }
    const nextProject = inRoom(a.role) ? c.project : a.project;
    if (!this.mailDirOf(nextProject))
      return { ok: false, reason: `mail store for ${child} is unavailable: its project home cannot be resolved` };
    if (!this.dirForSeat(adopter))
      return { ok: false, reason: `mail store for ${adopter} is unavailable: its project home cannot be resolved` };
    this.adoptions.set(child, adopter);
    // logged under its adopter, so the log's own records keep the seats above an open seat
    this.rememberSeat({ ...c, parentAgentId: adopter, ...(inRoom(a.role) ? {} : { project: a.project }) });
    writeJson(ADOPTIONS_FILE, Object.fromEntries(this.adoptions));
    // the app's own parent link moves too: an archive of the old parent must not take the child along
    let linkMoved = true;
    try {
      await this.host.reparent(child, adopter);
    } catch (error) {
      linkMoved = false;
      this.log(`adopt: the app kept ${child} under its old parent: ${errorText(error)}`);
    }
    this.storeOf(child)?.note("adopted", child, { adopter, previous });
    const handed = previous === null ? [] : this.passUp(child, previous, adopter, !open);
    if (handed.length > 0) await this.deliver(adopter);
    return { ok: true, previous, linkMoved, handed };
  }

  /** What `child`, and the seats it replaced, sent `from`, its Owner before `to`, that `from` never read waits for `to`: the most telling first, at most `PASSED_MOST`; where `from` is `gone`, what the app kept for it and no turn of it named is unread too, and the rest is bounced, as `from` will never read it. The ids now waiting for `to`, oldest first. */
  private passUp(child: string, from: string, to: string, gone: boolean): number[] {
    const source = this.storeOf(from, false);
    if (!source) return [];
    if (gone) this.unreached(source, from);
    const senders = [child, ...source.replaced(child)];
    const handed = this.handOn(source, source.unreadFrom(from, senders, PASSED_MOST), from, to);
    if (gone)
      source.mark(
        from,
        source
          .queued(from)
          .filter((mail) => mail.kind === "to" && senders.includes(mail.sender))
          .map((mail) => mail.id),
        "bounced",
        GONE,
      );
    return handed;
  }

  /** Mail `ids` of `source` that `from` never read waits for `to`: moved in the store they share, or copied into `to`'s and withdrawn from `from` where `to` keeps its mail in another; the ids now waiting for `to`, oldest first. */
  private handOn(source: MailStore, ids: readonly number[], from: string, to: string): number[] {
    const target = this.storeOf(to)!;
    const handed =
      target === source
        ? source.passOn(ids, from, to)
        : ids.flatMap((id) => {
            const mail = this.heldBy(source, id, from);
            if (!mail) return [];
            const copy = this.write(
              target,
              {
                from: { agentId: mail.sender, role: mail.senderRole },
                to,
                priority: mail.priority,
                signal: mail.signal,
                subject: mail.subject,
                body: mail.body,
                needs: mail.needs,
                why: mail.why,
                quiet: mail.quiet,
                urgent: mail.urgent,
                files: mail.files,
              },
              "queued",
            );
            source.mark(from, [id], "withdrawn", PASSED);
            this.file(source, source.folder, id);
            return [copy.id];
          });
    for (const id of handed) this.file(target, target.folder, id);
    return handed.sort((a, b) => a - b);
  }

  /** The mail of the texts the app kept, answering queued, for `agentId`, a seat now gone, that no turn of it named or may have carried: bounced, as the rest of its mail; the mails. A text it said a turn carried is not. */
  private unreached(store: MailStore, agentId: string): Mail[] {
    const ids = (this.handing.get(agentId) ?? []).flatMap((one) =>
      one.receipt === "queued" && !one.maybeRead ? one.ids : [],
    );
    this.handing.delete(agentId);
    this.keepWakes();
    const mails = ids.flatMap((id) => {
      const mail = this.heldBy(store, id, agentId);
      return mail?.seat === agentId && mail.state === "delivered" ? [mail] : [];
    });
    store.mark(
      agentId,
      mails.map((mail) => mail.id),
      "bounced",
      GONE,
    );
    return mails;
  }

  /** Live status of a seat, for callers that must not post to an archived one. */
  recipientStatus(agentId: string): Promise<Status> {
    return this.host.state(agentId);
  }

  /** A digest of what a mail says and to whom, so the same text sent again is known for a repeat. */
  private print(input: NewMail): string {
    const to = [[input.to].flat().join(","), [...(input.cc ?? [])].sort().join(",")].join("|");
    const said = [
      input.from.agentId,
      to,
      input.subject,
      input.body,
      input.replyTo ?? "",
      input.thread ?? "",
      input.needs,
    ];
    // a list as JSON: a field holding the separator can never pass for two fields
    return createHash("sha256")
      .update(JSON.stringify([...said, ...(input.files ?? [])]))
      .digest("hex");
  }

  /** The mail this one repeats: the same text within the window, or the sender's own key. */
  repeatOf(input: NewMail): Mail | null {
    const [first] = [input.to].flat();
    const store = this.storeOf(first, false);
    if (!store) return null;
    const print = this.print(input);
    const since = (ms: number) => new Date(this.now().getTime() - ms).toISOString();
    if (input.key) {
      const used = store.byKey(input.from.agentId, input.key, since(this.limits.keyHours * 3_600_000));
      if (used && used.fingerprint !== print)
        throw new MailError(
          "KEY_REUSED",
          `key \`${input.key}\` was used for another mail (#${used.message.id}); give a new key`,
        );
      if (used) return this.heldBy(store, used.message.id, first);
    }
    const same = store.duplicate(input.from.agentId, print, since(this.policy.dedupeSeconds * 1000));
    return same ? this.heldBy(store, same.id, first) : null;
  }

  /** A mail as `seat` holds it, or as its first recipient does when `seat` is none of them. */
  private heldBy(store: MailStore, id: number, seat: string): Mail | null {
    const message = store.get(id);
    const deliveries = store.deliveries(id);
    const delivery = deliveries.find((to) => to.seat === seat) ?? deliveries[0];
    return message && delivery ? { ...message, ...delivery } : null;
  }

  /** The store all of a mail's recipients share; a mail goes to one project. */
  private shared(recipients: readonly string[]): MailStore {
    const dirs = new Set(recipients.map((seat) => this.folderOf(seat)));
    if (dirs.size > 1)
      throw new MailError("INVALID_ARGUMENT", "a mail goes to seats of one project; write to each project on its own");
    return this.storeOf(recipients[0])!;
  }

  /** Puts a new mail in the store with a delivery to each recipient, the copies quiet, each marked whether it goes down. */
  private write(store: MailStore, input: NewMail, state: "queued" | "kept"): Mail {
    const to = [input.to].flat();
    const flags = {
      priority: input.priority,
      state,
      urgent: input.urgent === true,
      round: input.round ?? null,
      heldUntil: input.heldUntil ?? null,
    };
    const message = store.insert(
      {
        sender: input.from.agentId,
        senderRole: input.from.role,
        signal: input.signal,
        subject: input.subject,
        body: input.body,
        needs: input.needs,
        why: input.why,
        thread: input.thread,
        replyTo: input.replyTo,
        files: input.files,
        fingerprint: this.print(input),
        key: input.key,
      },
      [
        ...to.map((seat) => ({
          ...flags,
          seat,
          kind: input.kind ?? ("to" as Kind),
          quiet: input.quiet === true,
          down: over(this, input.from.agentId, seat),
          ...(input.now ? { how: NOW } : {}),
        })),
        ...(input.cc ?? [])
          .filter((seat) => !to.includes(seat))
          .map((seat) => ({ ...flags, seat, kind: "cc" as Kind, priority: "fyi" as Priority, quiet: true })),
      ],
    );
    return this.heldBy(store, message.id, to[0])!;
  }

  /** The room's mail to a seat told nothing of the room goes to its Owner instead, unless it was written for that seat; a copy for such a seat goes to its Owner as a copy. */
  private aboveUnaware(input: NewMail): NewMail {
    if (input.from.agentId !== ROOM_SENDER.agentId || input.plain) return input;
    const told = (seat: string) => !unaware(this.seats.get(seat)?.role);
    const to = [input.to].flat();
    if (to.every(told) && (input.cc ?? []).every(told)) return input;
    // a seat with no Owner keeps its own mail; a copy for one goes to its Owner as a copy
    const meant = to.filter((seat) => !told(seat) && this.parentOf(seat) !== null);
    const copied = (input.cc ?? []).filter((seat) => !told(seat) && this.parentOf(seat) !== null);
    const names = meant.map((seat) => seatLabel(this.seats.get(seat) ?? { role: "seat", agentId: seat, title: null }));
    if (meant.length + copied.length > 0)
      this.log(
        `mail: "${input.subject}" for ${[...meant, ...copied].join(", ")} goes to their Owner, as they read no room notice`,
      );
    const rerouted = [...new Set(to.map((seat) => (meant.includes(seat) ? this.parentOf(seat)! : seat)))];
    const cc = [...(input.cc ?? []).filter(told), ...copied.map((seat) => this.parentOf(seat)!)];
    return {
      ...input,
      to: rerouted,
      cc: [...new Set(cc)].filter((seat) => !rerouted.includes(seat)),
      why: meant.length
        ? [
            input.why,
            `meant for ${names.join(", ")}, which reads no room notice: tell it what it needs in your own words`,
          ]
            .filter(Boolean)
            .join("; ")
        : input.why,
    };
  }

  /** Writes a mail's file and, the first time only, its entry in its thread's; the store stands when a file cannot be written. */
  private file(store: MailStore, dir: string, id: number): void {
    const message = store.get(id);
    if (!message) return;
    const deliveries = store.deliveries(id);
    try {
      const file = writeMessage(dir, { message, deliveries });
      if (!message.file) {
        const to = deliveries.map((d) =>
          this.label(d.seat, message.sender) === "owner"
            ? "owner"
            : seatLabel(this.seats.get(d.seat) ?? { role: "seat", agentId: d.seat, title: null }),
        );
        appendThread(dir, { ...message, file }, this.label(message.sender, deliveries[0]?.seat ?? ""), to.join(", "));
      }
      store.revise(id, { file });
    } catch (error) {
      this.log(`mail: #${id} has no file: ${errorText(error)}`);
    }
  }

  /** A seat's turn ended with `report` (null: none), which hands work in when `handedIn`: a verdict down to the seat answers it. */
  worked(agentId: string, report: number | null, handedIn: boolean): void {
    if (!handedIn || report === null) return;
    const kept = this.tasks.get(agentId)?.handIns ?? [];
    this.keepTasks(agentId, { handIns: [...kept, report].slice(-HAND_INS_KEPT) });
  }

  /** A seat that takes over another's work goes on with its hand-ins. */
  inheritHandIns(from: string, to: string): void {
    const kept = this.tasks.get(from);
    if (kept) this.keepTasks(to, { handIns: [...kept.handIns] });
  }

  /** The hand-ins of `seat` the room remembers that `sender` was sent and has not answered, oldest first. */
  owedHandIns(sender: string, seat: string): number[] {
    const store = this.storeOf(seat, false);
    if (!store) return [];
    return (this.tasks.get(seat)?.handIns ?? []).filter((id) => {
      const report = store.get(id);
      const asked = store.deliveries(id).some((one) => one.seat === sender && one.kind === "to");
      return report && asked && report.answeredAt === null;
    });
  }

  /** The hand-ins of `seat` the room remembers that still wait for `reader` unread. */
  handInsWaiting(reader: string, seat: string): number[] {
    const store = this.storeOf(reader, false);
    if (!store) return [];
    const handed = this.tasks.get(seat)?.handIns ?? [];
    return store
      .queued(reader)
      .filter((mail) => mail.sender === seat && handed.includes(mail.id))
      .map((mail) => mail.id);
  }

  /** The replies of `seat` the verdict `verdict` answered while they waited for `judge` unread: handed to the judge now, read, as its inbox hands mail; one held for its round is not. */
  takeAnswered(judge: string, seat: string, verdict: number): Mail[] {
    const store = this.storeOf(judge, false);
    if (!store) return [];
    const mails = store
      .queued(judge)
      .filter(
        (mail) =>
          mail.state === "queued" &&
          mail.sender === seat &&
          mail.answeredBy === verdict &&
          !heldAt(mail, this.now().getTime()),
      );
    store.mark(
      judge,
      mails.map((mail) => mail.id),
      "read",
      "inbox",
    );
    return mails;
  }

  /** Whether a mail of `seat`'s store is a hand-in the room remembers of `writer`. */
  private handedBy(writer: string, id: number): boolean {
    return (this.tasks.get(writer)?.handIns ?? []).includes(id);
  }

  /** A mail that answers one: a verdict down to a seat answers each hand-in it owes the sender that the sender has read and the seat's other replies to the sender's mail; else the ask it names, or for a mail down to one seat that starts its turn the oldest of that seat's open asks, and for a verdict on work the room saw no hand-in of the newest; never a hand-in the room saw by a mail that judges nothing, nor an ask only a tool answers. */
  private settle(store: MailStore, mail: Mail, to: readonly string[], starts: boolean): void {
    if (mail.senderRole === ROOM_SENDER.role) return;
    const judged = !!verdictOf(mail.signal);
    const seat = to.length === 1 && this.isAncestor(mail.sender, to[0]) ? to[0] : null;
    const handed = (seat && this.tasks.get(seat)?.handIns) || [];
    const asked = (id: number) => store.deliveries(id).some((one) => one.seat === mail.sender && one.kind === "to");
    // a hand-in still waiting for the judge is work it has not seen: a later verdict judges it
    const unread = seat && judged ? this.handInsWaiting(mail.sender, seat) : [];
    const owed = seat && judged ? this.owedHandIns(mail.sender, seat).filter((id) => !unread.includes(id)) : [];
    if (seat && owed.length > 0) {
      for (const id of owed) store.answer(id, mail.id);
      for (const ask of store.openAsks(seat, mail.sender, null, REPLIES_READ, NOT_BY_MAIL))
        if (ask.replyTo !== null && !handed.includes(ask.id)) store.answer(ask.id, mail.id);
    }
    if (mail.replyTo) {
      const named = store.get(mail.replyTo);
      const handIn = !!named && this.handedBy(named.sender, named.id);
      if (named && !NOT_BY_MAIL.includes(named.signal) && (judged || !handIn) && asked(named.id))
        store.answer(named.id, mail.id);
      return;
    }
    if (!seat || !(starts || judged) || owed.length > 0) return;
    const open = (thread: string | null) =>
      store
        .openAsks(seat, mail.sender, thread, handed.length + 1, NOT_BY_MAIL, judged)
        .find((ask) => !handed.includes(ask.id));
    const ask = open(mail.thread) ?? open(null);
    if (ask) store.answer(ask.id, mail.id);
  }

  /** Stores a mail, writes its files, settles the ask it answers, notifies `onStored` synchronously before delivery, and hands it to each recipient that can take it. */
  post(posted: NewMail, onStored?: (mail: Mail) => void): Promise<Mail> {
    return this.put(posted, false, onStored);
  }

  /** A verdict on the hand-ins of a seat the app archived: stored, filed and settled as `post` does, its delivery to that seat bounced at once, as the app will never take it, with no notice to its sender, whose receipt says so. */
  record(posted: NewMail): Promise<Mail> {
    return this.put(posted, true);
  }

  /** `post`, the delivery to its first recipient bounced where `gone`. */
  private async put(posted: NewMail, gone: boolean, onStored?: (mail: Mail) => void): Promise<Mail> {
    const input = this.aboveUnaware(posted);
    const to = [input.to].flat();
    const recipients = [...to, ...(input.cc ?? []).filter((seat) => !to.includes(seat))];
    const store = this.shared(recipients);
    const dir = this.folderOf(to[0]);
    let mail: Mail;
    if (input.id !== undefined) {
      store.revise(input.id, { body: input.body, why: input.why ?? "", needs: input.needs });
      store.revive(input.id, to[0], { priority: input.priority, quiet: input.quiet === true });
      store.hold(input.id, to[0], input.round ?? null, input.heldUntil ?? null);
      mail = this.heldBy(store, input.id, to[0])!;
    } else mail = this.write(store, input, "queued");
    if (input.now && input.id === undefined) this.keep(this.forNow, to[0], [mail.id]);
    if (gone) store.mark(to[0], [mail.id], "bounced");
    if (input.round && !heldAt(input, this.now().getTime())) store.release(to[0], input.round);
    this.file(store, dir, mail.id);
    this.settle(store, mail, to, !input.quiet);
    this.stored?.(mail, store.deliveries(mail.id), input.about);
    onStored?.(mail);
    for (const seat of recipients) await this.deliver(seat);
    return this.heldBy(store, mail.id, to[0])!;
  }

  /** Withdraws unread a mail still waiting for `seat` whose news it read elsewhere first, or the WAKE of a wake-up canceled (`how`), saying why; false once it went. */
  withdraw(seat: string, id: number, why: string, how = READ_FIRST): boolean {
    const store = this.storeOf(seat, false);
    const message = store?.get(id);
    if (!store || !message || !store.deliveries(id).some((one) => one.seat === seat && one.state === "queued"))
      return false;
    store.revise(id, { why: [message.why, `withdrawn unread: ${why}`].filter(Boolean).join("; ") });
    store.mark(seat, [id], "withdrawn", how);
    this.file(store, this.folderOf(seat), id);
    this.log(`mail: #${id} to ${seat} withdrawn unread: ${why}`);
    return true;
  }

  /** A report taken at its sender's turn end goes out; one that cannot be posted is kept again for the next pass, never lost. */
  async postReport(report: NewMail, onStored?: (mail: Mail) => void): Promise<Mail> {
    try {
      return await this.post(report, onStored);
    } catch (error) {
      if (report.id !== undefined) this.storeOf(report.from.agentId, false)?.keepAgain(report.id);
      throw error;
    }
  }

  /** A report written before its sender's turn ended: kept, one per seat, until that turn ends. */
  keepReport(input: NewMail): Mail {
    const store = this.shared([input.to].flat());
    for (const old of store.kept(input.from.agentId)) store.mark(old.seat, [old.id], "replaced", DRAFT);
    return this.write(store, input, "kept");
  }

  /** Whether a report of this seat's is kept until its turn ends, one kept before a restart included. */
  hasKeptReport(agentId: string): boolean {
    return (this.storeOf(agentId, false)?.kept(agentId).length ?? 0) > 0;
  }

  /** The report kept for this seat (or mail `id` alone when named), taken out of waiting; null when it wrote none or that mail is no longer kept. */
  takeReport(agentId: string, id?: number): NewMail | null {
    const store = this.storeOf(agentId, false);
    const kept = store?.kept(agentId).find((one) => id === undefined || one.id === id);
    if (!store || !kept) return null;
    store.mark(kept.seat, [kept.id], "withdrawn", TAKEN);
    return {
      id: kept.id,
      from: { agentId: kept.sender, role: kept.senderRole },
      to: kept.seat,
      priority: kept.priority,
      subject: kept.subject,
      signal: kept.signal,
      body: kept.body,
      needs: kept.needs,
      why: kept.why,
      quiet: kept.quiet,
      urgent: kept.urgent,
      thread: kept.thread,
    };
  }

  /** A round is over: the reports it held for the seat wait no longer. */
  async release(agentId: string, round: string): Promise<void> {
    this.storeOf(agentId, false)?.release(agentId, round);
    await this.deliver(agentId);
  }

  /** No round is known at the room's start: every report held for one waits no longer; returns the seats they wait for. */
  releaseRounds(): string[] {
    return [...new Set(this.across("releasing the reports held for a round", (store) => store.releaseRounds()).flat())];
  }

  /** A seat being replaced takes no mail: it waits until the successor can be handed it. */
  pause(agentId: string): void {
    this.paused.add(agentId);
  }

  /** Ends `pause`: the seat takes its waiting mail at its next delivery pass. */
  unpause(agentId: string): void {
    this.paused.delete(agentId);
  }

  /** What waits for a replaced seat, its mail and its wake-ups, waits for its successor. */
  async move(from: string, to: string): Promise<void> {
    this.storeOf(from, false)?.readdress(from, to);
    await this.deliver(to);
  }

  /** Adds mail ids to a seat's list in `lists`, the newest few kept on disk. */
  private keep(lists: Map<string, number[]>, agentId: string, ids: readonly number[]): void {
    lists.set(agentId, [...(lists.get(agentId) ?? []), ...ids].slice(-WAKES_KEPT));
    this.keepWakes();
  }

  /** Puts a text handed to a seat on its record, in the order handed, the newest few kept on disk; one sent again under its id is already there. */
  private hands(agentId: string, text: Handing): void {
    const record = this.handing.get(agentId) ?? [];
    if (record.some((one) => one.id === text.id)) return;
    this.handing.set(agentId, [...record, text].slice(-WAKES_KEPT));
    this.keepWakes();
  }

  /** Takes a text the app refused off the seat's record. */
  private unhand(agentId: string, id: string): void {
    const left = (this.handing.get(agentId) ?? []).filter((one) => one.id !== id);
    if (left.length) this.handing.set(agentId, left);
    else this.handing.delete(agentId);
  }

  /** Whether a seat takes mail its sender marked for now inside its running turn: not one paused, held or waiting, which takes only what is urgent. */
  takesNow(agentId: string): boolean {
    return (
      !this.quota?.stopped(agentId) &&
      !this.paused.has(agentId) &&
      this.holds?.(agentId) == null &&
      this.waits?.(agentId) !== true
    );
  }

  /** The mail marked for now that still waits for a seat in its turn, as the seat reads any mail, headed by a line that says it came while the turn runs, within the `most` characters its carrier takes, and `told` to call once it rode on the answer to the seat's tool call: then it is delivered there, once; null when none waits, or when the first, cut as far as its inbox allows or whole for a seat told nothing of the room, does not fit, as it waits for the next carrier. Mail a delivery already took is passed over, so it goes once whichever comes first; mail the app is being handed keeps its mark, as it may come back to wait. */
  nowFor(agentId: string, most: number = config.deliveryChars): { text: string; told(): void } | null {
    const ids = this.forNow.get(agentId);
    if (!ids || !this.takesNow(agentId)) return null;
    const store = this.storeOf(agentId, false);
    const held = store?.queued(agentId).filter((mail) => ids.includes(mail.id)) ?? [];
    const waiting = held.filter((mail) => mail.state === "queued");
    if (!store || waiting.length === 0) {
      if (held.length === 0) {
        this.forNow.delete(agentId);
        this.keepWakes();
      }
      return null;
    }
    const { send, text } = this.inTurn(agentId, waiting, most);
    if (text.length > most) return null;
    const taken = send.map((mail) => mail.id);
    return {
      text,
      told: () => {
        const left = ids.filter((id) => !taken.includes(id));
        if (left.length) this.forNow.set(agentId, left);
        else this.forNow.delete(agentId);
        this.keep(this.cutIn, agentId, taken);
        try {
          store.mark(agentId, taken, "delivered", IN_TURN);
        } catch (error) {
          this.log(`mail: the mail handed to ${agentId} in its turn was not marked: ${errorText(error)}`);
        }
      },
    };
  }

  /** These mails as a seat reads them come in its turn by a carrier of `most` characters, headed by the line that says so, and those of them the text carries; a text past `most` where the first alone does not fit. */
  private inTurn(agentId: string, mails: Mail[], most: number): { send: Mail[]; text: string } {
    const head = unaware(this.seats.get(agentId)?.role) ? CAME_IN_TURN_PLAIN : CAME_IN_TURN;
    const around = (shown: string) => `${head}\n\n${shown}`;
    const send = this.fitted(agentId, mails, around("").length, most);
    return { send, text: this.fit(agentId, send, around, most) };
  }

  /** A seat's turn opened its work, or the room found it in one at its start: the mail waiting now that opens its next turn is what its turn opened with or beside, so no note tells it. */
  markWaiting(agentId: string): void {
    this.toldWaiting.set(agentId, new Set(this.waitingFor(agentId).map((mail) => mail.id)));
  }

  /** A seat's run finished or it was forgotten: none of its turns counts mail waiting until one opens its work again. */
  unmarkWaiting(agentId: string): void {
    this.toldWaiting.delete(agentId);
  }

  /** The mail waiting for a seat that opens its next turn and goes only then, oldest first. */
  private waitingFor(agentId: string): Held[] {
    const now = this.now().getTime();
    return (this.storeOf(agentId, false)?.queued(agentId) ?? [])
      .filter((mail) => mail.state === "queued" && !mail.urgent && !heldAt(mail, now) && this.opensTurn(agentId, mail))
      .sort((a, b) => a.id - b.id);
  }

  /** The line that tells a seat of the room whose turn opened its work and is not paused, that mail waits which opens its next turn, none of it told before or waiting when its turn opened its work, and `told` to call once a carrier took it: then that mail is told. Mail for now a carrier of `most` characters hands into the turn is none of it, nor is mail while the seat has no turn that opened its work; null for none. What is kept of it ends with the mail that waits. */
  waitingNote(agentId: string, most: number = config.deliveryChars): { text: string; told(): void } | null {
    const known = this.toldWaiting.get(agentId);
    const role = this.seats.get(agentId)?.role;
    if (!known || unaware(role) || this.paused.has(agentId)) return null;
    const queued = this.waitingFor(agentId);
    // mail no longer waiting is let go, so what is kept is no more than what waits
    for (const id of known) if (!queued.some((mail) => mail.id === id)) known.delete(id);
    const carried = this.takesNow(agentId) ? (this.forNow.get(agentId) ?? []) : [];
    const waiting = queued.filter(
      (mail) => !known.has(mail.id) && !(carried.includes(mail.id) && this.fitsInTurn(agentId, mail, most)),
    );
    if (waiting.length === 0) return null;
    const named = waiting
      .slice(0, WAITING_NAMED)
      .map((mail) => `#${mail.id} from ${this.label(mail.sender, agentId)}${mail.signal ? ` (${mail.signal})` : ""}`);
    if (waiting.length > WAITING_NAMED) named.push(`+${waiting.length - WAITING_NAMED} more`);
    return {
      text: `[room] Mail waits for you (${waiting.length}): ${named.join(", ")}. It opens your next turn; read it now with ${INBOX_TOOL} if it bears on what you are doing.`,
      told: () => {
        for (const mail of waiting) this.toldWaiting.get(agentId)?.add(mail.id);
      },
    };
  }

  /** Whether this mail alone reaches a seat in its turn by a carrier of `most` characters: cut as far as its inbox allows for a seat of the room, whole for one told nothing of the room. */
  fitsInTurn(agentId: string, mail: Mail, most: number): boolean {
    return this.inTurn(agentId, [mail], most).text.length <= most;
  }

  /** The mail marked for now that was handed to this seat inside its turns since this was last read, read once at a turn's end: what the app took into that turn can no more be cut away with it. */
  takeCutIn(agentId: string): number[] {
    const ids = this.cutIn.get(agentId) ?? [];
    this.unsteered.delete(agentId);
    const open = this.steering.get(agentId);
    if (open) this.steering.set(agentId, { ...open, ended: true });
    if ([this.cutIn, this.steeredIn].filter((list) => list.delete(agentId)).length > 0) this.keepWakes();
    return ids;
  }

  /** Marks the texts on a seat's record as maybe read: a turn of it the app cut, reporting nothing of it, may have carried any of them; a later turn that names one is still credited with it. Returns the mail of the texts not already marked and not queued behind another turn, as its store holds it now. */
  maybeRead(agentId: string): Mail[] {
    const record = this.handing.get(agentId) ?? [];
    if (record.every((one) => one.maybeRead)) return [];
    const ids = record.flatMap((one) => (!one.maybeRead && one.receipt !== "queued" ? one.ids : []));
    for (const one of record) one.maybeRead = true;
    this.keepWakes();
    return this.mailFor(agentId, ids);
  }

  /** The mail a turn of this seat that the app ended or cut was opened by, as its store holds it now: that of each text of the room's the app reports among the turn's `prompts`, and with it, where the prompt's length is that text's and, for each, a blank line and its own, that of the seat's texts handed after it that the app joined into that prompt; these are taken off the seat's record. Empty for a turn no text of the room's opened. */
  takeWake(agentId: string, prompts: readonly RoomPrompt[]): Mail[] {
    const record = this.handing.get(agentId) ?? [];
    const taken = new Set<number>();
    for (const prompt of prompts) {
      const at = record.findIndex((one) => one.id === prompt.id);
      if (at < 0) continue;
      taken.add(at);
      let chars = record[at].chars;
      for (let next = at + 1; prompt.chars !== null && chars < prompt.chars && next < record.length; next += 1) {
        chars += JOINED_BY.length + record[next].chars;
        if (chars === prompt.chars) for (let joined = at + 1; joined <= next; joined += 1) taken.add(joined);
      }
    }
    if (taken.size === 0) return [];
    const left = record.filter((_, at) => !taken.has(at));
    if (left.length) this.handing.set(agentId, left);
    else this.handing.delete(agentId);
    this.keepWakes();
    const ids = record.flatMap((one, at) => (taken.has(at) ? one.ids : []));
    return this.mailFor(agentId, ids);
  }

  /** The mail of `ids` as seat `agentId`'s store holds it now, skipping any no longer kept. */
  mailFor(agentId: string, ids: readonly number[]): Mail[] {
    const store = this.storeOf(agentId, false);
    return store ? ids.flatMap((id) => this.heldBy(store, id, agentId) ?? []) : [];
  }

  /** How many deliveries wait to reach their seats across the stores the room's seats use. */
  backlog(): number {
    return sum(this.known().map((store) => store.backlog()));
  }

  /** How many mails wait for a seat and since when the oldest has, and the reports held for their round with the first one's time; undefined when there are none. A held report is not waiting yet. Reads no body. */
  holding(
    agentId: string,
  ): { mails: number; oldestAt: string | null; later: number; dueAt: string | null } | undefined {
    const waiting = this.storeOf(agentId, false)?.waitingFor(agentId, this.now().toISOString());
    return waiting && { mails: waiting.count, oldestAt: waiting.since, later: waiting.later, dueAt: waiting.due };
  }

  /** Whether mail waits for a seat that starts its next turn, a report held for its round among it. */
  startsTurn(agentId: string): boolean {
    return (
      this.storeOf(agentId, false)
        ?.queued(agentId)
        .some((mail) => this.opensTurn(agentId, mail)) ?? false
    );
  }

  /** Whether mail is on its way to start a turn of a seat: handed and not yet carried by any turn the app reported, one being handed or with no answer known among them, as a text is on the record before the app is called and leaves it only where the app refuses it; or waiting to start its next turn, one the app refused among them. */
  hasPendingTurn(agentId: string): boolean {
    return this.handedTo(agentId) || this.startsTurn(agentId);
  }

  /** Whether a text of the room's was handed to a seat and no turn the app reported carried it yet: the turn under way opened with it, or the next will. */
  handedTo(agentId: string): boolean {
    return (this.handing.get(agentId) ?? []).some((one) => !one.maybeRead);
  }

  /** The asks that reached a seat and still wait for its answer; undefined when it owes none. Reads no body. */
  owes(agentId: string): { asks: number; oldestAt: string } | undefined {
    const owed = this.storeOf(agentId, false)?.owedCount(agentId);
    return owed && { asks: owed.count, oldestAt: owed.since };
  }

  /** Of a seat's queue, the mail that may go out: a report still held for its round waits for its time, and once one report of a round is due the round goes whole. */
  private deliverable(store: MailStore, agentId: string, queue: readonly Held[], now: number): Held[] {
    const ripe = new Set(
      queue.flatMap((mail) => (mail.round && mail.heldUntil && !heldAt(mail, now) ? [mail.round] : [])),
    );
    for (const round of ripe) store.release(agentId, round);
    return queue.filter((mail) => !heldAt(mail, now) || (mail.round !== null && ripe.has(mail.round)));
  }

  /** Hands a seat the mail waiting for it; mail on its way out and reports not yet due are left alone. */
  takeHeld(agentId: string, peek = false): Mail[] {
    const store = this.storeOf(agentId, false);
    if (!store) return [];
    const queued = store.queued(agentId).filter((mail) => mail.state === "queued");
    const mails = this.deliverable(store, agentId, queued, this.now().getTime());
    if (!peek)
      store.mark(
        agentId,
        mails.map((mail) => mail.id),
        "read",
        "inbox",
      );
    return mails;
  }

  /** Whether a mail of the room's own of this body that is not quiet reaches a seat of the room whole, uncut: within the bound a body is shown to, and within what one delivery leaves it beside its heading, its subject at its longest, and nothing else riding. */
  showsWhole(body: string): boolean {
    const draft = {
      from: ROOM_SENDER,
      signal: "",
      subject: "s".repeat(config.subjectChars),
      body,
      needs: "nothing" as const,
    };
    const room = config.deliveryChars - this.writtenBesides(draft, "", false, false);
    return blockBody(body).length <= Math.min(this.limits.mailChars, room);
  }

  /** The longest body a mail of these words may carry for `reader` to be handed it alone in one delivery: for a seat told nothing of the room, which reads a mail only whole, the smaller of the bound a body is shown to and what the delivery leaves beside all else it is written of the mail, its files among it; for a seat of the room, whose body is cut where its inbox shows the rest, any while that rest and the line that cuts the body fit. Below zero by as much as what is written of it besides its body passes one delivery. */
  bodyMost(draft: NewMail, reader: string): number {
    const plain = unaware(this.seats.get(reader)?.role);
    const room = config.deliveryChars - MORE_CHARS - this.writtenBesides(draft, reader, plain, !plain);
    if (room < 0) return room;
    return plain ? Math.min(this.limits.mailChars, room) : Infinity;
  }

  /** How much of one delivery a mail of these words alone takes besides its body as `reader` is written it, plain or tagged, each word the room may add when it hands it over at its longest (its id, a copy's mark, the room's note, that it came late or is sent again); `cut`: its body cut to nothing, the line that says so counted. */
  private writtenBesides(
    draft: Omit<NewMail, "to" | "priority">,
    reader: string,
    plain: boolean,
    cut: boolean,
  ): number {
    const id = Number.MAX_SAFE_INTEGER;
    const message: Message = {
      id,
      at: new Date(0).toISOString(),
      thread: draft.thread || `m${id}`,
      replyTo: null,
      sender: draft.from.agentId,
      senderRole: draft.from.role,
      signal: draft.signal,
      subject: draft.subject,
      body: draft.body,
      file: null,
      files: [...(draft.files ?? [])],
      needs: draft.needs,
      why: "n".repeat(config.roomNoteChars),
      answeredAt: null,
      answeredBy: null,
    };
    const shown: Shown = {
      message,
      delivery: { kind: "team", state: "sending", quiet: false, how: null },
      from: this.label(message.sender, reader),
      now: this.now().getTime(),
      ...(cut ? { chars: 0 } : {}),
    };
    const text = this.writingOf(plain).one(shown);
    return cut ? text.length : text.length - (plain ? draft.body.trim() : blockBody(draft.body)).length;
  }

  /** The way a seat told nothing of the room (`plain`), or a seat of the room, is written mail. */
  private writingOf(plain: boolean): Writing {
    return writing(plain, (message) => message.sender === ROOM_SENDER.agentId);
  }

  /** A mail as a seat reads it: whole when asked for by id or read by a seat told nothing of the room, which has no inbox, else cut where its inbox takes over: quiet mail short, but a seat's report to the seat it is addressed to as far as mail that starts a turn. */
  shown(mail: Mail, reader: string, whole = false): Shown & { rank: number } {
    whole ||= unaware(this.seats.get(reader)?.role);
    const short = mail.quiet && !READ_WHOLE.has(mail.signal);
    return {
      message: mail,
      delivery: mail,
      from: this.label(mail.sender, reader),
      rank: PRIORITY_RANK[mail.priority],
      now: this.now().getTime(),
      ...(whole ? {} : { chars: short ? this.policy.quietChars : this.limits.mailChars }),
    };
  }

  /** Mail the app will never take is bounced: all of a seat's that is gone, the mail of the texts the app kept for it that no turn of it named among it, where a seat's mail to an Owner it was adopted from goes to its Owner now, and each other sender that waited on an answer is told; or one mail too long to hand over, whose sender is told whatever it asked, since the seat never read it. */
  private async bounce(store: MailStore, agentId: string, queue: readonly Mail[], why: "gone" | "long"): Promise<void> {
    const mails = [...queue];
    if (why === "gone") {
      mails.push(...this.unreached(store, agentId));
      this.archived(agentId);
    }
    store.mark(
      agentId,
      queue.map((mail) => mail.id),
      "bounced",
      why === "gone" ? GONE : undefined,
    );
    const passed = why === "gone" ? await this.passOnBounced(store, agentId, mails) : new Set<number>();
    for (const mail of mails) {
      if (mail.kind !== "to" || mail.senderRole === ROOM_SENDER.role || !this.seats.has(mail.sender)) continue;
      if (passed.has(mail.id) || (why === "gone" && mail.needs === "nothing")) continue;
      const to = this.label(agentId, mail.sender);
      await this.post({
        from: ROOM_SENDER,
        to: mail.sender,
        priority: "action",
        signal: "UNDELIVERABLE",
        subject: `UNDELIVERABLE: #${mail.id} re: ${mail.subject}`.slice(0, config.subjectChars),
        body:
          why === "gone"
            ? `Your mail to ${to} was not delivered: that seat is archived or gone. ${this.afterGone(mail.sender, agentId)}`
            : `Your mail to ${to} was not delivered: at ${mail.body.length} characters it is longer than the app hands a seat. Send it again shorter, with the rest in a file it names.`,
        needs: "nothing",
        thread: mail.thread,
      });
    }
  }

  /** What is true for `sender` of its mail bounced at `reader`, gone: its Owner's goes to the seat that adopts it; a seat it may launch, it may launch again. */
  private afterGone(sender: string, reader: string): string {
    if (this.parentOf(sender) === reader) return "It goes to the seat that adopts you, if one does.";
    const may = maySpawn(this.seats.get(sender)?.role ?? "", this.seats.get(reader)?.role ?? "");
    return may
      ? "Nothing is waiting on it. If the work still matters, launch a new seat with the brief and what was tried."
      : "Nothing is waiting on it.";
  }

  /** Of mail bounced at `agentId`, gone, what a seat sent it as its Owner and now has another open one, adopted from it, goes to that one: the most telling of each seat's first, at most `PASSED_MOST`; the ids passed on. */
  private async passOnBounced(store: MailStore, agentId: string, mails: readonly Mail[]): Promise<Set<number>> {
    const passed = new Set<number>();
    const senders = new Set(mails.filter((mail) => mail.kind === "to").map((mail) => mail.sender));
    for (const sender of senders) {
      const owner = this.parentOf(sender);
      if (!owner || owner === agentId || !this.isOpen(owner) || !store.adoptedFrom(sender, agentId)) continue;
      const ids = mails
        .filter((mail) => mail.kind === "to" && mail.sender === sender)
        .sort((a, b) => telling(b) - telling(a) || b.id - a.id)
        .slice(0, PASSED_MOST)
        .map((mail) => mail.id);
      const handed = this.handOn(store, ids, agentId, owner);
      for (const id of ids) passed.add(id);
      if (handed.length > 0) await this.deliver(owner);
    }
    return passed;
  }

  /** Delivery pass for one recipient, with what another district's `appendix` adds to it, and the text its turn opens with read before the pass decides anything; a stop order never waits for that read. Safe to call often. */
  async deliver(agentId: string): Promise<void> {
    if (this.paused.has(agentId)) return;
    const store = this.storeOf(agentId, false);
    if (!store) return;
    const stops = store.queued(agentId).some((mail) => mail.urgent);
    // mail posted while a pass, or the read before one, is under way gets a pass of its own right after, not at the next sweep
    if (this.delivering.has(agentId) || (this.reading.has(agentId) && !stops)) {
      this.again.add(agentId);
      return;
    }
    let opening: string | null = null;
    if (!stops && !this.quota?.stopped(agentId) && this.mayOpen(agentId)) {
      this.reading.add(agentId);
      try {
        opening = await this.opensWith!(agentId).catch((error) => {
          this.log(`mail: the text ${agentId}'s turn opens with was not read: ${errorText(error)}`);
          return null;
        });
      } finally {
        this.reading.delete(agentId);
      }
      // a stop order went meanwhile, by a pass of its own: what it left goes at the pass after it
      if (this.delivering.has(agentId)) {
        this.again.add(agentId);
        return;
      }
    }
    // what the pass decides is read after the read: a pause, a withdrawal or a turn begun meanwhile among it
    if (this.paused.has(agentId)) return;
    // a held seat takes only a stop order, which ends a running turn and its spending; a waiting one only what is urgent, at rest too
    const held = this.holds?.(agentId) != null;
    const waits = this.waits?.(agentId) === true;
    if ((held || waits) && !store.queued(agentId).some((mail) => mail.urgent)) return;
    this.delivering.add(agentId);
    try {
      await this.pass(store, agentId, held, waits, opening);
    } finally {
      this.delivering.delete(agentId);
      if (this.again.delete(agentId))
        void this.deliver(agentId).catch((error) =>
          this.log(`mail: a second pass for ${agentId} failed: ${String(error)}`),
        );
    }
  }

  /** Whether a pass may open the seat's turn with mail that is no stop order, so the text it opens with is worth reading: the room adds one, the seat is at rest with no text of the room's on its way, and such mail waits for it, due. */
  private mayOpen(agentId: string): boolean {
    if (!this.opensWith || this.runs?.(agentId) === true || this.unsure.has(agentId) || this.steering.has(agentId))
      return false;
    return this.waitingFor(agentId).length > 0;
  }

  /** One delivery pass: the mail the seat can take now chosen, as far as the room knows whether it is in a turn, and handed over. A text the app may have taken goes first, again as it was and under its id, so the app keeps it once, unless a stop order for a held or waiting seat would wait behind it, or the seat is in a turn that takes no text now, as one waiting on a permission; a text past the length the app takes goes again with its most urgent mail alone and nothing another district adds, and that mail too long alone goes back to its sender. What another district adds is left out, and told so, wherever it does not go, and where the first mail, cut as far as it goes, leaves it too little room, what of it fits beside that mail goes and the rest waits for a later text; the text a turn opens with, `opening`, goes last where the mail taken opens the seat's turn with no stop order, only where it fits beside all else as it would go without it. */
  private async pass(
    store: MailStore,
    agentId: string,
    held: boolean,
    waits: boolean,
    opening: string | null,
  ): Promise<void> {
    const running = this.runs?.(agentId) === true;
    if (running) this.cutAway(store, agentId);
    const queue = store.queued(agentId);
    if (this.quota?.stopped(agentId)) {
      const ready = this.deliverable(store, agentId, queue, this.now().getTime());
      let work = running ? ready.find((m) => m.urgent && m.signal === STOP) : undefined;
      const stop = work !== undefined;
      const retry = this.unsure.get(agentId);
      if (!work && !held && !running) {
        work = ready.find(
          (m) =>
            !m.urgent &&
            (!retry || retry.ids.includes(m.id)) &&
            this.opensTurn(agentId, m) &&
            (m.senderRole !== ROOM_SENDER.role || m.needs !== "nothing") &&
            this.quota!.trial(agentId, m.id, this.now().getTime()),
        );
      }
      if (!work) return;
      let attempt = retry?.ids.includes(work.id) ? retry : this.attemptOf(agentId, [work], stop, 0, null);
      if (!retry && !stop) {
        const prior = this.handing.get(agentId)?.find((sent) => sent.ids.includes(work.id));
        if (prior?.receipt) {
          store.mark(agentId, prior.ids, "delivered", "idle");
          return;
        }
        if (prior && prior.ids.length > 1) {
          const batch = prior.ids.flatMap((id) => queue.find((m) => m.id === id) ?? []);
          if (batch.length !== prior.ids.length) return;
          attempt = this.attemptOf(agentId, batch, false, 0, null);
        }
        attempt.id = prior?.id ?? hashOf([agentId, work.id, "quota-trial"]);
      }
      if ((await this.handOver(store, agentId, queue, attempt)) === "long")
        await this.bounce(store, agentId, [work], "long");
      return;
    }
    const steering = this.steering.get(agentId);
    if (steering && !steering.ids.every((id) => queue.some((mail) => mail.id === id && mail.state === "sending")))
      this.steering.delete(agentId);
    else if (steering && !held && !waits && (!running || this.steers?.(agentId) === true)) {
      await this.steerOnce(store, agentId, steering, running);
      if (!this.steering.has(agentId)) this.again.add(agentId);
      return;
    }
    const retry = this.unsure.get(agentId);
    if (retry && !retry.ids.every((id) => queue.some((mail) => mail.id === id && mail.state === "sending")))
      this.unsure.delete(agentId);
    else if (retry && (retry.now || (!held && !waits))) {
      await this.handOver(store, agentId, queue, retry);
      if (!this.unsure.has(agentId)) this.again.add(agentId);
      return;
    }
    const doubt = new Set(this.unsure.get(agentId)?.ids ?? []);
    const ready = this.deliverable(
      store,
      agentId,
      queue.filter((mail) => !doubt.has(mail.id)),
      this.now().getTime(),
    );
    if (ready.length === 0) return;
    // a stop order does not wait for the turn, or the permission prompt, it finds
    const stops = running && ready.some((mail) => mail.urgent);
    if (running && !stops && !held && !waits && this.steers?.(agentId) === true)
      await this.steerIn(store, agentId, ready);
    const taken =
      waits && !held ? ready.filter((mail) => mail.urgent) : this.takes(agentId, running, held, stops, ready);
    if (taken.length === 0) return;
    const extra = this.appendix?.(agentId, config.deliveryChars) ?? null;
    let send = this.fitted(agentId, taken, (extra?.text.length ?? 0) + MORE_CHARS);
    let first = this.attemptOf(agentId, send, stops, taken.length - send.length, extra);
    if (first.extra && first.text.length > config.deliveryChars) {
      first.extra.unsent();
      send = this.fitted(agentId, taken, MORE_CHARS);
      first = this.attemptOf(agentId, send, stops, taken.length - send.length, null);
      const left = config.deliveryChars - first.text.length - BETWEEN.length;
      const less = left > 0 ? (this.appendix?.(agentId, left) ?? null) : null;
      const fuller = less && this.attemptOf(agentId, send, stops, taken.length - send.length, less);
      if (fuller && fuller.text.length <= config.deliveryChars) first = fuller;
      else less?.unsent();
    }
    const opens = opening && !running && !taken.some((mail) => mail.urgent) ? opening : null;
    if (opens && first.text.length + BETWEEN.length + opens.length <= config.deliveryChars)
      first = this.attemptOf(agentId, send, stops, taken.length - send.length, first.extra, opens);
    if ((await this.handOver(store, agentId, queue, first)) !== "long") return;
    first.extra?.unsent();
    if (send.length === 1 && !first.extra) return this.bounce(store, agentId, send, "long");
    const alone = this.attemptOf(agentId, send.slice(0, 1), stops, taken.length - 1, null);
    if ((await this.handOver(store, agentId, queue, alone)) === "long")
      await this.bounce(store, agentId, alone.mails, "long");
  }

  /** Hands the mail marked for now that waits for a seat into its running turn by the app, as its reader's CLI takes a person's message there, the room adding no line that says it came in the turn: marked sending until the app answers, so the hook passes over it. What does not fit one delivery goes at the next pass. */
  private async steerIn(store: MailStore, agentId: string, ready: readonly Mail[]): Promise<void> {
    const ids = this.forNow.get(agentId) ?? [];
    const tried = this.unsteered.get(agentId) ?? [];
    const now = ready.filter((mail) => mail.state === "queued" && ids.includes(mail.id) && !tried.includes(mail.id));
    if (now.length === 0) return;
    const send = this.fitted(agentId, now, 0);
    const taken = send.map((mail) => mail.id);
    const text = this.fit(agentId, send, (mails) => mails);
    store.mark(agentId, taken, "sending");
    const steering = { ids: taken, text, id: hashOf([agentId, taken, text, STEERED]), tries: 0 };
    if ((await this.steerOnce(store, agentId, steering, true)) && send.length < now.length) this.again.add(agentId);
  }

  /** Sends a text into the seat's running turn under its id; whether the app took it. Taken: its mail is delivered, kept as the turn's where the seat was in one and it has not ended since. Maybe taken: it stays sending and goes again as it was, under the same id, at the seat's next pass, `steerTries` sends in all, as the app answers an id whose earlier send failed after it reached the agent the same way each time. Any other answer, or those sends spent: its mail goes back to wait for the hook or the turn's end, not tried again in that turn. */
  private async steerOnce(store: MailStore, agentId: string, steering: Steering, inTurn: boolean): Promise<boolean> {
    this.steering.set(agentId, steering);
    try {
      await this.host.steer(agentId, steering.text, steering.id);
    } catch (error) {
      const tries = steering.tries + 1;
      // a seat archived meanwhile is sent nothing again
      const open = this.steering.get(agentId);
      if (error instanceof MaybeTaken && open && tries < callLimits.steerTries) {
        this.steering.set(agentId, { ...open, tries });
        this.log(
          `mail: the app may have taken the mail for now to ${agentId}; it goes again under its id at the next pass: ${errorText(error)}`,
        );
        return false;
      }
      this.steering.delete(agentId);
      store.mark(agentId, steering.ids, "queued");
      this.unsteered.set(agentId, [...(this.unsteered.get(agentId) ?? []), ...steering.ids]);
      this.log(
        `mail: the mail for now to ${agentId} was not handed into its turn, and waits for its next call or the turn's end: ${errorText(error)}`,
      );
      return false;
    }
    const turnOver = this.steering.get(agentId)?.ended === true;
    this.steering.delete(agentId);
    // mail marked for now while the app answered is in the list now, not in the one read before
    const left = (this.forNow.get(agentId) ?? []).filter((id) => !steering.ids.includes(id));
    if (left.length) this.forNow.set(agentId, left);
    else this.forNow.delete(agentId);
    if (inTurn && !turnOver) {
      this.keep(this.cutIn, agentId, steering.ids);
      this.keep(this.steeredIn, agentId, steering.ids);
    } else this.keepWakes();
    store.mark(agentId, steering.ids, "delivered", STEERED);
    return true;
  }

  /** Where a stop order waits for a seat in its turn, the mail the app took into that turn, or may have taken, goes back to wait, to go with the stop, not sent into the turn again: the stop may cut it away before the reader took it, and the room cannot tell whether it did. */
  private cutAway(store: MailStore, agentId: string): void {
    const ids = [...(this.steeredIn.get(agentId) ?? []), ...(this.steering.get(agentId)?.ids ?? [])];
    if (ids.length === 0 || !store.queued(agentId).some((mail) => mail.urgent && mail.state === "queued")) return;
    if (this.steeredIn.delete(agentId)) this.keepWakes();
    this.steering.delete(agentId);
    store.mark(agentId, ids, "queued", STEERED_CUT);
  }

  /** Of the mail a seat takes, what fits one delivery of `most` characters beside the `beside` characters the room adds to it, most urgent first, within one urgency a stop order and mail that starts a turn before quiet mail, so a long quiet mail never keeps one out: always one, then each while the text its reader is written of them, each mail written once, stays within `most`. */
  private fitted(agentId: string, taken: Mail[], beside: number, most: number = config.deliveryChars): Mail[] {
    const way = this.writingOf(unaware(this.seats.get(agentId)?.role));
    const later = (mail: Mail) => (mail.urgent || this.opensTurn(agentId, mail) ? 0 : 1);
    const sorted = [...taken].sort(
      (a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] || later(a) - later(b) || a.id - b.id,
    );
    const out: Mail[] = [];
    let used = beside;
    for (const mail of sorted) {
      const size = way.one(this.shown(mail, agentId)).length + (out.length > 0 ? way.between.length : 0);
      if (out.length > 0 && used + size > most) break;
      out.push(mail);
      used += size;
    }
    return out;
  }

  /** Of the mail ready for a seat, what it takes as it is: a held seat only a stop order, a seat at rest or stopped all of it once one mail starts a turn, a running one nothing until its turn ends. */
  private takes(agentId: string, running: boolean, held: boolean, stops: boolean, ready: Mail[]): Mail[] {
    if (held) return stops ? ready.filter((mail) => mail.urgent) : [];
    if (running && !stops) return [];
    // quiet mail starts no turn; it goes out with the first mail that does
    return ready.some((mail) => this.opensTurn(agentId, mail)) ? ready : [];
  }

  /** Whether a mail starts its reader's turn once the reader can take it: any but quiet mail, and at rest a seat told nothing of the room, with no mailbox to read, takes quiet mail too, but no word that changes nothing it does next. */
  opensTurn(agentId: string, mail: Pick<Mail, "quiet" | "signal">): boolean {
    return !mail.quiet || (unaware(this.seats.get(agentId)?.role) && !QUIET.has(mail.signal));
  }

  /** The text a pass hands over, with what another district added; its id is what it says, so the same mail in the same words, handed again while the first waits, is one. */
  private attemptOf(
    agentId: string,
    send: Mail[],
    stops: boolean,
    left: number,
    extra: Addition | null,
    opens: string | null = null,
  ): Attempt {
    const plain = unaware(this.seats.get(agentId)?.role);
    const more =
      left === 0
        ? null
        : plain
          ? "(More follows when you have answered this.)"
          : `[${left} more mail${left === 1 ? "" : "s"} wait for you: they come when this turn ends]`;
    const text = this.fit(agentId, send, (mails) => [mails, more, extra?.text, opens].filter(Boolean).join(BETWEEN));
    const ids = send.map((mail) => mail.id);
    return { id: hashOf([agentId, ids, text, stops]), ids, text, now: stops, mails: send, extra };
  }

  /** The words of a delivery of these mails within `most` characters, `around` putting what rides with them: each body shown as far as its reader's bound allows, then, while the whole would pass `most`, the last in reading order cut further, so nothing the room adds makes a delivery too long to hand over; a seat told nothing of the room, which has no inbox, is shown each whole. */
  private fit(
    agentId: string,
    send: Mail[],
    around: (mails: string) => string,
    most: number = config.deliveryChars,
  ): string {
    const plain = unaware(this.seats.get(agentId)?.role);
    const way = this.writingOf(plain);
    const shown = send.map((mail) => this.shown(mail, agentId));
    const render = () => around(written(shown, way));
    let text = render();
    if (plain) return text;
    const last = [...shown].sort((a, b) => b.rank - a.rank || b.message.id - a.message.id);
    for (const one of last) {
      while (text.length > most) {
        const at = Math.min(one.chars ?? Infinity, blockBody(one.message.body).length);
        if (at === 0) break;
        one.chars = Math.max(0, at - (text.length - most) - CUT_LINE_CHARS);
        text = render();
      }
    }
    return text;
  }

  /** Whether the app refused every mail of a text before, each delivery to the seat still marked so: a refusal counts once per delivery, not again at each retry. */
  private refusedBefore(store: MailStore, agentId: string, ids: readonly number[]): boolean {
    return ids.every((id) => store.deliveries(id).find((one) => one.seat === agentId)?.how === REFUSED);
  }

  /** Hands a text to the seat, marked sending in the store until the app has it, so a process that dies there loses nothing: mail for a seat the app refuses as gone is bounced, mail it refused waits for the next pass, and a text it may have had is kept to go again as it was, its mail marked sending, so a seat the room restarted for knows it may repeat. The text is on the seat's record, on disk, before the app is called, as its turn may end before the app answers, and comes off it where the app refuses it; a receipt that the app kept it is on disk when it comes, as a seat gone after a restart bounces its mail; the turn the app reports it a prompt of is credited with its mail, whatever the receipt said. Returns a refusal the pass still has to settle: `long`. */
  private async handOver(
    store: MailStore,
    agentId: string,
    queue: readonly Mail[],
    attempt: Attempt,
  ): Promise<"long" | undefined> {
    const { id, ids, text, now, extra } = attempt;
    store.mark(agentId, ids, "sending");
    this.hands(agentId, { id, ids, chars: text.length });
    let handed: Handed;
    try {
      handed = await this.host.deliver(agentId, text, now ? "now" : "idle", id);
    } catch (error) {
      if (error instanceof HandRefused) {
        this.unsure.delete(agentId);
        this.quota?.trialRefused(agentId, ids, this.now().getTime());
      } else this.unsure.set(agentId, attempt);
      // the file keeps it until its next write, where no turn ever names it
      if (error instanceof HandRefused) this.unhand(agentId, id);
      if (error instanceof HandRefused && !this.refusedBefore(store, agentId, ids))
        this.refused?.(agentId, error.reason);
      if (error instanceof HandRefused && error.reason === "gone") {
        await this.bounce(store, agentId, queue, "gone");
        return;
      }
      if (error instanceof HandRefused) store.mark(agentId, ids, "queued", REFUSED);
      this.log(`mail: delivery to ${agentId} failed: ${errorText(error)}`);
      return error instanceof HandRefused && error.reason === "long" ? "long" : undefined;
    }
    this.unsure.delete(agentId);
    const record = this.handing.get(agentId)?.find((one) => one.id === id);
    if (record) record.receipt = handed;
    if (record && handed === "queued") this.keepWakes();
    store.mark(agentId, ids, "delivered", now ? "interrupt" : "idle");
    try {
      extra?.told();
    } catch (error) {
      this.log(`mail: what went out with the mail of ${agentId} was not marked: ${String(error)}`);
    }
  }

  /** Delivers what is held, and posts the kept reports whose turn end never reached the room, but for a seat `runs` or `waits` holds, whose own turn end sends its report. */
  async sweep(): Promise<void> {
    await this.each(this.known(), "the sweep of one store", async (store) => {
      await this.each(store.waiting(this.now().toISOString()).keys(), "a delivery of the sweep", (seat) =>
        this.deliver(seat),
      );
      await this.each(store.kept(), "a kept report of the sweep", async (kept) => {
        const status = await this.host.state(kept.sender);
        if (
          this.waits?.(kept.sender) === true ||
          this.runs?.(kept.sender) === true ||
          (status !== "idle" && status !== "gone")
        )
          return;
        const report = this.takeReport(kept.sender, kept.id);
        if (report) await this.postReport(report);
      });
    });
  }

  /** Sets a wake-up of `seat` for `by` after reading its time, or its period and times, and its note; or the one waiting that this repeats. A repeating one first falls due its period from now. */
  setWakeUp(by: string, seat: string, ask: WakeAsk): WakeAdded {
    const now = this.now();
    const repeat = repeatOf(ask);
    const due = repeat ? new Date(now.getTime() + repeat.every * 60_000).toISOString() : dueOf(ask, now);
    const note = noteOf(ask.note);

    return this.storeOf(seat)!.addWakeUp(
      { seat, by, at: now.toISOString(), due, note, ...(repeat ? { repeat } : {}) },
      config.wake.sameWithinMinutes * 60_000,
    );
  }

  /** The soonest `limit` wake-ups waiting for a seat or set by it, in every project. */
  wakeUpsOf(seat: string, limit: number): WakeUp[] {
    return this.across("listing wake-ups", (store) => store.wakeUpsOf(seat, limit))
      .flat()
      .sort((a, b) => a.due.localeCompare(b.due) || a.id - b.id)
      .slice(0, limit);
  }

  /** Cancels wake-up `id` for the seat it wakes or the seat that set it; `seat` names the one it wakes where two projects hold the same id. A WAKE of it still waiting unread is withdrawn (`withdrawn`), whether the wake-up fired its last or still repeats. Null where `me` has none. */
  cancelWakeUp(me: string, id: number, seat?: string): (Omit<WakeUp, "note"> & { withdrawn?: number }) | null {
    const mine = (wake: Omit<WakeUp, "note">) => (wake.seat === me || wake.by === me) && (!seat || wake.seat === seat);
    const found = this.across("looking for a wake-up", (store) => {
      const wake = store.wakeUp(id);
      const fired = store.firedWaiting(ROOM_SENDER.agentId, { id }).filter(mine);
      if (wake) return mine(wake) ? [{ store, wake, mail: fired.at(-1)?.mail ?? null }] : [];
      return fired.map((one) => ({ store, wake: one, mail: one.mail }));
    }).flat();
    if (found.length > 1)
      throw new MailError(
        "INVALID_ARGUMENT",
        `wake-up #${id} is waiting in ${found.length} projects; give \`to\`, the seat it wakes`,
        {
          to: found.map(({ wake }) => wake.seat),
        },
      );
    if (found.length !== 1) return null;
    const [{ store, wake, mail }] = found;
    const closed = store.closeWakeUp(id, "canceled");
    const withdrawn = mail !== null && this.withdraw(wake.seat, mail, `its wake-up #${id} was canceled`, CANCELED);
    return closed || withdrawn ? { ...wake, ...(withdrawn ? { withdrawn: mail } : {}) } : null;
  }

  /** The wake-ups that fired for `seat` while its WAKE waits for it unread. */
  firedFor(seat: string): FiredWake[] {
    return this.storeOf(seat, false)?.firedWaiting(ROOM_SENDER.agentId, { seat }) ?? [];
  }

  /** Sends the wake-ups that fell due: the first look opens every store the room sweeps, each later one reads only the open stores whose soonest wake-up is due and that are not held, so a look with none due reads no store and no file. */
  async wakeDue(): Promise<void> {
    if (!this.looked) {
      this.looked = true;
      this.known();
    }
    const now = this.now();
    for (const [wake, until] of this.unsettled) if (until <= now.getTime()) this.unsettled.delete(wake);
    const due = [...this.stores.values()].filter(
      (store) => store.dueBy(now.toISOString()) && !this.unsettled.has(store.folder),
    );
    await this.each(due, "the wake-ups of one store", (store) => this.fireWakeUps(store));
  }

  /** Sends the wake-ups of a store that fell due; one look of a store at a time, and a store whose look fails outside one wake-up's own work, such as its read of the due ones, is held and looked at again a minute later. */
  private async fireWakeUps(store: MailStore): Promise<void> {
    if (this.firing.has(store)) return;
    this.firing.add(store);
    try {
      await this.fireDue(store);
    } catch (error) {
      this.unsettled.set(store.folder, this.now().getTime() + 60_000);
      throw error;
    } finally {
      this.firing.delete(store);
    }
  }

  /** Sends a store's due wake-ups as WAKE mails, oldest first, the turns they start at most `turnsPerMinute` in any sixty seconds, so a crowd set for one time starts no crowd of turns; a gone seat's are dropped; one that cannot be settled now, its seat unreadable or its work failed, is looked at again a minute later; a repeating one passes over, uncounted, a due time while a WAKE of it waits unread, waits next for its first due time after now, read once its WAKE is stamped so that WAKE is never taken for the next, so a look late or a room down sends one WAKE, and after its last is gone; the store's copy is written once. */
  private async fireDue(store: MailStore): Promise<void> {
    const at = this.now().getTime();
    const turns = (this.wakeTurns.get(store) ?? []).filter((time) => time > at - 60_000);
    this.wakeTurns.set(store, turns);
    if (turns.length >= config.wake.turnsPerMinute) return;
    const states = new Map<string, Status>();
    let closed = 0;
    try {
      await this.each(store.dueWakeUps(new Date(at).toISOString(), config.wake.perLook), "a wake-up", async (wake) => {
        const which = `${store.folder}\n${wake.id}`;
        if (this.unsettled.has(which)) return;
        try {
          if (!(await this.fireOne(store, wake, states, turns, () => (closed += 1))))
            this.unsettled.set(which, at + 60_000);
        } catch (error) {
          this.unsettled.set(which, at + 60_000);
          throw error;
        }
      });
    } finally {
      if (closed > 0) store.copyWakeUps();
    }
  }

  /** One due wake-up of `store`: dropped with its seat, passed over, or sent as its WAKE while `turns`, the times of the turns the store's wake-ups started in the last minute, leave room; `states` the seats' states read in this look. */
  private async fireOne(
    store: MailStore,
    wake: WakeUp,
    states: Map<string, Status>,
    turns: number[],
    closed: () => void,
  ): Promise<boolean> {
    if (!states.has(wake.seat))
      states.set(wake.seat, this.seats.has(wake.seat) ? await this.host.state(wake.seat) : "gone");
    const status = states.get(wake.seat);
    // an app that cannot be read proves nothing about the seat: the wake-up waits
    if (status === "unknown") return false;
    if (status === "gone") {
      this.archived(wake.seat);
      if (store.closeWakeUp(wake.id, "dropped", false)) closed();
      this.log(`mail: wake-up #${wake.id} of ${wake.seat} is dropped: that seat is archived or gone`);
      return true;
    }
    const { repeat } = wake;
    const horizon = Date.parse(wake.at) + config.wake.maxDays * 86_400_000;
    const next = repeat ? nextDue(wake.due, repeat.every, this.now()) : "";
    if (repeat && store.firedWaiting(ROOM_SENDER.agentId, { id: wake.id }).length > 0) {
      const moved =
        Date.parse(next) > horizon
          ? store.closeWakeUp(wake.id, "ended", false)
          : store.repeatWakeUp(wake.id, next, null);
      if (moved) closed();
      return true;
    }
    const key = `wake-${wake.id}`;
    // a look that stopped before the wake-up was closed finds its mail by this key and sends no second; a repeating one's earlier WAKEs went before its due
    const kept = new Date(this.now().getTime() - this.limits.keyHours * 3_600_000).toISOString();
    const since = repeat && wake.due > kept ? wake.due : kept;
    let mail = this.storeOf(wake.seat)!.byKey("room", key, since)?.message.id;
    const last = !repeat
      ? null
      : repeat.fired + 1 >= repeat.times
        ? "times"
        : Date.parse(next) > horizon
          ? "days"
          : null;
    if (mail === undefined) {
      if (turns.length >= config.wake.turnsPerMinute) return true;
      turns.push(this.now().getTime());
      ({ id: mail } = await this.post({
        ...wakeMail(
          wake.seat,
          wake.note,
          // a seat told nothing of the room reads the note as its Owner's own words
          unaware(this.seats.get(wake.seat)?.role)
            ? wake.note
            : repeat
              ? `${wake.note}\n\n${repeatLine(wake.id, repeat, last)}`
              : wakeBody(wake, wake.by === wake.seat ? "you" : this.label(wake.by, wake.seat)),
        ),
        key,
      }));
    }
    const after = repeat ? nextDue(wake.due, repeat.every, this.now()) : "";
    const goesOn = repeat && !last && Date.parse(after) <= horizon;
    if (goesOn ? store.repeatWakeUp(wake.id, after, mail) : store.closeWakeUp(wake.id, "fired", false, mail)) closed();
    return true;
  }

  /** A mail tool refused a seat: counted by its code in the seat's project. */
  noteRefusal(seat: string, code: string): void {
    try {
      this.storeOf(seat)?.note("refused", seat, { code });
    } catch {
      // a count is not worth a second failure
    }
  }

  /** A seat's permission request was answered in the app: its PERMISSION mail is owed no more. */
  settlePermission(agentId: string): void {
    this.storeOf(agentId, false)?.closeAsks(agentId, "PERMISSION");
  }

  /** An archived seat can be answered no more: the asks it sent are owed no more, in every store. */
  settleAsksOf(agentId: string): void {
    this.keepTasks(agentId, null);
    for (const store of this.known()) store.closeAsks(agentId);
  }

  /** Who sent a mail of a seat's project, to whom, in which thread, with what signal and what it asks; null when unknown. */
  lookupMail(
    id: number,
    forSeat: string,
  ): { from: string; to: string[]; thread: string; signal: string; needs: Needs } | null {
    const store = this.storeOf(forSeat, false);
    const message = store?.get(id);
    if (!store || !message) return null;
    return {
      from: message.sender,
      to: store.deliveries(id).map((to) => to.seat),
      thread: message.thread,
      signal: message.signal,
      needs: message.needs,
    };
  }

  /** What was posted in every project since `since`, a line per recipient, oldest first. */
  posted(since: string): PostedLine[] {
    return this.across("reading what was posted", (store) => store.posted(since))
      .flat()
      .sort((a, b) => a.at.localeCompare(b.at));
  }

  /** Drops finished mail older than `before` from every store, with its files; returns how many. */
  prune(before: string): number {
    return sum(
      this.across("pruning mail", (store) => {
        const pruned = store.prune(before, new Set(this.seats.keys()));
        dropFiles(store.folder, pruned.files, pruned.threads);
        forgetSettled(store.folder, pruned.ids);
        return pruned.messages;
      }),
    );
  }
}
