import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import type { Message } from "../coordination/store";
import type { TurnEvent } from "../host";
import { redact } from "../redact";
import { addressOf, ENTRY_KINDS, entriesOf, parseAddress, turnRef, type EntryKind } from "./record";
import { DecisionBook, projectOfScope, type DecisionsBlock, type TurnMessages } from "./decisions";
import { KnowledgeRefused } from "./refused";
import { isoTime } from "./lint";
import { ftsQueries, fuse, pack, paragraphsOf, QUERY_CHARS } from "./search";
import { KnowledgeStore, type Filters, type Found, type RestsOn, type Source } from "./store";
import { DecisionStore, type Decision, type EndedDecision } from "./decisions-store";
import { PROJECT_FILES } from "../paths";
import type { OwnSwitches } from "../orchestration/registry";
import { ROLES, shownAs, toldOf, traits, unaware } from "../../shared/workflow";
import mailConfig from "../../shared/mail.json";
import bounds from "../../shared/knowledge.json";

/** The Knowledge district: the room's record of turns and mail for seats to search, and its decisions for seats to read, each on its own switch. */

/** The policy's knowledge section: `mode`, and the record's `keepDays` and `maxEntries`. */
export interface KnowledgePolicy {
  mode: "on" | "off";
  keepDays: number;
  maxEntries?: number;
}

/** The policy's decisions section: `mode`, and `keepDays`, how long a closed decision is kept. */
export interface DecisionsPolicy {
  mode: "on" | "off";
  keepDays: number;
}

/** What the district takes from the room: its seats, projects, mail and tasks; `roomDir` the folder of the room's own record, `decisionsDir` that of the decisions. */
interface KnowledgeDeps {
  roomDir: string;
  decisionsDir: string;
  policy(): KnowledgePolicy | undefined;
  decisions(): DecisionsPolicy | undefined;
  own(root: string): Pick<OwnSwitches, "knowledge" | "decisions">;
  projectOf(agentId: string): string | null;
  projects(): string[];
  projectsNamed(word: string): string[];
  mailAfter(root: string | null, id: number, limit: number): (Message & { to: string[] })[];
  seen(reader: string): readonly string[] | null;
  seatNamed(word: string, reader: string): SeatWord;
  isRoomSeat(agentId: string): boolean;
  roleOf(agentId: string): string | undefined;
  decides(agentId: string): readonly ("room" | "project")[];
  taskOf(agentId: string): string;
  rootOf(cwd: string): string | null;
  homeOf(root: string): string | null;
  threadsOf(agentId: string): string[];
  followupsOpen(agentId: string): number;
  decided(project: string | null): void;
  busyTimeoutMs: number;
  now?: () => Date;
  log(line: string): void;
}

/** A seat's turn as it ends: whose, how it ended, what it did, when the app says it began (ISO), when it ended (ISO) where that is not now, and who wrote the prompt the seat was opened with where this is its first turn to end (null otherwise). */
interface EndedTurn {
  agent: string;
  opener: string | null;
  role: string;
  task: string;
  turnId: string | null;
  outcome: string;
  events: readonly TurnEvent[];
  startedAt: string;
  endedAt?: string;
}

const MAIL = { batch: 500, batches: 5, chars: 32_000 } as const;

/** A mail's subject and body as the record keeps them: up to MAIL.chars, and where cut, a line that says so. */
const keptOf = (whole: string): string =>
  whole.length <= MAIL.chars
    ? whole
    : `${whole.slice(0, MAIL.chars).trimEnd()}\n[cut by the room at ${MAIL.chars} characters]`;

const SEARCH = {
  pool: 50,
  limit: bounds.search.hits,
  most: bounds.search.hitsMost,
  phrases: bounds.search.also,
} as const;
const AROUND = { default: bounds.expand.around, most: bounds.expand.aroundMost } as const;
const ANSWER_CHARS = 30_000;
const PACK = { default: bounds.pack.chars, most: bounds.pack.charsMost, pool: 2000 } as const;
const MAX_ENTRIES = 300_000;
const NOTES_HELD = 5;
const FOLLOWED_CALLS = 3;
const ADDRESS_CHARS = 500;
const TELLING_MS = 30_000;
const DECISIONS_SHOWN = 100;

const DECISIONS_OFF = "decisions are off in this room";
const RECORD_ACTIONS: readonly string[] = ["search", "view", "expand", "pack"];
const OWNER_WORDS = new Set<string>(mailConfig.owner);

/** Whose an entry is, as a seat of role `reader` knows it: a seat of its Owner's role as `owner`, one above that role by its id alone, else by its id and role. */
function whose(found: Found, reader: string): { agent: string; role?: string } {
  const as = shownAs(found.source.role, reader);
  if (as === "owner") return { agent: "owner" };
  return as === "unnamed" ? { agent: found.source.agent } : { agent: found.source.agent, role: found.source.role };
}

/** A found entry as a seat of role `reader` reads it: where it is, when, whose, and the words. */
function shown(found: Found, text: string, reader: string) {
  return {
    address: addressOf(found.source.kind, found.source.ref, found.ordinal),
    kind: found.kind,
    at: found.source.startedAt,
    ...whose(found, reader),
    task: found.source.task,
    ...(found.exitCode !== null ? { exitCode: found.exitCode } : {}),
    text,
  };
}

/** Gives messages one after the other, each whole while it fits what is left of the bound of `read`, else its first line, with its size. */
function fitter(): (text: string) => { chars: number; text: string; whole: boolean } {
  let left: number = bounds.read.messagesChars;
  return (text) => {
    const whole = text.length <= left;
    if (whole) left -= text.length;
    const shown = whole ? text : text.split("\n", 1)[0].slice(0, bounds.read.firstLineChars);
    return { chars: text.length, text: shown, whole };
  };
}

/** What a hit says of its entry's paragraphs that hold a search word past those it shows. */
const moreNote = (more: number): string =>
  `${more} more paragraph${more > 1 ? "s" : ""} of this entry hold${more > 1 ? "" : "s"} a search word: do=view with its address gives the whole`;

/** Why an address holds nothing: a mail the reader has not reached yet, one newer than the oldest mail kept that was never kept (a mail replaced before it was read), or what is past the store's days or size. */
function absence(
  store: KnowledgeStore | null,
  at: { kind: string; ref: string },
): { kept: string } | { expired: true } {
  const id = Number(at.ref);
  if (at.kind !== "mail" || !store || !Number.isInteger(id)) return { expired: true };
  if (id > store.cursor("mail")) return { kept: "not yet" };
  const oldest = store.oldestMail();
  return oldest !== null && id > oldest ? { kept: "never" } : { expired: true };
}

