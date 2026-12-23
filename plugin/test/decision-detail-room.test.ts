import { ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, mock, test } from "node:test";
import bounds from "../shared/knowledge.json";
import mailConfig from "../shared/mail.json";
import { capabilitiesOf, hookNoteChars } from "../shared/harness";
import { roomProjectDir } from "../server/orchestration/registry";
import { decisionsOn, pluginRoom } from "./support/plugin";
import { projectFolder, turnOf, type TestSeat } from "./support/seats";
import { BRIEF, prompt } from "./support/timeline";

/** An open seat is told the decisions in force with their details as notes in order, the lines first, each whole on a carrier that has room for it and the rest owed to the next, counted on its record. */

const { seat, endTurn, turnEnds, history, call, context, startsSeats, deliverWaits, restart, refusesSend } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "codex-lead"],
  {
    timers: "clock",
    policy: decisionsOn,
    before: () => {
      const table = join(ROOM_HOME, "room", "models.json");
      const models = JSON.parse(readFileSync(table, "utf8"));
      models.seats.lead.alternatives = [{ provider: "codex-lead/gpt-6", thinking: "default" }];
      writeFileSync(table, JSON.stringify(models));
    },
  },
);

const settle = async () => {
  for (let waited = 0; waited < 10; waited += 1) await new Promise((resolve) => setTimeout(resolve, 10));
};
const LINES = "## Decisions in force";
let turns = 0;

/** A detail of one line that a prompt lays in `size` characters. */
const sized = (size: number, mark: string) => mark.repeat(size - "\n  | ".length);

/** The detail `sized(size, mark)` whole: a run of its mark neither longer nor shorter. */
const whole = (size: number, mark: string) => new RegExp(`(?<!${mark})${mark}{${sized(size, mark).length}}(?!${mark})`);

/** Some of a detail made of `mark`. */
const of = (mark: string) => new RegExp(`${mark}{100}`);

/** Any detail of `twoDetails`, the newer `n`, the older `o`. */
const EITHER = /n{100}|o{100}/;

/** The lines, the line above their heading naming how many notes of details follow. */
const linesThen = (notes: number) => new RegExp(`\\b${notes}\\b[^\\n]*\\n${LINES}`);

/** The count "note `at` of `all`" a note of a block carries. */
const counted = (at: number, all: number) => new RegExp(`\\b${at} of ${all}\\b`);

/** A turn a person opens in `who`, in which it makes each decisions call, a rule's `decide` unless it says otherwise. */
async function records(who: TestSeat, calls: Record<string, unknown>[]): Promise<string[]> {
  const turnId = `records-${(turns += 1)}`;
  await call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
  const answers: string[] = [];
  for (const args of calls)
    answers.push(
      await who.call("seatwork_decisions", {
        do: "decide",
        whose: bounds.decide.byOwner,
        kind: bounds.decide.ruleKind,
        ...args,
      }),
    );
  await endTurn(
    who,
    [
      { type: "user_message", text: "the rules" },
      { type: "assistant_message", text: "Recorded." },
    ],
    turnId,
  );
  await settle();
  return answers;
}

/** A turn a person opens in `who`, left running. */
async function opens(who: TestSeat): Promise<string> {
  const turnId = `opens-${(turns += 1)}`;
  await call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
  return turnId;
}

/** The turn `turn` of `who` ends with a word of its own. */
async function ends(who: TestSeat, turn: string): Promise<void> {
  await endTurn(who, [{ type: "assistant_message", text: "Done." }], turn);
  await settle();
}

/** The note the room's hook gives `who` at a shell call in `folder`, held to the bound its CLI's hook carries; "" for none. */
async function noted(who: TestSeat, folder: string, cli = "claude"): Promise<string> {
  const answer = await who.hook("Bash", { command: "ls" }, folder, cli);
  if (!answer) return "";
  const note = JSON.parse(answer).hookSpecificOutput.additionalContext as string;
  assert.ok(note.length <= hookNoteChars(capabilitiesOf(cli as never)), `${note.length} characters on a ${cli} hook`);
  return note;
}

/** The text `from` mails `to`, as the turn it opens begins. */
async function mailed(from: TestSeat, to: TestSeat, body: string, files?: string[]): Promise<string> {
  await from.mail({ to: to.agent.id, subject: body.slice(0, 20), body, needs: "nothing", ...(files ? { files } : {}) });
  await settle();
  return to.inbox.at(-1)!;
}

