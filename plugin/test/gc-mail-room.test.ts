import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { parserRepo, type TestSeat } from "./support/seats";
import { startsNoted } from "./support/start";
import { git } from "./support/git";
import { MailStore } from "../server/coordination/store";
import { Rounds, SeatRounds } from "../server/orchestration/rounds";
import { AcceptanceStore } from "../server/acceptance/store";
import { PROJECT_FILES, ACCEPTANCE_DIR } from "../server/paths";
import acceptanceTable from "../shared/acceptance.json";

/** The room's own clean-up keeps finished mail on the mail's days, while what it holds of seats and tasks keeps the logs' days. */

const DAY_MS = 86_400_000;
const ROUNDS = join(ROOM_HOME, "rounds.json");
const SEAT_ROUNDS = join(ROOM_HOME, "seat-rounds.json");
let home = "";
let finished = 0;

/** A finished mail in the project's store, a start of a writer the room no longer sees, a task's round and the rejections of a seat the room no longer sees, all written now. */
function seedNow(): void {
  home = registerProject(PROJECT, "keep");
  const mail = new MailStore(join(home, PROJECT_FILES.mail), 2000);
  const done = mail.insert(
    {
      sender: "lead-k",
      senderRole: "lead",
      signal: "",
      subject: "done",
      body: "done",
      needs: "nothing",
      fingerprint: "k",
    },
    [{ seat: "peer-k", kind: "to", priority: "action" }],
  );
  mail.mark("peer-k", [done.id], "delivered", "idle");
  finished = done.id;
  mail.close();
  const acceptance = new AcceptanceStore(ACCEPTANCE_DIR, 5000);
  acceptance.noteStart("gone-writer", PROJECT, null);
  acceptance.close();
  new Rounds(ROUNDS).handedIn("gone-task");
  new SeatRounds(SEAT_ROUNDS).rejected("gone-seat");
}

const { seat, call, context, agents, handsIn, restart } = pluginRoom(
  ["claude-supervisor", "claude-lead", "claude-peer"],
  {
    before: seedNow,
  },
);

/** The room's clean-up run with the clock `days` on. */
async function cleanAfter(days: number): Promise<void> {
  mock.timers.enable({ apis: ["Date"], now: Date.now() + days * DAY_MS });
  try {
    await call("rpc room.clean", {}, context);
  } finally {
    mock.timers.reset();
  }
}

/** The code of the refusal `from` gets for a mail to `to` by its whole id. */
async function refusal(from: TestSeat, to: TestSeat): Promise<string> {
  const error = await from.mail({ to: to.agent.id, subject: "s", body: "s", needs: "nothing" }).then(
    () => assert.fail("a mail to an archived seat was sent"),
    (error: Error) => error,
  );
  return JSON.parse(error.message).error.code;
}

/** Whether the project's mail store still holds the finished mail. */
function mailKept(): boolean {
  const mail = new MailStore(join(home, PROJECT_FILES.mail), 2000);
  try {
    return mail.get(finished) !== null;
  } finally {
    mail.close();
  }
}

test("finished mail ten days old stays while a seat start, a task round, a gone seat's rejections and an archived seat of that age go as before; past thirty days the mail goes too", async () => {
  const sup = await seat("sup-keep", "claude-supervisor", null, "[Supervisor] keep");
  const lead = await seat("lead-keep", "claude-lead", sup.agent.id, "[Lead] keep");
  // a newer seat in the project, so the archived Lead is not the one the room keeps for it, under an id that does not start with the Lead's, which would name it once the Lead is forgotten
  await seat("lead-after", "claude-lead", sup.agent.id, "[Lead] after");
  Object.assign(agents[lead.agent.id], { current: () => ({ status: "closed", archivedAt: new Date().toISOString() }) });
  await cleanAfter(0);
  assert.equal(await refusal(sup, lead), "RECIPIENT_GONE", "an archived seat just gone was forgotten");

  await cleanAfter(10);
  assert.equal(mailKept(), true, "finished mail ten days old was swept");
  const acceptance = new AcceptanceStore(ACCEPTANCE_DIR, 5000);
  const start = acceptance.startOf("gone-writer");
  acceptance.close();
  assert.equal(start, null, "a seat start ten days old was kept");
  assert.equal(new Rounds(ROUNDS).open("gone-task"), false, "a task round ten days old was kept");
  assert.equal(new SeatRounds(SEAT_ROUNDS).count("gone-seat"), 0, "the rejections of a seat gone ten days were kept");
  assert.equal(await refusal(sup, lead), "UNKNOWN_RECIPIENT", "an archived seat gone ten days is still remembered");

  await cleanAfter(31);
  assert.equal(mailKept(), false, "finished mail past thirty days is still kept");
});

