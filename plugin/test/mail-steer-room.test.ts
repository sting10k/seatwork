import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import { mock, test } from "node:test";
import mailConfig from "../shared/mail.json";
import { capabilitiesOf, hookNoteChars } from "../shared/harness";
import { roomProjectDir } from "../server/orchestration/registry";
import { deliveryId } from "../server/paseo/timeline";
import { cardsOf } from "./support/cards";
import { pluginRoom } from "./support/plugin";
import { registerProject, ROOM_HOME } from "./support/room";
import { type TestSeat, turnOf } from "./support/seats";
import { until } from "./support/until";

/** A mail its sender marks for now, to a seat in its turn whose app takes a person's message into a running turn: handed into that turn by Paseo's own send as it is sent, once, and read as the room's mail. */

const {
  call,
  client,
  context,
  endTurn,
  inBackground,
  losesSend,
  refusesSend,
  restart,
  seat,
  sendWaits,
  sends,
  turnEnds,
} = pluginRoom(["claude-hq", "claude-supervisor", "claude-lead", "codex-lead", "claude-peer"], {
  // a Lead may sit on Codex too
  before: () => {
    const table = join(ROOM_HOME, "room", "models.json");
    const models = JSON.parse(readFileSync(table, "utf8"));
    models.seats.lead.alternatives = [{ provider: "codex-lead/gpt-6", thinking: "default" }];
    writeFileSync(table, JSON.stringify(models));
  },
  timers: "minute",
});

const STEERED =
  "the recipient is in a turn: this was handed into it, and it reads this at its next step, or as its next turn's start if that turn ends first";
const IN_TURN =
  "the recipient is in a turn: it reads this at its next tool call, or when that turn ends if it makes none";

/** A turn of the seat begins, as the app reports one. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** The seat asks a permission, or it is answered, as the app reports each. */
const asks = (who: TestSeat, id: string) =>
  call("agent.permission.before", { agent: who.agent, request: { id, kind: "tool", name: "Bash" } }, context);
const answered = (who: TestSeat, requestId: string) =>
  call("agent.permission.after", { agent: who.agent, requestId, resolution: { behavior: "allow" } }, context);

/** The mail block of a delivery that holds `body`, as its reader reads it. */
const blockOf = (text: string, body: string) => text.split("<mail ").find((block) => block.includes(body)) ?? "";

const SENT_AGAIN = 'repeat="an earlier delivery was cut off; if you handled it, do nothing"';

/** What a hook's answer adds to the seat's context; empty where it adds nothing. */
const addedBy = (answer: string): string =>
  answer ? (JSON.parse(answer).hookSpecificOutput?.additionalContext ?? "") : "";

/** What the room sent a seat by Paseo's own send. */
const sentTo = (who: TestSeat) => sends.filter((one) => one.agentId === who.agent.id);

/** A Supervisor and its Lead on `lead`, in a project of their own. */
async function lineUp(name: string, lead = "claude-lead") {
  const folder = join(ROOM_HOME, "..", name);
  registerProject(folder, name);
  const supervisor = await seat(`supervisor-${name}`, "claude-supervisor", null, "[Supervisor] project", folder);
  const led = await seat(`lead-${name}`, lead, supervisor.agent.id, "[Lead] mesh", folder);
  return { supervisor, lead: led };
}

for (const lead of ["claude-lead", "codex-lead"])
  test(`a mail for now to a Lead in its turn on ${lead} goes into that turn by Paseo's own send, asked to steer and naming no source, once: its sender is told so, the room adds no line of its own, its next tool call and its turn's end hand it no second time, and the turn that holds it counts no words of the owner's`, async () => {
    const { supervisor, lead: reader } = await lineUp(`steer-${lead}`, lead);
    await startTurn(reader, `steer-${lead}`);
    const body = "Work through the docs MCP tools from here on.";
    const sent = JSON.parse(await supervisor.mail({ to: reader.agent.id, now: true, subject: "use the MCP", body }));
    assert.equal(sent.state, STEERED);
    const [steered, ...more] = sentTo(reader);
    assert.deepEqual(more, [], "sent twice");
    assert.deepEqual(Object.keys(steered.options).sort(), ["activeTurnBehavior", "messageId"]);
    assert.equal(steered.options.activeTurnBehavior, "steer");
    assert.ok(steered.options.messageId?.startsWith(deliveryId("")), steered.options.messageId);
    assert.match(steered.text, new RegExp(`<mail id="${sent.sent}"[^>]*>\\n${body.replace(/\./g, "\\.")}`));
    assert.doesNotMatch(steered.text, /came while your turn runs/);
    assert.equal(addedBy(await reader.hook("Bash", { command: "ls" }, undefined, lead.split("-")[0])), "");
    await turnEnds(reader, "Switched to the MCP tools.");
    assert.ok(!reader.inbox.some((one) => one.includes(body)), "the turn's end handed it again");
    const cards = cardsOf(reader.agent.id);
    assert.ok(cards.length > 0, "the Lead has no card");
    assert.deepEqual(
      cards.flatMap((card) => card.counts.filter((one) => one.key.startsWith("owner:"))),
      [],
    );
  });

