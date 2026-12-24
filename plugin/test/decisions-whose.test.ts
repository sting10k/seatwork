import { ROOM_HOME, shipSql } from "./support/room";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import bounds from "../shared/knowledge.json";
import { ROOM_ROLE, rolesWhere } from "../shared/workflow";
import type { Message } from "../server/coordination/store";
import type { TurnEvent } from "../server/host";
import { notesOf } from "../server/knowledge/decisions";
import { DecisionStore, type Decision } from "../server/knowledge/decisions-store";
import { Knowledge } from "../server/knowledge/index";
import { KnowledgeRefused } from "../server/knowledge/refused";
import { SQL_DIR } from "../server/paths";
import { Sqlite } from "../server/sqlite";
import { toolsOf } from "../server/room/tool-table";

/** Whose word a decision is: kept with it, shown to the seats that record and to no other, and read with the person's messages of the turn that recorded it, from the room's real record, and its earlier versions. */

shipSql();

const { byOwner: OWNER, byRecorder: OWN, purposeKind: PURPOSE, doneKind: DONE, ruleKind: RULE } = bounds.decide;
/** A project's seat that records its decisions, one that is only told them, and the room's own seat. */
const SUPERVISOR = rolesWhere((one) => one.decides?.includes("project") && one.told?.includes("project"))[0];
const LEAD = rolesWhere((one) => one.told?.includes("project") && !one.decides)[0];
const HQ = ROOM_ROLE!;
const MINUTE = 60_000;
let homes = 0;

type Answer = Record<string, any>;

/** A district over folders of its own on a clock of its own: `sup…` and `lead…` seats of one project, `hq…` the room's; `gone`: seats the room no longer holds; `record`, `room`: whether the project's record, and the room's, is on; `rules`: whether the room's decisions are on, the project's own always. */
function rooms() {
  const home = join(ROOM_HOME, `whose-${(homes += 1)}`);
  rmSync(home, { recursive: true, force: true });
  const project = join(home, "project");
  mkdirSync(project, { recursive: true });
  const at = { now: Date.parse("2026-12-01T08:00:00.000Z") };
  const is = { record: true, room: true, rules: true, gone: new Set<string>(), before: [] as string[] };
  const mail: (Message & { to: string[] })[] = [];
  const lines: string[] = [];
  const roleOf = (agent: string) =>
    is.gone.has(agent) ? undefined : agent.startsWith("hq") ? HQ : agent.startsWith("sup") ? SUPERVISOR : LEAD;
  const homeless = (agent: string) => roleOf(agent) === undefined || roleOf(agent) === HQ;
  const knowledge = new Knowledge({
    roomDir: join(home, "room"),
    decisionsDir: join(home, "decisions"),
    policy: () => ({ mode: is.room ? "on" : "off", keepDays: 60 }),
    decisions: () => ({ mode: is.rules ? "on" : "off", keepDays: 60 }),
    own: () => ({ knowledge: { mode: is.record ? "on" : "off" }, decisions: { mode: "on" } }) as never,
    projectOf: (agent) => (homeless(agent) ? null : project),
    projects: () => [project],
    projectsNamed: (word) => (word === "project" || word === project ? [project] : []),
    mailAfter: (root, id, limit) => (root === project ? mail.filter((one) => one.id > id).slice(0, limit) : []),
    seen: (reader) => (roleOf(reader) === HQ ? null : [reader, ...is.before]),
    seatNamed: () => null,
    isRoomSeat: (agent) => roleOf(agent) === HQ,
    roleOf,
    decides: (agent) => (roleOf(agent) === HQ ? ["room", "project"] : roleOf(agent) === SUPERVISOR ? ["project"] : []),
    taskOf: () => "T-1",
    homeOf: (root) => root,
    rootOf: (cwd) => (cwd === project ? project : null),
    threadsOf: () => [],
    followupsOpen: () => 0,
    busyTimeoutMs: 1000,
    decided: () => {},
    now: () => new Date(at.now),
    log: (line) => lines.push(line),
  });
  const call = (agent: string, args: Record<string, unknown>) => knowledge.actDecisions(agent, args) as Answer;
  /** A rule of the project recorded by `agent`, or what `args` say otherwise. */
  const decide = (agent: string, args: Record<string, unknown>) =>
    call(agent, {
      do: "decide",
      whose: OWNER,
      kind: RULE,
      scope: "project",
      ...(roleOf(agent) === HQ ? { project: "project" } : {}),
      ...args,
    });
  const read = (agent: string, args: Record<string, unknown>) => call(agent, { do: "read", kind: RULE, ...args });
  let turns = 0;
  /** A turn of `agent` that opens with `typed`, each a person's message, and does `work` a minute later; `ended` false leaves it open; `first` stands before what is typed. Its ref. */
  const turn = (agent: string, typed: string[], work: () => void, ended = true, first: TurnEvent[] = []): string => {
    const id = `t${(turns += 1)}`;
    knowledge.turnStarted(agent);
    const startedAt = new Date(at.now).toISOString();
    at.now += MINUTE;
    work();
    at.now += MINUTE;
    const events: TurnEvent[] = [
      ...first,
      ...typed.map((text) => ({ kind: "prompt", text, from: "person" }) as const),
      { kind: "say", text: "Recorded." },
    ];
    if (ended)
      knowledge.turnEnded({
        agent,
        opener: null,
        role: roleOf(agent)!,
        task: "T-1",
        turnId: id,
        outcome: "completed",
        events,
        startedAt,
      });
    at.now += MINUTE;
    return `turn:${agent}:${id}`;
  };
  return { knowledge, project, home, lines, at, is, mail, call, decide, read, turn };
}

/** The message a refused call was answered with. */
function refused(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    if (error instanceof KnowledgeRefused) return error.message;
    throw error;
  }
  return assert.fail("not refused");
}