/** Runs `work` with the clock `days` past `from`. */
async function at<T>(from: number, days: number, work: () => T | Promise<T>): Promise<T> {
  mock.timers.enable({ apis: ["Date"], now: from + days * DAY_MS });
  try {
    return await work();
  } finally {
    mock.timers.reset();
  }
}

/** Where the room keeps a writer's start: the commit it began on, or null where the row is gone. */
function startOf(writer: TestSeat): string | null {
  const acceptance = new AcceptanceStore(ACCEPTANCE_DIR, 5000);
  try {
    return acceptance.startOf(writer.agent.id)?.start_head ?? null;
  } finally {
    acceptance.close();
  }
}

/** The base and head of each ACCEPT the room keeps of `writer`'s work. */
function acceptsOf(writer: TestSeat): { base: string | null; head: string | null }[] {
  const acceptance = new AcceptanceStore(ACCEPTANCE_DIR, 5000);
  try {
    return (acceptance as unknown as { db: import("node:sqlite").DatabaseSync }).db
      .prepare("SELECT base, head FROM accepts WHERE writer = ?")
      .all(writer.agent.id)
      .map((row) => ({ base: row.base as string | null, head: row.head as string | null }));
  } finally {
    acceptance.close();
  }
}

/** A Lead and its Peer in a tree of their own, the Peer's commit handed in: the hand-in's mail id, the commit it began on and the one it handed in. */
async function handedIn(name: string) {
  const repo = parserRepo(name);
  registerProject(repo, name);
  const lead = await seat(`lead-${name}`, "claude-lead", null, `[Lead] ${name}`, repo);
  const peer = await seat(`peer-${name}`, "claude-peer", lead.agent.id, `[Peer] ${name}`, repo);
  await startsNoted(lead.agent.id, peer.agent.id);
  const base = git(repo, "rev-parse", "HEAD");
  await handsIn(peer, "abc1: one more constant.", repo);
  const handIn = Number(/<mail id="(\d+)"/.exec(lead.inbox.at(-1)!)![1]);
  return { repo, lead, peer, handIn, base, head: git(repo, "rev-parse", "HEAD") };
}

/** The room's clean-up, once a day for `days` days from `from`. */
async function cleanDaily(from: number, days: number): Promise<void> {
  for (let day = 1; day <= days; day += 1) await at(from, day, () => call("rpc room.clean", {}, context));
}

test("an open Peer idle ten days keeps the rejections it met", async () => {
  const from = Date.now();
  const lead = await seat("lead-gc-rejected", "claude-lead", null, "[Lead] rejected");
  const peer = await seat("peer-gc-rejected", "claude-peer", lead.agent.id, "[Peer] rejected");
  await lead.mail({ to: peer.agent.id, signal: "REJECT", subject: "abc1", body: "Repair it.", needs: "nothing" });
  await cleanDaily(from, 10);
  assert.equal(
    new SeatRounds(SEAT_ROUNDS).count(peer.agent.id),
    1,
    "the rejections of an open Peer idle ten days went",
  );
});

