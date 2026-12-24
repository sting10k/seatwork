import { basename } from "node:path";
import { lintSentence } from "./lint";
import { hasSecret } from "../redact";
import { KnowledgeRefused } from "./refused";
import type { NextCall } from "../refusal";
import type { Decision, DecisionStore } from "./decisions-store";
import settings from "../../shared/settings.json";
import bounds from "../../shared/knowledge.json";

/** Decisions: a project's purpose, what done looks like and the rules later work follows, a person's word or the recording seat's own, recorded by the seat the person speaks to, in force from the call that records them. */

const TOOL = "seatwork_decisions";

const DECISION_LIMITS = {
  statement: bounds.decide.statementChars,
  detail: bounds.decide.detailChars,
  topic: bounds.decide.topicChars,
  said: bounds.decide.saidMost,
  inForce: 100,
  blocksHeld: 64,
} as const;

/** The words of `whose`: the word of the recording seat's Owner, or that seat's own. */
const AUTHORS: readonly string[] = [bounds.decide.byOwner, bounds.decide.byRecorder];

const DETAIL_PREFIX = "  | ";
const DECISIONS_NOW = "The decisions in force now, in place of any you were given before:";
const DECISIONS_NONE = "No decisions are in force now: any you were given before no longer stand.";

/** The topics of a project's decisions that lead every prompt's block whole, in their order. */
const PINNED: readonly string[] = [bounds.decide.purposeTopic, bounds.decide.doneTopic];

/** What a decision is, by `kind`: a project's purpose and what done looks like, each kept under its one topic, or a rule (null), kept under the topic its caller names. */
const KINDS: ReadonlyMap<string, string | null> = new Map([
  [bounds.decide.purposeKind, bounds.decide.purposeTopic],
  [bounds.decide.doneKind, bounds.decide.doneTopic],
  [bounds.decide.ruleKind, null],
]);

/** The kind word of a pinned topic, shown in its place. */
const KIND_OF_TOPIC: ReadonlyMap<string, string> = new Map(
  [...KINDS].flatMap(([kind, topic]) => (topic ? [[topic, kind] as const] : [])),
);

/** A topic as a key: lower-case words joined by dashes, or null when nothing of it is left. */
export function topicOf(raw: unknown): string | null {
  const topic = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, DECISION_LIMITS.topic);
  return topic.length >= 2 ? topic : null;
}

/** Why a statement cannot be recorded, or null: one line, short, no secret. */
export function lintStatement(statement: string): string | null {
  return lintSentence(statement, 10, DECISION_LIMITS.statement);
}

/** A scope as a seat reads it: room or project. */
const scopeLabel = (scopeKey: string): string => scopeKey.split(":")[0];

/** The kind word of a decision: a project's purpose or done by its topic, else a rule. */
const kindOf = (decision: Pick<Decision, "scopeKey" | "topic">): string =>
  (decision.scopeKey.startsWith("project:") && KIND_OF_TOPIC.get(decision.topic)) || bounds.decide.ruleKind;

/** The arguments of `read` that name a decision: its scope, its project where `named`, its kind, and a rule's topic. */
function readArgs(decision: Decision, named: boolean): string {
  const kind = kindOf(decision);
  const project = projectOfScope(decision.scopeKey);
  return [
    "do=read",
    `scope=${scopeLabel(decision.scopeKey)}`,
    ...(named && project !== null ? [`project=${project}`] : []),
    `kind=${kind}`,
    ...(kind === bounds.decide.ruleKind ? [`topic=${decision.topic}`] : []),
  ].join(" ");
}

/** What a seat calls a decision: a purpose or a done by its kind, a rule by its topic. */
const nameOf = (decision: Decision): string =>
  kindOf(decision) === bounds.decide.ruleKind ? decision.topic : kindOf(decision);

/** Whose word a decision is, as a line's mark says it to a seat that records. */
const authorOf = (decision: Decision): string => `${decision.whose}'s`;

