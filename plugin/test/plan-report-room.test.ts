import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { turnOf, type TestSeat } from "./support/seats";
import { MailStore } from "../server/coordination/store";
import { PROJECT_FILES } from "../server/paths";
import shipped from "../paseo/policy.json";

/** A Lead's report of the finish that holds its first turn on the brief a seat wrote, or of new work the seat above gave it once its work closed, starts the reader's turn, with the timeline on and work going on under the Lead; any other report while work goes on goes quiet, and the signal a seat's last finish ended with outlives a restart. Through the room's own turn ends and the Supervisor's real openings, each host prompt read on its own. */

let home = "";
const { call, client, context, endTurn, fails, inBackground, refusesSend, restart, rotatable, seat, turnEnds } =
  pluginRoom(["claude-supervisor", "claude-lead", "claude-peer", "codex-scribe"], {
    policy: (policy) => {
      Object.assign(policy.timeline, { mode: "on" });
      // a service error is tried again at the next minute's sweep
      policy.room.recovery.delaysSeconds = [0, 0, 0];
    },
    timers: "minute",
    before: () => {
      home = registerProject(PROJECT, "plan");
    },
  });

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** What the room keeps of each seat's last finish, as its file holds it. */
const kept = (): Record<string, unknown> => JSON.parse(readFileSync(join(ROOM_HOME, "finishes-left.json"), "utf8"));

/** A seat the app archived: no longer listed, and the room told. */
async function archived(who: TestSeat): Promise<void> {
  const handle = client.agents.ref(who.agent.id) as { current(): object };
  const now = handle.current.bind(handle);
  Object.assign(handle, { current: () => ({ ...now(), archivedAt: new Date().toISOString() }) });
  await call("agent.archive.after", { agent: who.agent, archivedAt: new Date().toISOString() }, context);
}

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

/** A Supervisor and a Lead it opened that read its brief, its plan read, then closed its work with a DONE its Supervisor read: no seat under the Lead at work. */
async function closed(name: string): Promise<{ supervisor: TestSeat; lead: TestSeat }> {
  const supervisor = await seat(`sup-closed-${name}`, "claude-supervisor", null, "[Supervisor] plan");
  const lead = await seat(`lead-closed-${name}`, "claude-lead", supervisor.agent.id, "[Lead] parser");
  await turnEnds(lead, "I read the brief; the parser is next.");
  await turnEnds(supervisor, "Read the plan.");
  await startTurn(lead, `done-${name}`);
  await lead.mail({ to: "owner", signal: "DONE", subject: "the parser", body: "Merged; 41 of 41 tests pass." });
  await turnEnds(lead, "The parser is done.");
  await turnEnds(supervisor, "Read the DONE.");
  return { supervisor, lead };
}

/** A turn of `lead` that sets a wake-up, so that it does not come to rest, and ends with `text`. */
async function goesOn(lead: TestSeat, turnId: string, text: string): Promise<void> {
  await startTurn(lead, turnId);
  await lead.mail({ action: "wake", in_minutes: 60, note: "look at the export" });
  await turnEnds(lead, text);
}

/** The Supervisor mails `lead` new work, which opens the Lead's turn. */
const newWork = (supervisor: TestSeat, lead: TestSeat) =>
  supervisor.mail({ to: lead.agent.id, subject: "the export", body: "Add a CSV export of the orders." });

/** A Peer of `lead` reports, which opens the Lead's turn. */
async function peerReports(lead: TestSeat, id: string): Promise<void> {
  const peer = await seat(id, "claude-peer", lead.agent.id, "[Peer] lexer");
  await turnEnds(peer, "The lexer handles nested quotes now.");
}

/** The room's notice that a Peer of `lead` is out of quota, which asks nothing, opens the Lead's turn. */
async function noticeOpens(lead: TestSeat, id: string): Promise<void> {
  const peer = await seat(id, "claude-peer", lead.agent.id, "[Peer] lexer");
  const before = lead.inbox.length;
  await fails(peer, "You've hit your session limit · resets 10:10pm (Asia/Ho_Chi_Minh)");
  assert.equal(lead.inbox.length, before + 1, "the room's notice did not open the Lead's turn");
}

test("after a DONE, mail from the Supervisor opens a turn whose report starts the Supervisor's turn, whole; the Lead's next report while its work goes on is quiet", async () => {
  const { supervisor, lead } = await closed("asked");
  const seen = supervisor.inbox.length;
  await newWork(supervisor, lead);
  const last = "First the export's columns, then its writer.";
  await goesOn(lead, "asked-1", plan(last));
  assert.equal(supervisor.inbox.length, seen + 1, "the plan for new work did not start the Supervisor's turn");
  assert.ok(openingWith(supervisor, reportOf(lead, supervisor).id).includes(last));
  await turnEnds(supervisor, "Read the plan for the export.");
  await goesOn(lead, "asked-2", "The export's columns are set.");
  const next = reportOf(lead, supervisor);
  assert.equal(next.quiet, true, "a report while the new work goes on started the Supervisor's turn");
  assert.equal(next.state, "queued");
});

