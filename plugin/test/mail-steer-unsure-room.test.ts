import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, before, mock, test } from "node:test";
import limits from "../shared/host.json";
import { pluginRoom } from "./support/plugin";
import { registerProject, ROOM_HOME } from "./support/room";
import { type TestSeat, turnOf } from "./support/seats";
import { until } from "./support/until";

/** A mail for now whose send into its reader's running turn the app may have taken, as it did not answer in time: kept in hand and sent again under its id, which the app keeps once, a bounded number of times, then left to the reader's next tool call. */

const { agents, call, context, endTurn, fails, history, losesSend, seat, sendWaits, sends, turnEnds } = pluginRoom(
  ["claude-supervisor", "claude-lead"],
  { timers: "timeouts" },
);

/** The room's clock when the file began, before any tick: the minute's pass runs on whole minutes from it. */
let began = 0;
before(() => (began = Date.now()));

/** Steps the room's clock a second past its next minute, so the minute's pass, a pass of every seat with mail waiting, runs now and not within the next half minute. */
const pastTheMinute = () => mock.timers.tick(60_000 - ((Date.now() - began) % 60_000) + 1_000);

const IN_TURN =
  "the recipient is in a turn: it reads this at its next tool call, or when that turn ends if it makes none";
const SENT_AGAIN = 'repeat="an earlier delivery was cut off; if you handled it, do nothing"';

/** A turn of the seat begins, as the app reports one. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** The seat asks a permission, or it is answered, as the app reports each. */
const asks = (who: TestSeat, id: string) =>
  call("agent.permission.before", { agent: who.agent, request: { id, kind: "tool", name: "Bash" } }, context);
const answered = (who: TestSeat, requestId: string) =>
  call("agent.permission.after", { agent: who.agent, requestId, resolution: { behavior: "allow" } }, context);

/** What a hook's answer adds to the seat's context; empty where it adds nothing. */
const addedBy = (answer: string): string =>
  answer ? (JSON.parse(answer).hookSpecificOutput?.additionalContext ?? "") : "";

/** What the room sent a seat by Paseo's own send. */
const sentTo = (who: TestSeat) => sends.filter((one) => one.agentId === who.agent.id);

/** How many rows of the seat's history hold `body`. */
const rowsHolding = (who: TestSeat, body: string) =>
  history(who.agent.id)
    .read({ limit: 200 })
    .entries.filter((entry) => (entry.item as { text?: string } | null)?.text?.includes(body)).length;

/** Waits until every send the app was asked is answered, and the room has done what each answer leads to, no new send among them. */
const settled = (answers: Promise<unknown>[]) =>
  until("the sends answered", async () => {
    const asked = answers.length;
    await Promise.all(answers);
    await new Promise((resolve) => setImmediate(resolve));
    return answers.length === asked;
  });

/** The app's answers to the sends a test held, given when the test ends, so one that fails leaves no send open for the next. */
const held: (() => void)[] = [];
afterEach(() => held.splice(0).forEach((answer) => answer()));

/** A Supervisor and its Lead in a project of their own, the Lead in a turn whose sends the app holds until `answer` is called, each send's answer kept in `answers`. */
async function heldSend(name: string) {
  const folder = join(ROOM_HOME, "..", name);
  registerProject(folder, name);
  const supervisor = await seat(`supervisor-${name}`, "claude-supervisor", null, "[Supervisor] project", folder);
  const lead = await seat(`lead-${name}`, "claude-lead", supervisor.agent.id, "[Lead] mesh", folder);
  await startTurn(lead, name);
  let answer = () => {};
  sendWaits.set(lead.agent.id, new Promise<void>((resolve) => (answer = resolve)));
  held.push(() => answer());
  const handle = agents[lead.agent.id] as { send(...args: unknown[]): Promise<void> };
  const send = handle.send;
  const answers: Promise<unknown>[] = [];
  handle.send = (...args) => {
    const answered = send(...args);
    answers.push(answered.catch(() => {}));
    return answered;
  };
  return { supervisor, lead, answers, answer: () => answer() };
}

/** The supervisor marks `body` for now to the Lead, and the app does not answer its send in time; the sender's word on it. */
async function sentLate(supervisor: TestSeat, lead: TestSeat, body: string): Promise<string> {
  const sending = supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body });
  await until("the send asked", () => sentTo(lead).length === 1);
  mock.timers.tick(limits.writeSeconds * 1000);
  return JSON.parse(await sending).state;
}

