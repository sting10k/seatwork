import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import mailConfig from "../shared/mail.json";
import { deliveryId } from "../server/paseo/timeline";
import { cardsOf } from "./support/cards";
import { pluginRoom } from "./support/plugin";
import { registerProject, ROOM_HOME } from "./support/room";
import { type TestSeat, turnOf } from "./support/seats";
import { until } from "./support/until";

/** A mail its sender marks for now, to a seat in its turn whose app takes a person's message into a running turn: handed into that turn by Paseo's own send as it is sent, once, and read as the room's mail. */

const { call, client, context, endTurn, refusesSend, restart, seat, sendWaits, sends, turnEnds } = pluginRoom(
  ["claude-supervisor", "claude-lead", "codex-lead"],
  {
    // a Lead may sit on Codex too
    before: () => {
      const table = join(ROOM_HOME, "room", "models.json");
      const models = JSON.parse(readFileSync(table, "utf8"));
      models.seats.lead.alternatives = [{ provider: "codex-lead/gpt-6", thinking: "default" }];
      writeFileSync(table, JSON.stringify(models));
    },
    timers: "minute",
  },
);

const STEERED =
  "the recipient is in a turn: this was handed into it, and it reads this at its next step, or as its next turn's start if that turn ends first";
const IN_TURN =
  "the recipient is in a turn: it reads this at its next tool call, or when that turn ends if it makes none";

/** A turn of the seat begins, as the app reports one. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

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
  const bodies = ["a", "b"].map((one) => `${one} `.repeat(10_000));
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