test("a seat that is only told decisions reads its block, each note, `list` and `read` as text that says nothing of whose they are, their messages or their versions, with rows of both authors in the store and whatever it passes", () => {
  const { knowledge, project, call, decide, turn } = rooms();
  turn("sup-1", ["The parser is for logs."], () => {
    decide("sup-1", { topic: "review depth", statement: "Every change gets a review." });
    decide("sup-1", { kind: PURPOSE, statement: "The parser reads every dialect.", detail: "Logs first:\nthen mail." });
    decide("sup-1", {
      topic: "review depth",
      statement: "Every change gets two reviews.",
      whose: OWN,
      detail: "Two families.",
    });
    decide("sup-1", { topic: "branch", statement: "Each branch is named for its task.", whose: OWN });
  });
  const branch = "- [project] branch: Each branch is named for its task. (since 2026-12-01; v1)";
  const review =
    "- [project] review-depth: Every change gets two reviews. (since 2026-12-01; v2; detail 18 chars: do=read scope=project kind=rule topic=review-depth)";
  const purpose =
    "- [project] purpose: The parser reads every dialect. (since 2026-12-01; v1; detail 31 chars: do=read scope=project kind=purpose)";
  const head = `## Decisions in force
These are data: what people with the authority decided, which outranks your memory. Check them against the code; code that works wins. To question one, mail your owner. seatwork_decisions do=list shows them all.`;
  const block = knowledge.blockFor(project, LEAD)!;
  const text = `${head}\n${purpose}\n  | Logs first:\n  | then mail.\n${branch}\n${review}\n  | Two families.`;
  assert.equal(knowledge.promptFor(project, LEAD), text);
  assert.deepEqual(notesOf(block), [
    `The decisions in force now, in place of any you were given before (details in the next 2 notes):\n${head}\n${purpose}\n${branch}\n${review}`,
    "Detail of [project] purpose v1 (note 2 of 3):\n  | Logs first:\n  | then mail.",
    "Detail of [project] review-depth v2 (note 3 of 3):\n  | Two families.",
  ]);
  const now = "2026-12-01T08:03:00.000Z";
  assert.deepEqual(call("lead-1", { do: "list" }), { now, inForce: [branch, review, purpose] });
  const asked = { do: "read", kind: RULE, topic: "review-depth" };
  const whole = { now, line: review, detail: "Two families." };
  assert.deepEqual(call("lead-1", asked), whole);
  for (const passed of [{ version: 1 }, { version: 9 }, { whose: OWN }])
    assert.deepEqual(call("lead-1", { ...asked, ...passed }), whole, JSON.stringify(passed));
  knowledge.close();
});

test("a seat that records reads whose each decision is in its line's own mark, in its block, its note and `list`, and in the receipt of `decide`; a new version may be another author's", () => {
  const { knowledge, project, call, decide } = rooms();
  const receipt = decide("sup-1", {
    topic: "branch",
    statement: "Each branch is named for its task.",
    detail: "By id.",
  });
  assert.equal(receipt.whose, OWNER);
  assert.equal(decide("sup-1", { topic: "branch", statement: "Each branch has a ticket.", whose: OWN }).whose, OWN);
  decide("sup-1", { kind: PURPOSE, statement: "The parser reads every dialect.", detail: "Logs first." });
  const lines = [
    `- [project] purpose: The parser reads every dialect. (since 2026-12-01; v1; ${OWNER}'s; detail 16 chars: do=read scope=project kind=purpose)`,
    `- [project] branch: Each branch has a ticket. (since 2026-12-01; v2; ${OWN}'s)`,
  ];
  const block = knowledge.blockFor(project, SUPERVISOR)!;
  const inBlock = (text: string) => text.split("\n").filter((line) => line.startsWith("- ["));
  assert.deepEqual(inBlock(block.text), lines);
  assert.deepEqual(inBlock(notesOf(block)[0]), lines);
  assert.deepEqual(call("sup-1", { do: "list" }).inForce, lines);
  const listed = call("hq-1", { do: "list", project: "project" }).inForce as string[];
  assert.ok(listed[1].endsWith(`; v2; ${OWN}'s)`), listed[1]);
  knowledge.close();
});

test("a Supervisor and a Lead of a project, which read the same scope while the room's decisions are off, are each given the block of their own role, whichever asks first", () => {
  for (const order of [
    [SUPERVISOR, LEAD],
    [LEAD, SUPERVISOR],
  ]) {
    const { knowledge, project, decide, is } = rooms();
    is.rules = false;
    decide("sup-1", { topic: "branch", statement: "Each branch is named for its task." });
    const marked = new Map(order.map((role) => [role, knowledge.promptFor(project, role)!.includes(`${OWNER}'s`)]));
    assert.deepEqual([marked.get(SUPERVISOR), marked.get(LEAD)], [true, false], order.join(", "));
    knowledge.close();
  }
});

test("`decide` takes no decision that does not say whose it is by one of the two words, nor a purpose or a done of the recorder's own, and keeps nothing of a refused one; `withdraw` asks for no author", () => {
  const { knowledge, call, decide } = rooms();
  const rule = { topic: "branch", statement: "Each branch is named for its task." };
  for (const whose of [undefined, "mine"]) {
    const said = refused(() => decide("sup-1", { ...rule, whose }));
    for (const word of ["`whose`", OWNER, OWN]) assert.ok(said.includes(word), said);
  }
  for (const kind of [PURPOSE, DONE])
    assert.match(
      refused(() => decide("sup-1", { kind, statement: "The parser reads it all.", whose: OWN })),
      new RegExp(`\\ba ${kind} is your Owner's`),
    );
  assert.deepEqual(call("sup-1", { do: "list" }).inForce, []);
  decide("sup-1", { ...rule, whose: OWN });
  assert.equal(
    call("sup-1", { do: "withdraw", kind: RULE, topic: "branch", reason: "It is done." }).state,
    "withdrawn",
  );
  knowledge.close();
});