test("a mail for now the app does not take into the running turn waits for the reader's next tool call, and is not sent again in that turn; one whose turn makes no call after it comes at the turn's end", async () => {
  const { supervisor, lead } = await lineUp("steer-refused");
  refusesSend.add(lead.agent.id);
  await startTurn(lead, "steer-refused");
  const body = "Answer the docs question first.";
  const sent = JSON.parse(await supervisor.mail({ to: lead.agent.id, now: true, subject: "order", body }));
  assert.equal(sent.state, IN_TURN);
  await supervisor.mail({ to: lead.agent.id, subject: "later", body: "The printer can wait." });
  assert.equal(sentTo(lead).length, 1, "sent again in the same turn");
  assert.match(addedBy(await lead.hook("Bash", { command: "ls" })), /Answer the docs question first\./);
  await turnEnds(lead, "Answered.");
  assert.ok(!lead.inbox.some((one) => one.includes(body)), "the turn's end handed it again");

  await startTurn(lead, "steer-refused-2");
  const later = "Stop at the docs port.";
  await supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body: later });
  await turnEnds(lead, "Kept to the docs port.");
  assert.ok(
    lead.inbox.some((one) => one.includes(later)),
    "the turn's end did not deliver it",
  );
});

test("a tool call answered while the app has not yet answered the send of a mail for now carries none of it", async () => {
  const { supervisor, lead } = await lineUp("steer-meanwhile");
  await startTurn(lead, "steer-meanwhile");
  let answer = () => {};
  sendWaits.set(lead.agent.id, new Promise<void>((resolve) => (answer = resolve)));
  const body = "Use the docs port.";
  const sending = supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body });
  await until("the send asked", () => sentTo(lead).length === 1);
  assert.equal(addedBy(await lead.hook("Bash", { command: "ls" })), "", "the hook handed it beside the send");
  answer();
  assert.equal(JSON.parse(await sending).state, STEERED);
  sendWaits.delete(lead.agent.id);
  await turnEnds(lead, "On the docs port.");
});

test("a mail for now to a Lead at rest starts its turn as any mail, by no send", async () => {
  const { supervisor, lead } = await lineUp("steer-rest");
  const body = "Look at the docs port.";
  await supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body });
  assert.deepEqual(sentTo(lead), []);
  assert.ok(lead.inbox.at(-1)?.includes(body));
});

test("mail for now that waits together, too long to go into a turn as one text, goes as several, each within one delivery", async () => {
  const { supervisor, lead } = await lineUp("steer-long");
  await startTurn(lead, "steer-long");
  let answer = () => {};
  sendWaits.set(lead.agent.id, new Promise<void>((resolve) => (answer = resolve)));
  const first = supervisor.mail({ to: lead.agent.id, now: true, subject: "hold", body: "Hold on." });
  await until("the first send asked", () => sentTo(lead).length === 1);
  // each alone fits one delivery, both together do not
  const bodies = ["a", "b"].map((one) => `${one} `.repeat(Math.ceil(mailConfig.deliveryChars / 4)));
  for (const body of bodies) await supervisor.mail({ to: lead.agent.id, now: true, subject: "part", body });
  answer();
  await first;
  sendWaits.delete(lead.agent.id);
  await until("each part sent", () => sentTo(lead).length === 3);
  const texts = sentTo(lead)
    .slice(1)
    .map((one) => one.text);
  for (const [at, body] of bodies.entries()) assert.ok(texts[at].includes(body.trim()), `part ${at} not sent alone`);
  for (const text of texts) assert.ok(text.length <= mailConfig.deliveryChars, `${text.length}`);
  await turnEnds(lead, "Read both.");
});

