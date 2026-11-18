import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { keptRetries } from "./support/room";
import type { TestSeat } from "./support/seats";
import { until } from "./support/until";

/** A seat's Claude process that dies with no turn of it running, as the fork reports it: a seat at rest, whose last turn ended and whose report went, is told nothing and nobody is told of it; a seat its background work held is resumed, its work having died with the report still owed; a turn that began and failed on the same words is retried as before. */

const { seat, fails, turnEnds, inBackground, dies, restart } = pluginRoom(["claude-lead", "claude-peer"], {
  // a failed turn is resumed at the next minute's sweep
  policy: (policy) => void (policy.room.recovery.delaysSeconds = [0, 0, 0]),
  timers: "clock",
});

/** The room's minute passes `count` times on its clock. */
const minutes = (count: number) => {
  for (let minute = 0; minute < count; minute += 1) mock.timers.tick(60_000);
};
const DIED =
  "Claude stopped unexpectedly (exit code 1). Any background shells, monitors or other work it had running were terminated with it.";

/** A peer that reported its turn and is at rest under its lead. */
const atRest = async (name: string) => {
  const lead = await seat(`lead-${name}`, "claude-lead", null, `[Lead] ${name}`);
  const peer = await seat(`peer-${name}`, "claude-peer", lead.agent.id, `[Peer] ${name}`);
  await turnEnds(peer, "Done: the parser reads the new header.");
  await until("the report of the turn", () => lead.inbox.length > 0);
  return { lead, peer };
};

/** The lead's next mail opens the peer's next turn, whose report goes up alone: what is claimed not to come is read once these have come, as a RESUME rests on a retry the room keeps as it reads the death, before the peer's next mail can move, and a report up on a run kept for it, which the next turn's report would carry. */
async function nextMailOpensIt(lead: TestSeat, peer: TestSeat): Promise<void> {
  await lead.mail({ to: peer.agent.id, subject: "next", body: "Read the footer too.", needs: "reply" });
  await until("the next mail", () => peer.inbox.length > 0);
  assert.match(peer.inbox[0], /Read the footer too\./, "a seat at rest was told its finished turn stopped on an error");
  await turnEnds(peer, "Done: the footer too.");
  await until("the report of the next turn", () => lead.inbox.length > 1);
  assert.deepEqual(
    lead.inbox.map((one) => [/the footer too/.test(one), /new header/.test(one)]),
    [
      [false, true],
      [true, false],
    ],
    "the seat above was told of a seat at rest whose process died, or its report before the death went up again",
  );
  assert.equal(peer.inbox.length, 1, "a seat at rest was told its finished turn stopped on an error");
  assert.ok(!keptRetries().includes(peer.agent.id), "the room keeps a retry for a seat at rest");
}

test("a seat at rest whose Claude process dies is told nothing and nobody is told of it, nothing is kept to resume it, and its next mail opens its next turn", async () => {
  const { lead, peer } = await atRest("rest");
  await dies(peer);
  minutes(5);
  await nextMailOpensIt(lead, peer);
});

test("the plugin started again after a seat at rest died finds nothing to resume and tells nobody", async () => {
  const { lead, peer } = await atRest("again");
  await dies(peer);
  await restart();
  // the first minute's pass lists the seats the room did not see come to rest; the next ones resume what it kept
  minutes(3);
  await nextMailOpensIt(lead, peer);
});

test("a seat its background work held, whose Claude process dies, is resumed as before: its work died and its report is owed", async () => {
  const lead = await seat("lead-held", "claude-lead", null, "[Lead] held");
  const peer = await seat("peer-held", "claude-peer", lead.agent.id, "[Peer] held");
  inBackground(peer);
  await turnEnds(peer, "Started the build in the background.");
  assert.deepEqual(lead.inbox, [], "a held seat reported before its work ended");

  // the room reads the finish in error while the app reports it, before the death's report returns
  await dies(peer);
  assert.deepEqual(lead.inbox, [], "the seat above was told of a death the room resumes");
  minutes(1);
  await until("the RESUME", () => peer.inbox.length > 0);
  assert.match(peer.inbox[0], /^Your last turn stopped on an error of the model service/);
});

test("a turn that began and failed on the same words is retried as before", async () => {
  const lead = await seat("lead-began", "claude-lead", null, "[Lead] began");
  const peer = await seat("peer-began", "claude-peer", lead.agent.id, "[Peer] began");
  await fails(peer, DIED);
  assert.deepEqual(lead.inbox, []);
  minutes(1);
  await until("the RESUME", () => peer.inbox.length > 0);
  assert.match(peer.inbox[0], /^Your last turn stopped on an error of the model service/);
});