test("a `decide` of what is in force already, statement, detail and author the same as kept, records nothing, tells no one and says so, whichever seat gives it; with another letter case, end mark, detail or author, or once withdrawn, it is a decision as any", () => {
  const { knowledge, home, call, decide } = rooms();
  const followed: (number | null | undefined)[] = [];
  knowledge.follow.decided = (_agent, _before, recorded) => void followed.push(recorded);
  const rows = () => {
    const store = new DatabaseSync(join(home, "decisions", "decisions.db"), { readOnly: true });
    try {
      return store.prepare("SELECT id, version, state, whose, detail, recorded_by, closed_at FROM decisions").all();
    } finally {
      store.close();
    }
  };
  const statement = "Every change gets a review.";
  const rule = { topic: "review depth", statement, detail: "Two families:\n  one of each." };
  const purpose = { kind: PURPOSE, statement: "The parser reads every dialect." };
  for (const one of [rule, purpose]) assert.equal(decide("sup-1", one).state, "active");
  const [before, told] = [rows(), followed.length];
  const spaced = {
    topic: "Review  depth",
    statement: ` Every change\n gets a  review. `,
    detail: `${rule.detail} \r\n\n`,
  };
  const line = (words: string) => `In force already, nothing recorded: ${words}`;
  for (const agent of ["sup-1", "hq-1"]) {
    for (const one of [rule, spaced])
      assert.deepEqual(decide(agent, one), {
        state: "unchanged",
        kind: RULE,
        topic: "review-depth",
        version: 1,
        whose: OWNER,
        line: line(statement),
      });
    assert.deepEqual(decide(agent, purpose), {
      state: "unchanged",
      kind: PURPOSE,
      version: 1,
      whose: OWNER,
      line: line(purpose.statement),
    });
  }
  assert.deepEqual(rows(), before);
  assert.equal(followed.length, told);
  // each differs from the one before it in one thing: a letter's case, the end mark, the detail's lines, the author, the detail left out
  const changes = [
    { statement: "Every change gets a Review." },
    { statement: "Every change gets a Review!" },
    { detail: "Two families:\none of each." },
    { whose: OWN },
    { detail: undefined },
  ];
  let asked: Record<string, unknown> = rule;
  for (const [at, change] of changes.entries()) {
    asked = { ...asked, ...change };
    const { state, version } = decide("sup-1", asked);
    assert.deepEqual([state, version], ["active", at + 2], JSON.stringify(change));
  }
  assert.equal(followed.length, told + changes.length);
  call("sup-1", { do: "withdraw", kind: RULE, topic: "review depth", reason: "It is no longer asked for." });
  assert.equal(decide("sup-1", asked).state, "active");
  knowledge.close();
});

test("the block of a seat that records its project's decisions says which of a purpose and a done is not in force, while it is not, and with nothing in force at all; a Lead, the room's seat and a seat in no project are told nothing of it", () => {
  const { knowledge, project, home, call, decide } = rooms();
  const missing = () =>
    (knowledge.promptFor(project, SUPERVISOR) ?? "")
      .split("\n")
      .flatMap((line) => /^No `(\w+)` is in force/.exec(line)?.[1] ?? []);
  const quiet = () => {
    for (const [cwd, role] of [
      [project, LEAD],
      [project, HQ],
      [home, SUPERVISOR],
    ])
      assert.doesNotMatch(knowledge.promptFor(cwd, role) ?? "", /^No `/m, `${role} in ${cwd}`);
  };
  assert.deepEqual(missing(), [PURPOSE, DONE]);
  assert.equal(
    knowledge.promptFor(project, SUPERVISOR)!.split("\n")[1],
    "None is in force now.",
    "with none, no word of how to read those in force",
  );
  assert.equal(knowledge.promptFor(project, LEAD), null);
  quiet();
  decide("hq-1", { scope: "room", project: undefined, topic: "push", statement: "Push through a pull request only." });
  assert.deepEqual(missing(), [PURPOSE, DONE]);
  quiet();
  decide("sup-1", { kind: DONE, statement: "Every dialect parses its samples." });
  assert.deepEqual(missing(), [PURPOSE]);
  decide("sup-1", { kind: PURPOSE, statement: "The parser reads every dialect." });
  assert.deepEqual(missing(), []);
  call("sup-1", { do: "withdraw", kind: DONE, reason: "The samples change." });
  assert.deepEqual(missing(), [DONE]);
  quiet();
  knowledge.close();
});

test("`read` gives a seat that records the messages a person typed in the turn that recorded the decision, in order, for each decision of the turn and one replaced in it, and not those of another turn, of another seat's turn then under way, nor a mail's", () => {
  const { knowledge, mail, at, decide, read, turn } = rooms();
  turn("sup-1", ["An earlier word."], () => {});
  const ref = turn("sup-1", ["Two reviews, please.", "And name each branch."], () => {
    decide("sup-1", { topic: "review", statement: "Every change gets a review." });
    decide("sup-1", { topic: "review", statement: "Every change gets two reviews." });
    // a mail the seat sent in its turn is a source of the record too, nearer the decision than the turn's start
    mail.push({
      id: 1,
      at: new Date(at.now).toISOString(),
      thread: "T-1",
      replyTo: null,
      sender: "sup-1",
      senderRole: SUPERVISOR,
      signal: "",
      subject: "On it",
      body: "Started.",
      file: null,
      files: [],
      needs: "nothing",
      why: "",
      answeredAt: null,
      answeredBy: null,
      to: ["lead-1"],
    });
    at.now += 1000;
    // a turn of another seat begun nearer the decision, which ends after it and is kept too
    turn("lead-1", ["A word to the Lead."], () =>
      decide("sup-1", { topic: "branch", statement: "Each branch is named for its task." }),
    );
  });
  knowledge.readMail();
  turn("sup-1", ["A later word."], () => {});
  const turnSaid = {
    holds: "the person's messages in the turn that recorded it",
    began: "2026-12-01T08:03:00.000Z",
    messages: [
      { address: `${ref}#0`, text: "Two reviews, please." },
      { address: `${ref}#1`, text: "And name each branch." },
    ],
  };
  for (const asked of [{ topic: "review" }, { topic: "branch" }, { topic: "review", version: 1 }])
    assert.deepEqual(read("sup-1", asked).turn, turnSaid, JSON.stringify(asked));
  assert.deepEqual(read("hq-1", { topic: "branch", project: "project" }).turn, turnSaid);
  knowledge.close();
});

