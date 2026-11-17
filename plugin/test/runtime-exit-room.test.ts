import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { ROOM_HOME } from "./support/room";

/** A seat's Claude process that dies with no turn of it running, as the fork reports it: a seat at rest, whose last turn ended and whose report went, is told nothing and nobody is told of it; a seat its background work held is resumed, its work having died with the report still owed; a turn that began and failed on the same words is retried as before. */

const { seat, fails, turnEnds, inBackground, dies, restart } = pluginRoom(["claude-lead", "claude-peer"], {
  // a failed turn is resumed at the next minute's sweep
  policy: (policy) => void (policy.room.recovery.delaysSeconds = [0, 0, 0]),
  timers: "clock",
});

const settle = async (until: () => boolean = () => false) => {
  for (let turn = 0; turn < 100 && !until(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
};
const minutes = async (count: number, until: () => boolean = () => false) => {
  for (let minute = 0; minute < count; minute += 1) {
    mock.timers.tick(60_000);
    await settle(until);
  }
};
/** The seats the room keeps a retry or a count of tries for. */
const kept = () =>
  existsSync(join(ROOM_HOME, "recovery.json"))
    ? Object.keys(JSON.parse(readFileSync(join(ROOM_HOME, "recovery.json"), "utf8")) as object)
    : [];
const DIED =
  "Claude stopped unexpectedly (exit code 1). Any background shells, monitors or other work it had running were terminated with it.";

/** A peer that reported its turn and is at rest under its lead. */
const atRest = async (name: string) => {
  const lead = await seat(`lead-${name}`, "claude-lead", null, `[Lead] ${name}`);
  const peer = await seat(`peer-${name}`, "claude-peer", lead.agent.id, `[Peer] ${name}`);
  await turnEnds(peer, "Done: the parser reads the new header.");
  await settle(() => lead.inbox.length > 0);
  assert.equal(lead.inbox.length, 1, "the report of the turn did not go up");
  return { lead, peer };
};

test("a seat at rest whose Claude process dies is told nothing and nobody is told of it, nothing is kept to resume it, and its next mail opens its next turn", async () => {
  await minutes(2);
  const { lead, peer } = await atRest("rest");
  await dies(peer);
  await minutes(5, () => peer.inbox.length > 0 || lead.inbox.length > 1);
  assert.deepEqual(peer.inbox, [], "a seat at rest was told its finished turn stopped on an error");
  assert.equal(lead.inbox.length, 1, "the seat above was told of a seat at rest whose process died");
  assert.ok(!kept().includes(peer.agent.id), "the room keeps a retry for a seat at rest");

  await lead.mail({ to: peer.agent.id, subject: "next", body: "Read the footer too.", needs: "reply" });
  await settle(() => peer.inbox.length > 0);
  assert.equal(peer.inbox.length, 1, "the next mail did not open the seat's next turn");
  assert.match(peer.inbox[0], /Read the footer too\./);
  await turnEnds(peer, "Done: the footer too.");
  await settle(() => lead.inbox.length > 1);
  assert.equal(lead.inbox.length, 2);
  assert.match(lead.inbox[1], /the footer too/);
  assert.doesNotMatch(lead.inbox[1], /new header/, "the report before the death went up again");
});

test("the plugin started again after a seat at rest died finds nothing to resume and tells nobody", async () => {
  const { lead, peer } = await atRest("again");
  await dies(peer);
  await restart();
  await minutes(3, () => peer.inbox.length > 0 || lead.inbox.length > 1);
  assert.deepEqual(
    peer.inbox,
    [],
    "the plugin started again told a seat at rest its finished turn stopped on an error",
  );
  assert.equal(lead.inbox.length, 1, "the plugin started again told the seat above of a seat at rest");
  assert.ok(!kept().includes(peer.agent.id), "the room keeps a retry for a seat at rest");
});

test("a seat its background work held, whose Claude process dies, is resumed as before: its work died and its report is owed", async () => {
  const lead = await seat("lead-held", "claude-lead", null, "[Lead] held");
  const peer = await seat("peer-held", "claude-peer", lead.agent.id, "[Peer] held");
  inBackground(peer);
  await turnEnds(peer, "Started the build in the background.");
  assert.deepEqual(lead.inbox, [], "a held seat reported before its work ended");

  await dies(peer);
  await minutes(2, () => peer.inbox.length > 0);
  assert.equal(peer.inbox.length, 1, "a held seat whose work died was not resumed");
  assert.match(peer.inbox[0], /^Your last turn stopped on an error of the model service/);
  assert.deepEqual(lead.inbox, [], "the seat above was told of a death the room resumes");
});

test("a turn that began and failed on the same words is retried as before", async () => {
  const lead = await seat("lead-began", "claude-lead", null, "[Lead] began");
  const peer = await seat("peer-began", "claude-peer", lead.agent.id, "[Peer] began");
  await fails(peer, DIED);
  await minutes(2, () => peer.inbox.length > 0);
  assert.equal(peer.inbox.length, 1, "a turn that began and failed was not resumed");
  assert.match(peer.inbox[0], /^Your last turn stopped on an error of the model service/);
  assert.deepEqual(lead.inbox, []);
});