/** Minutes pass on the room's clock, its minute's pass running each. */
async function passes(minutes: number): Promise<void> {
  for (let minute = 0; minute < minutes; minute += 1) {
    mock.timers.tick(60_000);
    for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  }
  await settle();
}

/** A statement long enough that the lines of two rules and the longest detail pass what a hook's note carries. */
const long = (words: string) => `${words} ${"w".repeat(bounds.decide.statementChars - words.length - 2)}.`;

/** A Supervisor and a Lead of a new project, the Supervisor having recorded two rules with long statements whose details are laid, the newer `newer` long, the older `older`. */
async function twoDetails(name: string, lead = "claude-lead", newer = bounds.decide.detailChars, older = 6000) {
  const folder = projectFolder(name);
  const supervisor = await seat(`sup-${name}`, "claude-supervisor", null, `[Supervisor] ${name}`, folder);
  const seated = await seat(`lead-${name}`, lead, supervisor.agent.id, `[Lead] ${name}`, folder);
  await records(supervisor, [
    { topic: "older rule", statement: long("The older rule holds"), detail: sized(older, "o") },
    { topic: "newer rule", statement: long("The newer rule holds"), detail: sized(newer, "n") },
  ]);
  return { folder, supervisor, lead: seated };
}

before(() => passes(1));

