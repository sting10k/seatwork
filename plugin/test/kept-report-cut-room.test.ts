import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { deferred } from "./support/room";
import { turnOf, type TestSeat } from "./support/seats";

/** A Lead's report that closes its work, kept for its turn's end, when the app cuts that turn: it goes up once, with the end of the turn the room resumes, or, where the room gives up resuming, as a kept report of a seat at rest goes. */

const { agents, call, context, cutTurn, restart, seat, turnEnds } = pluginRoom(["claude-supervisor", "claude-lead"], {
  timers: "clock",
});

/** Turns the event loop until `until` holds or `ms` pass on a clock the mocked Date does not stop. */
const settle = async (until: () => boolean, ms: number) => {
  for (const end = performance.now() + ms; !until() && performance.now() < end;)
    await new Promise((resolve) => setImmediate(resolve));
};

/** The room's minute passes `count` times on its clock, each given its time to run. */
async function minutes(count: number): Promise<void> {
  for (let minute = 0; minute < count; minute += 1) {
    mock.timers.tick(60_000);
    await settle(() => false, 100);
  }
}

/** A turn of `who` begins. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** The mails `who` got since `from` whose subject starts with `signal`. */
const got = (who: TestSeat, from: number, signal: string) =>
  who.inbox.slice(from).filter((mail) => new RegExp(`subject="${signal}\\b`).test(mail));

/** A Supervisor and its Lead, the Lead in a turn in which it kept a DONE that names `marker`. */
async function keptDone(name: string, marker: string) {
  const supervisor = await seat(`sup-${name}`, "claude-supervisor", null, `[Supervisor] ${name}`);
  const lead = await seat(`lead-${name}`, "claude-lead", supervisor.agent.id, `[Lead] ${name}`);
  await turnEnds(lead, "I read the brief; the parser is next.");
  await minutes(1);
  const seen = supervisor.inbox.length;
  await startTurn(lead, `${name}-work`);
  await lead.mail({ to: "owner", signal: "DONE", subject: "the parser", body: `Merged the parser; ${marker}.` });
  assert.equal(got(supervisor, seen, "DONE").length, 0, "a kept DONE went before its turn ended");
  return { supervisor, lead, seen };
}

test("a Lead's kept DONE whose turn a reload cut goes up once, at the end of the turn the room resumes, first of what that end sends; a restart after sends it no more", async () => {
  const { supervisor, lead, seen } = await keptDone("reload", "41 of 41 pass");
  await cutTurn(lead, "agent_reloaded");
  await minutes(3);
  assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, "the room did not resume the cut turn");
  assert.equal(got(supervisor, seen, "DONE").length, 0, "the DONE went before the resumed turn ended");

  await turnEnds(lead, "The parser is merged.");
  const after = supervisor.inbox.slice(seen);
  assert.equal(got(supervisor, seen, "DONE").length, 1, `the Supervisor got: ${after.join("\n---\n")}`);
  assert.match(
    after[0],
    /subject="DONE: the parser"[\s\S]*41 of 41 pass/,
    "the DONE was not first of what the end sent",
  );

  const before = supervisor.inbox.length;
  await restart();
  await minutes(2);
  assert.deepEqual(supervisor.inbox.slice(before), [], "the restart sent the Supervisor more");
});

test("a Lead's kept DONE whose session closed under its turn waits through the minute's sweeps for the end of the turn the room resumes", async () => {
  const { supervisor, lead, seen } = await keptDone("closed", "the closed one");
  await cutTurn(lead, "agent_closed");
  await minutes(3);
  assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, "the room did not resume the cut turn");
  assert.equal(got(supervisor, seen, "DONE").length, 0, "the sweep sent the DONE before the resumed turn ended");

  await turnEnds(lead, "The parser is merged.");
  assert.equal(got(supervisor, seen, "DONE").length, 1);
});

test("a Lead's kept DONE whose turns reloads cut until the room gives up goes up once, after the room's FAILED, as a kept report of a seat at rest goes", async () => {
  const { supervisor, lead, seen } = await keptDone("gives-up", "the given-up one");
  // the tries come at the policy's delays, the longest two minutes
  for (let cut = 1; cut <= 3; cut += 1) {
    await cutTurn(lead, "agent_reloaded");
    await minutes(cut + 1);
    assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, `the room did not resume cut ${cut}`);
    assert.equal(got(supervisor, seen, "DONE").length, 0, `the DONE went while the room resumed cut ${cut}`);
    await startTurn(lead, `gives-up-${cut}`);
  }
  await cutTurn(lead, "agent_reloaded");
  assert.equal(got(supervisor, seen, "FAILED").length, 1, "the room did not give the Lead up");
  await minutes(2);
  assert.equal(got(supervisor, seen, "DONE").length, 1, "the kept DONE did not go once the room gave up");
  await minutes(3);
  assert.equal(got(supervisor, seen, "DONE").length, 1);
});

test("a Lead's kept DONE whose turn a reload cut, the room restarted before the resume, goes up once, at the end of the resumed turn", async () => {
  const { supervisor, lead, seen } = await keptDone("restart", "the restarted one");
  await cutTurn(lead, "agent_reloaded");
  await restart();
  await minutes(3);
  assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, "the room did not resume the cut turn after its restart");
  assert.equal(got(supervisor, seen, "DONE").length, 0, "the DONE went before the resumed turn ended");

  await turnEnds(lead, "The parser is merged.");
  assert.equal(got(supervisor, seen, "DONE").length, 1);
  await minutes(2);
  assert.equal(got(supervisor, seen, "DONE").length, 1);
});

test("a Lead's kept DONE whose turn closes while the minute's sweep reads its state waits for the end of the turn the room resumes", async () => {
  const { supervisor, lead, seen } = await keptDone("swept-cut", "cut during state read");
  const handle = agents[lead.agent.id] as { refresh: () => Promise<unknown> };
  const refresh = handle.refresh;
  const reading = deferred();
  const release = deferred();
  handle.refresh = async () => {
    handle.refresh = refresh;
    reading.resolve();
    await release.promise;
    return refresh();
  };
  mock.timers.tick(60_000);
  await reading.promise;
  await cutTurn(lead, "agent_closed");
  release.resolve();
  await settle(() => got(supervisor, seen, "DONE").length > 0, 100);
  assert.equal(got(supervisor, seen, "DONE").length, 0, "the sweep sent the DONE after the turn was cut");

  await minutes(3);
  assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, "the room did not resume the cut turn");
  assert.equal(got(supervisor, seen, "DONE").length, 0, "the DONE went before the resumed turn ended");

  await turnEnds(lead, "The parser is merged.");
  const after = supervisor.inbox.slice(seen);
  assert.equal(got(supervisor, seen, "DONE").length, 1, `the Supervisor got: ${after.join("\n---\n")}`);
  assert.match(
    after[0],
    /subject="DONE: the parser"[\s\S]*cut during state read/,
    "the kept DONE was not delivered at the resumed turn's end",
  );
});