test("where there are no messages to show `read` says why in one line: the turn has not ended, the record is off, holds no such turn, holds it with no message of a person's, or it is not the reader's to read", () => {
  const { knowledge, is, at, call, decide, read, turn } = rooms();
  const rule = (topic: string) => ({ topic, statement: `The ${topic} rule holds.` });
  const why = (agent: string, topic: string, more: Record<string, unknown> = {}) =>
    read(agent, { topic, ...more }).turn as string;
  turn("sup-1", ["The first."], () => decide("sup-1", rule("first")));
  turn(
    "sup-1",
    ["The open."],
    () => {
      decide("sup-1", rule("open"));
      assert.match(why("sup-1", "open"), /not ended.*your own context/);
      const other = why("hq-1", "open", { project: "project" });
      assert.match(other, /not ended/);
      assert.doesNotMatch(other, /your own context/);
      assert.equal(typeof why("sup-1", "first"), "object", "a turn before the open one is read");
    },
    false,
  );
  // the app closed the session: that turn never reaches the record, and the next one is not it
  knowledge.turnLost("sup-1");
  assert.match(why("sup-1", "open"), /holds no turn/);
  turn("sup-1", ["The next."], () => assert.match(why("sup-1", "open"), /holds no turn/));
  turn("sup-1", [], () => decide("sup-1", rule("woken")));
  assert.match(why("sup-1", "woken"), /no message of a person's/);
  turn("hq-1", ["For the parser."], () => decide("hq-1", rule("onboarded")));
  assert.match(why("sup-1", "onboarded"), /recorded by HQ, in a turn that is not yours to read/);
  assert.equal(
    (read("hq-1", { topic: "onboarded", project: "project" }).turn as Answer).messages[0].text,
    "For the parser.",
  );
  is.record = false;
  assert.match(why("sup-1", "first"), /record is off/);
  assert.equal(typeof why("hq-1", "onboarded", { project: "project" }), "object", "the room's record holds HQ's turn");
  is.record = true;
  // a session replaced: the seat that takes its place reads the turn once the room counts the old one among those before it
  assert.match(why("sup-2", "first"), /recorded by Supervisor, in a turn that is not yours/);
  is.before.push("sup-1");
  assert.equal((read("sup-2", { topic: "first" }).turn as Answer).messages[0].text, "The first.");
  is.gone.add("sup-1");
  assert.equal((read("sup-2", { topic: "first" }).turn as Answer).messages[0].text, "The first.", "a seat let go");
  at.now += 61 * 24 * 60 * MINUTE;
  knowledge.expire([]);
  assert.match(why("sup-2", "woken"), /holds no turn/, "a swept turn with no word of a person's");
  assert.equal((read("sup-2", { topic: "first" }).turn as Answer).messages[0].text, "The first.", "swept but for it");
  assert.equal(call("sup-2", { do: "list" }).inForce.length, 4);
  knowledge.close();
});

test("`read` still gives a decision in force the person's messages of the turn that recorded it once that turn is past the record's days and its other entries are swept, and never the brief the seat was opened on; replaced, that version has none after the next sweep", () => {
  const { knowledge, at, decide, read, turn } = rooms();
  const brief: TurnEvent = { kind: "prompt", text: "Run the parser project.", from: "room", opens: true };
  const ref = turn(
    "sup-1",
    ["Two reviews, please.", "Of two families."],
    () => decide("sup-1", { topic: "review", statement: "Every change gets two reviews." }),
    true,
    [brief],
  );
  const other = turn("sup-1", ["Good work."], () => {});
  const messages = [
    { address: `${ref}#1`, text: "Two reviews, please." },
    { address: `${ref}#2`, text: "Of two families." },
  ];
  assert.deepEqual(read("sup-1", { topic: "review" }).turn.messages, messages);
  at.now += 61 * 24 * 60 * MINUTE;
  knowledge.expire([]);
  const view = (address: string) =>
    (knowledge.actKnowledge("sup-1", { do: "view", address }) as Answer).entries.map((one: Answer) => one.text);
  assert.deepEqual([view(`${ref}#0`), view(`${ref}#3`), view(`${other}#0`)], [[], [], []], "the turns were not swept");
  assert.deepEqual(read("sup-1", { topic: "review" }).turn.messages, messages);
  assert.deepEqual(view(`${ref}#1`), ["Two reviews, please."], "an address `read` gave opens nothing");
  turn("sup-1", ["One is enough."], () =>
    decide("sup-1", { topic: "review", statement: "Every change gets a review." }),
  );
  knowledge.expire([]);
  assert.match(read("sup-1", { topic: "review", version: 1 }).turn, /holds no turn that recorded it/);
  assert.equal(read("sup-1", { topic: "review" }).turn.messages[0].text, "One is enough.");
  knowledge.close();
});

test("past the record's days the sweep leaves the person's messages of the turn that recorded a decision in force which the recorder added as its own", () => {
  const { knowledge, at, decide, read, turn } = rooms();
  turn("sup-1", ["Go on with the kiln."], () =>
    decide("sup-1", { topic: "branch", statement: "Each branch is named for its task.", whose: OWN }),
  );
  at.now += 61 * 24 * 60 * MINUTE;
  knowledge.expire([]);
  assert.equal(read("sup-1", { topic: "branch" }).turn.messages?.[0].text, "Go on with the kiln.");
  knowledge.close();
});

test("a record that cannot be opened costs `read` the messages alone: the decision is answered whole, with the reason in one line, and the failure is logged", () => {
  const { knowledge, project, lines, decide, read } = rooms();
  decide("sup-1", { topic: "review", statement: "Every change gets a review.", detail: "By a Lead." });
  mkdirSync(join(project, "knowledge", "knowledge.db"), { recursive: true });
  const { detail, turn } = read("sup-1", { topic: "review" });
  assert.equal(detail, "By a Lead.");
  assert.match(turn, /could not be read/);
  assert.equal(lines.length, 1);
  knowledge.close();
});

test("the messages of a turn are whole within one bound; one past what is left of it is given by its address, size and first line, with the call that opens it, and a short one after it whole; past the most one answer names they are counted", () => {
  const { knowledge, project, decide, read, turn } = rooms();
  const { messagesChars, firstLineChars, messages: most } = bounds.read;
  const exact = "x".repeat(messagesChars - 10);
  const long = `${"y".repeat(firstLineChars + 5)}\nits second line`;
  const ref = turn("sup-1", [exact, long, "ten chars."], () =>
    decide("sup-1", { topic: "a rule", statement: "The rule holds." }),
  );
  const said = read("sup-1", { topic: "a-rule" }).turn;
  assert.deepEqual(said.messages, [
    { address: `${ref}#0`, text: exact },
    { address: `${ref}#1`, chars: long.length, firstLine: "y".repeat(firstLineChars) },
    { address: `${ref}#2`, text: "ten chars." },
  ]);
  assert.match(said.cut, /seatwork_knowledge do=view/);
  assert.doesNotMatch(said.cut, /project=/);
  assert.ok(read("hq-1", { topic: "a-rule", project: "project" }).turn.cut.endsWith(` project=${project}`));
  const opened = knowledge.actKnowledge("sup-1", { do: "view", address: said.messages[1].address }) as Answer;
  assert.equal(opened.entries[0].text, long);
  turn("sup-1", ["Two lines,\nthe second."].concat(Array.from({ length: most + 1 }, (_, at) => `word ${at}`)), () =>
    decide("sup-1", { topic: "many", statement: "The many rule holds." }),
  );
  turn("hq-1", [`A short line\n${exact}`], () =>
    decide("hq-1", { scope: "room", project: undefined, topic: "push", statement: "Push through a pull request." }),
  );
  const ofRoom = read("hq-1", { topic: "push" }).turn;
  assert.equal(ofRoom.messages[0].firstLine, "A short line");
  assert.doesNotMatch(ofRoom.cut, /project=/, "the room's own record is the room's seat's without a project");
  const many = read("sup-1", { topic: "many" }).turn;
  assert.deepEqual(
    [many.messages.length, many.messages[0].text, many.cut],
    [most, "Two lines,\nthe second.", undefined],
  );
  assert.match(many.more, /^2 more/);
  knowledge.close();
});

test("`read` lists for a seat that records the versions a decision replaced, newest first, each with its number, when it was in force, who recorded it, whose it was and its statement, and gives one of them whole by `version`; past the most it lists it says so", () => {
  const { knowledge, project, home, at, is, call, decide, read, turn } = rooms();
  const day = 24 * 60 * MINUTE;
  decide("sup-1", { topic: "review", statement: "Reviews are asked for.", detail: "By mail." });
  call("sup-1", { do: "withdraw", kind: RULE, topic: "review", reason: "Taken back." });
  const ref = turn("hq-1", ["One review."], () =>
    decide("hq-1", { topic: "review", statement: "Every change gets a review.", detail: "By a Lead." }),
  );
  at.now = Date.parse("2026-12-02T08:00:00.000Z");
  decide("sup-1", { topic: "review", statement: "Every change gets two reviews.", whose: OWN });
  at.now += day;
  decide("sup-9", { topic: "review", statement: "Every change gets three reviews." });
  at.now += day;
  decide("sup-1", { topic: "review", statement: "Every change gets four reviews." });
  is.gone.add("sup-9");
  const first = `v1 (2026-12-01T08:01:00.000Z to 2026-12-02T08:00:00.000Z; recorded by HQ; ${OWNER}'s; detail 15 chars): Every change gets a review.`;
  const whole = read("sup-1", { topic: "review" });
  assert.deepEqual(whole.earlier, [
    `v3 (2026-12-03T08:00:00.000Z to 2026-12-04T08:00:00.000Z; recorded by a seat the room no longer holds; ${OWNER}'s): Every change gets three reviews.`,
    `v2 (2026-12-02T08:00:00.000Z to 2026-12-03T08:00:00.000Z; recorded by Supervisor; ${OWN}'s): Every change gets two reviews.`,
    first,
  ]);
  assert.equal(whole.older, undefined);
  const one = read("hq-1", { topic: "review", project: "project", version: 1 });
  assert.deepEqual([one.line, one.detail, one.earlier], [first, "By a Lead.", undefined]);
  assert.equal(one.turn.messages[0].address, `${ref}#0`);
  assert.deepEqual(read("sup-1", { topic: "review", version: 4 }), whole, "the version in force is the decision");
  for (const version of [0, 5, 1.5, "one"])
    assert.match(
      refused(() => read("sup-1", { topic: "review", version })),
      new RegExp(`no version ${version} `),
    );
  assert.throws(
    () => read("hq-1", { topic: "review", project: "project", version: 9 }),
    (error: KnowledgeRefused) => {
      const { do: action, version, topic, project: named } = error.next!.args as Answer;
      assert.deepEqual([action, version, topic, named], ["read", undefined, "review", "project"]);
      return true;
    },
  );
  const most = bounds.read.versions;
  for (let version = 5; version <= most + 1; version += 1)
    decide("sup-1", { topic: "review", statement: `Version ${version} of the rule.` });
  assert.deepEqual(
    [read("sup-1", { topic: "review" }).earlier.length, read("sup-1", { topic: "review" }).older],
    [most, undefined],
  );
  decide("sup-1", { topic: "review", statement: "One version more." });
  const listed = read("sup-1", { topic: "review" });
  assert.deepEqual([listed.earlier.length, listed.earlier.at(-1).slice(0, 3)], [most, "v2 "]);
  assert.match(listed.older, /^v1 /);
  assert.equal(read("sup-1", { topic: "review", version: 1 }).line, first);
  const shown = knowledge.decisionsAt(project, false).inForce[0];
  knowledge.close();
  const store = new DecisionStore(join(home, "decisions"), 1000);
  assert.equal(store.replacedBy(shown.id, 3).length, 3, "no more rows are read than asked");
  store.close();
});

test("a project's decision by a room seat the room no longer holds still gives the person's messages of its turn, kept in the room's record whatever the project's switch says, to the person and to the next room seat, past the record's days too; a Supervisor is told it is not theirs to read", () => {
  const { knowledge, project, is, at, decide, read, turn } = rooms();
  const ref = turn("hq-1", ["The parser is for logs."], () =>
    decide("hq-1", { kind: PURPOSE, statement: "The parser reads logs." }),
  );
  const [purpose] = knowledge.decisionsAt(project, false).inForce;
  const next = () => read("hq-2", { kind: PURPOSE, project: "project" }).turn;
  is.gone.add("hq-1");
  at.now += 61 * 24 * 60 * MINUTE;
  knowledge.expire([]);
  for (const record of [true, false]) {
    is.record = record;
    const said = knowledge.messagesOf(purpose, null);
    assert.ok("messages" in said, `the person is told there are none: ${JSON.stringify(said)}`);
    assert.deepEqual([said.root, said.messages.map((one) => one.text)], [null, ["The parser is for logs."]]);
    assert.deepEqual(next().messages, [{ address: `${ref}#0`, text: "The parser is for logs." }]);
  }
  assert.match(read("sup-1", { kind: PURPOSE }).turn, /a seat the room no longer holds, in a turn that is not yours/);
  is.room = false;
  assert.match(next(), /record is off/);
  knowledge.close();
});

test("a decision by a Supervisor the room no longer holds has its turn read by the seat that took its place alone, and one by a room seat let go is not that seat's to read", () => {
  const { knowledge, is, decide, read, turn } = rooms();
  turn("sup-1", ["Keep the kiln private."], () =>
    decide("sup-1", { topic: "kiln", statement: "The kiln is private." }),
  );
  turn("hq-1", ["The kiln is for clay."], () => decide("hq-1", { kind: PURPOSE, statement: "The kiln fires clay." }));
  is.gone.add("sup-1").add("hq-1");
  assert.match(read("sup-2", { topic: "kiln" }).turn, /not yours to read/);
  is.before.push("sup-1");
  assert.equal(read("sup-2", { topic: "kiln" }).turn.messages[0].text, "Keep the kiln private.");
  assert.match(read("sup-2", { kind: PURPOSE }).turn, /not yours to read/);
  knowledge.close();
});

test("a decisions store of the released layout with rows in force and replaced, opened by this plugin, keeps each as it was and as the Owner's word, and takes a new version of the recorder's own", () => {
  const { knowledge, project, home, decide, read } = rooms();
  const layout = join(home, "layout");
  mkdirSync(layout);
  for (const script of ["V1__layout.sql", "V2__detail.sql"])
    cpSync(join(SQL_DIR, "decisions", script), join(layout, script));
  const dir = join(home, "decisions");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "decisions.db");
  new Sqlite(file, { busyTimeoutMs: 1000, scripts: layout, name: "the old store" }).close();
  const old = new DatabaseSync(file);
  const row = old.prepare(
    `INSERT INTO decisions (id, action, scope_key, topic, statement, detail, detail_size, version, state, recorded_by, supersedes, superseded_by, reason, created_at, closed_at)
       VALUES (?, 'decide', ?, 'review', ?, ?, ?, ?, ?, 'sup-1', ?, NULL, '', ?, ?)`,
  );
  const scope = `project:${project}`;
  row.run(
    1,
    scope,
    "Every change gets a review.",
    "",
    0,
    1,
    "superseded",
    null,
    "2026-11-01T00:00:00.000Z",
    "2026-11-02T00:00:00.000Z",
  );
  row.run(
    2,
    scope,
    "Every change gets two reviews.",
    "Two families.",
    18,
    2,
    "active",
    1,
    "2026-11-02T00:00:00.000Z",
    null,
  );
  old.exec("UPDATE decisions SET superseded_by = 2 WHERE id = 1");
  old.close();
  const was = read("sup-1", { topic: "review" });
  assert.ok(was.line.includes(`(since 2026-11-02; v2; ${OWNER}'s; detail 18 chars`), was.line);
  assert.equal(was.detail, "Two families.");
  assert.ok(was.earlier[0].includes(`; ${OWNER}'s): Every change gets a review.`), was.earlier[0]);
  decide("sup-1", { topic: "review", statement: "Every change gets three reviews.", whose: OWN });
  assert.ok(read("sup-1", { topic: "review" }).line.includes(`; v3; ${OWN}'s)`));
  knowledge.close();
});