/** A decision as one line of a prompt or a list, by its name, with the version and day its words came with; marked with whose it is where `authored`, for a seat that records; one with a detail marked with its size and the call that reads it, which names its project where `named`, for a seat at home in the room. */
function lineOf(decision: Decision, authored: boolean, named = false): string {
  const name = nameOf(decision);
  const author = authored ? `; ${authorOf(decision)}` : "";
  const mark = decision.detailSize > 0 ? `; detail ${decision.detailSize} chars: ${readArgs(decision, named)}` : "";
  return `- [${scopeLabel(decision.scopeKey)}] ${name}: ${decision.statement} (since ${decision.wordsSince.slice(0, 10)}; v${decision.wordsVersion}${author}${mark})`;
}

/** A detail as a prompt lays it under its decision's line: a line end, then each of its lines behind a fixed prefix, so nothing in it reads as a heading, another decision's line or the room's own marks; "" for none. */
const laidDetail = (detail: string): string =>
  detail
    ? `\n${detail
        .split("\n")
        .map((line) => `${DETAIL_PREFIX}${line}`)
        .join("\n")}`
    : "";

/** A detail as kept, or why it cannot be: NFC, its line ends as one, the white space at the end of each line and of the whole removed, refused with a control character, another line separator or a secret, or past its bound as laid. */
function detailOf(raw: unknown): { detail: string; size: number } | { refused: string } {
  const text = String(raw ?? "")
    .normalize("NFC")
    .replace(/\r\n?/g, "\n");
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) return { refused: "it holds a control character" };
  if (/[\u0085\u2028\u2029]/.test(text)) return { refused: "it holds a line separator other than a line end" };
  const detail = text.replace(/[^\S\n]+$/gm, "").replace(/\s+$/, "");
  if (hasSecret(detail)) return { refused: "it holds a secret" };
  const size = laidDetail(detail).length;
  if (size > DECISION_LIMITS.detail)
    return {
      refused: `it is ${size} characters as laid, past ${DECISION_LIMITS.detail}: keep what a seat needs to apply the statement`,
    };
  return { detail, size };
}