for (const order of ["before", "after"])
  test(`a stop that cuts a turn a mail for now went into, ${order} the reader's next step, hands that mail again with the stop, as the room cannot tell whether the reader took it; one that went into an earlier turn is not handed again`, async () => {
    const { supervisor, lead } = await lineUp(`steer-stop-${order}`);
    await startTurn(lead, `steer-stop-${order}-0`);
    const earlier = "The printer comes first.";
    await supervisor.mail({ to: lead.agent.id, now: true, subject: "first", body: earlier });
    await turnEnds(lead, "On the printer.");

    await startTurn(lead, `steer-stop-${order}`);
    const body = "Use the docs port.";
    await supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body });
    assert.equal(sentTo(lead).length, 2);
    if (order === "after") await lead.hook("Bash", { command: "ls" });
    await supervisor.mail({ to: lead.agent.id, signal: "STOP", subject: "halt", body: "Stop the docs work." });
    const stop = lead.inbox.at(-1) ?? "";
    assert.match(stop, /STOP: halt/);
    assert.ok(stop.includes(body), "the mail the stop may have cut away was not handed again");
    assert.ok(blockOf(stop, body).includes(SENT_AGAIN), "the mail handed again does not say it may have come before");
    assert.equal(stop.split(SENT_AGAIN).length, 2, "another mail of the stop says it was sent again");
    assert.ok(!stop.includes(earlier), "a mail of an earlier turn was handed again");
    await endTurn(lead, [{ type: "assistant_message", text: "Stopped." }], null, { kind: "canceled" });
  });

test("a mail for now that waits beside a stop goes with the stop, not into the turn the stop ends", async () => {
  const { supervisor, lead } = await lineUp("steer-beside-stop");
  await startTurn(lead, "steer-beside-stop");
  let answer = () => {};
  sendWaits.set(lead.agent.id, new Promise<void>((resolve) => (answer = resolve)));
  const first = supervisor.mail({ to: lead.agent.id, now: true, subject: "hold", body: "Hold on." });
  await until("the first send asked", () => sentTo(lead).length === 1);
  const body = "Keep the docs port open.";
  await supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body });
  await supervisor.mail({ to: lead.agent.id, signal: "STOP", subject: "halt", body: "Stop the docs work." });
  answer();
  await first;
  sendWaits.delete(lead.agent.id);
  await until("the stop handed", () => lead.inbox.some((one) => one.includes("STOP: halt")));
  assert.equal(sentTo(lead).length, 1, "a mail for now went into the turn the stop ends");
  const stop = lead.inbox.find((one) => one.includes("STOP: halt")) ?? "";
  assert.ok(stop.includes(body), "the mail for now did not go with the stop");
  await endTurn(lead, [{ type: "assistant_message", text: "Stopped." }], null, { kind: "canceled" });
});

test("a stop after the room started again, once it found the reader in its turn, hands again the mail for now that went into the turn it cuts, as the room keeps which mail went into that turn", async () => {
  const { supervisor, lead } = await lineUp("steer-restart");
  await startTurn(lead, "steer-restart");
  const body = "Keep to the docs port.";
  await supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body });
  assert.equal(sentTo(lead).length, 1);
  await restart();
  let listed = false;
  const list = client.agents.list;
  client.agents.list = async (...args: unknown[]) => {
    const page = await list(...args);
    listed = true;
    return page;
  };
  // the room's first minute after its start, when it lists the seats the app runs
  mock.timers.tick(60_000);
  await until("the room's list of the seats the app runs", () => listed);
  client.agents.list = list;
  await supervisor.mail({ to: lead.agent.id, signal: "STOP", subject: "halt", body: "Stop the docs work." });
  await endTurn(lead, [{ type: "assistant_message", text: "Stopped." }], null, { kind: "canceled" });
  const stop = lead.inbox.find((one) => one.includes("STOP: halt")) ?? "";
  assert.match(stop, /STOP: halt/);
  assert.ok(stop.includes(body), "the mail the stop may have cut away was not handed again");
});