for (const cli of ["claude", "codex"])
  test(`a ${cli} Lead whose turn a person opens after two rules with long details were recorded is given the lines at its first shell call, then each detail, newest first, at a later one, each whole and once`, async () => {
    const { folder, lead } = await twoDetails(`detail-typed-${cli}`, `${cli}-lead`);
    await opens(lead);
    const lines = await noted(lead, folder, cli);
    assert.ok(lines.includes(LINES), lines.slice(0, 200));
    assert.match(lines, linesThen(2));
    assert.doesNotMatch(lines, EITHER);
    assert.match(
      lines,
      /newer-rule: The newer rule holds w+\. \(since [^;]+; v1; detail \d+ chars: do=read scope=project kind=rule topic=newer-rule\)/,
    );
    const second = await noted(lead, folder, cli);
    assert.deepEqual([counted(2, 3).test(second), whole(bounds.decide.detailChars, "n").test(second)], [true, true]);
    assert.doesNotMatch(second, /## Decisions in force|o{100}/);
    const third = await noted(lead, folder, cli);
    assert.deepEqual([counted(3, 3).test(third), whole(6000, "o").test(third)], [true, true]);
    assert.doesNotMatch(third, /## Decisions in force|n{100}/);
    assert.equal(await noted(lead, folder, cli), "", "told twice");
  });

test("a turn that opens by mail whose first mail leaves the notes too little room carries those that fit, in order, and the next opening the rest", async () => {
  const { folder, supervisor, lead } = await twoDetails("detail-opening");
  const each = Math.floor((mailConfig.deliveryChars - 4000) / mailConfig.namedMost);
  let deep = folder;
  while (deep.length < each - 150) deep = join(deep, "d".repeat(Math.min(200, each - 150 - deep.length)));
  mkdirSync(deep, { recursive: true });
  const files = Array.from({ length: mailConfig.namedMost }, (_, at) => {
    const file = join(deep, `${at}`.padStart(each - deep.length - 1, "x"));
    writeFileSync(file, "");
    return file;
  });
  const first = await mailed(supervisor, lead, "Read these files.", files);
  assert.ok(first.length <= mailConfig.deliveryChars, `${first.length} characters`);
  assert.match(first, linesThen(2));
  assert.doesNotMatch(first, EITHER);
  const next = await mailed(supervisor, lead, "And then the parser.");
  assert.doesNotMatch(next, /## Decisions in force/, "the lines were told again");
  assert.match(next, /\b2 of 3\b[\s\S]*n{100}[\s\S]*\b3 of 3\b[\s\S]*o{100}/);
  assert.doesNotMatch(await mailed(supervisor, lead, "Then the printer."), /<knowledge>/, "told twice");
});

test("a list answer that leaves less than the notes owed beside it within one delivery carries none of them, and the next shell call carries the lines", async () => {
  const folder = projectFolder("detail-list");
  const hq = await seat("hq-detail-list", "claude-hq", null, "[HQ] list", roomProjectDir());
  const supervisor = await seat("sup-detail-list", "claude-supervisor", null, "[Supervisor] list", folder);
  const statement = (at: number) => `${at} ${"r".repeat(bounds.decide.statementChars - 3)}`;
  await records(
    hq,
    Array.from({ length: 84 }, (_, at) => ({ scope: "room", topic: `room rule ${at}`, statement: statement(at) })),
  );
  await opens(supervisor);
  const listed = await supervisor.call("seatwork_decisions", { do: "list" });
  assert.ok(listed.length <= mailConfig.deliveryChars, `${listed.length} characters`);
  assert.equal(JSON.parse(listed).notices, undefined, "a note went past one delivery");
  assert.match(await noted(supervisor, folder), /## Decisions in force/);
});

test("the seat that recorded a decision is told nothing of it where its call laid no other detail, and is told the block where its withdrawal laid an older detail in its prompt's block", async () => {
  const folder = projectFolder("detail-recorder");
  const supervisor = await seat("sup-detail-recorder", "claude-supervisor", null, "[Supervisor] recorder", folder);
  const longest = bounds.decide.detailChars;
  await records(supervisor, [
    { topic: "oldest rule", statement: "The oldest rule holds.", detail: sized(longest, "a") },
  ]);
  await opens(supervisor);
  assert.equal(await noted(supervisor, folder), "", "told what it recorded");
  await records(supervisor, [
    { topic: "middle rule", statement: "The middle rule holds.", detail: sized(longest, "b") },
    { topic: "newest rule", statement: "The newest rule holds.", detail: sized(longest, "c") },
  ]);
  await opens(supervisor);
  assert.equal(await noted(supervisor, folder), "", "told what it recorded");
  await records(supervisor, [{ do: "withdraw", topic: "newest rule", reason: "The owner dropped the rule." }]);
  await opens(supervisor);
  assert.match(await noted(supervisor, folder), linesThen(2));
  assert.match(await noted(supervisor, folder), /\b2 of 3\b[\s\S]*b{100}/);
  assert.match(await noted(supervisor, folder), /\b3 of 3\b[\s\S]*a{100}/);
});

test("a rule decided again without its detail reaches an open Lead as lines alone, its line no longer marked", async () => {
  const folder = projectFolder("detail-dropped");
  const supervisor = await seat("sup-detail-dropped", "claude-supervisor", null, "[Supervisor] dropped", folder);
  const lead = await seat("lead-detail-dropped", "claude-lead", supervisor.agent.id, "[Lead] dropped", folder);
  const rule = { topic: "review", statement: "Every change gets a review." };
  await records(supervisor, [{ ...rule, detail: "From another family." }]);
  assert.match(await mailed(supervisor, lead, "Take the parser."), /\b2 of 2\b[\s\S]*From another family\./);
  await records(supervisor, [{ ...rule, statement: "Every change gets two reviews." }]);
  const told = await mailed(supervisor, lead, "Then the printer.");
  assert.match(told, /## Decisions in force/);
  assert.match(told, /review: Every change gets two reviews\. \(since [^;]+; v2\)\n/);
  assert.doesNotMatch(told, /From another family|\b2 of 2\b/);
});

test("a compaction after the lines were handed over, before the details, has a Lead on a CLI that keeps the page it began on told from the lines again", async () => {
  const { folder, lead } = await twoDetails("detail-compacted", "codex-lead");
  const typed = await opens(lead);
  assert.match(await noted(lead, folder, "codex"), /## Decisions in force/);
  await endTurn(
    lead,
    [
      { type: "compaction", status: "completed" },
      { type: "assistant_message", text: "still here" },
    ],
    typed,
  );
  await settle();
  await opens(lead);
  assert.match(await noted(lead, folder, "codex"), /## Decisions in force/, "a detail came before the lines");
  assert.match(await noted(lead, folder, "codex"), of("n"));
});

test("a change that makes a new block after the lines of the last were handed over starts the Lead at the new block's lines", async () => {
  const { folder, supervisor, lead } = await twoDetails("detail-new-block");
  await opens(lead);
  assert.match(await noted(lead, folder), /## Decisions in force/);
  await records(supervisor, [{ topic: "third rule", statement: "The third rule holds." }]);
  await opens(lead);
  const next = await noted(lead, folder);
  assert.match(
    next,
    /## Decisions in force[\s\S]*third-rule: The third rule holds\./,
    "a detail of the old block came first",
  );
  assert.match(await noted(lead, folder), of("n"));
});

test("a change to the room's rules, which a Lead does not read, leaves a turn that began after its project's change free to tell it that change", async () => {
  const folder = projectFolder("detail-other-scope");
  const hq = await seat("hq-detail-other", "claude-hq", null, "[HQ] other", roomProjectDir());
  const supervisor = await seat("sup-detail-other", "claude-supervisor", null, "[Supervisor] other", folder);
  const lead = await seat("lead-detail-other", "claude-lead", supervisor.agent.id, "[Lead] other", folder);
  await records(supervisor, [{ topic: "branch names", statement: "Every branch is named for its task." }]);
  await opens(lead);
  await records(hq, [{ scope: "room", topic: "push", statement: "Push through a pull request only." }]);
  assert.match(await noted(lead, folder), /branch-names: Every branch is named for its task\./);
});

test("a seat whose prompt was composed before a rule was recorded, and recorded after, is told the rule at its first shell call", async () => {
  const folder = projectFolder("detail-composed");
  const supervisor = await seat("sup-detail-composed", "claude-supervisor", null, "[Supervisor] composed", folder);
  let heard = () => {};
  const arrives = new Promise<void>((resolve) => (heard = resolve));
  const starts = startsSeats({ heard: () => arrives });
  const turn = await opens(supervisor);
  await supervisor.call("seatwork_open", { role: "lead", title: "The parser", brief: "Fix the parser." });
  await endTurn(supervisor, [{ type: "assistant_message", text: "Opened a Lead." }], turn);
  await records(supervisor, [{ topic: "late rule", statement: "The late rule holds." }]);
  heard();
  await starts[0].created;
  await settle();
  const lead = starts[0].seat!;
  assert.doesNotMatch(lead.prompt, /late-rule/, "its prompt was composed after the rule");
  await opens(lead);
  assert.match(await noted(lead, starts[0].cwd), /late-rule: The late rule holds\./);
});

/** A Lead of two rules with long details mailed while at rest, the app answering the delivery that carries their notes only once `meanwhile` ran, a minute after the delivery began; the text it was handed. */
async function heldOpening(
  name: string,
  lead: string,
  meanwhile: (seats: Awaited<ReturnType<typeof twoDetails>>) => Promise<void>,
) {
  const seats = await twoDetails(name, lead);
  let answer = () => {};
  deliverWaits.set(seats.lead.agent.id, new Promise<void>((resolve) => (answer = resolve)));
  const mailing = seats.supervisor.mail({
    to: seats.lead.agent.id,
    subject: "printer",
    body: "Then the printer.",
    needs: "nothing",
  });
  await passes(2);
  await meanwhile(seats);
  answer();
  deliverWaits.delete(seats.lead.agent.id);
  await mailing;
  await settle();
  assert.match(
    seats.lead.inbox.at(-1)!,
    /Then the printer\.[\s\S]*n{100}[\s\S]*o{100}/,
    "the delivery carried every note",
  );
  return seats;
}

test("a delivery that carried every note, answered after a shell call handed the lines over again, leaves the count where that call put it", async () => {
  const { folder, lead } = await heldOpening("detail-ack-count", "claude-lead", async ({ folder, lead }) => {
    const turn = await opens(lead);
    assert.match(await noted(lead, folder), linesThen(2));
    await ends(lead, turn);
  });
  await opens(lead);
  assert.match(await noted(lead, folder), of("n"));
});

test("a delivery that carried every note, answered after a compaction that followed a shell call's lines, counts for nothing in the new context", async () => {
  const { folder, lead } = await heldOpening("detail-ack-context", "codex-lead", async ({ folder, lead }) => {
    const turn = await opens(lead);
    assert.match(await noted(lead, folder, "codex"), /## Decisions in force/);
    await endTurn(
      lead,
      [
        { type: "compaction", status: "completed" },
        { type: "assistant_message", text: "still here" },
      ],
      turn,
    );
    await settle();
  });
  await opens(lead);
  assert.match(await noted(lead, folder, "codex"), /## Decisions in force/);
});

test("a delivery that carried every note of a block no longer in force leaves the count of the block in force where a shell call put it", async () => {
  const { folder, lead } = await heldOpening(
    "detail-ack-block",
    "claude-lead",
    async ({ folder, supervisor, lead }) => {
      await records(supervisor, [{ topic: "third rule", statement: "The third rule holds." }]);
      const turn = await opens(lead);
      assert.match(await noted(lead, folder), /third-rule: The third rule holds\./);
      await ends(lead, turn);
    },
  );
  await opens(lead);
  assert.match(await noted(lead, folder), of("n"));
});

test("a Lead's successor at a rotation is told nothing at its first shell call of the decisions its prompt was given", async () => {
  const { folder, supervisor, lead } = await twoDetails("detail-rotated");
  history(lead.agent.id).reset([prompt(BRIEF)]);
  const starts = startsSeats();
  assert.match(await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id }), /^asked lead /);
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the parser\nPROGRESS: half\nBLOCKERS: none");
  await settle();
  const successor = starts[0].seat!;
  assert.match(successor.prompt, /newer-rule: The newer rule holds/);
  await opens(successor);
  assert.equal(await noted(successor, folder), "", "told the decisions its prompt holds");
});

test("a Lead's successor whose prompt was composed before a rule was recorded, and recorded after, is told the rule at its first shell call", async () => {
  const { folder, supervisor, lead } = await twoDetails("detail-rotated-late");
  history(lead.agent.id).reset([prompt(BRIEF)]);
  let heard = () => {};
  const arrives = new Promise<void>((resolve) => (heard = resolve));
  const starts = startsSeats({ heard: () => arrives });
  assert.match(await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id }), /^asked lead /);
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the parser\nPROGRESS: half\nBLOCKERS: none");
  await records(supervisor, [{ topic: "late rule", statement: "The late rule holds." }]);
  heard();
  await starts[0].created;
  await settle();
  const successor = starts[0].seat!;
  assert.doesNotMatch(successor.prompt, /late-rule/, "its prompt was composed after the rule");
  await opens(successor);
  assert.match(await noted(successor, folder), /late-rule: The late rule holds\./);
});

test("a Lead's successor that makes its first shell call before the app says it was created, a rule recorded after its prompt was composed and before the start answered, is told the rule", async () => {
  const { folder, supervisor, lead } = await twoDetails("detail-rotated-answer");
  history(lead.agent.id).reset([prompt(BRIEF)]);
  let answer = () => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  let composed = () => {};
  const opened = new Promise<void>((resolve) => (composed = resolve));
  let heard = () => {};
  const arrives = new Promise<void>((resolve) => (heard = resolve));
  const starts = startsSeats({
    heard: () => arrives,
    answers: () => {
      composed();
      return answered;
    },
  });
  assert.match(await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id }), /^asked lead /);
  const handing = turnEnds(lead, "HANDOFF\nCURRENT TASK: the parser\nPROGRESS: half\nBLOCKERS: none");
  await opened;
  await records(supervisor, [{ topic: "late rule", statement: "The late rule holds." }]);
  answer();
  await handing;
  await settle();
  const successor = starts[0].seat!;
  assert.doesNotMatch(successor.prompt, /late-rule/, "its prompt was composed after the rule");
  await opens(successor);
  assert.match(await noted(successor, folder), /late-rule: The late rule holds\./);
  heard();
  await starts[0].created;
});

test("a Lead handed the lines before a restart of the plugin is given the next detail at its first shell call after, in a turn typed before the start's first minute", async () => {
  const { folder, lead } = await twoDetails("detail-restart");
  const turn = await opens(lead);
  assert.match(await noted(lead, folder), linesThen(2));
  await ends(lead, turn);
  await restart();
  await settle();
  await opens(lead);
  const next = await noted(lead, folder);
  assert.deepEqual([counted(2, 3).test(next), of("n").test(next), next.includes(LINES)], [true, true, false]);
});

test("a seat whose prompt was composed before a restart of the plugin, and said created after it, is told the decisions in force at its first shell call, as one whose prompt's are not known", async () => {
  const folder = projectFolder("detail-composed-restart");
  const supervisor = await seat("sup-detail-restart", "claude-supervisor", null, "[Supervisor] restart", folder);
  await records(supervisor, [{ topic: "early rule", statement: "The early rule holds." }]);
  let heard = () => {};
  const arrives = new Promise<void>((resolve) => (heard = resolve));
  const starts = startsSeats({ heard: () => arrives });
  const turn = await opens(supervisor);
  await supervisor.call("seatwork_open", { role: "lead", title: "The lexer", brief: "Fix the lexer." });
  await endTurn(supervisor, [{ type: "assistant_message", text: "Opened a Lead." }], turn);
  await restart();
  heard();
  await starts[0].created;
  await settle();
  const lead = starts[0].seat!;
  assert.match(lead.prompt, /early-rule: The early rule holds\./);
  await opens(lead);
  assert.match(await noted(lead, folder), /early-rule: The early rule holds\./);
});

test("a Lead's shell call that carries mail for now carries after it only the notes that fit what the mail leaves of the hook's note, the next at its next call", async () => {
  const folder = projectFolder("detail-after-mail");
  const supervisor = await seat("sup-detail-mail", "claude-supervisor", null, "[Supervisor] mail", folder);
  const lead = await seat("lead-detail-mail", "claude-lead", supervisor.agent.id, "[Lead] mail", folder);
  await records(supervisor, [
    { topic: "older rule", statement: "The older rule holds.", detail: sized(6000, "o") },
    { topic: "newer rule", statement: "The newer rule holds.", detail: sized(bounds.decide.detailChars, "n") },
  ]);
  refusesSend.add(lead.agent.id);
  await opens(lead);
  await supervisor.mail({
    to: lead.agent.id,
    now: true,
    subject: "order",
    body: "Answer the docs question first. ".repeat(30),
  });
  const first = await noted(lead, folder);
  assert.match(first, /Answer the docs question first\./);
  assert.match(first, linesThen(2));
  assert.doesNotMatch(first, EITHER);
  const next = await noted(lead, folder);
  assert.deepEqual([counted(2, 3).test(next), of("n").test(next), next.includes(LINES)], [true, true, false]);
  refusesSend.delete(lead.agent.id);
});

test("a list answer carries beside it only the notes that fit one delivery as the answer is returned, each counted with what returning it escapes", async () => {
  const folder = projectFolder("detail-escaped");
  const supervisor = await seat("sup-detail-escaped", "claude-supervisor", null, "[Supervisor] escaped", folder);
  const lead = await seat("lead-detail-escaped", "claude-lead", supervisor.agent.id, "[Lead] escaped", folder);
  await records(
    supervisor,
    Array.from({ length: 42 }, (_, at) => ({
      topic: `filler ${at}`,
      statement: `${at} ${"f".repeat(bounds.decide.statementChars - 3)}`,
    })),
  );
  await records(supervisor, [
    { topic: "older quotes", statement: "The older quotes hold.", detail: sized(bounds.decide.detailChars, '"') },
    { topic: "newer quotes", statement: "The newer quotes hold.", detail: sized(bounds.decide.detailChars, '"') },
  ]);
  await opens(lead);
  const answer = await lead.call("seatwork_decisions", { do: "list" });
  assert.ok(answer.length <= mailConfig.deliveryChars, `${answer.length} characters`);
  const { notices } = JSON.parse(answer) as { notices?: string[] };
  assert.match(notices?.join("\n") ?? "", counted(2, 3));
  assert.doesNotMatch(notices?.join("\n") ?? "", counted(3, 3));
});

test("a Supervisor owed a room rule it was not told, that records a rule of its project, is told the block with both: its call credits it with nothing", async () => {
  const folder = projectFolder("detail-owed-recorder");
  const hq = await seat("hq-detail-owed", "claude-hq", null, "[HQ] owed", roomProjectDir());
  const supervisor = await seat("sup-detail-owed", "claude-supervisor", null, "[Supervisor] owed", folder);
  await records(hq, [{ scope: "room", topic: "push rule", statement: "Push through a pull request only." }]);
  const answers = await records(supervisor, [
    { topic: "branch rule", statement: "Every branch is named for its task." },
  ]);
  await opens(supervisor);
  const told = [...answers, await noted(supervisor, folder)].join("\n");
  assert.match(told, /push-rule: Push through a pull request only\./);
});

test("a Supervisor handed the block in force on a tool's answer, whose very next call records a rule, is credited with it: owed nothing of what it recorded at its next turn", async () => {
  const folder = projectFolder("detail-told-recorder");
  const other = await seat("sup-detail-told-other", "claude-supervisor", null, "[Supervisor] other", folder);
  const supervisor = await seat("sup-detail-told", "claude-supervisor", null, "[Supervisor] told", folder);
  await records(other, [{ topic: "merge rule", statement: "Merge only what the checks passed." }]);
  const turn = await opens(supervisor);
  const read = JSON.parse(
    await supervisor.call("seatwork_decisions", {
      do: "read",
      kind: bounds.decide.ruleKind,
      scope: "project",
      topic: "merge-rule",
    }),
  ) as {
    notices?: string[];
  };
  assert.match(read.notices?.join("\n") ?? "", /merge-rule: Merge only what the checks passed\./);
  await supervisor.call("seatwork_decisions", {
    do: "decide",
    whose: bounds.decide.byOwner,
    kind: bounds.decide.ruleKind,
    topic: "branch rule",
    statement: "Every branch is named for its task.",
  });
  await ends(supervisor, turn);
  await opens(supervisor);
  assert.equal(await noted(supervisor, folder), "", "owed the block it had just recorded");
});
