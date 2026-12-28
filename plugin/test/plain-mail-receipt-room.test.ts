import assert from "node:assert/strict";
import { test } from "node:test";
import { roomProjectDir } from "../server/orchestration/registry";
import { above, ROLES, traits } from "../shared/workflow";
import { minutes } from "./support/idle";
import { pluginRoom } from "./support/plugin";
import { turnOf, type TestSeat } from "./support/seats";

/** The receipt of a plain mail that reached the seat above, which the turn's final message reaches too: it points the sender at that mail, and only where no report may carry the turn. */

const { call, context, cutTurn, restart, seat, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer"],
  { timers: "clock" },
);

const TITLE = "Watchtower";

/** A turn of `who` begins. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** A Lead in a turn, a Peer under it, and the Supervisor that made it. */
async function team(name: string) {
  const owner = await seat(`above-${name}`, "claude-supervisor", null, `[Supervisor] ${TITLE}`);
  const lead = await seat(`lead-${name}`, "claude-lead", owner.agent.id, "[Lead] Build the parser");
  const peer = await seat(`peer-${name}`, "claude-peer", lead.agent.id, "[Peer] Write the parser");
  await startTurn(lead, `${name}-work`);
  return { owner, lead, peer };
}

const receiptOf = async (who: TestSeat, args: Record<string, unknown>) => JSON.parse(await who.mail(args));

/** Whether a receipt's note points at the mail it is the receipt of. */
const pointsAtMail = (receipt: { sent?: number; kept?: number; note?: string }): boolean => {
  const id = receipt.sent ?? receipt.kept;
  assert.ok(id, `no mail in the receipt: ${JSON.stringify(receipt)}`);
  return new RegExp(`#${id}\\b`).test(receipt.note ?? "");
};

/** The first mark of the seat above the Lead a receipt shows: its id, its title, or a role above a Lead by its name, label or profile; null for none. */
const revealsAbove = (receipt: object, owner: TestSeat): string | null =>
  [
    owner.agent.id,
    TITLE,
    ...ROLES.filter((role) => above(role, "lead")).flatMap((role) => [role, traits(role).label, traits(role).profile]),
  ].find((mark) => new RegExp(`\\b${mark}\\b`, "i").test(JSON.stringify(receipt))) ?? null;

const REACHES_OWNER: Record<string, (peer: string) => Record<string, unknown>> = {
  "to its Owner": () => ({ to: "owner" }),
  "to its Owner and a Peer": (peer) => ({ to: ["owner", peer] }),
  "to a Peer with its Owner in copy": (peer) => ({ to: peer, cc: ["owner"] }),
};

for (const [index, [route, args]] of Object.entries(REACHES_OWNER).entries())
  test(`a Lead's plain mail ${route} is pointed at by its receipt, and by the receipt of the same mail sent again, neither naming the seat above`, async () => {
    const { owner, lead, peer } = await team(`up-${index}`);
    const mail = { ...args(peer.agent.id), subject: "the parser", body: "The parser reads every fixture." };
    const first = await receiptOf(lead, mail);
    assert.ok(pointsAtMail(first), JSON.stringify(first));
    assert.equal(revealsAbove(first, owner), null, JSON.stringify(first));

    const again = await receiptOf(lead, mail);
    assert.deepEqual([again.sent, again.replayed], [first.sent, true]);
    assert.ok(pointsAtMail(again), JSON.stringify(again));
    assert.equal(revealsAbove(again, owner), null, JSON.stringify(again));
  });

test("a Lead's plain mail to a Peer alone is not pointed at by its receipt, nor when sent again", async () => {
  const { lead, peer } = await team("down");
  const mail = { to: peer.agent.id, body: "Start with the tokens." };
  assert.equal(pointsAtMail(await receiptOf(lead, mail)), false);
  const again = await receiptOf(lead, mail);
  assert.equal(again.replayed, true);
  assert.equal(pointsAtMail(again), false);
});