test("after a DONE, mail from the Supervisor handed into a running turn, by the app's send or at the Lead's next tool call, makes the report of that turn's finish start the Supervisor's turn, also where the finish gathers a later turn", async () => {
  for (const by of ["send", "hook", "gathered"]) {
    const { supervisor, lead } = await closed(`cut-in-${by}`);
    if (by === "hook") refusesSend.add(lead.agent.id);
    const seen = supervisor.inbox.length;
    if (by === "gathered") inBackground(lead);
    await startTurn(lead, `cut-in-${by}-1`);
    await supervisor.mail({ to: lead.agent.id, now: true, subject: "the export", body: "Add a CSV export too." });
    const hooked = await lead.hook("Bash", { command: "ls" });
    if (by === "hook") assert.ok(hooked.includes("Add a CSV export too."), "the mail was not handed in at the call");
    if (by === "gathered") {
      // the turn the mail came into ends under background work, and the finish gathers the turn that work wakes
      await turnEnds(lead, "The build runs in the background.");
      inBackground(lead, false);
      await startTurn(lead, `cut-in-${by}-2`);
    }
    await lead.mail({ action: "wake", in_minutes: 60, note: "look at the export" });
    const last = `The export comes after the reader (${by}).`;
    await turnEnds(lead, plan(last));
    assert.equal(supervisor.inbox.length, seen + 1, `the plan for work given inside the turn went up quiet (${by})`);
    assert.ok(openingWith(supervisor, reportOf(lead, supervisor).id).includes(last));
  }
});

test("after a DONE, a word from the Supervisor that starts no turn, handed into a running turn, leaves the DONE standing: the turn's report is quiet", async () => {
  const { supervisor, lead } = await closed("noted-in");
  const seen = supervisor.inbox.length;
  await startTurn(lead, "noted-in-1");
  await supervisor.mail({ to: lead.agent.id, now: true, signal: "NOTED", subject: "the parser", body: "Seen." });
  await lead.hook("Bash", { command: "ls" });
  await turnEnds(lead, "Tidied the notes; nothing changes.");
  const report = reportOf(lead, supervisor);
  assert.equal(report.quiet, true, "a word that starts no turn was taken for new work");
  assert.equal(supervisor.inbox.length, seen);
});

test("after a DONE, a turn a Peer's report opened, a word of the Supervisor's that starts no turn riding into it, sends that the DONE stands, quiet", async () => {
  const { supervisor, lead } = await closed("stands");
  const seen = supervisor.inbox.length;
  // a word of the Supervisor's that starts no turn waits, and rides into the turn the Peer's report opens
  await supervisor.mail({ to: lead.agent.id, signal: "NOTED", subject: "the parser", body: "Seen." });
  await peerReports(lead, "peer-closed-stands");
  assert.match(lead.inbox.at(-1)!, /Seen\./, "the Supervisor's word did not ride into the Lead's turn");
  await turnEnds(lead, "Noted the lexer; nothing changes.");
  const report = reportOf(lead, supervisor);
  assert.equal(report.quiet, true, "a Lead at rest whose DONE stands started the Supervisor's turn");
  assert.equal(report.state, "queued");
  assert.equal(supervisor.inbox.length, seen);
});

test("with the timeline on and work going on, a turn a Peer's report opened sends quiet progress", async () => {
  const { supervisor, lead } = await opened();
  await turnEnds(lead, "I read the brief; the Peer writes the lexer.");
  await turnEnds(supervisor, "Read the plan.");
  const seen = supervisor.inbox.length;
  await peerReports(lead, `peer-plan-reports-${made}`);
  await turnEnds(lead, "The second lexer pass is next.");
  const report = reportOf(lead, supervisor);
  assert.equal(report.quiet, true, "progress started the Supervisor's turn");
  assert.equal(report.state, "queued");
  assert.equal(supervisor.inbox.length, seen);
});

test("the signal a Lead's last finish ended with outlives a restart of the room: after a DONE, mail from above makes the report start the Supervisor's turn, a Peer's report leaves the DONE standing, and a DONE sent again after mail that asked nothing stays quiet", async () => {
  const asked = await closed("restart-asked");
  const stands = await closed("restart-stands");
  const again = await closed("restart-again");
  await restart();

  const seen = asked.supervisor.inbox.length;
  await newWork(asked.supervisor, asked.lead);
  await goesOn(asked.lead, "restart-asked-1", "The export is next.");
  assert.equal(asked.supervisor.inbox.length, seen + 1, "the DONE was forgotten: new work went up quiet");

  await peerReports(stands.lead, "peer-restart-stands");
  await turnEnds(stands.lead, "Noted the lexer; nothing changes.");
  assert.equal(reportOf(stands.lead, stands.supervisor).quiet, true, "the DONE was forgotten: it no longer stands");

  const before = again.supervisor.inbox.length;
  await noticeOpens(again.lead, "peer-restart-again");
  await again.lead.mail({ to: "owner", signal: "DONE", subject: "the parser", body: "Still merged." });
  await turnEnds(again.lead, "Still done.");
  assert.equal(again.supervisor.inbox.length, before, "the DONE said again started the Supervisor's turn");
});