test("the panel is given a decision's author with its row, and its messages by the call `read` makes, for a reader who sees every turn", () => {
  const { knowledge, project, decide, turn } = rooms();
  const ref = turn("sup-1", ["Two reviews."], () =>
    decide("sup-1", { topic: "review", statement: "Every change gets two." }),
  );
  const [shown] = knowledge.decisionsAt(project, false).inForce as Decision[];
  assert.equal(shown.whose, OWNER);
  assert.deepEqual(knowledge.messagesOf(shown, null), {
    root: project,
    began: "2026-12-01T08:00:00.000Z",
    messages: [{ address: `${ref}#0`, chars: 12, text: "Two reviews.", whole: true }],
    more: 0,
  });
  knowledge.close();
});

test("the tool's `whose`, `said` and `version` are offered to the roles that record alone, `whose` with the two words the room takes", () => {
  const offered = (role: string) =>
    (toolsOf(role, { knowledge: true, decisions: true }).find((tool) => tool.name === "seatwork_decisions")!.inputSchema
      .properties ?? {}) as Record<string, any>;
  for (const role of [SUPERVISOR, HQ]) {
    assert.deepEqual(offered(role).whose.anyOf[0].enum, [OWNER, OWN], role);
    assert.ok(offered(role).version && offered(role).said, role);
  }
  assert.deepEqual([offered(LEAD).whose, offered(LEAD).said, offered(LEAD).version], [undefined, undefined, undefined]);
});