test("a Lead's verdict on a Peer's work with its Owner in copy is not pointed at by its receipt", async () => {
  const { lead, peer } = await team("verdict");
  const verdict = { to: peer.agent.id, cc: ["owner"], signal: "REJECT", body: "The third fixture fails." };
  assert.equal(pointsAtMail(await receiptOf(lead, verdict)), false);
});

for (const signal of ["NOTED", "COURSE_CHANGED", "DECISION_NEEDED", "DONE"])
  test(`a ${signal} to a Lead's Owner is not pointed at by its receipt, nor is a plain mail sent, or sent again, after it in the turn; one in the next turn is`, async () => {
    const { lead } = await team(`signal-${signal.toLowerCase().replace("_", "-")}`);
    const before = { to: "owner", body: "The parser is half written." };
    assert.equal(pointsAtMail(await receiptOf(lead, before)), true);

    assert.equal(pointsAtMail(await receiptOf(lead, { to: "owner", signal, body: "The plan as it stands." })), false);
    assert.equal(pointsAtMail(await receiptOf(lead, { to: "owner", body: "The fixtures are in." })), false);
    const again = await receiptOf(lead, before);
    assert.equal(again.replayed, true);
    assert.equal(pointsAtMail(again), false);

    await turnEnds(lead, "That is where it stands.");
    await startTurn(lead, `after-${signal}`);
    assert.equal(pointsAtMail(await receiptOf(lead, { to: "owner", body: "The next part began." })), true);
  });

test("a plain mail answered as a repeat of a NOTED from an earlier turn, whose words it says under the same subject, is not pointed at by its receipt", async () => {
  const { lead } = await team("repeats-noted");
  const body = "The parser reads every fixture.";
  const noted = await receiptOf(lead, { to: "owner", signal: "NOTED", subject: "the parser", body });
  await turnEnds(lead, "That is where it stands.");
  await startTurn(lead, "repeats-noted-next");
  const again = await receiptOf(lead, { to: "owner", subject: "NOTED: the parser", body });
  assert.deepEqual([again.sent, again.replayed], [noted.sent, true]);
  assert.equal(pointsAtMail(again), false, JSON.stringify(again));
});

test("in a turn the room resumes after a restart, a plain mail to its Owner is not pointed at for a Lead whose DONE from the cut turn is still kept, and is for one that kept none", async () => {
  const kept = await team("kept");
  const none = await team("none-kept");
  const done = await receiptOf(kept.lead, { to: "owner", signal: "DONE", body: "The parser is merged." });
  assert.ok(done.kept, JSON.stringify(done));
  for (const { lead } of [kept, none]) await cutTurn(lead, "agent_reloaded");
  await restart();
  await minutes(3);
  const mail = { to: "owner", body: "The fixtures are listed in the readme." };
  for (const [{ lead }, points] of [
    [kept, false],
    [none, true],
  ] as const) {
    assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, "the room did not resume the cut turn");
    assert.equal(pointsAtMail(await receiptOf(lead, mail)), points, lead.agent.id);
  }
});

test("a plain mail of a seat whose turns no seat reads is not pointed at by its receipt: a Lead a person opened, a Supervisor under HQ, HQ", async () => {
  const alone = await seat("lead-alone", "claude-lead", null, "[Lead] Opened by a person");
  const peer = await seat("peer-alone", "claude-peer", alone.agent.id, "[Peer] Write the parser");
  const hq = await seat("hq-top", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-under-hq", "claude-supervisor", hq.agent.id, `[Supervisor] ${TITLE}`);
  const lead = await seat("lead-under-hq", "claude-lead", supervisor.agent.id, "[Lead] Build the parser");
  for (const [from, to] of [
    [alone, peer],
    [supervisor, lead],
    [hq, supervisor],
  ])
    assert.equal(
      pointsAtMail(await receiptOf(from, { to: to.agent.id, body: "Start with the tokens." })),
      false,
      from.agent.title,
    );
});