test("a successor goes on from its old seat's last signal, and an archived seat's is kept no more", async () => {
  const { supervisor, lead } = await closed("heir");
  const successor = rotatable(lead, PROJECT);
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the parser\nPROGRESS: done\nBLOCKERS: none");
  const next = successor();
  assert.ok(next, "the room started no successor");
  await archived(lead);
  assert.equal(kept()[lead.agent.id], undefined, "an archived seat's last signal is still kept");
  await peerReports(next, "peer-closed-heir");
  await turnEnds(next, "Noted the lexer; nothing changes.");
  assert.equal(reportOf(next, supervisor).quiet, true, "the successor's DONE did not stand");
});

test("a Lead's first turn on its brief that the room tries again sends nothing; the report of the turn after the retry starts the Supervisor's turn", async () => {
  const { supervisor, lead } = await opened();
  await fails(lead, "API Error: 529 Overloaded");
  assert.equal(supervisor.inbox.length, 0, "a failure the room mends went up");
  mock.timers.tick(60_000);
  for (let waited = 0; lead.inbox.length === 0 && waited < 100; waited += 1) await settle();
  assert.equal(lead.inbox.length, 1, "the room did not try the turn again");
  const last = "Resumed: the lexer first, then the reader.";
  await turnEnds(lead, plan(last));
  assert.equal(supervisor.inbox.length, 1, "the plan after the retry went up quiet");
  assert.ok(openingWith(supervisor, reportOf(lead, supervisor).id).includes(last));
  await turnEnds(supervisor, "Read the plan.");

  // a later turn the room tries again carries no plan
  await fails(lead, "API Error: 529 Overloaded");
  mock.timers.tick(60_000);
  for (let waited = 0; lead.inbox.length === 1 && waited < 100; waited += 1) await settle();
  assert.equal(lead.inbox.length, 2, "the room did not try the later turn again");
  await turnEnds(lead, "Resumed: the reader is next.");
  assert.equal(reportOf(lead, supervisor).quiet, true, "a later retried turn's report started the Supervisor's turn");
  assert.equal(supervisor.inbox.length, 1);
});

test("a Lead's first turn on its brief that the room tries again, the room started again before the retried turn ends: that turn's report still starts the Supervisor's turn", async () => {
  const { supervisor, lead } = await opened();
  await fails(lead, "API Error: 529 Overloaded");
  await restart();
  mock.timers.tick(60_000);
  for (let waited = 0; lead.inbox.length === 0 && waited < 100; waited += 1) await settle();
  assert.equal(lead.inbox.length, 1, "the room did not try the turn again after its start");
  const last = "Resumed after the restart: the lexer first.";
  await turnEnds(lead, plan(last));
  assert.equal(supervisor.inbox.length, 1, "the restart lost the brief's mark: the plan went up quiet");
  assert.ok(openingWith(supervisor, reportOf(lead, supervisor).id).includes(last));
});

test("after a DONE, a canceled turn leaves the DONE standing: new work its Supervisor mails next makes the report start the Supervisor's turn", async () => {
  const { supervisor, lead } = await closed("canceled");
  await startTurn(lead, "canceled-1");
  await endTurn(lead, [{ type: "assistant_message", text: "Looking at the notes." }], null, { kind: "canceled" });
  const seen = supervisor.inbox.length;
  await newWork(supervisor, lead);
  await goesOn(lead, "canceled-2", plan("The export's columns first."));
  assert.equal(supervisor.inbox.length, seen + 1, "a canceled turn took the DONE: new work went up quiet");
});

test("after a DONE, a DONE on new work the Supervisor handed into a turn a notice that asks nothing opened starts the Supervisor's turn: it is not taken for the DONE said again", async () => {
  const { supervisor, lead } = await closed("again-cut-in");
  const seen = supervisor.inbox.length;
  await noticeOpens(lead, "peer-again-cut-in");
  await startTurn(lead, "again-cut-in-1");
  await supervisor.mail({ to: lead.agent.id, now: true, subject: "the export", body: "Add a CSV export too." });
  await lead.hook("Bash", { command: "ls" });
  await lead.mail({ to: "owner", signal: "DONE", subject: "the export", body: "Merged; the export writes CSV." });
  await turnEnds(lead, "The export is done too.");
  assert.equal(supervisor.inbox.length, seen + 1, "a DONE on work handed into the turn went up quiet as said again");
});

test("a Lead's first turn on its brief that fails for good leaves no mark: after its FAILED, the report of a turn its Supervisor's mail opened while work goes on is quiet", async () => {
  const { supervisor, lead } = await opened();
  await fails(lead, "The model claude-astra is not available", "model_not_found");
  assert.equal(supervisor.inbox.length, 1, "the FAILED did not reach the Supervisor");
  await turnEnds(supervisor, "Read the failure.");
  await supervisor.mail({ to: lead.agent.id, subject: "the model", body: "The model is back; go on." });
  await turnEnds(lead, "Went on with the lexer.");
  const report = reportOf(lead, supervisor);
  assert.equal(report.quiet, true, "the report after a failure for good was taken for the brief's plan");
  assert.equal(report.state, "queued");
});
