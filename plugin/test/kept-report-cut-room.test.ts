import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { deferred, ROOM_HOME } from "./support/room";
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

test("a Lead's kept DONE stays kept when the app already shows the seat idle while the room still holds its turn running", async () => {
  const { supervisor, lead, seen } = await keptDone("idle-before-cut", "idle before cut event");
  const handle = agents[lead.agent.id] as { current: () => Record<string, unknown> };
  const current = handle.current;
  handle.current = () => ({ ...current(), status: "idle" });
  try {
    await minutes(1);
    assert.equal(
      got(supervisor, seen, "DONE").length,
      0,
      "the sweep took the DONE while the room held the turn running",
    );
  } finally {
    handle.current = current;
  }

  await cutTurn(lead, "agent_closed");
  await minutes(3);
  assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, "the room did not resume the cut turn");
  assert.equal(got(supervisor, seen, "DONE").length, 0, "the DONE went before the resumed turn ended");

  await turnEnds(lead, "The parser is merged.");
  const after = supervisor.inbox.slice(seen);
  assert.equal(got(supervisor, seen, "DONE").length, 1, `the Supervisor got: ${after.join("\n---\n")}`);
  assert.match(after[0], /subject="DONE: the parser"[\s\S]*idle before cut event/);
});

test("a Lead's kept DONE stays with its normal finish when the minute's sweep runs while the finish reads the seat: its self-wake-ups are canceled and no second report is queued", async () => {
  const supervisor = await seat("sup-finish-sweep", "claude-supervisor", null, "[Supervisor] finish-sweep");
  const lead = await seat("lead-finish-sweep", "claude-lead", supervisor.agent.id, "[Lead] finish-sweep");
  await startTurn(lead, "finish-sweep-t0");
  await lead.mail({ action: "wake", in_minutes: 30, note: "check build later" });
  await turnEnds(lead, "Waiting on the build.");
  await minutes(1);
  const seen = supervisor.inbox.length;
  await startTurn(lead, "finish-sweep-t1");
  await lead.mail({ to: "owner", signal: "DONE", subject: "the parser", body: "Merged during finish sweep." });

  const handle = agents[lead.agent.id] as { refresh: () => Promise<unknown>; current: () => Record<string, unknown> };
  const refresh = handle.refresh;
  const current = handle.current;
  const inSpent = deferred();
  const release = deferred();
  let held = false;
  handle.current = () => ({ ...current(), status: "idle" });
  handle.refresh = async () => {
    if (!held) {
      held = true;
      inSpent.resolve();
      await release.promise;
    }
    return refresh();
  };
  try {
    const ending = turnEnds(lead, "The parser is merged.");
    await inSpent.promise;
    await minutes(1);
    assert.equal(got(supervisor, seen, "DONE").length, 0, "the sweep stole the kept DONE mid-finish");
    release.resolve();
    await ending;
  } finally {
    handle.refresh = refresh;
    handle.current = current;
  }

  const after = supervisor.inbox.slice(seen);
  assert.equal(got(supervisor, seen, "DONE").length, 1, `the Supervisor got: ${after.join("\n---\n")}`);
  assert.match(after[0], /subject="DONE: the parser"[\s\S]*Merged during finish sweep\./);
  assert.doesNotMatch(
    await lead.mail({ action: "wakes" }),
    /check build later/,
    "closeOwnWakes did not cancel the earlier self-wake-up",
  );
  // a later mail that opens the Supervisor's turn pulls any queued quiet mail with it, proving no stray TURN ENDED was queued
  const later = supervisor.inbox.length;
  await lead.mail({ to: "owner", subject: "follow-up note", body: "Ready for the next task." });
  assert.equal(
    got(supervisor, later, "turn ended").length,
    0,
    `a duplicate TURN ENDED rode onto the Supervisor's next opening: ${supervisor.inbox.slice(later).join("\n---\n")}`,
  );
});