test("an open Peer idle ten days keeps its start: its commit is copied, and an ACCEPT given once it is archived keeps its base and head; its start stays three days from its archive, then goes", async () => {
  const from = Date.now();
  const { lead, peer, handIn, base, head } = await handedIn("gc-open");
  await cleanDaily(from, 10);
  // the Lead hands nothing in, so only its being open keeps its start
  assert.equal(startOf(lead), base, "the start of an open Lead idle ten days went");
  assert.equal(new Rounds(ROUNDS).open(peer.agent.id), true, "the round of an open Peer idle ten days went");
  const copy = await at(from, 10.9, () => lead.call("seatwork_acceptance", { seat: peer.agent.id }));
  assert.match(copy, new RegExp(`the commit ${head.slice(0, 8)} `), copy);
  await at(from, 10.9, async () => {
    delete agents[peer.agent.id];
    await call("agent.archive.after", { agent: peer.agent }, context);
    await lead.mail({ reply_to: handIn, signal: "ACCEPT", subject: "abc1", body: "Holds.", needs: "nothing" });
  });
  assert.deepEqual(acceptsOf(peer), [{ base, head }], "the ACCEPT of the archived Peer kept no base and head");
  await at(from, 13.4, () => call("rpc room.clean", {}, context));
  assert.equal(startOf(peer), base, "the start of a Peer archived two and a half days ago went");
  await at(from, 14.9, () => call("rpc room.clean", {}, context));
  assert.equal(startOf(peer), null, "the start of a Peer archived four days ago stayed");
});

test("an open Peer the app archived while the room was down, unheard, is taken for archived by the clean-up, and its start stays three days from then: an ACCEPT two and a half days on keeps its base and head", async () => {
  const from = Date.now();
  const { lead, peer, handIn, base, head } = await handedIn("gc-unheard");
  await cleanDaily(from, 10);
  delete agents[peer.agent.id];
  await restart();
  await at(from, 10.9, () => call("rpc room.clean", {}, context));
  await at(from, 10.9 + 10 / 1440, () => call("rpc room.clean", {}, context));
  await at(from, 13.4, async () => {
    await call("rpc room.clean", {}, context);
    await lead.mail({ reply_to: handIn, signal: "ACCEPT", subject: "abc1", body: "Holds.", needs: "nothing" });
  });
  assert.deepEqual(acceptsOf(peer), [{ base, head }], "the ACCEPT of the Peer gone unheard kept no base and head");
  await at(from, 14.9, () => call("rpc room.clean", {}, context));
  assert.equal(startOf(peer), null, "the start of a Peer gone unheard four days ago stayed");
});

test("a Peer archived before its Lead judged its hand-in stays a seat the Lead may judge past the logs' days and a restart: an ACCEPT five days on is taken and keeps its base and head; once judged, its start goes at the next clean-up", async () => {
  const from = Date.now();
  const { repo, lead, peer, handIn, base, head } = await handedIn("gc-unjudged");
  await at(from, 1, async () => {
    delete agents[peer.agent.id];
    await call("agent.archive.after", { agent: peer.agent }, context);
  });
  // a seat newer in the project and its folder, so the room does not keep the Peer as their newest
  await seat("later-gc-unjudged", "claude-peer", lead.agent.id, "[Peer] later", repo);
  for (let day = 2; day <= 5; day += 1) await at(from, day, () => call("rpc room.clean", {}, context));
  await restart();
  await at(from, 5.5, () => call("rpc room.clean", {}, context));
  await at(from, 6, () =>
    lead.mail({ reply_to: handIn, signal: "ACCEPT", subject: "abc1", body: "Holds.", needs: "nothing" }),
  );
  assert.deepEqual(
    acceptsOf(peer),
    [{ base, head }],
    "the ACCEPT of the Peer archived five days ago kept no base and head",
  );
  await at(from, 6.1, () => call("rpc room.clean", {}, context));
  assert.equal(startOf(peer), null, "the start of a Peer judged and archived five days ago stayed");
});

test("a hand-in no verdict judged stays past the verdict records' keep while its Lead is open, and with it the start of its Peer archived since", async () => {
  const from = Date.now();
  const { repo, lead, peer, base } = await handedIn("gc-long");
  await at(from, 0.5, async () => {
    delete agents[peer.agent.id];
    await call("agent.archive.after", { agent: peer.agent }, context);
  });
  await seat("later-gc-long", "claude-peer", lead.agent.id, "[Peer] later", repo);
  await cleanDaily(from, acceptanceTable.keepDays + 2);
  assert.equal(startOf(peer), base, "the start of a Peer whose hand-in waits on its open Lead went past the keep");
});