/** The entries of one source nearest `ordinal` that fit `chars` together, in order; the nearest stays whatever its size. */
function nearest(entries: readonly Found[], ordinal: number, chars: number): { kept: Found[]; left: Found[] } {
  const away = (found: Found) => Math.abs(found.ordinal - ordinal);
  const byDistance = [...entries].sort((a, b) => away(a) - away(b) || a.ordinal - b.ordinal);
  let used = 0;
  let count = 0;
  while (count < byDistance.length && (count === 0 || used + byDistance[count].text.length <= chars)) {
    used += byDistance[count].text.length;
    count += 1;
  }
  const inOrder = (a: Found, b: Found) => a.ordinal - b.ordinal;
  return { kept: byDistance.slice(0, count).sort(inOrder), left: byDistance.slice(count).sort(inOrder) };
}

/** What a seat is told about entries left out of a view: how many, where they were, and how to read them. */
function cutNote(left: readonly Found[], ordinal: number, address: string): string {
  const side = (found: readonly Found[], word: string) =>
    found.length === 0
      ? []
      : [`${found.length} ${word} it (#${found[0].ordinal}${found.length > 1 ? ` to #${found.at(-1)!.ordinal}` : ""})`];
  const spans = [
    ...side(
      left.filter((found) => found.ordinal < ordinal),
      "before",
    ),
    ...side(
      left.filter((found) => found.ordinal > ordinal),
      "after",
    ),
  ];
  return `To hold the answer to ${ANSWER_CHARS} characters, the entries farthest from ${address} were left out: ${spans.join(" and ")}. do=view with the address of one reads it alone; do=expand with a smaller \`around\` reads fewer.`;
}

/** Whether a number of the policy is whole and within its bounds. */
const whole = (value: unknown, least: number, most: number) =>
  Number.isInteger(value) && (value as number) >= least && (value as number) <= most;

/** The first number of the record's policy the district could not run with, by its name; null when all are in range. */
function outOfRange(policy: KnowledgePolicy): string | null {
  if (!whole(policy.keepDays, 1, 3650)) return "keepDays";
  if (policy.maxEntries !== undefined && !whole(policy.maxEntries, 1000, 100_000_000)) return "maxEntries";
  return null;
}

/** The first number of the decisions' policy they could not run with, by its name; null when all are in range. */
const decisionsOutOfRange = (policy: DecisionsPolicy): string | null =>
  whole(policy.keepDays, 1, 3650) ? null : "keepDays";

/** Whether the record's policy is given with its numbers in range. */
export const knowledgeInRange = (policy: KnowledgePolicy | undefined): boolean =>
  policy !== undefined && outOfRange(policy) === null;

/** Whether the decisions' policy is given with its numbers in range. */
export const decisionsInRange = (policy: DecisionsPolicy | undefined): boolean =>
  policy !== undefined && decisionsOutOfRange(policy) === null;

/** A whole number a seat gave, held to `most`; `fallback` when it gave none. */
const bounded = (value: unknown, fallback: number, most: number): number => {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? Math.min(n, most) : fallback;
};

/** The seat a word names among the room's, its whole id; or why it names none to take; null where it names no seat the room holds, as the record keeps seats the room let go. */
export type SeatWord = { seat: string } | { refused: string } | null;

/** The seats a search names by `agent`, as a seat of role `reader` reads them: its Owner's word, the roles it shows as `owner`, if any; else the seat `named` reads it as, or the word as given where it names none the room holds. */
function whoseAsked(
  agent: string,
  reader: string,
  named: (word: string) => SeatWord,
): Pick<Filters, "agent" | "roles"> {
  const owners = OWNER_WORDS.has(agent.trim().toLowerCase())
    ? ROLES.filter((role) => shownAs(role, reader) === "owner")
    : [];
  if (owners.length) return { roles: owners };
  const seat = named(agent);
  if (seat && "refused" in seat) throw new KnowledgeRefused(`search: \`agent\`: ${seat.refused}`);
  return { agent: seat?.seat ?? agent.trim() };
}

/** What a seat of role `reader` asked in a search, checked: its phrasings, what narrows them, and how many hits it wants. */
function searchAsked(
  args: Record<string, unknown>,
  seen: readonly string[] | null,
  reader: string,
  named: (word: string) => SeatWord,
): { phrases: string[]; filters: Filters; limit: number } {
  const phrases = [args.q, ...(Array.isArray(args.also) ? args.also.slice(0, SEARCH.phrases) : [])]
    .map((one) =>
      String(one ?? "")
        .slice(0, QUERY_CHARS)
        .normalize("NFC")
        .trim(),
    )
    .filter(Boolean);
  if (phrases.length === 0) throw new KnowledgeRefused("search: give the words to look for in `q`");
  const kinds = (Array.isArray(args.kinds) ? args.kinds : args.kind ? [args.kind] : []).map(String);
  const unknown = kinds.find((kind) => !ENTRY_KINDS.includes(kind as EntryKind));
  if (unknown) throw new KnowledgeRefused(`search: no entry kind ${unknown}; kinds are ${ENTRY_KINDS.join(", ")}`);
  const since = typeof args.since === "string" && args.since ? isoTime(args.since) : undefined;
  if (since === null)
    throw new KnowledgeRefused("search: `since` is an ISO date like 2026-10-01, or a time with its zone");
  const filters: Filters = {
    seen,
    ...(typeof args.task === "string" && args.task ? { task: args.task } : {}),
    ...(typeof args.agent === "string" && args.agent ? whoseAsked(args.agent, reader, named) : {}),
    ...(kinds.length ? { kinds: kinds as EntryKind[] } : {}),
    ...(since ? { since: since.toISOString() } : {}),
  };
  return { phrases, filters, limit: bounded(args.limit, SEARCH.limit, SEARCH.most) };
}

/** What the room does as the decisions change: it hears of each `decide` or `withdraw` that took effect, by the seat that made it, with the decisions whose details that seat's block laid before the call (`before`, undefined where unknown) and the decision the call recorded (null for none), and of each seat's compaction; it says which decisions' details a seat's block lays now (undefined where unknown), and the notes of the block in force a seat is still owed where a turn of it opens (`opening`: the text that opens it; else the turn under way, if it began after the change), with the call that marks the first `count` of them told; null when it is owed none. */
export interface DecisionsFollow {
  decided(agent: string, before?: readonly number[], recorded?: number | null): void;
  compacted(agent: string): void;
  laidOf(agent: string): readonly number[] | undefined;
  owed(agent: string, opening: boolean): { parts: readonly string[]; told(count: number): void } | null;
}

/** A line another district tells a seat where a turn of it opens (`opening`: in the text that opens it; else at a call inside its turn), marked as that district's own, with the call that marks it told. */
export interface Told {
  line: string;
  told(): void;
}

/** The lines other districts tell a seat where a turn of it opens, or at a call inside it, in their order; none for nothing. */
export type OpeningLine = (agent: string, opening: boolean) => Told[];

/** The district: turns and mail kept as a record seats search, decisions kept for the prompts and lists of the seats they bind. */
export class Knowledge {
  private readonly stores = new Map<string, KnowledgeStore>();
  private readonly projectDirs = new Map<string, string>();
  private decisionStore: DecisionStore | null = null;
  private closed = false;
  private readonly started = new Map<string, string>();
  private refused: string | null = null;
  private refusedDecisions: string | null = null;
  private readonly notes = new Map<string, { key: string; line: string }[]>();
  private readonly telling = new Map<string, { at: number; lost: boolean }>();
  private readonly searched = new Map<string, { store: KnowledgeStore; id: number; hits: string[]; left: number }>();
  private readonly decisions: DecisionBook;
  follow: DecisionsFollow = { decided: () => {}, compacted: () => {}, laidOf: () => undefined, owed: () => null };
  alsoTells: OpeningLine = () => [];

  constructor(private readonly deps: KnowledgeDeps) {
    this.decisions = new DecisionBook({
      book: () => this.decisionStoreOf(),
      existing: () => this.existingDecisions(),
      isRoomSeat: deps.isRoomSeat,
      told: (agent) => toldOf(deps.roleOf(agent)),
      decides: deps.decides,
      projectOf: deps.projectOf,
      projects: deps.projects,
      projectsNamed: deps.projectsNamed,
      rootOf: deps.rootOf,
      decided: deps.decided,
      recorderOf: (decision) => this.recorderOf(decision),
      messagesOf: (decision, reader) => this.messagesOf(decision, reader),
      messageAt: (agent, address, scopeKey) => this.messageAt(agent, address, scopeKey),
      open: (root) => this.refuseOff(root, true),
      isOn: (root) => this.decisionsOnAt(root),
      now: () => this.now(),
    });
  }

  /** Runs `work`; a failure is logged under `what` and gives undefined. */
  private attempt<T>(what: string, work: () => T): T | undefined {
    try {
      return work();
    } catch (error) {
      this.deps.log(`knowledge: ${what}: ${(error as Error).message}`);
      return undefined;
    }
  }

  /** The policy whose numbers are in range, which any store's work needs; undefined where there is none or a number is out of range. */
  private get kept(): KnowledgePolicy | undefined {
    const policy = this.deps.policy();
    if (!policy) return undefined;
    const bad = outOfRange(policy);
    if (bad && bad !== this.refused) this.deps.log(`knowledge: off, the policy's knowledge.${bad} is out of range`);
    this.refused = bad;
    return bad === null ? policy : undefined;
  }

  /** The decisions' policy whose numbers are in range; undefined where there is none or a number is out of range. */
  private get keptDecisions(): DecisionsPolicy | undefined {
    const policy = this.deps.decisions();
    if (!policy) return undefined;
    const bad = decisionsOutOfRange(policy);
    if (bad && bad !== this.refusedDecisions)
      this.deps.log(`knowledge: decisions off, the policy's decisions.${bad} is out of range`);
    this.refusedDecisions = bad;
    return bad === null ? policy : undefined;
  }

  /** The project's own mode of the record or of its decisions at `root`, undefined where it gives none or for the room's own seats. */
  private ownAt(root: string | null, switched: "knowledge" | "decisions"): "on" | "off" | undefined {
    return root ? this.deps.own(root)[switched]?.mode : undefined;
  }

  /** Whether the record runs for the store at `root` (the room's for null): its numbers in range and the mode in force there on, the project's own where it gives one. */
  onAt(root: string | null): boolean {
    const policy = this.kept;
    return policy !== undefined && (this.ownAt(root, "knowledge") ?? policy.mode) === "on";
  }

  /** Whether decisions are on at `root` (the room's for null): their numbers in range and the mode in force there on, the project's own where it gives one, whatever the record's. */
  decisionsOnAt(root: string | null): boolean {
    const policy = this.keptDecisions;
    return policy !== undefined && (this.ownAt(root, "decisions") ?? policy.mode) === "on";
  }

  /** Whether the district runs for a seat: at its project's store, the room's for a seat in none. */
  private onFor(agent: string): boolean {
    return this.onAt(this.deps.projectOf(agent));
  }

  /** The home of the project at `root` whose own settings turn `switched` off; null where they do not. */
  private offBy(root: string | null, switched: "knowledge" | "decisions"): string | null {
    return root && this.ownAt(root, switched) === "off" ? this.deps.homeOf(root) : null;
  }

  /** The settings file of the project at `root` whose own value turns its decisions off; null where they are on or the room's policy turns them off. */
  decisionsOffBy(root: string | null): string | null {
    if (this.decisionsOnAt(root)) return null;
    const home = this.offBy(root, "decisions");
    return home && join(home, PROJECT_FILES.settings);
  }

  /** Refuses a call at `root` while the record, or with `decisions` the decisions, is off there, saying where it is off: the project's own settings, or the room's policy. */
  private refuseOff(root: string | null, decisions: boolean): void {
    const switched = decisions ? "decisions" : "knowledge";
    if (decisions ? this.decisionsOnAt(root) : this.onAt(root)) return;
    const home = this.offBy(root, switched);
    const own = home && `${basename(home)}'s own settings (\`${switched}\` in ${join(home, PROJECT_FILES.settings)})`;
    if (decisions) throw new KnowledgeRefused(own ? `decisions are off in ${own}` : DECISIONS_OFF);
    throw new KnowledgeRefused(`the knowledge district is off in ${own || "this room's policy"}`);
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** The folder of a project's store, in its home; the room's for `null`; null for a registered project with no home. */
  private dirOf(root: string | null): string | null {
    if (root === null) return this.deps.roomDir;
    const home = this.deps.homeOf(root);
    return home ? join(home, PROJECT_FILES.knowledge) : null;
  }

  /** The store of a project, or of the room's own seats for `null`, made on first use; refused once the district is closed, so work still under way at a stop holds no file open, and for a registered project with no home. */
  private storeOf(root: string | null): KnowledgeStore {
    if (this.closed) throw new Error("knowledge: the district is closed: the room stopped");
    const dir = this.dirOf(root);
    if (!dir)
      throw new KnowledgeRefused(`the knowledge store for ${root} is unavailable: its project home cannot be resolved`);
    let store = this.stores.get(dir);
    if (!store) this.stores.set(dir, (store = new KnowledgeStore(dir, this.deps.busyTimeoutMs, () => this.now())));
    if (root && dir !== this.deps.roomDir) this.projectDirs.set(root, dir);
    return store;
  }

  /** The store of a project or of the room when it exists: reading never makes one, nor reopens one once closed. */
  private existing(root: string | null): KnowledgeStore | null {
    if (this.closed) return null;
    const dir = this.dirOf(root);
    if (!dir) return null;
    return this.stores.has(dir) || existsSync(join(dir, "knowledge.db")) ? this.storeOf(root) : null;
  }

  /** The decisions store, made on first use; refused once the district is closed. */
  private decisionStoreOf(): DecisionStore {
    if (this.closed) throw new Error("knowledge: the district is closed: the room stopped");
    this.decisionStore ??= new DecisionStore(this.deps.decisionsDir, this.deps.busyTimeoutMs, () => this.now());
    return this.decisionStore;
  }

  /** The decisions store when it exists: reading never makes one, nor reopens one once closed. */
  private existingDecisions(): DecisionStore | null {
    if (this.closed) return null;
    return this.decisionStore || existsSync(join(this.deps.decisionsDir, "decisions.db"))
      ? this.decisionStoreOf()
      : null;
  }

  /** The entries of a turn the record of `root` keeps (the room's for null), up to `limit`, in their order; none where it keeps no store. */
  entriesOfTurn(root: string | null, ref: string, limit: number): { ordinal: number; kind: EntryKind; text: string }[] {
    return (this.existing(root)?.slice("turn", ref, 0, limit) ?? []).map((entry) => ({
      ordinal: entry.ordinal,
      kind: entry.kind,
      text: entry.text,
    }));
  }

  /** The person's messages a decision names, or, of one that names none, those in the turn that recorded it, for the seat `reader` (null: the person, who reads every seat's turns), or why there are none: found in the record of the seat that recorded it by that seat and the decision's time, as the record keeps a person's words, whole within the bound of `read`; a record that cannot be read is logged, and said. */
  messagesOf(decision: Decision, reader: string | null): TurnMessages {
    return (
      this.attempt(`the messages of decision ${decision.id} were not read`, () =>
        decision.said.length > 0 ? { named: this.namedSaid(decision, reader) } : this.turnSaid(decision, reader),
      ) ?? {
        none: "unread",
      }
    );
  }

  /** The messages a decision names, in the order given, each from the record that holds it. */
  private namedSaid(decision: Decision, reader: string | null): Extract<TurnMessages, { named: unknown }>["named"] {
    const fit = fitter();
    return decision.said.map((address) => {
      const held = this.entryAt(address, reader, decision.scopeKey);
      if ("none" in held) return { address, none: held.none };
      if (!held.readable) return { address, none: "closed" };
      return { address, root: held.root, at: held.found.source.startedAt, ...fit(held.found.text) };
    });
  }

  /** An address a seat gives of a person's message for a decision of a scope, as the record writes it; refused where no record the seat may read holds it, or it is not the seat's to read, or not a person's words. */
  private messageAt(agent: string, given: string, scopeKey: string): string {
    const held = this.entryAt(given, agent, scopeKey);
    const address = given.slice(0, ADDRESS_CHARS);
    if ("none" in held)
      throw new KnowledgeRefused(
        `said: ${address} is no entry of a record you may read: give an address as seatwork_knowledge gives it`,
      );
    if (!held.readable) throw new KnowledgeRefused(`said: ${address} is not yours to read`);
    const { kind, ordinal, source } = held.found;
    if (kind !== "owner")
      throw new KnowledgeRefused(`said: ${address} is not a person's message: its kind is ${kind}, not owner`);
    return addressOf(source.kind, source.ref, ordinal);
  }

  /** The entry at an address, and whether it is `reader`'s to read (null: the person's, who reads all), in the first record that is on, that `view` would open to the reader and that holds it: its seat's, then the room's and each project's; or why none does, one the reader may not open said as one that holds nothing. */
  private entryAt(
    address: string,
    reader: string | null,
    scopeKey: string,
  ): { root: string | null; found: Found; readable: boolean } | { none: "gone" | "off" } {
    const at = parseAddress(address);
    if (!at) return { none: "gone" };
    const homes = this.homesOf(at.ref.split(":")[0], scopeKey);
    for (const root of new Set([...homes, null, ...this.deps.projects()])) {
      if (!this.onAt(root) || !this.opensTo(reader, root)) continue;
      const [found] = this.existing(root)?.slice(at.kind, at.ref, at.ordinal, at.ordinal) ?? [];
      if (!found) continue;
      const seen = reader === null ? null : this.deps.seen(reader);
      return { root, found, readable: !seen || found.source.audience.some((one) => seen.includes(one)) };
    }
    return { none: !this.onAt(homes[0]) && this.opensTo(reader, homes[0]) ? "off" : "gone" };
  }

  /** Whether `view` opens the record of `root` (the room's for null) to a seat that names it, or to the person (null). */
  private opensTo(reader: string | null, root: string | null): boolean {
    if (reader === null || root === null || root === this.deps.projectOf(reader)) return true;
    return this.deps.projectsNamed(root).length > 0;
  }

  /** The records a seat's turns may be in, for a decision of a scope: its project's, or the room's (null); a seat the room let go names no home: its turns are in its project's, that of the scope, or, a room seat's, in the room's. */
  private homesOf(agent: string, scopeKey: string): (string | null)[] {
    return this.deps.roleOf(agent) === undefined ? [projectOfScope(scopeKey), null] : [this.deps.projectOf(agent)];
  }

  /** The person's messages in the turn that recorded a decision, of a record that can be read. */
  private turnSaid(decision: Decision, reader: string | null): TurnMessages {
    const { recordedBy, createdAt, scopeKey } = decision;
    const began = this.started.get(recordedBy);
    if (began !== undefined && began <= createdAt) return { none: "open" };
    const homes = this.homesOf(recordedBy, scopeKey);
    const kept = this.keptTurn(homes, recordedBy, createdAt, reader === null ? null : this.deps.seen(reader));
    if (!kept) return { none: this.onAt(homes[0]) ? "gone" : "off" };
    const { root, store, turn } = kept;
    if (!turn.readable) return { none: "closed" };
    const { found, all } = store.ofKind(turn.ref, "owner", bounds.read.messages);
    if (found.length === 0) return { none: "silent" };
    const fit = fitter();
    const messages = found.map(({ ordinal, text }) => ({
      address: addressOf("turn", turn.ref, ordinal),
      ...fit(text),
    }));
    return { root, began: turn.start, messages, more: all - found.length };
  }

  /** The kept turn of a seat that holds `at`, with the record it is in: the first of `homes` that is on and holds it; null where none does. */
  private keptTurn(homes: readonly (string | null)[], agent: string, at: string, seen: readonly string[] | null) {
    for (const root of homes) {
      const store = this.onAt(root) ? this.existing(root) : null;
      const turn = store?.turnHolding(agent, at, seen);
      if (store && turn) return { root, store, turn };
    }
    return null;
  }

  /** The role of the seat that recorded a decision, by its label; null where the room no longer holds the seat. */
  private recorderOf(decision: Decision): string | null {
    const role = this.deps.roleOf(decision.recordedBy);
    return role === undefined ? null : traits(role).label || role;
  }

  /** A project left the registry: its record's store, found where it was opened, as its home is no longer read from the registry, is closed, so no file of its home stays open. */
  retire(root: string): void {
    const dir = this.projectDirs.get(root);
    this.projectDirs.delete(root);
    const store = dir && this.stores.get(dir);
    if (!dir || !store) return;
    store.close();
    this.stores.delete(dir);
  }

  /** The decisions the app shows for a folder: its project's and the room's in force, how many ended, and those too when asked. */
  decisionsAt(
    folder: string,
    ended: boolean,
  ): { project: string | null; inForce: Decision[]; ended: number; endedList: EndedDecision[] } {
    const project = this.deps.rootOf(folder);
    const scopes = (project ? [`project:${project}`, "room"] : ["room"]).filter((scope) =>
      this.decisionsOnAt(scope === "room" ? null : project),
    );
    const book = this.decisionsOnAt(project) ? this.existingDecisions() : null;
    if (!book) return { project, inForce: [], ended: 0, endedList: [] };
    return {
      project,
      inForce: book.activeIn(scopes, DECISIONS_SHOWN, true),
      ended: book.countEnded(scopes),
      endedList: ended ? book.endedIn(scopes, DECISIONS_SHOWN) : [],
    };
  }

  /** A turn of a seat that knows the room began: its start time is the time of the words that opened it, whether the record keeps the turn or the timeline reads it unkept. */
  turnStarted(agent: string): void {
    if (!unaware(this.deps.roleOf(agent))) this.started.set(agent, this.now().toISOString());
  }

  /** Keeps an ended turn once, its opening prompt a brief where another wrote it; a turn that cannot be kept is logged and passed over; `kept` is told where a kept turn is and when it began and ended, and where the record is off, `unkept` is told the same of the turn; a compaction in it is followed either way. */
  turnEnded(
    turn: EndedTurn,
    kept?: (ref: string, startedAt: string, endedAt: string) => void,
    unkept?: (ref: string, startedAt: string, endedAt: string) => void,
  ): boolean {
    const startedAt = this.started.get(turn.agent) ?? turn.startedAt;
    this.started.delete(turn.agent);
    const endedAt = turn.endedAt ?? this.now().toISOString();
    const ref = turnRef(turn.agent, turn.turnId, turn.events, startedAt);
    const compacted = turn.events.some((event) => event.kind === "compaction");
    if (!this.onFor(turn.agent)) {
      try {
        unkept?.(ref, startedAt, endedAt);
      } finally {
        if (compacted) this.compacted(turn.agent);
      }
      return false;
    }
    try {
      const store = this.storeOf(this.deps.projectOf(turn.agent));
      const entries = entriesOf(turn.events, turn.opener !== null, unaware(turn.role));
      const source: Source = {
        kind: "turn",
        ref,
        agent: turn.agent,
        role: turn.role,
        task: turn.task,
        startedAt,
        endedAt,
        outcome: turn.outcome,
        audience: [turn.agent],
      };
      const added = store.add(source, entries);
      if (added) kept?.(ref, startedAt, endedAt);
      else this.deps.log(`knowledge: the turn ${ref} was kept before; this end of it is not kept again`);
      return added;
    } catch (error) {
      this.deps.log(`knowledge: the turn ${ref} was not kept: ${(error as Error).message}`);
      return false;
    } finally {
      if (compacted) this.compacted(turn.agent);
    }
  }

  /** A seat's context was compacted, as its timeline or its reported context size shows: a notice on its way is held lost, the room hears of it, as what a note of the decisions gave it may be gone and a seat whose prompt holds other decisions than those in force is laid the one in force while its context is small, and where the record runs for it, where its brief is kept, the mail threads it is in and its project's open follow-ups are told it again. */
  compacted(agent: string): void {
    if (unaware(this.deps.roleOf(agent))) return;
    // a notice on its way may have reached the seat before the compaction, so it says nothing of the new context
    const flight = this.telling.get(agent);
    if (flight) flight.lost = true;
    this.attempt(`the compaction of ${agent} was not followed`, () => this.follow.compacted(agent));
    if (!this.onFor(agent)) return;
    this.attempt(`${agent} is not told again after its compaction`, () => {
      const store = this.existing(this.deps.projectOf(agent));
      // counted in the room's record where it runs, else in the seat's project's, which the room's reading sums
      (this.onAt(null) ? this.storeOf(null) : store)?.tally("seat-compacted");
      this.retell(agent, store);
    });
  }

  /** What the seat that takes `agent`'s place is told of the old seat's record, none for `plain` one that has no tool to read it; null when there is none. */
  forSuccessor(agent: string, plain = false): string[] | null {
    if (!this.onFor(agent) || plain) return null;
    const lines = this.attempt(`nothing could be kept for the successor of ${agent}`, () => this.recordPointer(agent));
    return lines?.length ? lines : null;
  }

  /** Where the turns of a seat and the evidence of its task are read; none when the record holds no turn of it. */
  private recordPointer(agent: string): string[] {
    const store = this.existing(this.deps.projectOf(agent));
    if (!store?.hasTurnOf(agent)) return [];
    const brief = store.briefOf(agent);
    return [
      "## The old seat's record",
      `Its turns and the mail it was in are kept in the room's record: seatwork_knowledge do=pack task=${this.deps.taskOf(agent)} packs the evidence of the task, and do=search agent=${agent} q=<words> searches the old seat's own turns${brief ? `; its brief is at ${brief}, read with do=view` : ""}.`,
    ];
  }

  /** The block of decisions a seat of `role` starting in `cwd` is given in its system prompt: those of the scopes its role is told; null when there is none. */
  promptFor(cwd: string, role: string | undefined): string | null {
    return this.inForceFor(cwd, role) ?? null;
  }

  /** The block of decisions in force for a seat of `role` in `cwd`, null for none or while decisions are off; undefined where the store cannot be read now. */
  inForceFor(cwd: string, role: string | undefined): string | null | undefined {
    const block = this.blockFor(cwd, role);
    return block === undefined ? undefined : (block?.text ?? null);
  }

  /** The block of decisions in force for a seat of `role` in `cwd` with its parts, null for none or while decisions are off; undefined where the store cannot be read now. */
  blockFor(cwd: string, role: string | undefined): DecisionsBlock | null | undefined {
    if (!this.decisionsOnAt(this.deps.rootOf(cwd))) return null;
    return this.attempt("the decisions in force were not read", () =>
      this.decisions.promptFor(cwd, toldOf(role), traits(role).decides ?? []),
    );
  }

  /** What a seat should be told now that `fits` its carrier, the call that marks it told, and the one that says it did not go, so it waits for the next; the knowledge notes, the notes of the decisions in force and what other districts tell, in that order, each whole while the text fits, the first that does not fit and all after it waiting for the next carrier, each marked told alone; one notice at a time, never in the way of the mail; nothing for a seat told nothing of the room; `opening`: it goes in the text that opens the seat's next turn. */
  noticesFor(
    agent: string,
    opening: boolean,
    fits: (text: string) => boolean,
  ): { text: string; told(): void; unsent(): void } | null {
    if (unaware(this.deps.roleOf(agent))) return null;
    const now = this.now().getTime();
    const flight = this.telling.get(agent);
    if (flight && !flight.lost && now - flight.at < TELLING_MS) return null;
    try {
      const root = this.deps.projectOf(agent);
      // the district's own lines while it runs for the seat; what another district tells rides whatever its mode
      const notes = this.onAt(root) ? [...(this.notes.get(agent) ?? [])] : [];
      const owed = this.follow.owed(agent, opening);
      const also = this.alsoTells(agent, opening);
      const items = [
        ...notes.map((note) => ({ line: `[knowledge] ${note.line}`, note, part: false, also: null })),
        ...(owed?.parts ?? []).map((part) => ({ line: `[knowledge] ${part}`, note: null, part: true, also: null })),
        ...also.map((one) => ({ line: one.line, note: null, part: false, also: one })),
      ];
      let count = 0;
      while (
        count < items.length &&
        fits(
          items
            .slice(0, count + 1)
            .map((item) => item.line)
            .join("\n"),
        )
      )
        count += 1;
      if (count === 0) return null;
      const taken = items.slice(0, count);
      const sent = { at: now, lost: false };
      this.telling.set(agent, sent);
      return {
        text: taken.map((item) => item.line).join("\n"),
        told: () => {
          if (this.telling.get(agent) === sent) this.telling.delete(agent);
          // a compaction came while it was on its way: what it held may be gone, so nothing is marked told
          if (sent.lost) return;
          const parts = taken.filter((item) => item.part).length;
          if (owed && parts > 0) this.attempt(`the decisions told to ${agent} were not marked`, () => owed.told(parts));
          for (const item of taken) item.also?.told();
          this.attempt(`what ${agent} was told was not marked`, () => {
            // only what this notice held is told: a note made while it was on its way waits for the next
            const held = taken.flatMap((item) => (item.note ? [item.note] : []));
            const left = (this.notes.get(agent) ?? []).filter((note) => !held.includes(note));
            if (left.length) this.notes.set(agent, left);
            else this.notes.delete(agent);
          });
        },
        unsent: () => {
          if (this.telling.get(agent) === sent) this.telling.delete(agent);
        },
      };
    } catch (error) {
      this.telling.delete(agent);
      this.deps.log(`knowledge: nothing could be told to ${agent}: ${(error as Error).message}`);
      return null;
    }
  }

  /** After a compaction, where the seat's brief is kept, the mail threads it is in and how many follow-ups its project holds open wait to be told, once. */
  private retell(agent: string, store: KnowledgeStore | null): void {
    const brief = store?.briefOf(agent);
    if (brief)
      this.tell(agent, "compacted:brief", `Your brief stands, kept at ${brief}: seatwork_knowledge do=view reads it.`);
    const threads = this.deps.threadsOf(agent);
    if (threads.length)
      this.tell(agent, "compacted:threads", ["The mail threads you are in, newest first:", ...threads].join("\n"));
    const open = this.deps.followupsOpen(agent);
    if (open > 0)
      this.tell(
        agent,
        "compacted:followups",
        `Your project holds ${open} open follow-up${open === 1 ? "" : "s"}: seatwork_followups do=list lists them.`,
      );
  }

  /** A line that waits for a seat's next notice; one with the same key is waiting already, so it waits once. */
  private tell(agent: string, key: string, line: string): void {
    const notes = this.notes.get(agent) ?? [];
    if (notes.some((note) => note.key === key)) return;
    notes.push({ key, line });
    // a seat that is never told keeps its newest notes, not every one
    this.notes.set(agent, notes.slice(-NOTES_HELD));
  }

  /** What goes out with a seat's mail within `most` characters: what it should be told, marked as the room's own words. */
  appendix(agent: string, most: number): { text: string; told(): void; unsent(): void } | null {
    // the room's own words are marked, so the record never reads them as a person's
    const wrapped = (text: string) => `<knowledge>\n${text}\n</knowledge>`;
    const notices = this.noticesFor(agent, true, (text) => wrapped(text).length <= most);
    if (!notices) return null;
    return { text: wrapped(notices.text), told: notices.told, unsent: notices.unsent };
  }

  /** The minute's pass: mail read into the record. */
  tick(): void {
    this.readMail();
  }

  /** One call of the knowledge tool, answered with what the seat should be told added: refused while the record is off where it reads. */
  actKnowledge(agent: string, args: Record<string, unknown>): unknown {
    if (!RECORD_ACTIONS.includes(String(args.do ?? "")))
      throw new KnowledgeRefused(`\`do\` is ${RECORD_ACTIONS.join(", ")}`);
    this.refuseOff(this.rootFor(agent, args.project), false);
    this.followed(agent, args);
    return this.withNotices(agent, this.answer(agent, args) as Record<string, unknown>);
  }

  /** One call of the decisions tool: `decide` and `withdraw` checked and kept, `list` and `read` answered, each with what the seat should be told added; a room seat lists or reads one project's (`project`) or lists every scope's in force (`all`). */
  actDecisions(agent: string, args: Record<string, unknown>): unknown {
    const action = String(args.do ?? "");
    if (action === "decide" || action === "withdraw")
      return this.withNotices(agent, this.record(agent, args, action).receipt);
    if (action !== "list" && action !== "read") throw new KnowledgeRefused("`do` is list, read, decide or withdraw");
    const named = typeof args.project === "string" && args.project.trim() !== "";
    if (action === "read")
      return this.withNotices(
        agent,
        this.decisions.read(agent, args, named ? this.rootFor(agent, args.project) : undefined),
      );
    return this.withNotices(
      agent,
      this.decisions.list(agent, {
        ...(named ? { project: this.rootFor(agent, args.project) } : {}),
        all: args.all === true,
      }),
    );
  }

  /** One `decide` or `withdraw` of a seat, checked, kept and, where it changed anything, followed by the open seats it binds: its receipt, and whether it did. */
  record(
    agent: string,
    args: Record<string, unknown>,
    action: "decide" | "withdraw",
  ): { receipt: Record<string, unknown>; changed: boolean } {
    const before = this.attempt(`the decisions ${agent} reads were not read`, () => this.follow.laidOf(agent));
    const { receipt, id, changed } = this.decisions.record(agent, args, action);
    if (changed)
      this.attempt(`the decision of ${agent} was not followed`, () => this.follow.decided(agent, before, id));
    return { receipt, changed };
  }

  /** Why the words given for a project's decisions, by kind, would be refused by `decide`, or null; whether its scope has a place for them asked only of a `root`. */
  unfit(root: string | null, given: readonly (readonly [kind: string, words: unknown])[]): string | null {
    return this.decisions.unfit(root, given);
  }

  /** Ends a decision in force by another hand than a seat's call (`by`): every open seat that reads it is told as at a seat's `withdraw`, the one that recorded it too. */
  strike(decision: Decision, by: string, reason: string): void {
    this.decisions.withdraw(decision.scopeKey, decision.topic, by, reason);
    this.attempt(`the end of decision ${decision.id} was not followed`, () => this.follow.decided(by));
  }

  /** What a seat reads in its next few calls after a search is kept beside that search: the hits that served it. */
  private followed(agent: string, args: Record<string, unknown>): void {
    const last = this.searched.get(agent);
    if (!last) return;
    if ((last.left -= 1) <= 0) this.searched.delete(agent);
    const how = args.do;
    if (how !== "view" && how !== "expand") return;
    const address = String(args.address ?? "");
    if (!address || address.length > ADDRESS_CHARS) return;
    const rank = last.hits.indexOf(address);
    this.attempt(`what ${agent} opened after a search was not kept`, () =>
      last.store.opened(last.id, address, rank < 0 ? null : rank, how),
    );
  }

  /** Reads the mail posted since the last read into each store, a few batches per store. */
  readMail(): number {
    let added = 0;
    for (const root of [null, ...this.deps.projects()].filter((one) => this.onAt(one)))
      added += this.attempt(`the mail of ${root ?? "the room"} was not read`, () => this.readMailOf(root)) ?? 0;
    return added;
  }

  /** Reads the mail of one store from where its reader stopped, a few batches at most. */
  private readMailOf(root: string | null): number {
    let store = this.existing(root);
    let added = 0;
    for (let batch = 0; batch < MAIL.batches; batch += 1) {
      const last = store?.cursor("mail") ?? 0;
      const mails = this.deps.mailAfter(root, last, MAIL.batch);
      if (mails.length === 0) break;
      store ??= this.storeOf(root);
      added += store.addRead(
        "mail",
        mails[mails.length - 1].id,
        mails.map((mail) => ({
          source: {
            kind: "mail",
            ref: String(mail.id),
            agent: mail.sender,
            role: mail.senderRole,
            task: mail.thread,
            startedAt: mail.at,
            endedAt: null,
            outcome: mail.signal,
            audience: [mail.sender, ...mail.to],
          },
          entries: [
            {
              ordinal: 0,
              kind: "mail",
              text: redact(keptOf(`${mail.subject}\n\n${mail.body}`).normalize("NFC")),
              exitCode: null,
            },
          ],
        })),
      );
      if (mails.length < MAIL.batch) break;
    }
    return added;
  }

  /** The project whose store a seat reads: its own, the room's (null) for `room`, or another project named by folder or name. */
  private rootFor(agent: string, project: unknown): string | null {
    const named = typeof project === "string" ? project.trim() : "";
    if (!named) return this.deps.projectOf(agent);
    if (named === "room") return null;
    const roots = this.deps.projectsNamed(named);
    if (roots.length > 1) throw new KnowledgeRefused(`more than one project is named ${named}: give its full path`);
    if (roots.length === 0) throw new KnowledgeRefused(`no project of the room is named ${named}`);
    return roots[0];
  }

  /** The store a seat reads, where it exists. */
  private storeFor(agent: string, project: unknown): KnowledgeStore | null {
    return this.existing(this.rootFor(agent, project));
  }

  /** An answer with what the seat should be told added, as far as one delivery holds it beside the answer, marked told. */
  private withNotices(agent: string, answer: Record<string, unknown>): Record<string, unknown> {
    const notices = this.noticesFor(
      agent,
      false,
      (text) => JSON.stringify({ ...answer, notices: text.split("\n") }).length <= mailConfig.deliveryChars,
    );
    if (!notices) return answer;
    notices.told();
    return { ...answer, notices: notices.text.split("\n") };
  }

  /** The answer to one read call: `search`, `view`, `expand` or `pack`. */
  private answer(agent: string, args: Record<string, unknown>): unknown {
    const action = String(args.do ?? "");
    const store = this.storeFor(agent, args.project);
    // a seat reads what it and the seats under it saw, as it reads mail; the store filters before any limit
    const seen = this.deps.seen(agent);
    switch (action) {
      case "search":
        return this.search(agent, store, args, seen);
      case "view":
      case "expand":
        return this.read(store, action, args, seen, this.deps.roleOf(agent) ?? "");
      case "pack": {
        const task = String(args.task ?? "").trim();
        if (!task) throw new KnowledgeRefused("pack: give the `task` whose evidence to pack");
        const budget = bounded(args.budget, PACK.default, PACK.most);
        const reader = this.deps.roleOf(agent) ?? "";
        const found = (store?.ofTask(task, PACK.pool, seen) ?? []).map((one) => ({
          ...one,
          source: { ...one.source, agent: whose(one, reader).agent },
        }));
        return pack(task, found, budget);
      }
      default:
        throw new KnowledgeRefused(`\`do\` is ${RECORD_ACTIONS.join(", ")}`);
    }
  }

  /** A search by one or more phrasings, each tried for all its words and then for any, fused into one ranking. */
  private search(
    agent: string,
    store: KnowledgeStore | null,
    args: Record<string, unknown>,
    seen: readonly string[] | null,
  ) {
    const reader = this.deps.roleOf(agent) ?? "";
    const { phrases, filters, limit } = searchAsked(args, seen, reader, (word) => this.deps.seatNamed(word, agent));
    const understood: { phrase: string; query: string | null; matched: "all" | "any" | "none"; newest?: true }[] = [];
    const lists: Found[][] = [];
    const words: string[] = [];
    for (const phrase of phrases) {
      const queries = ftsQueries(phrase);
      if (!queries || !store) {
        understood.push({ phrase, query: queries?.all ?? null, matched: "none" });
        continue;
      }
      let found = store.search(queries.all, filters, SEARCH.pool);
      let matched: "all" | "any" | "none" = "all";
      if (found.hits.length === 0 && queries.any !== queries.all) {
        found = store.search(queries.any, filters, SEARCH.pool);
        matched = "any";
      }
      if (found.hits.length === 0) matched = "none";
      const query = matched === "any" ? queries.any : queries.all;
      understood.push({ phrase, query, matched, ...(found.capped ? { newest: true as const } : {}) });
      lists.push(found.hits);
      words.push(queries.any);
    }
    const found = fuse(lists, SEARCH.most);
    if (store) this.logSearch(agent, store, understood, found, limit);
    const hits = found.slice(0, limit);
    // read for the hits shown alone, by every wording's words
    const texts =
      store && hits.length
        ? store.marked(
            words.join(" OR "),
            hits.map((hit) => hit.id),
          )
        : new Map<number, string>();
    const capped = understood.some((one) => one.newest);
    return {
      store: store ? "kept" : "none yet",
      understood,
      hits: hits.map((hit) => {
        const { text, more } = paragraphsOf(texts.get(hit.id) ?? "");
        return { ...shown(hit, text, reader), ...(more ? { more: moreNote(more) } : {}) };
      }),
      ...(capped
        ? {
            note: "Some wordings match more entries than one search ranks: only the newest were read. Add a telling word.",
          }
        : {}),
    };
  }

  /** Keeps a search with every hit it ranked, so what the seat opens next tells which served it. */
  private logSearch(
    agent: string,
    store: KnowledgeStore,
    understood: readonly { phrase: string; matched: string }[],
    found: readonly Found[],
    shown: number,
  ): void {
    this.attempt(`a search of ${agent} was not kept`, () => {
      const hits = found.map((hit) => addressOf(hit.source.kind, hit.source.ref, hit.ordinal));
      const id = store.logSearch({
        seat: agent,
        task: this.deps.taskOf(agent),
        phrases: understood.map((one) => redact(one.phrase)),
        matched: understood.map((one) => one.matched),
        hits,
        shown: Math.min(shown, hits.length),
      });
      this.searched.set(agent, { store, id, hits, left: FOLLOWED_CALLS });
    });
  }

  /** The entries at an address and around it, held to ANSWER_CHARS, or why there are none. */
  private read(
    store: KnowledgeStore | null,
    action: "view" | "expand",
    args: Record<string, unknown>,
    seen: readonly string[] | null,
    reader: string,
  ) {
    const address = String(args.address ?? "");
    const at = parseAddress(address);
    if (!at)
      throw new KnowledgeRefused(`${action}: give an \`address\` as a search returned it, like turn:<seat>:<turn>#3`);
    const around = action === "expand" ? bounded(args.around, AROUND.default, AROUND.most) : 0;
    const [from, to] = [at.ordinal - around, at.ordinal + around];
    const entries = store?.slice(at.kind, at.ref, from, to, seen) ?? [];
    if (entries.length === 0) {
      // entries cut from a long turn or past the store's size are gone for every reader, not hidden from this one
      if (seen && store?.slice(at.kind, at.ref, from, to).length)
        throw new KnowledgeRefused(`${action}: ${address} is not yours to read`);
      return { address, ...absence(store, at), entries: [] };
    }
    const { kept, left } = nearest(entries, at.ordinal, ANSWER_CHARS);
    return {
      address,
      entries: kept.map((found) => shown(found, found.text, reader)),
      ...(left.length ? { cut: { entries: left.length, note: cutNote(left, at.ordinal, address) } } : {}),
    };
  }

  /** Drops what is past the record's days or size from every store of the room, a bounded part a pass, but what an open seat of `openSeats` still reads and a person's words a decision in force rests on; the GC calls it. */
  expire(openSeats: readonly string[]): number {
    const policy = this.kept;
    if (!policy) return 0;
    // what cannot be told unneeded is not dropped: with the decisions unread, the pass waits
    const restsOn = this.attempt("the record was not swept, the decisions in force not read", () => this.recorded());
    return restsOn ? this.expireRecord(policy, this.now().getTime(), openSeats, restsOn) : 0;
  }

  /** What each decision in force rests on: who recorded it, and when, and the turns of the messages it names, of the room and each of its projects, whether its decisions are on or off, as those off are kept for when they are on. */
  private recorded(): RestsOn[] {
    const book = this.existingDecisions();
    if (!book) return [];
    return ["room", ...this.deps.projects().map((root) => `project:${root}`)].flatMap((scope) =>
      book
        .activeIn([scope], book.countActive(scope))
        .flatMap(({ recordedBy, createdAt, said }) => [
          { agent: recordedBy, at: createdAt },
          ...said.flatMap((address) => parseAddress(address) ?? []).map(({ ref }) => ({ ref })),
        ]),
    );
  }

  /** Drops the decisions closed past the decisions' days, and their day counts, then gives back a run of freed pages; the GC calls it. */
  expireDecisions(): number {
    const policy = this.keptDecisions;
    if (!policy) return 0;
    try {
      const store = this.existingDecisions();
      if (!store) return 0;
      const before = new Date(this.now().getTime() - policy.keepDays * 86_400_000);
      const ended = store.expire(before);
      if (ended > 0) this.deps.decided(null);
      const gone = ended + store.expireTallies(before);
      store.freePages();
      return gone;
    } catch (error) {
      this.deps.log(`knowledge: the decisions were not expired: ${(error as Error).message}`);
      return 0;
    }
  }

  /** Drops the record's entries past its days or size from every store, but what an open seat still reads and a person's words in a turn of `restsOn`. */
  private expireRecord(
    policy: KnowledgePolicy,
    now: number,
    openSeats: readonly string[],
    restsOn: readonly RestsOn[],
  ): number {
    const before = new Date(now - policy.keepDays * 86_400_000);
    const byRoot = new Map<string | null, string[]>();
    for (const agent of openSeats) {
      const root = this.deps.projectOf(agent);
      byRoot.set(root, [...(byRoot.get(root) ?? []), agent]);
    }
    let gone = 0;
    // one store that fails is said and passed over: the others are still kept small
    for (const root of [null, ...this.deps.projects()]) {
      const dir = this.dirOf(root);
      if (!dir) continue;
      const wasOpen = this.stores.has(dir);
      let store: KnowledgeStore | null = null;
      try {
        store = this.existing(root);
        if (!store) continue;
        gone += store.expire(before, policy.maxEntries ?? MAX_ENTRIES, byRoot.get(root) ?? [], restsOn);
        // a search lives as long as the entries it found
        gone += store.expireMeasures(before);
      } catch (error) {
        this.deps.log(`knowledge: the store of ${root ?? "the room"} was not expired: ${(error as Error).message}`);
      } finally {
        // a store the record no longer runs for is swept, then closed again, so it holds no file open between passes
        if (store && !wasOpen && !this.onAt(root)) {
          store.close();
          this.stores.delete(dir);
          if (root) this.projectDirs.delete(root);
        }
      }
    }
    return gone;
  }

  /** What the room's operator reads of the district: whether the record and the decisions run in the room, and the counts of the last day of each store that runs, the room's and its projects', summed by name; a store that does not run is not opened. */
  reading(): Record<string, unknown> {
    const since = new Date(this.now().getTime() - 86_400_000).toISOString();
    const on = this.onAt(null);
    const decisionsOn = this.decisionsOnAt(null);
    const lastDay: Record<string, number> = {};
    const add = (counts: Record<string, number> | undefined) => {
      for (const [name, n] of Object.entries(counts ?? {})) lastDay[name] = (lastDay[name] ?? 0) + n;
    };
    for (const root of [null, ...this.deps.projects()]) if (this.onAt(root)) add(this.existing(root)?.tallies(since));
    if (decisionsOn || this.deps.projects().some((root) => this.decisionsOnAt(root)))
      add(this.existingDecisions()?.tallies(since));
    return { on, decisionsOn, lastDay };
  }

  /** A runtime closed and took its turn with it: no end comes for the turn that started. */
  turnLost(agent: string): void {
    this.started.delete(agent);
  }

  /** An archived seat leaves nothing in the district's memory. */
  forget(agent: string): void {
    this.started.delete(agent);
    this.notes.delete(agent);
    this.telling.delete(agent);
    this.searched.delete(agent);
  }

  /** Closes every store. */
  close(): void {
    this.closed = true;
    this.searched.clear();
    for (const store of this.stores.values()) store.close();
    this.stores.clear();
    this.projectDirs.clear();
    this.decisionStore?.close();
    this.decisionStore = null;
  }
}
