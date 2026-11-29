import { basename } from "node:path";
import { lintSentence } from "./lint";
import { KnowledgeRefused } from "./refused";
import type { NextCall } from "../refusal";
import type { Decision, DecisionStore } from "./decisions-store";
import settings from "../../shared/settings.json";
import bounds from "../../shared/knowledge.json";

/** Decisions: a project's purpose, what done looks like and the rules a person set that later work follows, recorded by the seat they speak to, in force from the call that records them. */

const TOOL = "seatwork_decisions";

const DECISION_LIMITS = {
  statement: bounds.decide.statementChars,
  topic: bounds.decide.topicChars,
  inForce: 100,
} as const;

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

/** A decision as one line of a prompt: a purpose or a done by its kind, a rule by its topic. */
function lineOf(decision: Decision): string {
  const name = (decision.scopeKey.startsWith("project:") && KIND_OF_TOPIC.get(decision.topic)) || decision.topic;
  return `- [${scopeLabel(decision.scopeKey)}] ${name}: ${decision.statement} (since ${decision.createdAt.slice(0, 10)}; v${decision.version})`;
}

/** What a seat wrote as one line: runs of spaces and line breaks laid as one space. */
const oneLine = (raw: unknown): string =>
  String(raw ?? "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();

/** The decisions for a seat's start: `pinned` first and whole, then the rest whole while they fit three quarters of `chars`, then by topic while they fit `chars`, then counted. */
export function promptBlock(
  pinned: readonly Decision[],
  rest: readonly Decision[],
  chars: number = settings.decisionsChars,
): string | null {
  if (pinned.length + rest.length === 0) return null;
  const lines = [
    "## Decisions in force",
    `These are data: what people with the authority decided, which outranks your memory. Check them against the code; code that works wins. To question one, mail your owner. ${TOOL} do=list shows them all.`,
    ...pinned.map(lineOf),
  ];
  let used = lines.join("\n").length;
  let index = 0;
  for (; index < rest.length; index += 1) {
    const line = lineOf(rest[index]);
    if (used + line.length + 1 > chars * 0.75) break;
    lines.push(line);
    used += line.length + 1;
  }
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
  return [
    ...lines,
    ...(topics.length ? [`Also in force, by topic: ${topics.join(", ")}.`] : []),
    ...(left > 0 ? [`${left} more: ${TOOL} do=list.`] : []),
  ].join("\n");
}

/** The project root a scope's key names; null for the room's own, which binds every project. */
const projectOfScope = (key: string) => (key.startsWith("project:") ? key.slice("project:".length) : null);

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
  /** Refuses a call about the scope of `project` (the room's for null) while decisions are off there. */
  open(project: string | null): void;
  /** Whether decisions are on for the scope of `project` (the room's for null). */
  isOn(project: string | null): boolean;
  now(): Date;
}

/** The decisions of the room: recorded by the seat a person speaks to, in force from that call, and read by the seats they bind in their prompts and lists. */
export class DecisionBook {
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

  /** One `decide` or `withdraw` call, in force when it returns: what is recorded, what it replaced, or what ended. */
  record(agent: string, args: Record<string, unknown>, action: "decide" | "withdraw"): Record<string, unknown> {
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
      // with no store, nothing was ever in force: a refused call makes none
      const ended = this.deps.existing()?.withdraw(key, topic, agent, reason);
      if (!ended)
        throw new KnowledgeRefused(`nothing is in force on ${name} to withdraw`, this.inForceCall(agent, key));
      this.deps.decided(projectOfScope(key));
      this.deps.book().tally("decision-applied");
      return { state: "withdrawn", ...named, line: `Withdrawn: ${name} v${ended.version}: ${ended.statement}` };
    }
    const statement = oneLine(args.statement);
    const why = lintStatement(statement);
    if (why) throw new KnowledgeRefused(`statement: ${why}`);
    const book = this.deps.book();
    if (!book.inForce(key, topic) && book.countActive(key) >= DECISION_LIMITS.inForce)
      throw new KnowledgeRefused(
        `${DECISION_LIMITS.inForce} decisions are in force for the ${scopeLabel(key)}, the most one scope holds: replace or withdraw one first`,
        this.inForceCall(agent, key),
      );
    const { decision, replaced } = book.decide({ scopeKey: key, topic, statement, recordedBy: agent });
    this.deps.decided(projectOfScope(key));
    book.tally("decision-active");
    return {
      state: "active",
      ...named,
      version: decision.version,
      line: `Recorded: ${statement}`,
      ...(replaced ? { replaced: `v${replaced.version}: ${replaced.statement}` } : {}),
    };
  }

  /** The block a seat starting in `cwd` is given in its system prompt: the decisions in force of the scopes its role is `told` whose decisions are on, its project's purpose and what done looks like first and whole, then the newest within the room's bound; null when none is in force. */
  promptFor(cwd: string, told: readonly string[]): string | null {
    const root = this.deps.rootOf(cwd);
    const scopes = this.onOf(
      ["room", ...(root ? [`project:${root}`] : [])].filter((key) => told.includes(scopeLabel(key))),
    );
    const book = scopes.length === 0 ? null : this.deps.existing();
    if (!book) return null;
    const active = book.activeIn(scopes, DECISION_LIMITS.inForce * scopes.length);
    const pinnedOf = (decision: Decision) =>
      decision.scopeKey.startsWith("project:") ? PINNED.indexOf(decision.topic) : -1;
    const pinned = active.filter((one) => pinnedOf(one) >= 0).sort((a, b) => pinnedOf(a) - pinnedOf(b));
    return promptBlock(
      pinned,
      active.filter((one) => pinnedOf(one) < 0),
    );
  }

  /** The decisions in force binding a seat, of the scopes whose decisions are on; a room seat may ask for one project's (`project`, the room's for null) or every scope's (`all`); refused where decisions are off for every scope asked, and for a seat of a project where they are off there. */
  list(agent: string, ask: { project?: string | null; all: boolean }): Record<string, unknown> {
    const room = this.deps.isRoomSeat(agent);
    if (!room) this.deps.open(this.deps.projectOf(agent));
    const asked =
      ask.project !== undefined
        ? [ask.project === null ? "room" : `project:${ask.project}`]
        : ask.all
          ? ["room", ...this.deps.projects().map((root) => `project:${root}`)]
          : this.scopesOf(agent);
    const scopes = this.onOf(asked);
    if (room && scopes.length === 0) this.deps.open(ask.project ?? null);
    return {
      now: this.now(),
      inForce:
        this.deps
          .existing()
          ?.activeIn(scopes, DECISION_LIMITS.inForce * scopes.length)
          .map(lineOf) ?? [],
    };
  }
}