test("a stale idle state read from the minute's sweep does not steal a newer kept DONE from a turn that started meanwhile", async () => {
  const supervisor = await seat("sup-stale-replace", "claude-supervisor", null, "[Supervisor] stale-replace");
  const lead = await seat("lead-stale-replace", "claude-lead", supervisor.agent.id, "[Lead] stale-replace");
  await turnEnds(lead, "I read the brief; the parser is next.");
  await minutes(1);
  const seen = supervisor.inbox.length;
  await lead.mail({ to: "owner", signal: "DONE", subject: "old work", body: "older kept DONE." });

  const handle = agents[lead.agent.id] as { refresh: () => Promise<unknown>; current: () => Record<string, unknown> };
  const refresh = handle.refresh;
  const current = handle.current;
  const reading = deferred();
  const release = deferred();
  handle.refresh = async () => {
    handle.refresh = refresh;
    reading.resolve();
    await release.promise;
    return refresh();
  };
  try {
    mock.timers.tick(60_000);
    await reading.promise;
    await startTurn(lead, "stale-replace-new");
    await lead.mail({ to: "owner", signal: "DONE", subject: "new work", body: "NEW DONE WHILE RUNNING." });
    handle.current = () => ({ ...current(), status: "idle" });
    release.resolve();
    await settle(() => got(supervisor, seen, "DONE").length > 0, 100);
    assert.equal(got(supervisor, seen, "DONE").length, 0, "the sweep stole the new running turn's kept DONE");
  } finally {
    handle.refresh = refresh;
    handle.current = current;
  }

  await turnEnds(lead, "New work is merged.");
  const after = supervisor.inbox.slice(seen);
  assert.equal(got(supervisor, seen, "DONE").length, 1, `the Supervisor got: ${after.join("\n---\n")}`);
  assert.match(after[0], /subject="DONE: new work"[\s\S]*NEW DONE WHILE RUNNING\./);
});

test("a promise self-wake set inside a cut turn survives its resumed DONE while an earlier backstop self-wake still cancels", async () => {
  const supervisor = await seat("sup-r2-single", "claude-supervisor", null, "[Supervisor] r2-single");
  const lead = await seat("lead-r2-single", "claude-lead", supervisor.agent.id, "[Lead] r2-single");

  await startTurn(lead, "r2-single-t1");
  await lead.mail({ action: "wake", in_minutes: 30, note: "earlier backstop: check writer" });
  await turnEnds(lead, "Writer running.");
  mock.timers.tick(5_000);

  const seen = supervisor.inbox.length;
  await startTurn(lead, "r2-single-t2");
  mock.timers.tick(2_000);
  await lead.mail({ action: "wake", in_minutes: 1440, note: "promise in DONE: rerun bench tomorrow" });
  await lead.mail({ to: "owner", signal: "DONE", subject: "bench fix", body: "Merged; promise wake set." });
  await cutTurn(lead, "agent_reloaded");
  await minutes(3);
  assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/);

  await turnEnds(lead, "Already reported in kept DONE.");
  assert.equal(got(supervisor, seen, "DONE").length, 1);
  const { wakes } = JSON.parse(await lead.mail({ action: "wakes" })) as { wakes: { note: string }[] };
  assert.deepEqual(
    wakes.map((one) => one.note),
    ["promise in DONE: rerun bench tomorrow"],
    "promise wake set inside cut turn did not survive resumed DONE or earlier backstop was not canceled",
  );
});

test("the earliest known start of a cut turn carries across consecutive cuts and a plugin restart so its promise self-wake survives resumed DONE", async () => {
  const supervisor = await seat("sup-r2-chain", "claude-supervisor", null, "[Supervisor] r2-chain");
  const lead = await seat("lead-r2-chain", "claude-lead", supervisor.agent.id, "[Lead] r2-chain");

  await startTurn(lead, "r2-chain-t1");
  await lead.mail({ action: "wake", in_minutes: 30, note: "earlier backstop: check parser" });
  await turnEnds(lead, "Parser running.");
  mock.timers.tick(5_000);

  const seen = supervisor.inbox.length;
  await startTurn(lead, "r2-chain-t2");
  mock.timers.tick(2_000);
  await lead.mail({ action: "wake", in_minutes: 1440, note: "promise in cut 1: check nightly" });
  await lead.mail({ to: "owner", signal: "DONE", subject: "parser fix", body: "Merged; nightly promise wake set." });
  await cutTurn(lead, "agent_reloaded");
  await restart();
  await minutes(3);
  assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, "first resume did not arrive after restart");

  await startTurn(lead, "r2-chain-t3");
  mock.timers.tick(2_000);
  await lead.mail({ action: "wake", in_minutes: 1440, note: "promise in cut 2: verify logs" });
  await cutTurn(lead, "agent_reloaded");
  await minutes(3);
  assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, "second resume did not arrive");

  await turnEnds(lead, "Finished after restart and two cuts.");
  assert.equal(got(supervisor, seen, "DONE").length, 1);
  const { wakes } = JSON.parse(await lead.mail({ action: "wakes" })) as { wakes: { note: string }[] };
  assert.deepEqual(
    wakes.map((one) => one.note),
    ["promise in cut 1: check nightly", "promise in cut 2: verify logs"],
    "earliest known start was lost across consecutive cuts or restart",
  );
});