test("a mail for now whose send into the turn the app did not answer in time stays in hand, the reader's next tool call carrying none of it, and goes again at the next pass under the same id, so the app that took the first keeps it once", async () => {
  const { supervisor, lead, answers, answer } = await heldSend("unsure-taken");
  const body = "Use the docs port.";
  assert.equal(await sentLate(supervisor, lead, body), IN_TURN);
  assert.equal(addedBy(await lead.hook("Bash", { command: "ls" })), "", "the hook handed it while the app may have it");
  answer();
  sendWaits.delete(lead.agent.id);
  // a mail posted for the Lead is a pass of its delivery
  await supervisor.mail({ to: lead.agent.id, subject: "later", body: "The printer can wait." });
  await settled(answers);
  assert.equal(sentTo(lead).length, 2, "not sent again at the next pass");
  assert.equal(new Set(sentTo(lead).map((one) => one.options.messageId)).size, 1, "sent again under another id");
  const after = addedBy(await lead.hook("Bash", { command: "ls" }));
  assert.ok(!after.includes(body), "the hook handed it after the app took it");
  const id = /<mail id="(\d+)"/.exec(sentTo(lead)[0].text)![1];
  assert.doesNotMatch(after, new RegExp(`#${id}\\b`), "the mail the app took was told as waiting");
  await turnEnds(lead, "On the docs port.");
  assert.equal(rowsHolding(lead, body), 1);
  assert.ok(!lead.inbox.some((one) => one.includes(body)), "the turn's end handed it again");
});

test("a mail for now whose first send failed after the app had it, the app answering its next send under that id with an outcome it does not know, is still taken as one the app may have: sent under that id at each pass, as many sends in all as the room's bound on them, the hook carrying none of it; then it comes at the reader's next tool call, once", async () => {
  const { supervisor, lead, answers, answer } = await heldSend("unsure-lost");
  losesSend.add(lead.agent.id);
  const body = "Use the docs port.";
  await sentLate(supervisor, lead, body);
  answer();
  sendWaits.delete(lead.agent.id);
  let passes = 0;
  // a mail posted for the Lead is a pass of its delivery
  const pass = () =>
    supervisor.mail({ to: lead.agent.id, subject: `later ${(passes += 1)}`, body: "The printer can wait." });
  let carried = "";
  await until("the mail back for the reader's next tool call", async () => {
    await settled(answers);
    carried = addedBy(await lead.hook("Bash", { command: "ls" }));
    if (!carried) await pass();
    return carried !== "";
  });
  assert.match(carried, /Use the docs port\./);
  assert.equal(sentTo(lead).length, limits.steerTries, "not the bound's sends before the hook carried it");
  await pass();
  await settled(answers);
  assert.equal(sentTo(lead).length, limits.steerTries, "sent past the bound");
  assert.equal(new Set(sentTo(lead).map((one) => one.options.messageId)).size, 1, "sent again under another id");
  await turnEnds(lead, "On the docs port.");
  assert.ok(!lead.inbox.some((one) => one.includes(body)), "the turn's end handed it again");
  losesSend.delete(lead.agent.id);
});

test("a stop that comes while the app may have taken a mail for now into the turn it cuts hands that mail again with the stop, said to be sent again, and does not send it into the turn again", async () => {
  const { supervisor, lead } = await heldSend("unsure-stop");
  const body = "Use the docs port.";
  await sentLate(supervisor, lead, body);
  void supervisor.mail({ to: lead.agent.id, signal: "STOP", subject: "halt", body: "Stop the docs work." });
  await until("the stop handed", () => lead.inbox.some((one) => one.includes("STOP: halt")));
  const stop = lead.inbox.find((one) => one.includes("STOP: halt")) ?? "";
  assert.match(stop, /STOP: halt/);
  const again = stop.split("<mail ").find((block) => block.includes(body)) ?? "";
  assert.ok(again.includes(SENT_AGAIN), "the mail did not go with the stop, said to be sent again");
  assert.equal(sentTo(lead).length, 1, "sent into the turn again");
  sendWaits.delete(lead.agent.id);
  await endTurn(lead, [{ type: "assistant_message", text: "Stopped." }], null, { kind: "canceled" });
});

test("a mail for now the app took into a turn that ended before it answered belongs to that ended turn: a stop in the reader's next turn does not hand it again", async () => {
  const { supervisor, lead, answers, answer } = await heldSend("unsure-ended");
  const body = "Use the docs port.";
  await sentLate(supervisor, lead, body);
  await turnEnds(lead, "On the docs port.");
  answer();
  sendWaits.delete(lead.agent.id);
  await settled(answers);
  assert.equal(rowsHolding(lead, body) + lead.inbox.filter((one) => one.includes(body)).length, 1, "not once");
  await startTurn(lead, "unsure-ended-2");
  await supervisor.mail({ to: lead.agent.id, signal: "STOP", subject: "halt", body: "Stop the docs work." });
  const stop = lead.inbox.find((one) => one.includes("STOP: halt")) ?? "";
  assert.ok(stop.includes("Stop the docs work."), stop);
  assert.ok(!stop.includes(body), "a mail of an ended turn was handed again");
  await endTurn(lead, [{ type: "assistant_message", text: "Stopped." }], null, { kind: "canceled" });
});

test("a seat archived while the app may have taken a mail for now into its turn is sent nothing again, as the app's send opens an archived agent again", async () => {
  const { supervisor, lead, answers, answer } = await heldSend("unsure-archived");
  await sentLate(supervisor, lead, "Use the docs port.");
  answer();
  sendWaits.delete(lead.agent.id);
  const asked = sentTo(lead).length;
  await call("agent.archive.after", { agent: lead.agent, archivedAt: new Date().toISOString() }, context);
  // the room's minute, whose sweep is a pass of every seat with mail waiting
  mock.timers.tick(60_000);
  await settled(answers);
  assert.equal(sentTo(lead).length, asked, "sent again to the archived seat");
});

