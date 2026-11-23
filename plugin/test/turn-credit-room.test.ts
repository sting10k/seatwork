import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { refusal } from "./support/mail";
import { PROJECT } from "./support/room";
import { turnOf, type TestSeat } from "./support/seats";

/** A turn is credited with the mail of the room's texts the app reports as its prompts, whatever the app answered when the text was handed: a seat the app has with no runtime, one at work the room did not see, a text joined with others, a hand whose answer was lost, a cut, a restart, an archive. */

const {
  agents,
  call,
  context,
  seat,
  endTurn,
  turnEnds,
  closes,
  loads,
  typed,
  inBackground,
  cutTurn,
  rotatable,
  restart,
} = pluginRoom(["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "codex-peer"]);

/** A Lead's mail to `to`: its id. */
async function mails(lead: TestSeat, to: TestSeat, subject: string, needs: "reply" | "nothing"): Promise<number> {
  const answer = JSON.parse(await lead.mail({ to: to.agent.id, subject, body: `${subject}.`, needs })) as {
    sent: number;
  };
  return answer.sent;
}

/** The mail the newest reply a Peer sent its Lead answers, by the thread it went in; null for one that answers none. */
function answers(lead: TestSeat): number | null {
  const reply = lead.inbox.findLast((text) => /subject="reply: peer/.test(text));
  assert.ok(reply, "no reply reached the Lead");
  const [, id, thread] = /<mail id="(\d+)"[^>]*thread="m(\d+)"/.exec(reply) ?? [];
  return thread === id ? null : Number(thread);
}

/** The app's receipts of the texts handed to `who`, in order. */
function receipts(who: TestSeat): string[] {
  const handle = agents[who.agent.id] as { deliver: (...args: unknown[]) => Promise<{ status: string }> };
  const deliver = handle.deliver;
  const seen: string[] = [];
  handle.deliver = async (...args) => {
    const receipt = await deliver(...args);
    seen.push(receipt.status);
    return receipt;
  };
  return seen;
}

/** A Lead and a Peer under it on `cli`, the Peer at rest. */
async function pair(name: string, cli = "claude"): Promise<{ lead: TestSeat; peer: TestSeat }> {
  const lead = await seat(`lead-${name}`, "claude-lead", null, `[Lead] ${name}`);
  const peer = await seat(`peer-${name}`, `${cli}-peer`, lead.agent.id, `[Peer] ${name}`);
  return { lead, peer };
}

test("a Lead the app has with no runtime, asked for its handoff, answers it in the turn the request opens as the app loads it, with no finish before: its successor is started", async () => {
  const supervisor = await seat("sup-closed", "claude-supervisor", null, "[Supervisor] closed");
  const lead = await seat("lead-closed", "claude-lead", supervisor.agent.id, "[Lead] closed");
  closes(lead);
  const successor = rotatable(lead, PROJECT);
  const seen = receipts(lead);
  assert.match(await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id }), /^asked lead /);
  assert.deepEqual(seen, ["queued"], "the app keeps the request while it loads the seat");
  await loads(lead);
  assert.match(lead.inbox.at(-1)!, /subject="HANDOFF: /);
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the store\nPROGRESS: half\nBLOCKERS: none");
  assert.ok(successor(), "the handoff was not taken: no successor was started");
});

for (const cli of ["claude", "codex"])
  test(`a ${cli} Peer's turn a text the app carried at once opens is credited with that mail, and a later turn another mail opens with that mail alone`, async () => {
    const { lead, peer } = await pair(`dispatched-${cli}`, cli);
    const seen = receipts(peer);
    const asked = await mails(lead, peer, "which unit", "reply");
    assert.deepEqual(seen, ["dispatched"]);
    await turnEnds(peer, "Seconds.");
    assert.equal(answers(lead), asked);
    const told = await mails(lead, peer, "the base moved", "nothing");
    await turnEnds(peer, "Rebased.");
    assert.equal(answers(lead), told, "the later turn was credited with the earlier mail");
  });

for (const cli of ["claude", "codex"])
  test(`a ${cli} Peer the app has with no runtime answers the ask that opened its turn as the app loaded it, and a later turn another mail opens is credited with that mail alone`, async () => {
    const { lead, peer } = await pair(`closed-${cli}`, cli);
    closes(peer);
    const seen = receipts(peer);
    const asked = await mails(lead, peer, "which unit", "reply");
    await loads(peer);
    await turnEnds(peer, "Seconds.");
    assert.equal(answers(lead), asked);
    const told = await mails(lead, peer, "the base moved", "nothing");
    assert.deepEqual(seen, ["queued", "dispatched"]);
    await turnEnds(peer, "Rebased.");
    assert.equal(answers(lead), told, "the later turn was credited with the earlier mail");
  });

test("a Peer at work the room did not see reads its mail after its finish, and that turn is credited with it; a turn its background work woke before the finish is credited with nothing", async () => {
  const { lead, peer } = await pair("unseen");
  const seen = receipts(peer);
  let asked = 0;
  await typed(peer, "Run the bench.", async () => void (asked = await mails(lead, peer, "which unit", "reply")));
  assert.deepEqual(seen, ["queued"], "the app keeps the ask for the seat's finish");
  inBackground(peer);
  await turnEnds(peer, "The bench runs.");
  await endTurn(peer, [{ type: "assistant_message", text: "The bench is half done." }]);
  inBackground(peer, false);
  await turnEnds(peer, "The bench is done.");
  assert.equal(answers(lead), null, "a turn the background work woke was credited with the ask");
  await turnEnds(peer, "Seconds.");
  assert.equal(answers(lead), asked);
});

test("texts that waited for a seat the app had with no runtime and opened one turn joined are each credited to it; a text handed once that turn was under way is credited to the turn it opens", async () => {
  const { lead, peer } = await pair("joined");
  closes(peer);
  const seen = receipts(peer);
  await mails(lead, peer, "the base moved", "nothing");
  const asked = await mails(lead, peer, "which unit", "reply");
  let later = 0;
  await loads(peer, async () => void (later = await mails(lead, peer, "which scale", "reply")));
  assert.deepEqual(seen, ["queued", "queued", "queued"]);
  assert.match(peer.inbox.at(-1)!, /the base moved[\s\S]*which unit/, "the app joined the two texts");
  await turnEnds(peer, "Seconds.");
  assert.equal(answers(lead), asked, "the joined ask was not credited to the turn it opened");
  await turnEnds(peer, "Linear.");
  assert.equal(answers(lead), later);
});

test("a text whose hand the app answered too late, which opens a turn that ends before it is handed again, is credited to that turn, and handed again it reaches the seat once", async () => {
  const { lead, peer } = await pair("unsure");
  const handle = agents[peer.agent.id] as { deliver: (...args: unknown[]) => Promise<unknown> };
  const deliver = handle.deliver;
  let lost = 1;
  handle.deliver = async (...args) => {
    const receipt = await deliver(...args);
    if (lost-- > 0) throw new Error("the answer was lost on its way back");
    return receipt;
  };
  const asked = await mails(lead, peer, "which unit", "reply");
  assert.equal(lost, 0, "the hand's answer was not lost");
  await turnEnds(peer, "Seconds.");
  assert.equal(answers(lead), asked);
  assert.equal(peer.inbox.filter((text) => /which unit/.test(text)).length, 1);
});

test("a text handed again under its id after its answer was lost is one text on the seat's record, so a text the app joined after it is credited with it", async () => {
  const { lead, peer } = await pair("again");
  closes(peer);
  const handle = agents[peer.agent.id] as { deliver: (...args: unknown[]) => Promise<unknown> };
  const deliver = handle.deliver;
  let lost = 1;
  handle.deliver = async (...args) => {
    const receipt = await deliver(...args);
    if (lost-- > 0) throw new Error("the answer was lost on its way back");
    return receipt;
  };
  await mails(lead, peer, "the base moved", "nothing");
  const asked = await mails(lead, peer, "which unit", "reply");
  await loads(peer);
  assert.match(peer.inbox.at(-1)!, /^the base moved[\s\S]*which unit/, "the app joined the two texts");
  await turnEnds(peer, "Seconds.");
  assert.equal(answers(lead), asked, "the ask joined after the text handed again was not credited");
});

test("a text the app refused is taken off the seat's record, so the texts that waited around it and opened one turn joined are each credited to it", async () => {
  const { lead, peer } = await pair("refused");
  closes(peer);
  const handle = agents[peer.agent.id] as { deliver: (text: string, ...rest: unknown[]) => Promise<unknown> };
  const deliver = handle.deliver;
  handle.deliver = (text, ...rest) =>
    /the bench is slow/.test(text) && !/which unit/.test(text)
      ? Promise.reject(refusal("queue_full"))
      : deliver(text, ...rest);
  await mails(lead, peer, "the base moved", "nothing");
  await mails(lead, peer, "the bench is slow", "nothing");
  const asked = await mails(lead, peer, "which unit", "reply");
  await loads(peer);
  assert.match(peer.inbox.at(-1)!, /the base moved[\s\S]*which unit[\s\S]*the bench is slow/);
  await turnEnds(peer, "Seconds.");
  assert.equal(answers(lead), asked, "the ask the app joined after a refused text was not credited");
});

test("the mail of a text the app kept for a seat archived before any turn named it is bounced, and its sender, which asked a reply, is told", async () => {
  const { lead, peer } = await pair("archived");
  closes(peer);
  const seen = receipts(peer);
  const asked = await mails(lead, peer, "which unit", "reply");
  assert.deepEqual(seen, ["queued"]);
  agents[peer.agent.id] = { ...agents[peer.agent.id], deliver: () => Promise.reject(refusal("agent_archived")) };
  await call("agent.archive.after", { agent: peer.agent }, context);
  await mails(lead, peer, "the base moved", "nothing").catch(() => 0);
  assert.match(lead.inbox.join("\n"), new RegExp(`subject="UNDELIVERABLE: #${asked} `));
});

test("the mail of a text the app kept for a seat is bounced at its archive after the room started again before anything else was kept, and its sender, which asked a reply, is told", async () => {
  const { lead, peer } = await pair("archived-restart");
  closes(peer);
  const seen = receipts(peer);
  const asked = await mails(lead, peer, "which unit", "reply");
  assert.deepEqual(seen, ["queued"]);
  await restart();
  agents[peer.agent.id] = { ...agents[peer.agent.id], deliver: () => Promise.reject(refusal("agent_archived")) };
  await call("agent.archive.after", { agent: peer.agent }, context);
  await mails(lead, peer, "the base moved", "nothing").catch(() => 0);
  assert.match(
    lead.inbox.join("\n"),
    new RegExp(`subject="UNDELIVERABLE: #${asked} `),
    "the sender of a text the app kept was not told after a restart",
  );
});

test("the mail of a text the app said a turn carried is not bounced when its seat is archived before that turn ends: the seat read it", async () => {
  const { lead, peer } = await pair("archived-in-turn");
  const seen = receipts(peer);
  const asked = await mails(lead, peer, "which unit", "reply");
  assert.deepEqual(seen, ["dispatched"]);
  const turn = turnOf("archived-in-turn");
  await call("agent.turn.before", { agent: peer.agent, turnId: turn.id, turn }, context);
  agents[peer.agent.id] = { ...agents[peer.agent.id], deliver: () => Promise.reject(refusal("agent_archived")) };
  await call("agent.archive.after", { agent: peer.agent }, context);
  await mails(lead, peer, "the base moved", "nothing").catch(() => 0);
  assert.doesNotMatch(
    lead.inbox.join("\n"),
    new RegExp(`subject="UNDELIVERABLE: #${asked} `),
    "the ask the seat's turn carried was bounced as never read",
  );
});

test("a turn the app cut takes the texts it names off the seat's record: archived after, the seat bounces none of their mail, and the turn after is credited with its own", async () => {
  const { lead, peer } = await pair("cut");
  closes(peer);
  const asked = await mails(lead, peer, "which unit", "reply");
  await loads(peer);
  await cutTurn(peer, "agent_closed");
  await turnEnds(peer, "Resumed.");
  const told = await mails(lead, peer, "the base moved", "nothing");
  await turnEnds(peer, "Rebased.");
  assert.equal(answers(lead), told);
  agents[peer.agent.id] = { ...agents[peer.agent.id], deliver: () => Promise.reject(refusal("agent_archived")) };
  await call("agent.archive.after", { agent: peer.agent }, context);
  await mails(lead, peer, "the scale", "nothing").catch(() => 0);
  assert.doesNotMatch(
    lead.inbox.join("\n"),
    new RegExp(`subject="UNDELIVERABLE: #${asked} `),
    "the ask the cut turn carried was bounced as never read",
  );
});

test("a turn the app cut reporting nothing of it may have carried the texts the seat was kept: archived later, the seat bounces none of their mail, but bounces that of a text kept for it after", async () => {
  const { lead, peer } = await pair("cut-unreported");
  closes(peer);
  const asked = await mails(lead, peer, "which unit", "reply");
  await loads(peer);
  await cutTurn(peer, "daemon_restarted");
  await turnEnds(peer, "Resumed.");
  const told = await mails(lead, peer, "the base moved", "nothing");
  await turnEnds(peer, "Rebased.");
  assert.equal(answers(lead), told);
  closes(peer);
  const seen = receipts(peer);
  const unread = await mails(lead, peer, "which scale", "reply");
  assert.deepEqual(seen, ["queued"]);
  agents[peer.agent.id] = { ...agents[peer.agent.id], deliver: () => Promise.reject(refusal("agent_archived")) };
  await call("agent.archive.after", { agent: peer.agent }, context);
  await mails(lead, peer, "the scale", "nothing").catch(() => 0);
  const inbox = lead.inbox.join("\n");
  assert.doesNotMatch(
    inbox,
    new RegExp(`subject="UNDELIVERABLE: #${asked} `),
    "the ask a turn cut with nothing reported may have carried was bounced as never read",
  );
  assert.match(
    inbox,
    new RegExp(`subject="UNDELIVERABLE: #${unread} `),
    "the ask kept for the seat after the cut was not bounced",
  );
});

test("a text kept behind a turn the app cut reporting nothing of it is credited to the turn it opens after the cut", async () => {
  const { lead, peer } = await pair("cut-unreported-behind");
  closes(peer);
  await mails(lead, peer, "the base moved", "nothing");
  let behind = 0;
  await loads(peer, async () => void (behind = await mails(lead, peer, "which scale", "reply")));
  await cutTurn(peer, "daemon_restarted");
  await turnEnds(peer, "Linear.");
  assert.equal(answers(lead), behind, "the text kept behind the cut turn was not credited to the turn it opened");
});

test("a text handed before the room started again is credited to the turn it opens after the restart", async () => {
  const { lead, peer } = await pair("restart");
  closes(peer);
  const asked = await mails(lead, peer, "which unit", "reply");
  await restart();
  await loads(peer);
  await turnEnds(peer, "Seconds.");
  assert.equal(answers(lead), asked);
});

test("a turn the room's text opened, with more prompts typed into it than the app's result lists, is credited with that text's mail, read from the turn's steps", async () => {
  const { lead, peer } = await pair("long");
  const asked = await mails(lead, peer, "which unit", "reply");
  const typedIn = Array.from({ length: 21 }, (_, n) => ({
    type: "user_message",
    text: `And this, ${n}.`,
    clientMessageId: `typed-${n}`,
  }));
  await endTurn(peer, [...typedIn, { type: "assistant_message", text: "Seconds." }]);
  assert.equal(answers(lead), asked);
});

test("texts the app joined into a turn with more prompts typed into it than its result lists are each credited to it, read with their length from the turn's steps: archived after, the seat bounces none of their mail", async () => {
  const { lead, peer } = await pair("long-joined");
  closes(peer);
  await mails(lead, peer, "the base moved", "nothing");
  const asked = await mails(lead, peer, "which unit", "reply");
  await loads(peer);
  assert.match(peer.inbox.at(-1)!, /the base moved[\s\S]*which unit/, "the app joined the two texts");
  const typedIn = Array.from({ length: 21 }, (_, n) => ({
    type: "user_message",
    text: `And this, ${n}.`,
    clientMessageId: `typed-${n}`,
  }));
  await endTurn(peer, [...typedIn, { type: "assistant_message", text: "Seconds." }]);
  assert.equal(answers(lead), asked, "the joined ask was not credited to the turn it opened");
  agents[peer.agent.id] = { ...agents[peer.agent.id], deliver: () => Promise.reject(refusal("agent_archived")) };
  await call("agent.archive.after", { agent: peer.agent }, context);
  await mails(lead, peer, "the scale", "nothing").catch(() => 0);
  assert.doesNotMatch(
    lead.inbox.join("\n"),
    new RegExp(`subject="UNDELIVERABLE: #${asked} `),
    "the joined ask the turn carried was bounced as never read",
  );
});

test("a turn a person typed, which no text of the room's opened, is credited with no mail", async () => {
  const { lead, peer } = await pair("person");
  const turn = turnOf("typed");
  await call("agent.turn.before", { agent: peer.agent, turnId: turn.id, turn }, context);
  await endTurn(
    peer,
    [
      { type: "user_message", text: "Look at the bench.", clientMessageId: "typed-1" },
      { type: "assistant_message", text: "Looked." },
    ],
    "typed",
  );
  assert.equal(answers(lead), null);
});