test("a mail for now to a Peer in its turn that a stop then cuts away comes again with the stop, said to be sent again, in the words a seat told nothing of the room reads", async () => {
  const { lead } = await lineUp("steer-stop-plain");
  const peer = await seat(
    "peer-steer-stop-plain",
    "claude-peer",
    lead.agent.id,
    "[Peer] mesh",
    join(ROOM_HOME, "..", "steer-stop-plain"),
  );
  await startTurn(peer, "steer-stop-plain");
  const body = "Use the docs port.";
  await lead.mail({ to: peer.agent.id, now: true, subject: "port", body });
  assert.equal(sentTo(peer).length, 1);
  await lead.mail({ to: peer.agent.id, signal: "STOP", subject: "halt", body: "Stop the docs work." });
  const stop = peer.inbox.at(-1) ?? "";
  assert.ok(stop.includes("Stop the docs work."), stop);
  const again = stop.split("\n\n---\n\n").find((one) => one.includes(body)) ?? "";
  assert.ok(
    again.startsWith("(sent again: if you handled this already, do nothing)"),
    "the mail handed again does not say it may have come before",
  );
  assert.equal(stop.split("(sent again").length, 2, "the stop itself says it was sent again");
  await endTurn(peer, [{ type: "assistant_message", text: "Stopped." }], null, { kind: "canceled" });
});

for (const asker of ["Lead", "Supervisor"])
  test(`a mail for now to a ${asker} that waits on a permission is not sent into its turn, as the app's send would deny that permission, whether or not its question goes up as mail: it comes at the seat's next tool call; once the permission is answered, a later one goes into the turn`, async () => {
    const name = `steer-permission-${asker}`;
    const { supervisor, lead } = await lineUp(name);
    const hq = await seat(`hq-${name}`, "claude-hq", null, "[HQ] room", roomProjectDir());
    const reader =
      asker === "Lead"
        ? lead
        : await seat(`sup-${name}`, "claude-supervisor", hq.agent.id, "[Supervisor] asks", join(ROOM_HOME, "..", name));
    const writer = asker === "Lead" ? supervisor : hq;
    await startTurn(reader, name);
    await asks(reader, "perm-1");
    const body = "Use the docs port.";
    const sent = JSON.parse(await writer.mail({ to: reader.agent.id, now: true, subject: "port", body }));
    assert.deepEqual(sentTo(reader), [], "sent into a turn that waits on a permission");
    assert.equal(sent.state, IN_TURN);
    await answered(reader, "perm-1");
    assert.match(addedBy(await reader.hook("Bash", { command: "ls" })), /Use the docs port\./);
    const later = "Then the printer.";
    const again = JSON.parse(await writer.mail({ to: reader.agent.id, now: true, subject: "printer", body: later }));
    assert.equal(again.state, STEERED);
    assert.equal(sentTo(reader).length, 1);
    await turnEnds(reader, "Done.");
  });

for (const lead of ["claude-lead", "codex-lead"])
  test(`a mail for now to a Lead on ${lead} in a turn that takes no send rides its next tool call within what its CLI's hook note carries, its body cut with the line naming where it is whole`, async () => {
    const { supervisor, lead: reader } = await lineUp(`hook-long-${lead}`, lead);
    const most = hookNoteChars(capabilitiesOf(lead.split("-")[0]));
    await startTurn(reader, `hook-long-${lead}`);
    await asks(reader, "perm-long");
    const body = "h".repeat(2 * most);
    const sent = JSON.parse(await supervisor.mail({ to: reader.agent.id, now: true, subject: "the log", body }));
    assert.equal(sent.state, IN_TURN);
    await answered(reader, "perm-long");
    const note = addedBy(await reader.hook("Bash", { command: "ls" }));
    const mail = note.slice(0, note.indexOf("\n</mail>") + "\n</mail>".length);
    assert.match(
      mail,
      new RegExp(`\\[cut at \\d+ of ${body.length} characters; seatwork_inbox \`id: ${sent.sent}\` shows it whole\\]`),
    );
    assert.ok(mail.length <= most, `the hook's note carried ${mail.length} characters of mail`);
    await turnEnds(reader, "Read it.");
  });

test("a mail for now to a Peer in a turn that takes no send, longer than its next tool call's hook note carries whole, is not cut to ride it: its sender is told it comes when the turn ends, the call carries none of it, and the turn's end hands it whole, once", async () => {
  const name = "hook-long-peer";
  const { lead } = await lineUp(name);
  const peer = await seat(`peer-${name}`, "claude-peer", lead.agent.id, "[Peer] task", join(ROOM_HOME, "..", name));
  await startTurn(peer, name);
  await asks(peer, "perm-peer");
  const body = "q".repeat(hookNoteChars(capabilitiesOf("claude")));
  const sent = JSON.parse(await lead.mail({ to: peer.agent.id, now: true, subject: "the log", body }));
  assert.equal(sent.state, "the recipient is in a turn: it reads this when that turn ends");
  await answered(peer, "perm-peer");
  assert.equal(addedBy(await peer.hook("Bash", { command: "ls" })), "", "the hook carried part of it");
  await turnEnds(peer, "Done.");
  assert.equal(peer.inbox.filter((one) => one.includes(body)).length, 1, "not handed whole once");
});