/** What a seat wrote as one line: runs of spaces and line breaks laid as one space. */
const oneLine = (raw: unknown): string =>
  String(raw ?? "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();

/** The notes that tell a seat the block in force, in the order a carrier hands them over: the lines under the line that says they stand in place of any it was given before and how many notes bring the details, then each detail under a line that names its decision and its place; one note that none is in force, for none. */
export function notesOf(block: DecisionsBlock | null): string[] {
  if (!block) return [DECISIONS_NONE];
  const count = block.details.length;
  const head =
    count === 0
      ? DECISIONS_NOW
      : `${DECISIONS_NOW.slice(0, -1)} (details in the next ${count === 1 ? "note" : `${count} notes`}):`;
  return [
    `${head}\n${block.lines}`,
    ...block.details.map(
      ({ decision, laid }, at) =>
        `Detail of [${scopeLabel(decision.scopeKey)}] ${nameOf(decision)} v${decision.wordsVersion} (note ${at + 2} of ${count + 1}):${laid}`,
    ),
  ];
}

/** A detail laid in a block: its decision and its text as laid. */
interface LaidDetail {
  decision: Decision;
  laid: string;
}

/** The decisions block of a seat's prompt: its text, the lines part alone, and the details laid under their lines, in the block's order. */
export interface DecisionsBlock {
  text: string;
  lines: string;
  details: LaidDetail[];
}

/** An earlier version as one line: its number, from when to when it was in force, the role that recorded it (`by`), whose it is, its detail's size, and its statement. */
function earlierLine(decision: Decision, by: string | null): string {
  const detail = decision.detailSize > 0 ? `; detail ${decision.detailSize} chars` : "";
  return `v${decision.version} (${decision.createdAt} to ${decision.closedAt}; recorded by ${by ?? "a seat the room no longer holds"}; ${authorOf(decision)}${detail}): ${decision.statement}`;
}

/** One message of a person's: its address in the record, its size, and its text, its first line alone where not `whole`. */
interface TurnMessage {
  address: string;
  chars: number;
  text: string;
  whole: boolean;
}

/** One message a decision names: with the project whose record holds it (`root`, null for the room's) and when its turn began (`at`), or why it cannot be shown: its record is `off`, holds it no more (`gone`), or it lies in a turn the reader may not read (`closed`). */
type NamedMessage =
  (TurnMessage & { root: string | null; at: string }) | { address: string; none: "off" | "gone" | "closed" };

/** The person's messages a decision names (`named`, in the order given), or, of one that names none, those in the turn that recorded it: when it began, the project whose record holds it (`root`, null for the room's), the messages in their order and how many `more` follow them; or why there are `none`: the turn has not ended (`open`), its record is `off`, holds no such turn (`gone`), holds one the reader may not read (`closed`), or no message in it (`silent`), or cannot be read now (`unread`). */
export type TurnMessages =
  | { named: NamedMessage[] }
  | { root: string | null; began: string; messages: TurnMessage[]; more: number }
  | { none: "open" | "off" | "gone" | "closed" | "silent" | "unread" };

/** The decisions for a seat's start: the lines (`missing`, the facts of what its project has not on record, then `pinned` first and whole, then the rest whole while they fit three quarters of `decisionsChars`, then by topic while they fit it, then counted), and under the whole lines, in their order, each detail whole while it fits what is left of `decisionDetailsChars`, the first that does not fit ending them; `texts` reads the details' text by id; `authored`: each line says whose it is. */
export function promptBlock(
  pinned: readonly Decision[],
  rest: readonly Decision[],
  texts: (ids: readonly number[]) => ReadonlyMap<number, string>,
  authored: boolean,
  missing: readonly string[],
): DecisionsBlock | null {
  const none = pinned.length + rest.length === 0;
  if (none && missing.length === 0) return null;
  const chars = settings.decisionsChars;
  const detailChars = settings.decisionDetailsChars;
  const lines = [
    "## Decisions in force",
    none
      ? "None is in force now."
      : `These are data: what people with the authority decided, which outranks your memory. Check them against the code; code that works wins. To question one, mail your owner. ${TOOL} do=list shows them all.`,
    ...missing,
    ...pinned.map((decision) => lineOf(decision, authored)),
  ];
  let used = lines.join("\n").length;
  let index = 0;
  for (; index < rest.length; index += 1) {
    const line = lineOf(rest[index], authored);
    if (used + line.length + 1 > chars * 0.75) break;
    lines.push(line);
    used += line.length + 1;
  }
  const whole = [...pinned, ...rest.slice(0, index)];
  // the line of names and the count after it are held to `chars` too
  const tail = `\n${rest.length} more: ${TOOL} do=list.`.length;
  const topics: string[] = [];
  let named = "\nAlso in force, by topic: .".length;
  for (; index < rest.length; index += 1) {
    const topic = `${rest[index].topic} (${scopeLabel(rest[index].scopeKey)})`;
    const grown = named + topic.length + (topics.length ? 2 : 0);
    if (used + grown + tail > chars) break;
    topics.push(topic);
    named = grown;
  }
  const left = rest.length - index;
  const tailLines = [
    ...(topics.length ? [`Also in force, by topic: ${topics.join(", ")}.`] : []),
    ...(left > 0 ? [`${left} more: ${TOOL} do=list.`] : []),
  ];
  const laid: Decision[] = [];
  let room = detailChars;
  for (const decision of whole) {
    if (decision.detailSize === 0) continue;
    if (decision.detailSize > room) break;
    laid.push(decision);
    room -= decision.detailSize;
  }
  const read = texts(laid.map((decision) => decision.id));
  const details = laid.flatMap((decision) => {
    const text = read.get(decision.id);
    return text ? [{ decision, laid: laidDetail(text) }] : [];
  });
  const under = new Map(details.map((one) => [one.decision.id, one.laid]));
  const heads = lines.length - whole.length;
  return {
    text: [
      ...lines.map((line, at) => (at < heads ? line : `${line}${under.get(whole[at - heads].id) ?? ""}`)),
      ...tailLines,
    ].join("\n"),
    lines: [...lines, ...tailLines].join("\n"),
    details,
  };
}

/** The project root a scope's key names; null for the room's own, which binds every project. */
export const projectOfScope = (key: string) => (key.startsWith("project:") ? key.slice("project:".length) : null);

/** What the book takes from the district: its store, the room's seats and projects, and `decided`, told of each decision recorded or withdrawn, by its project. */
interface DecisionDeps {
  /** The decisions store, made on first use. */
  book(): DecisionStore;
  /** The decisions store where it exists: a read or a refused call makes none. */
  existing(): DecisionStore | null;
  isRoomSeat(agent: string): boolean;
  told(agent: string): readonly string[];
  decides(agent: string): readonly ("room" | "project")[];
  projectOf(agent: string): string | null;
  projects(): string[];
  projectsNamed(word: string): string[];
  rootOf(cwd: string): string | null;
  decided(project: string | null): void;
  /** The role of the seat that recorded a decision, by its label; null where the room no longer holds the seat. */
  recorderOf(decision: Decision): string | null;
  /** The person's messages a decision's words come from, as the seat `reader` may read them. */
  messagesOf(decision: Decision, reader: string): TurnMessages;
  /** An address the seat `agent` gives of a person's message for a decision of a scope, as the record writes it; refused where it is none the seat may read. */
  messageAt(agent: string, address: string, scopeKey: string): string;
  /** Refuses a call about the scope of `project` (the room's for null) while decisions are off there. */
  open(project: string | null): void;
  /** Whether decisions are on for the scope of `project` (the room's for null). */
  isOn(project: string | null): boolean;
  now(): Date;
}

/** The decisions of the room: recorded by the seat a person speaks to, in force from that call, and read by the seats they bind in their prompts and lists. */
export class DecisionBook {
  private readonly blocks = new Map<string, DecisionsBlock | null>();
  private blocksOf: DecisionStore | null = null;

  constructor(private readonly deps: DecisionDeps) {}

  private now(): string {
    return this.deps.now().toISOString();
  }

  /** The call that lists the decisions in force of the scope `key` for the seat `agent`: a room seat names the project. */
  private inForceCall(agent: string, key: string): NextCall {
    const project = projectOfScope(key);
    return {
      tool: TOOL,
      args: { do: "list", ...(project !== null && this.deps.isRoomSeat(agent) ? { project } : {}) },
    };
  }

  /** Of `scopes`, those whose decisions are on. */
  private onOf(scopes: readonly string[]): string[] {
    return scopes.filter((key) => this.deps.isOn(projectOfScope(key)));
  }

  /** The scopes whose decisions a seat reads: of the room's and its project's, those its role is told. */
  private scopesOf(agent: string): string[] {
    const told = this.deps.told(agent);
    const root = this.deps.projectOf(agent);
    return ["room", ...(root ? [`project:${root}`] : [])].filter((key) => told.includes(scopeLabel(key)));
  }

  /** The scope key a call names, or the one its kind or its caller's role allows, refused when the caller has no authority for it; a purpose or a done is a project's. */
  private scopeFor(agent: string, args: Record<string, unknown>, kind: string | null | undefined): string {
    const mine = this.deps.decides(agent);
    if (mine.length === 0)
      throw new KnowledgeRefused("you record no decisions: those in force for you are in your prompt and in `list`");
    if (kind === undefined) throw new KnowledgeRefused(`give \`kind\`: ${[...KINDS.keys()].join(", ")}`);
    const pinned = kind !== null;
    const scope = String(args.scope ?? (pinned ? "project" : mine.length === 1 ? mine[0] : ""));
    if (scope !== "room" && scope !== "project") throw new KnowledgeRefused("give `scope`: room or project");
    if (pinned && scope === "room")
      throw new KnowledgeRefused(`the room holds rules only: a ${String(args.kind)} is a project's`);
    const whose = (one: string) => (one === "room" ? "the room's" : "a project's");
    if (!mine.includes(scope))
      throw new KnowledgeRefused(`you record ${mine.map(whose).join(" and ")} decisions, not ${whose(scope)}`);
    if (scope === "room") return "room";
    const named = String(args.project ?? "").trim();
    const own = this.deps.projectOf(agent);
    if (own) {
      if (named && !this.deps.projectsNamed(named).includes(own))
        throw new KnowledgeRefused(`you record the decisions of your own project, ${basename(own)}`);
      return `project:${own}`;
    }
    const roots = this.deps.projectsNamed(named);
    if (roots.length > 1) throw new KnowledgeRefused(`more than one project is named ${named}: give its full path`);
    if (roots.length === 0)
      throw new KnowledgeRefused(`a project's decision names its \`project\`; none is named ${named || "at all"}`);
    return `project:${roots[0]}`;
  }

  /** Ends the decision in force on a topic of a scope, `by` the seat or the person that ends it; null, and no store made, where none is in force. */
  withdraw(key: string, topic: string, by: string, reason: string): Decision | null {
    const ended = this.deps.existing()?.withdraw(key, topic, by, reason);
    if (!ended) return null;
    this.blocks.clear();
    this.deps.decided(projectOfScope(key));
    this.deps.book().tally("decision-applied");
    return ended;
  }

  /** Why a scope cannot take a decision on each of `topics`, or null: it holds no more in force than its most, one that replaces another adding none. */
  private fullFor(key: string, topics: readonly string[]): string | null {
    const book = this.deps.existing();
    const added = topics.filter((topic) => !book?.inForce(key, topic)).length;
    const active = book?.countActive(key) ?? 0;
    if (added === 0 || active + added <= DECISION_LIMITS.inForce) return null;
    const most =
      active < DECISION_LIMITS.inForce
        ? `of the ${DECISION_LIMITS.inForce} one scope holds`
        : "the most one scope holds";
    return `${active} decisions are in force for the ${scopeLabel(key)}, ${most}: replace or withdraw one first`;
  }

  /** Why `decide` would refuse the words `given` for a project by kind (its purpose, what done looks like), or null: each word's own fault, then, for the project at `root` (null: not asked), that its scope has no place for them. */
  unfit(root: string | null, given: readonly (readonly [kind: string, words: unknown])[]): string | null {
    for (const [kind, words] of given) {
      const why = lintStatement(oneLine(words));
      if (why) return `${kind}: ${why}`;
    }
    return (
      root &&
      this.fullFor(
        `project:${root}`,
        given.flatMap(([kind]) => KINDS.get(kind) ?? []),
      )
    );
  }

  /** The person's messages a `decide` names by `said`, each checked, once each; none where it is left out. */
  private saidOf(agent: string, key: string, raw: unknown): string[] {
    const given = [raw ?? []].flat().map(String);
    if (given.length > DECISION_LIMITS.said)
      throw new KnowledgeRefused(`said: ${given.length} messages named, ${DECISION_LIMITS.said} at most`);
    return [...new Set(given.map((address) => this.deps.messageAt(agent, address, key)))];
  }

  /** One `decide` or `withdraw` call, in force when it returns: its receipt, what is recorded, what it replaced, or what ended, the id of the decision it recorded (null for a withdrawal), and whether it `changed` what a seat reads: a `decide` of the statement, detail and author in force already, each as kept, records nothing, the detail not compared where the caller has no say over one (`detail` null, which no seat's call carries), or, where it names other messages (`said`) than those kept, a version whose words stand as they were. */
  record(
    agent: string,
    args: Record<string, unknown>,
    action: "decide" | "withdraw",
  ): { receipt: Record<string, unknown>; id: number | null; changed: boolean } {
    const kind = KINDS.get(String(args.kind ?? ""));
    const key = this.scopeFor(agent, args, kind);
    this.deps.open(projectOfScope(key));
    const topic = kind ?? topicOf(args.topic);
    if (!topic) throw new KnowledgeRefused("give the rule a `topic`: a few English words");
    if (kind === null && KIND_OF_TOPIC.has(topic))
      throw new KnowledgeRefused(`${topic} is not a rule's topic: give \`kind\`: ${KIND_OF_TOPIC.get(topic)}`);
    const name = kind ? String(args.kind) : topic;
    const named = kind ? { kind: name } : { kind: String(args.kind), topic };
    if (action === "withdraw") {
      const reason = oneLine(args.reason);
      const why = lintSentence(reason, 0, DECISION_LIMITS.statement);
      if (why) throw new KnowledgeRefused(`reason: ${why}`);
      const ended = this.withdraw(key, topic, agent, reason);
      if (!ended)
        throw new KnowledgeRefused(`nothing is in force on ${name} to withdraw`, this.inForceCall(agent, key));
      return {
        receipt: { state: "withdrawn", ...named, line: `Withdrawn: ${name} v${ended.version}: ${ended.statement}` },
        id: null,
        changed: true,
      };
    }
    const whose = String(args.whose ?? "");
    if (!AUTHORS.includes(whose)) throw new KnowledgeRefused(`give \`whose\`: ${AUTHORS.join(", ")}`);
    if (kind && whose !== bounds.decide.byOwner)
      throw new KnowledgeRefused(`a word of your own is a ${bounds.decide.ruleKind} only: a ${name} is your Owner's`);
    const statement = oneLine(args.statement);
    const why = lintStatement(statement);
    if (why) throw new KnowledgeRefused(`statement: ${why}`);
    const kept = args.detail === undefined ? { detail: "", size: 0 } : detailOf(args.detail);
    if ("refused" in kept) throw new KnowledgeRefused(`detail: ${kept.refused}`);
    const current = this.deps.existing()?.inForce(key, topic, true);
    const said = this.saidOf(agent, key, args.said);
    const sameDetail = args.detail === null || current?.detail === kept.detail;
    const words = current?.statement === statement && sameDetail && current.whose === whose ? current : null;
    const sameSaid = (one: Decision) =>
      said.length === 0 || (said.length === one.said.length && said.every((address) => one.said.includes(address)));
    if (words && sameSaid(words))
      return {
        receipt: {
          state: "unchanged",
          ...named,
          version: words.version,
          whose,
          line: `In force already, nothing recorded: ${statement}`,
        },
        id: words.id,
        changed: false,
      };
    const book = this.deps.book();
    const full = this.fullFor(key, [topic]);
    if (full) throw new KnowledgeRefused(full, this.inForceCall(agent, key));
    const { decision, replaced } = book.decide({
      scopeKey: key,
      topic,
      statement,
      whose,
      detail: kept.detail,
      detailSize: kept.size,
      said,
      words,
      recordedBy: agent,
    });
    this.blocks.clear();
    this.deps.decided(projectOfScope(key));
    book.tally("decision-active");
    return {
      receipt: {
        state: "active",
        ...named,
        version: decision.version,
        whose,
        line: words
          ? `Recorded: the messages its words come from. The words stand, shown as v${words.wordsVersion} as before, and no seat is told.`
          : `Recorded: ${statement}`,
        ...(kept.size > 0 ? { detail: `${kept.size} characters as laid` } : {}),
        ...(replaced ? { replaced: `v${replaced.version}: ${replaced.statement}` } : {}),
        ...(replaced && replaced.detailSize > 0 && kept.size === 0
          ? {
              dropped: `v${replaced.version} carried a detail of ${replaced.detailSize} characters; v${decision.version} has none`,
            }
          : {}),
      },
      id: decision.id,
      changed: words === null,
    };
  }

  /** The block a seat starting in `cwd` is given in its system prompt: the decisions in force of the scopes its role is `told` whose decisions are on, its project's purpose and what done looks like first and whole, then the newest within the room's bounds, with the details that fit; to a role that records (`decides`) each says whose it is, and to one that records its project's that project's purpose or done is said missing while it is; null when there is nothing to say. One block of a set of scopes and of what a role records is built once for one state of the store. */
  promptFor(cwd: string, told: readonly string[], decides: readonly string[]): DecisionsBlock | null {
    const root = this.deps.rootOf(cwd);
    const scopes = this.onOf(
      ["room", ...(root ? [`project:${root}`] : [])].filter((key) => told.includes(scopeLabel(key))),
    );
    if (scopes.length === 0) return null;
    const book = this.deps.existing();
    if (this.blocksOf !== book || this.blocks.size >= DECISION_LIMITS.blocksHeld) this.blocks.clear();
    this.blocksOf = book;
    const key = JSON.stringify([scopes, decides]);
    if (this.blocks.has(key)) return this.blocks.get(key)!;
    const active = book?.activeIn(scopes, DECISION_LIMITS.inForce * scopes.length) ?? [];
    const pinnedOf = (decision: Decision) =>
      decision.scopeKey.startsWith("project:") ? PINNED.indexOf(decision.topic) : -1;
    const pinned = active.filter((one) => pinnedOf(one) >= 0).sort((a, b) => pinnedOf(a) - pinnedOf(b));
    const owes = decides.includes("project") && scopes.includes(`project:${root}`);
    const missing = owes ? PINNED.filter((topic) => !pinned.some((one) => one.topic === topic)) : [];
    const block = promptBlock(
      pinned,
      active.filter((one) => pinnedOf(one) < 0),
      (ids) => book?.detailsOf(ids) ?? new Map(),
      decides.length > 0,
      missing.map((topic) => `No \`${KIND_OF_TOPIC.get(topic)}\` is in force for your project.`),
    );
    this.blocks.set(key, block);
    return block;
  }

  /** The scopes whose decisions a seat may read, by `list` and `read` alike: those its role is told, of the room's and its project's, a room seat's named project's (`project`, the room's for null) or every scope's (`all`) instead, as only a room seat's `project` and `all` count, whatever a seat of a project passes; of them those whose decisions are on; refused where decisions are off for every scope asked, and for a seat of a project where they are off there. */
  private readable(agent: string, ask: { project?: string | null; all: boolean }): string[] {
    const room = this.deps.isRoomSeat(agent);
    if (!room) this.deps.open(this.deps.projectOf(agent));
    const asked =
      room && ask.project !== undefined
        ? [ask.project === null ? "room" : `project:${ask.project}`]
        : room && ask.all
          ? ["room", ...this.deps.projects().map((root) => `project:${root}`)]
          : this.scopesOf(agent);
    const scopes = this.onOf(asked);
    if (room && scopes.length === 0) this.deps.open(ask.project ?? null);
    return scopes;
  }

  /** The decisions in force binding a seat, of the scopes it may read; a room seat reads each project's named, a seat that records whose each is. */
  list(agent: string, ask: { project?: string | null; all: boolean }): Record<string, unknown> {
    const scopes = this.readable(agent, ask);
    const named = this.deps.isRoomSeat(agent);
    const authored = this.deps.decides(agent).length > 0;
    return {
      now: this.now(),
      inForce:
        this.deps
          .existing()
          ?.activeIn(scopes, DECISION_LIMITS.inForce * scopes.length)
          .map((decision) => lineOf(decision, authored, named)) ?? [],
    };
  }

  /** One decision in force of the scopes a seat may read, whole: its line and its detail; by its kind, a rule by its topic as its line prints it, and its scope where two scopes hold one topic; refused, with `list` next, where none of those scopes holds it; to a seat that records, by its own version, with the person's messages its words come from and its earlier versions, or one of those (`version`) whole in its place. */
  read(agent: string, args: Record<string, unknown>, project: string | null | undefined): Record<string, unknown> {
    const scopes = this.readable(agent, { ...(project !== undefined ? { project } : {}), all: false });
    const kind = KINDS.get(String(args.kind ?? ""));
    if (kind === undefined) throw new KnowledgeRefused(`give \`kind\`: ${[...KINDS.keys()].join(", ")}`);
    const raw = String(args.topic ?? "").trim();
    const topics = kind ? [kind] : [...new Set([raw, topicOf(raw) ?? ""])].filter(Boolean);
    if (topics.length === 0) throw new KnowledgeRefused("give the rule's `topic` as its line prints it");
    const scope = args.scope === undefined ? null : String(args.scope);
    const book = this.deps.existing();
    const found = scopes
      .filter((key) => scope === null || scopeLabel(key) === scope)
      .flatMap((key) => {
        for (const topic of topics) {
          const one = book?.inForce(key, topic, true);
          if (one) return [one];
        }
        return [];
      });
    const named = this.deps.isRoomSeat(agent);
    const next: NextCall = {
      tool: TOOL,
      args: { do: "list", ...(named && project ? { project } : {}) },
    };
    if (found.length === 0) throw new KnowledgeRefused("no such decision is in force for you", next);
    if (found.length > 1) throw new KnowledgeRefused("the room's and your project's each hold it: give `scope`", next);
    const [decision] = found;
    const records = this.deps.decides(agent).length > 0;
    const answer = (line: string, one: Decision) => ({
      now: this.now(),
      line,
      ...(one.detail ? { detail: one.detail } : {}),
      ...(records ? { turn: this.turnOf(agent, one) } : {}),
    });
    if (records && args.version !== undefined && Number(args.version) !== decision.version) {
      const one = book!.versionBefore(decision.id, Number(args.version));
      if (!one)
        throw new KnowledgeRefused(
          `no version ${String(args.version)} of ${nameOf(decision)} is kept before v${decision.version}`,
          {
            tool: TOOL,
            args: Object.fromEntries(Object.entries(args).filter(([key]) => key !== "version")),
          },
        );
      return answer(earlierLine(one, this.deps.recorderOf(one)), one);
    }
    return {
      ...answer(lineOf(records ? { ...decision, wordsVersion: decision.version } : decision, records, named), decision),
      ...(records ? this.earlier(decision) : {}),
    };
  }

  /** The versions a decision replaced as `read` lists them, newest first, with where the list stops short of those kept; nothing where it replaced none. */
  private earlier(decision: Decision): Record<string, unknown> {
    const most = bounds.read.versions;
    const kept = this.deps.existing()?.replacedBy(decision.id, most + 1) ?? [];
    if (kept.length === 0) return {};
    return {
      earlier: kept.slice(0, most).map((one) => earlierLine(one, this.deps.recorderOf(one))),
      ...(kept.length > most ? { older: `v${kept[most].version} and before: \`version\` reads one` } : {}),
    };
  }

  /** The person's messages a decision names, as `read` answers them: each whole, or its size and first line, with its project where a call that opens it names one, or one line on why it is not shown. */
  private namedOf(agent: string, named: readonly NamedMessage[]): unknown {
    const own = this.deps.projectOf(agent);
    return {
      holds: "the person's messages it names as those its words come from",
      messages: named.map((one) => {
        if ("none" in one)
          return {
            address: one.address,
            none: {
              off: "the record is off where it is kept",
              gone: "the record holds no such message: it is past the record's days or size, or was never kept",
              closed: "it lies in a turn that is not yours to read",
            }[one.none],
          };
        const { address, at, chars, text, whole, root } = one;
        if (whole) return { address, at, text };
        return { address, at, chars, firstLine: text, ...(root === own ? {} : { project: root ?? "room" }) };
      }),
      ...(named.some((one) => "whole" in one && !one.whole)
        ? {
            cut: "one with `chars` is whole by seatwork_knowledge do=view, given its address and its `project` where it has one",
          }
        : {}),
    };
  }

  /** The person's messages a decision's words come from, as `read` answers them: those it names, else those in the turn that recorded it, each whole, or its size and first line with the call that opens it; one line instead where there are none. */
  private turnOf(agent: string, decision: Decision): unknown {
    const turn = this.deps.messagesOf(decision, agent);
    if ("named" in turn) return this.namedOf(agent, turn.named);
    if ("none" in turn)
      return {
        open:
          decision.recordedBy === agent
            ? "the turn that recorded it has not ended: the person's messages in it are in your own context"
            : "the turn that recorded it has not ended",
        off: "the record is off for the seat that recorded it, so the messages of that turn are not at hand",
        gone: "the record holds no turn that recorded it: it is past the record's days or size, or was never kept",
        closed: `it was recorded by ${this.deps.recorderOf(decision) ?? "a seat the room no longer holds"}, in a turn that is not yours to read`,
        silent: "the record holds no message of a person's in the turn that recorded it",
        unread: "the record could not be read now",
      }[turn.none];
    const project = turn.root !== null && this.deps.isRoomSeat(agent) ? ` project=${turn.root}` : "";
    return {
      holds: "the person's messages in the turn that recorded it",
      began: turn.began,
      messages: turn.messages.map(({ address, chars, text, whole }) =>
        whole ? { address, text } : { address, chars, firstLine: text },
      ),
      ...(turn.messages.some((one) => !one.whole)
        ? { cut: `one with \`chars\` is whole by seatwork_knowledge do=view address=<its address>${project}` }
        : {}),
      ...(turn.more > 0 ? { more: `${turn.more} more in that turn, after these` } : {}),
    };
  }
}