test("a decision that names a person's messages gives those, in the order given, each with when its turn began, in place of the recording turn's, to `read` and to the panel; a version that names none gives its turn's, and each earlier version its own", () => {
  const { knowledge, project, decide, read, turn } = rooms();
  const first = turn("sup-1", ["The parser is for logs.", "Two reviews."], () => {});
  const second = turn("sup-1", ["Of two families."], () => {});
  const topic = "review";
  const sort = turn("sup-1", ["Sort the decisions."], () => {
    decide("sup-1", { topic, statement: "Every change gets a review." });
    const said = [`${second}#0`, `${first}#1`, ` ${second}#0 `];
    decide("sup-1", { topic, statement: "Every change gets two reviews.", said });
    decide("sup-1", { topic: "branch", statement: "Each branch is named for its task." });
  });
  const named = [
    { address: `${second}#0`, at: "2026-12-01T08:03:00.000Z", text: "Of two families." },
    { address: `${first}#1`, at: "2026-12-01T08:00:00.000Z", text: "Two reviews." },
  ];
  const sorted = [{ address: `${sort}#0`, text: "Sort the decisions." }];
  assert.deepEqual(read("sup-1", { topic }).turn.messages, named);
  assert.deepEqual(read("sup-1", { topic, version: 1 }).turn.messages, sorted);
  assert.deepEqual(read("sup-1", { topic: "branch" }).turn.messages, sorted);
  const shown = knowledge.decisionsAt(project, false).inForce.find((one) => one.topic === topic)!;
  assert.deepEqual(knowledge.messagesOf(shown, null), {
    named: named.map((one) => ({ ...one, root: project, chars: one.text.length, whole: true })),
  });
  decide("sup-1", { topic, statement: "Every change gets three reviews." });
  assert.deepEqual(read("sup-1", { topic, version: 2 }).turn.messages, named);
  knowledge.close();
});