test("a permission still open when its seat's turn ends holds back no mail for now of a later turn", async () => {
  const { supervisor, lead } = await lineUp("steer-permission-end");
  await startTurn(lead, "steer-permission-end-1");
  await asks(lead, "perm-2");
  await endTurn(lead, [{ type: "assistant_message", text: "Stopped." }], null, { kind: "canceled" });
  await startTurn(lead, "steer-permission-end-2");
  const sent = JSON.parse(
    await supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body: "Use the docs port." }),
  );
  assert.equal(sent.state, STEERED);
  assert.equal(sentTo(lead).length, 1);
  await turnEnds(lead, "Done.");
});

test("a mail for now whose send the app fails, after a tool call of its reader was answered while that send was open, comes at the reader's next tool call, not only at its turn's end", async () => {
  const { supervisor, lead } = await lineUp("steer-failed-late");
  await startTurn(lead, "steer-failed-late");
  let answer = () => {};
  sendWaits.set(lead.agent.id, new Promise<void>((resolve) => (answer = resolve)));
  losesSend.add(lead.agent.id);
  const body = "Use the docs port.";
  const sending = supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body });
  await until("the send asked", () => sentTo(lead).length === 1);
  assert.equal(addedBy(await lead.hook("Bash", { command: "ls" })), "", "the hook handed it beside the send");
  answer();
  await sending;
  sendWaits.delete(lead.agent.id);
  losesSend.delete(lead.agent.id);
  assert.match(addedBy(await lead.hook("Bash", { command: "ls" })), /Use the docs port\./);
  await turnEnds(lead, "On the docs port.");
});

/** The plugin starts again and its first minute lists the seats the app runs; then its server takes a seat's hook again, which it binds on its own time. */
async function startsAgain(): Promise<void> {
  await restart();
  let listed = false;
  const list = client.agents.list;
  client.agents.list = async (...args: unknown[]) => {
    const page = await list(...args);
    listed = true;
    return page;
  };
  mock.timers.tick(60_000);
  await until("the room's list of the seats the app runs", () => listed);
  client.agents.list = list;
  const port = JSON.parse(readFileSync(join(ROOM_HOME, "policy.json"), "utf8")).mail.port;
  const takes = () =>
    new Promise<boolean>((done) => {
      const socket = createConnection(port, "127.0.0.1");
      socket.once("connect", () => (socket.destroy(), done(true)));
      socket.once("error", () => done(false));
    });
  await until("the room's server again", takes);
}

test("a Lead the room finds in its turn as it starts again is told at a tool call only of mail that came after, not of mail that waited then", async () => {
  const { supervisor, lead } = await lineUp("waits-restart");
  await startTurn(lead, "waits-restart");
  await supervisor.mail({ to: lead.agent.id, subject: "the parser", body: "Stream it." });
  await startsAgain();
  const waits = (answer: string) =>
    addedBy(answer)
      .split("\n")
      .find((line) => line.startsWith("[room] Mail waits")) ?? "";
  assert.equal(waits(await lead.hook("Bash", { command: "ls" })), "", "mail that waited as the room started was told");
  const sent = JSON.parse(await supervisor.mail({ to: lead.agent.id, subject: "the lexer", body: "Then the lexer." }));
  assert.match(waits(await lead.hook("Bash", { command: "ls" })), new RegExp(`\\(1\\): #${sent.sent} from owner\\.`));
  await turnEnds(lead, "Streamed it.");
});

test("a Lead its background work held as the room started again is told in the turn that work wakes only of mail that came after", async () => {
  const { supervisor, lead } = await lineUp("waits-held");
  inBackground(lead);
  await startTurn(lead, "waits-held");
  await turnEnds(lead, "The build runs in the background.");
  await supervisor.mail({ to: lead.agent.id, subject: "the parser", body: "Stream it." });
  await startsAgain();
  const sent = JSON.parse(await supervisor.mail({ to: lead.agent.id, subject: "the lexer", body: "Then the lexer." }));
  inBackground(lead, false);
  await startTurn(lead, "waits-held-woken");
  const waits = addedBy(await lead.hook("Bash", { command: "ls" }))
    .split("\n")
    .find((line) => line.startsWith("[room] Mail waits"));
  assert.match(waits ?? "", new RegExp(`\\(1\\): #${sent.sent} from owner\\.`));
  await turnEnds(lead, "The build passed.");
});