test("when a cut event carries no startedAt, the room invents no earlier timestamp and falls back to the resumed turn's start", async () => {
  const supervisor = await seat("sup-r2-nostart", "claude-supervisor", null, "[Supervisor] r2-nostart");
  const lead = await seat("lead-r2-nostart", "claude-lead", supervisor.agent.id, "[Lead] r2-nostart");

  await startTurn(lead, "r2-nostart-t1");
  mock.timers.tick(2_000);
  await lead.mail({ action: "wake", in_minutes: 1440, note: "pre-cut wake with unknown start" });
  await lead.mail({ to: "owner", signal: "DONE", subject: "no-start fix", body: "Merged." });
  // emit a cut whose event supplies no turn.startedAt
  await call(
    "agent.turn.after",
    {
      agent: lead.agent,
      turnId: "r2-nostart-t1",
      outcome: { kind: "canceled", reason: "agent_closed", cause: "agent_closed" },
      turn: { id: "r2-nostart-t1", startedAt: "", endedAt: new Date().toISOString() },
      result: null,
    },
    context,
  );
  const saved = JSON.parse(readFileSync(join(ROOM_HOME, "recovery.json"), "utf8")) as Record<
    string,
    { cut?: { since?: string } }
  >;
  assert.equal(saved[lead.agent.id]?.cut?.since, undefined, "room invented a since timestamp when Paseo supplied none");

  await minutes(3);
  assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/);
  await startTurn(lead, "r2-nostart-resumed");
  mock.timers.tick(2_000);
  await lead.mail({ action: "wake", in_minutes: 1440, note: "promise set in resumed turn" });
  await turnEnds(lead, "Done after unknown-start cut.");
  const { wakes } = JSON.parse(await lead.mail({ action: "wakes" })) as { wakes: { note: string }[] };
  assert.deepEqual(
    wakes.map((one) => one.note),
    ["promise set in resumed turn"],
    "an invented timestamp spared a wake from a cut with no start, or the resumed turn's own promise wake was canceled",
  );
});

test("older recovery.json entries without cut or without cut.since still resume and cancel earlier backstops cleanly", async () => {
  const supervisor = await seat("sup-r2-legacy", "claude-supervisor", null, "[Supervisor] r2-legacy");
  const lead = await seat("lead-r2-legacy", "claude-lead", supervisor.agent.id, "[Lead] r2-legacy");

  await startTurn(lead, "r2-legacy-t1");
  await lead.mail({ action: "wake", in_minutes: 30, note: "legacy backstop" });
  await turnEnds(lead, "Backstop set.");
  mock.timers.tick(2_000);
  await lead.mail({ to: "owner", signal: "DONE", subject: "legacy done", body: "Kept DONE." });

  const recoveryFile = join(ROOM_HOME, "recovery.json");
  const existing = existsSync(recoveryFile) ? JSON.parse(readFileSync(recoveryFile, "utf8")) : {};
  existing[lead.agent.id] = {
    attempts: 1,
    resuming: false,
    retry: {
      agentId: lead.agent.id,
      at: Date.now() + 30_000,
      attempt: 1,
      of: 3,
      kind: "cut",
      message: "its session closed in the middle of the turn",
    },
  };
  writeFileSync(recoveryFile, JSON.stringify(existing));
  await restart();

  const seen = supervisor.inbox.length;
  await minutes(2);
  assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, "legacy recovery.json entry did not resume");
  await startTurn(lead, "r2-legacy-resumed");
  mock.timers.tick(2_000);
  await lead.mail({ action: "wake", in_minutes: 1440, note: "legacy resumed promise" });
  await turnEnds(lead, "Done from legacy entry.");
  assert.equal(got(supervisor, seen, "DONE").length, 1);
  const { wakes } = JSON.parse(await lead.mail({ action: "wakes" })) as { wakes: { note: string }[] };
  assert.deepEqual(
    wakes.map((one) => one.note),
    ["legacy resumed promise"],
  );
});