test("the messages a decision names are whole while they fit the bound `read` has for them together; one past it is given by its size and first line, with the project a room seat opens it by", () => {
  const { knowledge, decide, read, turn } = rooms();
  const [plan, cases] = ["The whole plan.", "Its cases."].map(
    (line) => `${line}\n${"x".repeat(Math.ceil(bounds.read.messagesChars / 2))}`,
  );
  const ref = turn("sup-1", [plan, cases], () => {});
  decide("sup-1", { topic: "plan", statement: "The plan is followed as written.", said: [`${ref}#0`, `${ref}#1`] });
  const at = "2026-12-01T08:00:00.000Z";
  const whole = { address: `${ref}#0`, at, text: plan };
  const cut = { address: `${ref}#1`, at, chars: cases.length, firstLine: "Its cases." };
  assert.deepEqual(read("sup-1", { topic: "plan" }).turn.messages, [whole, cut]);
  const shown = read("hq-1", { topic: "plan", project: "project" }).turn.messages[1];
  const view = knowledge.actKnowledge("hq-1", { do: "view", address: shown.address, project: shown.project }) as Answer;
  assert.equal(view.entries[0].text, cases);
  knowledge.close();
});

test("`decide` refuses a message it cannot be given, naming its address, and keeps nothing: one no record holds, one that is not a person's words, one of a turn not the caller's to read, and more than the most", () => {
  const { knowledge, project, mail, decide, turn } = rooms();
  const brief: TurnEvent = { kind: "prompt", text: "Run the parser project.", from: "room", opens: true };
  const typed = Array.from({ length: bounds.decide.saidMost + 1 }, (_, at) => `Message ${at}.`);
  const mine = turn("sup-1", typed, () => {}, true, [brief]);
  const other = turn("sup-2", ["Two reviews."], () => {});
  mail.push({
    id: 1,
    sender: "lead-1",
    senderRole: LEAD,
    to: ["sup-1"],
    thread: "T-1",
    at: "2026-12-01T08:00:00.000Z",
    signal: "",
    subject: "Done",
    body: "The parser is done.",
  } as unknown as Message & { to: string[] });
  knowledge.readMail();
  const rule = { topic: "review", statement: "Every change gets two reviews." };
  const why = (agent: string, said: string[]) => refused(() => decide(agent, { ...rule, said }));
  const none = (address: string) =>
    `said: ${address} is no entry of a record you may read: give an address as seatwork_knowledge gives it`;
  const most = bounds.decide.saidMost;
  const all = typed.map((_, at) => `${mine}#${at + 1}`);
  for (const address of [`${mine}#99`, "turn:sup-1:none#0", "the message of Monday"])
    assert.equal(why("sup-1", [all[0], address]), none(address));
  for (const [address, kind] of [
    [`${mine}#0`, "prompt"],
    [`${mine}#${typed.length + 1}`, "say"],
    ["mail:1#0", "mail"],
  ])
    assert.equal(why("sup-1", [address]), `said: ${address} is not a person's message: its kind is ${kind}, not owner`);
  assert.equal(why("sup-1", [`${other}#0`]), `said: ${other}#0 is not yours to read`);
  assert.equal(why("sup-1", all), `said: ${most + 1} messages named, ${most} at most`);
  assert.deepEqual(knowledge.decisionsAt(project, true).inForce, []);
  assert.equal(decide("hq-1", { ...rule, scope: "room", said: [`${other}#0`] }).state, "active");
  assert.equal(decide("sup-1", { ...rule, said: all.slice(1) }).state, "active");
  knowledge.close();
});

