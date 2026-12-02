import { PROJECT, registerProject } from "./support/room";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { turnOf, type TestSeat } from "./support/seats";
import { MailStore } from "../server/coordination/store";
import { PROJECT_FILES } from "../server/paths";
import shipped from "../paseo/policy.json";

/** A Lead's report of the finish that holds its first turn on the brief a seat wrote starts the reader's turn, with the timeline on and work going on under the Lead; a Lead the room opened on a handoff, or a person opened, sends its first report quiet. Through the room's own turn ends and the Supervisor's real openings, each host prompt read on its own. */

let home = "";
const { call, context, inBackground, rotatable, seat, turnEnds } = pluginRoom(
  ["claude-supervisor", "claude-lead", "claude-peer", "codex-scribe"],
  {
    policy: (policy) => Object.assign(policy.timeline, { mode: "on" }),
    before: () => {
      home = registerProject(PROJECT, "plan");
    },
  },
);

/** A turn of `who` begins. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** Words longer than quiet mail is shown, ending with `last`. */
const plan = (last: string) =>
  `${"I split the parser into a lexer and a streaming reader. ".repeat(Math.ceil((shipped.mail.quietChars * 2) / 56))}${last}`;

let made = 0;
/** A Supervisor and a Lead it opened, with a Peer the Lead opened at work in a turn of its own, so that the Lead does not come to rest. */
async function opened(): Promise<{ supervisor: TestSeat; lead: TestSeat; peer: TestSeat }> {
  const n = (made += 1);
  const supervisor = await seat(`sup-plan-${n}`, "claude-supervisor", null, "[Supervisor] plan");
  const lead = await seat(`lead-plan-${n}`, "claude-lead", supervisor.agent.id, "[Lead] parser");
  const peer = await working(lead, `peer-plan-${n}`);
  return { supervisor, lead, peer };
}

/** A Peer of `lead` at work in a turn. */
async function working(lead: TestSeat, id: string): Promise<TestSeat> {
  const peer = await seat(id, "claude-peer", lead.agent.id, "[Peer] lexer");
  await startTurn(peer, `${id}-t1`);
  return peer;
}

/** The last report `lead` sent up, as the project's mail store holds it: its id, and whether its delivery to `to` is quiet and where it stands. */
function reportOf(lead: TestSeat, to: TestSeat): { id: number; quiet: boolean; state: string | undefined } {
  const store = new MailStore(join(home, PROJECT_FILES.mail), 2000);
  try {
    const sent = store.sent(lead.agent.id, 20).filter((mail) => mail.signal === "TURN ENDED");
    assert.ok(sent.length > 0, "the Lead sent no report");
    const last = sent.reduce((newest, mail) => (mail.id > newest.id ? mail : newest));
    const delivery = store.deliveries(last.id).find((one) => one.seat === to.agent.id);
    return { id: last.id, quiet: delivery?.quiet === true, state: delivery?.state };
  } finally {
    store.close();
  }
}

/** The opening of the Supervisor's turn that holds mail `id`, whole: the mail's block, from its tag to the next. */
function openingWith(supervisor: TestSeat, id: number): string {
  const opening = supervisor.inbox.find((text) => text.includes(`<mail id="${id}"`));
  assert.ok(opening, `no opening of the Supervisor's turns holds mail ${id}`);
  return opening.split(/(?=<mail id=")/).find((block) => block.startsWith(`<mail id="${id}"`))!;
}

test("with the timeline on and a Peer at work, the report of a Lead's first turn on the brief its Supervisor wrote starts the Supervisor's turn, whole", async () => {
  const { supervisor, lead } = await opened();
  const last = "Next: the lexer's tests, then the reader.";
  await turnEnds(lead, plan(last));
  assert.equal(supervisor.inbox.length, 1, "the plan did not start the Supervisor's turn");
  const report = reportOf(lead, supervisor);
  assert.equal(report.quiet, false);
  const block = openingWith(supervisor, report.id);
  assert.ok(block.includes(last), "the plan was not whole in the Supervisor's opening");
  assert.doesNotMatch(block, /\[cut at /);
});

test("the report of a Lead's first turn on its brief comes to a Supervisor in a turn at that turn's end, whole", async () => {
  const { supervisor, lead } = await opened();
  await startTurn(supervisor, "sup-busy");
  const last = "Next: the reader, once the lexer passes.";
  await turnEnds(lead, plan(last));
  assert.equal(supervisor.inbox.length, 0, "the report cut into the Supervisor's turn");
  await turnEnds(supervisor, "Looked at the store.");
  assert.equal(supervisor.inbox.length, 1, "the plan did not open the Supervisor's next turn");
  assert.ok(openingWith(supervisor, reportOf(lead, supervisor).id).includes(last));
});

test("a Lead's first finish that gathers a second turn its Supervisor's mail opened still sends its report as the plan: it starts the Supervisor's turn", async () => {
  const { supervisor, lead } = await opened();
  inBackground(lead);
  await turnEnds(lead, "I read the brief; the build runs in the background.");
  await supervisor.mail({ to: lead.agent.id, now: true, subject: "the reader", body: "Keep the reader streaming." });
  inBackground(lead, false);
  const last = "The reader streams; the lexer comes first.";
  await turnEnds(lead, plan(last));
  assert.equal(supervisor.inbox.length, 1, "the finish that holds the brief's turn went up quiet");
  assert.ok(openingWith(supervisor, reportOf(lead, supervisor).id).includes(last));
});

test("a Lead the room opened on a handoff sends the report of its first turn quiet, while work goes on under it", async () => {
  const { supervisor, lead } = await opened();
  await turnEnds(lead, "I read the brief; the Peer writes the lexer.");
  await turnEnds(supervisor, "Read the plan.");
  const successor = rotatable(lead, PROJECT);
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the parser\nPROGRESS: the lexer is in hand\nBLOCKERS: none");
  const next = successor();
  assert.ok(next, "the room started no successor");
  await working(next, `peer-plan-handed-${made}`);
  const seen = supervisor.inbox.length;
  await turnEnds(next, "Took over: the lexer is in hand, the reader is next.");
  const report = reportOf(next, supervisor);
  assert.equal(report.quiet, true, "a successor's first report was taken for a plan");
  assert.equal(report.state, "queued");
  assert.equal(supervisor.inbox.length, seen);
});

test("a Lead a person opened, adopted by a Supervisor, sends the report of its first turn quiet, while work goes on under it", async () => {
  const n = (made += 1);
  const supervisor = await seat(`sup-plan-own-${n}`, "claude-supervisor", null, "[Supervisor] plan");
  const lead = await seat(`lead-plan-own-${n}`, "claude-lead", null, "[Lead] parser");
  await supervisor.adopt(lead.agent.id);
  await working(lead, `peer-plan-own-${n}`);
  const seen = supervisor.inbox.length;
  await turnEnds(lead, "I split the parser as the person asked.");
  const report = reportOf(lead, supervisor);
  assert.equal(report.quiet, true, "the first report of a Lead a person opened was taken for a plan");
  assert.equal(report.state, "queued");
  assert.equal(supervisor.inbox.length, seen);
});