test("a second mail for now posted while the app may have taken the first goes into the turn as soon as the first is answered, not at the reader's next tool call", async () => {
  const { supervisor, lead, answers, answer } = await heldSend("unsure-second");
  pastTheMinute();
  await sentLate(supervisor, lead, "Use the docs port.");
  assert.equal(sentTo(lead).length, 1, "the first went again before the second was posted");
  answer();
  sendWaits.delete(lead.agent.id);
  await supervisor.mail({ to: lead.agent.id, now: true, subject: "printer", body: "Then the printer." });
  await until("the second mail sent into the turn", async () => {
    await settled(answers);
    return sentTo(lead).some((one) => one.text.includes("Then the printer."));
  });
  await turnEnds(lead, "Done.");
});

test("a seat archived before the app answers a mail for now sent into its turn, the send then running past its time, is sent nothing again", async () => {
  const { supervisor, lead, answers, answer } = await heldSend("unsure-archived-open");
  const sending = supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body: "Use the docs port." });
  await until("the send asked", () => sentTo(lead).length === 1);
  await call("agent.archive.after", { agent: lead.agent, archivedAt: new Date().toISOString() }, context);
  mock.timers.tick(limits.writeSeconds * 1000);
  await sending;
  answer();
  sendWaits.delete(lead.agent.id);
  // the room's minute, whose sweep is a pass of every seat with mail waiting
  mock.timers.tick(60_000);
  await settled(answers);
  assert.equal(sentTo(lead).length, 1, "sent again to the archived seat");
});

test("a mail for now the app may have taken into a turn that then failed out of quota is not sent to its seat again while the seat waits for a turn that works, even with a stop waiting for it", async () => {
  const { supervisor, lead, answers, answer } = await heldSend("unsure-quota");
  pastTheMinute();
  await sentLate(supervisor, lead, "Use the docs port.");
  assert.equal(sentTo(lead).length, 1, "the first went again before its turn failed");
  answer();
  sendWaits.delete(lead.agent.id);
  await settled(answers);
  const asked = sentTo(lead).length;
  await fails(lead, "You've hit your session limit · resets 10:10pm (Asia/Ho_Chi_Minh)", "rate_limit");
  await supervisor.mail({ to: lead.agent.id, signal: "STOP", subject: "halt", body: "Stop the docs work." });
  await settled(answers);
  assert.equal(sentTo(lead).length, asked, "sent into a seat that waits for a turn that works");
});

test("a mail for now whose first send into the turn never reached the app, so the app keeps no word of it, is not sent again while its reader waits on a permission, as the first send would not be, and goes once the permission is answered, kept once", async () => {
  const folder = join(ROOM_HOME, "..", "unsure-permission");
  registerProject(folder, "unsure-permission");
  const supervisor = await seat(
    "supervisor-unsure-permission",
    "claude-supervisor",
    null,
    "[Supervisor] project",
    folder,
  );
  const lead = await seat("lead-unsure-permission", "claude-lead", supervisor.agent.id, "[Lead] mesh", folder);
  await startTurn(lead, "unsure-permission");
  pastTheMinute();
  const handle = agents[lead.agent.id] as { send(...args: unknown[]): Promise<void> };
  const send = handle.send;
  let asking = false;
  // whether the Lead waited on a permission at each send the room asked of the app
  const sentWhileAsking: boolean[] = [];
  handle.send = (...args) => {
    sentWhileAsking.push(asking);
    // the first is lost on its way, and the app never hears of it
    return sentWhileAsking.length === 1 ? new Promise<void>(() => {}) : send(...args);
  };
  const body = "Use the docs port.";
  const sending = supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body });
  await until("the send asked", () => sentWhileAsking.length === 1);
  mock.timers.tick(limits.writeSeconds * 1000);
  assert.equal(JSON.parse(await sending).state, IN_TURN);
  await asks(lead, "perm-port");
  asking = true;
  // a mail posted for the Lead is a pass of its delivery
  await supervisor.mail({ to: lead.agent.id, subject: "later", body: "The printer can wait." });
  assert.deepEqual(sentWhileAsking, [false], "sent into the turn while its reader waits on a permission");
  await answered(lead, "perm-port");
  asking = false;
  await supervisor.mail({ to: lead.agent.id, subject: "later still", body: "The scanner can wait." });
  await until("the send asked again", () => sentWhileAsking.length === 2);
  assert.deepEqual(sentWhileAsking, [false, false], "sent into the turn while its reader waits on a permission");
  await turnEnds(lead, "On the docs port.");
  assert.equal(rowsHolding(lead, body), 1);
  assert.ok(!lead.inbox.some((one) => one.includes(body)), "the turn's end handed it again");
});