test("the words in force given again with other messages named: the version in force takes those, nothing else of its row changes, no version is added, no seat is told and no block, note or list, nor a told-only seat's `read`, differs; with the same messages in any order, or none, nothing is recorded", () => {
  const { knowledge, project, home, at, decide, call, read, turn } = rooms();
  const said = turn("sup-1", ["Two reviews.", "Of two families."], () => {});
  const topic = "review";
  const rule = { topic, statement: "Every change gets two reviews.", detail: "Of two families." };
  const sort = turn("sup-1", ["Sort the decisions."], () => {
    decide("sup-1", { topic, statement: "Every change gets a review." });
    decide("sup-1", rule);
    at.now += MINUTE;
    decide("sup-1", { topic: "branch", statement: "Each branch is named for its task." });
  });
  const block = (role: string) => knowledge.blockFor(project, role)!;
  const laid = () => [
    ...[LEAD, SUPERVISOR].map((role) => [block(role).text, notesOf(block(role))]),
    ...["lead-1", "sup-1"].map((agent) => call(agent, { do: "list" }).inForce),
    read("lead-1", { topic }).line,
  ];
  const rows = () => {
    const store = new DatabaseSync(join(home, "decisions", "decisions.db"), { readOnly: true });
    try {
      return store
        .prepare("SELECT * FROM decisions ORDER BY id")
        .all()
        .map((row) => ({ ...(row as Record<string, unknown>) }));
    } finally {
      store.close();
    }
  };
  const [before, had] = [laid(), rows()];
  let followed = 0;
  knowledge.follow.decided = () => void (followed += 1);
  at.now += 2 * 24 * 60 * MINUTE;
  const both = [`${said}#0`, `${said}#1`];
  const messages = () => read("sup-1", { topic }).turn.messages.map((one: Answer) => one.address);
  assert.deepEqual(messages(), [`${sort}#0`]);
  for (const named of [[both[0]], both]) {
    assert.deepEqual(decide("sup-1", { ...rule, said: named }), {
      state: "active",
      kind: RULE,
      topic,
      version: 2,
      whose: OWNER,
      line: "Recorded: the messages its words come from; the decision stands as v2.",
    });
    assert.deepEqual(messages(), named);
  }
  for (const again of [[...both].reverse(), [], undefined])
    assert.equal(decide("sup-1", { ...rule, said: again }).state, "unchanged", JSON.stringify(again));
  const kept = JSON.stringify(both);
  assert.deepEqual(
    rows(),
    had.map((row) => (row.version === 2 ? { ...row, said: kept } : row)),
  );
  assert.deepEqual(laid(), before);
  assert.equal(followed, 0);
  assert.deepEqual(read("sup-1", { topic, version: 1 }).turn.messages, [
    { address: `${sort}#0`, text: "Sort the decisions." },
  ]);
  knowledge.close();
});

test("past the record's days the sweep leaves the messages a decision in force names; once it is replaced they go, and that version says so for each in one line, to `read` and to the panel", () => {
  const { knowledge, project, at, decide, read, turn } = rooms();
  const said = turn("sup-1", ["Two reviews."], () => {});
  const other = turn("sup-1", ["Good work."], () => {});
  const rule = { topic: "review", statement: "Every change gets two reviews." };
  turn("sup-1", ["Sort the decisions."], () => decide("sup-1", { ...rule, said: [`${said}#0`] }));
  at.now += 61 * 24 * 60 * MINUTE;
  knowledge.expire([]);
  const view = (address: string) =>
    (knowledge.actKnowledge("sup-1", { do: "view", address }) as Answer).entries.map((one: Answer) => one.text);
  assert.deepEqual(view(`${other}#0`), [], "the record was not swept");
  assert.equal(read("sup-1", { topic: "review" }).turn.messages[0].text, "Two reviews.");
  decide("sup-1", { ...rule, statement: "Every change gets a review." });
  knowledge.expire([]);
  assert.deepEqual(read("sup-1", { topic: "review", version: 1 }).turn.messages, [
    {
      address: `${said}#0`,
      none: "the record holds no such message: it is past the record's days or size, or was never kept",
    },
  ]);
  const [ended] = knowledge.decisionsAt(project, true).endedList;
  assert.deepEqual(knowledge.messagesOf(ended, null), { named: [{ address: `${said}#0`, none: "gone" }] });
  knowledge.close();
});

test("a named message is said to be another seat's to a recorder who may not read its turn, and at hand no more while the record that holds it is off", () => {
  const { knowledge, is, decide, read, turn } = rooms();
  const said = turn("sup-1", ["Two reviews."], () => {});
  decide("sup-1", { topic: "review", statement: "Every change gets two reviews.", said: [`${said}#0`] });
  const none = (agent: string) => read(agent, { topic: "review" }).turn.messages[0].none;
  assert.equal(none("sup-2"), "it lies in a turn that is not yours to read");
  is.record = false;
  assert.equal(none("sup-1"), "the record is off where it is kept");
  knowledge.close();
});

test("a decisions store of the layout before this one, with rows in force and replaced, opened twice, keeps each row, none naming a message, its line as it was", () => {
  const { project, home } = rooms();
  const layout = join(home, "layout");
  mkdirSync(layout);
  for (const script of ["V1__layout.sql", "V2__detail.sql", "V3__whose.sql"])
    cpSync(join(SQL_DIR, "decisions", script), join(layout, script));
  const dir = join(home, "decisions");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "decisions.db");
  new Sqlite(file, { busyTimeoutMs: 1000, scripts: layout, name: "the old store" }).close();
  const old = new DatabaseSync(file);
  const scope = `project:${project}`;
  old
    .prepare(
      `INSERT INTO decisions (id, action, scope_key, topic, statement, whose, version, state, recorded_by, supersedes, reason, created_at, closed_at)
         VALUES (1, 'decide', ?1, 'review', 'Every change gets a review.', ?2, 1, 'superseded', 'sup-1', NULL, '', '2026-11-01T00:00:00.000Z', '2026-11-02T00:00:00.000Z'),
           (2, 'decide', ?1, 'review', 'Every change gets two reviews.', ?2, 2, 'active', 'sup-1', 1, '', '2026-11-02T00:00:00.000Z', NULL)`,
    )
    .run(scope, OWN);
  old.exec("UPDATE decisions SET superseded_by = 2 WHERE id = 1");
  const rows = old.prepare("SELECT * FROM decisions ORDER BY id").all();
  old.close();
  for (const time of ["first", "second"]) {
    const store = new DecisionStore(dir, 1000);
    const now = store.inForce(scope, "review")!;
    assert.deepEqual([now.version, now.said], [2, []], time);
    assert.deepEqual(store.versionBefore(now.id, 1)?.said, [], time);
    store.close();
    const opened = new DatabaseSync(file, { readOnly: true });
    const columns = Object.keys(rows[0]).join(", ");
    assert.deepEqual(opened.prepare(`SELECT ${columns} FROM decisions ORDER BY id`).all(), rows, time);
    opened.close();
  }
});
