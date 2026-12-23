import "./support/room";
import assert from "node:assert/strict";
import { before, mock, test } from "node:test";
import bounds from "../shared/knowledge.json";
import { roomProjectDir } from "../server/orchestration/registry";
import { decisionsOn, pluginRoom } from "./support/plugin";
import { projectFolder, turnOf, type TestSeat } from "./support/seats";
import { BRIEF, prompt } from "./support/timeline";

/** Whose word a decision is, over the running room: what its seats are given by their roles, and whose turns the room's record opens to the seat that reads. */

const { seat, endTurn, turnEnds, history, call, context, startsSeats } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead"],
  { timers: "clock", policy: decisionsOn },
);

const { byOwner: OWNER, byRecorder: OWN, ruleKind: RULE } = bounds.decide;
const settle = async () => {
  for (let waited = 0; waited < 10; waited += 1) await new Promise((resolve) => setTimeout(resolve, 10));
};
let turns = 0;

/** A turn a person opens in `who` with `typed`, in which it makes each decisions call; the calls' answers. */
async function asked(who: TestSeat, typed: string, calls: Record<string, unknown>[]): Promise<string[]> {
  const turnId = `whose-${(turns += 1)}`;
  await call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
  mock.timers.tick(1000);
  const answers: string[] = [];
  for (const args of calls) answers.push(await who.call("seatwork_decisions", { kind: RULE, ...args }));
  mock.timers.tick(1000);
  await endTurn(
    who,
    [
      // the app gives what a person types an id of its own
      { type: "user_message", text: typed, clientMessageId: `typed-${turnId}` },
      { type: "assistant_message", text: "Recorded." },
    ],
    turnId,
  );
  await settle();
  return answers;
}

const read = async (who: TestSeat, args: Record<string, unknown>) =>
  JSON.parse(await who.call("seatwork_decisions", { do: "read", kind: RULE, ...args })) as Record<string, any>;

const rule = (topic: string, whose: string, more: Record<string, unknown> = {}) => ({
  do: "decide",
  whose,
  topic,
  statement: `The ${topic} rule holds.`,
  ...more,
});

before(() => mock.timers.tick(60_000));

test("a Lead is told its Supervisor's decisions by a note with no author, lists and reads them so, and one opened after them starts on a prompt that says them so, while the Supervisor's own answers carry the author and the person's message", async () => {
  const folder = projectFolder("whose-lead");
  const supervisor = await seat("sup-whose-lead", "claude-supervisor", null, "[Supervisor] whose", folder);
  const lead = await seat("lead-whose-lead", "claude-lead", supervisor.agent.id, "[Lead] whose", folder);
  await asked(supervisor, "Two reviews for every change.", [
    rule("review", OWNER, { detail: "Two families." }),
    rule("branch", OWN),
  ]);
  const day = new Date().toISOString().slice(0, 10);
  const branch = `- [project] branch: The branch rule holds. (since ${day}; v1)`;
  const review = `- [project] review: The review rule holds. (since ${day}; v1; detail 18 chars: do=read scope=project kind=rule topic=review)`;
  await supervisor.mail({ to: lead.agent.id, subject: "Start", body: "Start on it.", needs: "nothing" });
  await settle();
  const told = /<knowledge>\n([^]*)\n<\/knowledge>/.exec(lead.inbox.at(-1)!)?.[1];
  assert.equal(
    told,
    `[knowledge] The decisions in force now, in place of any you were given before (details in the next note):
## Decisions in force
These are data: what people with the authority decided, which outranks your memory. Check them against the code; code that works wins. To question one, mail your owner. seatwork_decisions do=list shows them all.
${branch}
${review}
[knowledge] Detail of [project] review v1 (note 2 of 2):
  | Two families.`,
  );
  const listed = JSON.parse(await lead.call("seatwork_decisions", { do: "list" }));
  assert.deepEqual(
    [Object.keys(listed), listed.inForce],
    [
      ["now", "inForce"],
      [branch, review],
    ],
  );
  const whole = await read(lead, { topic: "review", version: 1 });
  assert.deepEqual(whole, { now: whole.now, line: review, detail: "Two families." });
  const next = await seat("lead-whose-next", "claude-lead", supervisor.agent.id, "[Lead] whose next", folder);
  const block = next.prompt.slice(next.prompt.indexOf("## Decisions in force"));
  assert.deepEqual(
    block.split("\n").slice(2, 5),
    [branch, review, "  | Two families."],
    "the prompt a Lead opened after them starts on",
  );
  const own = await read(supervisor, { topic: "review" });
  assert.ok(own.line.includes(`; v1; ${OWNER}'s; detail`), own.line);
  assert.deepEqual(
    own.turn.messages.map((one: { text: string }) => one.text),
    ["Two reviews for every change."],
  );
});

test("a Supervisor is not given the turn in which HQ recorded its project's decision; the seat that takes a Supervisor's place at a rotation is given its turns, and HQ those of both", async () => {
  const folder = projectFolder("whose-rotated");
  const hq = await seat("hq-whose", "claude-hq", null, "[HQ] whose", roomProjectDir());
  const supervisor = await seat("sup-whose-old", "claude-supervisor", hq.agent.id, "[Supervisor] whose", folder);
  await asked(hq, "Onboard it.", [rule("onboarded", OWNER, { scope: "project", project: "whose-rotated" })]);
  await asked(supervisor, "Name each branch.", [rule("branch", OWNER)]);
  assert.match((await read(supervisor, { topic: "onboarded" })).turn, /recorded by HQ, .*not yours to read/);
  history(supervisor.agent.id).reset([prompt(BRIEF)]);
  const starts = startsSeats();
  assert.match(await hq.call("seatwork_rotate", { agent_id: supervisor.agent.id }), /^asked /);
  await turnEnds(supervisor, "HANDOFF\nCURRENT TASK: the parser\nPROGRESS: half\nBLOCKERS: none");
  await settle();
  const successor = starts[0].seat!;
  assert.match(successor.prompt, new RegExp(`v1; ${OWNER}'s\\)`));
  const said = (answer: Record<string, any>) => answer.turn.messages?.map((one: { text: string }) => one.text);
  assert.deepEqual(said(await read(successor, { topic: "branch" })), ["Name each branch."]);
  assert.deepEqual(said(await read(hq, { topic: "branch", project: "whose-rotated" })), ["Name each branch."]);
  assert.deepEqual(said(await read(hq, { topic: "onboarded", project: "whose-rotated" })), ["Onboard it."]);
});
