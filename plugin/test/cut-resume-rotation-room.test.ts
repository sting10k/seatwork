import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { roomProjectDir } from "../server/orchestration/registry";
import { pluginRoom } from "./support/plugin";
import { turnOf, type SeatStart, type TestSeat } from "./support/seats";

/** Rotation attribution when a handoff turn is cut and resumed: the resumed turn still starts the successor and delivers any kept report once (including across restarts and consecutive cuts), an unrelated resumed turn does not steal a queued handoff, and giving up on a cut handoff clears the rotation cleanly without waking the owner twice. */

const { agents, call, context, cutTurn, restart, seat, startsSeats, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead"],
  { timers: "clock" },
);

/** Turns the event loop until `until` holds or `ms` pass on a clock the mocked Date does not stop. */
const settle = async (until: () => boolean, ms = 100) => {
  for (const end = performance.now() + ms; !until() && performance.now() < end;)
    await new Promise((resolve) => setImmediate(resolve));
};

/** The room's minute passes `count` times on its clock, each given its time to run. */
async function minutes(count: number): Promise<void> {
  for (let minute = 0; minute < count; minute += 1) {
    mock.timers.tick(60_000);
    await settle(() => false, 40);
  }
}

let starts: SeatStart[] | null = null;
/** Has the app start successors as seats of the room, returning the index where this test's starts begin. */
function trackStarts(): number {
  starts ??= startsSeats();
  return starts.length;
}

/** Lead successors started since `from` (excluding any operator seat the room keeps). */
const successorsSince = (from: number): SeatStart[] =>
  (starts ?? []).slice(from).filter((one) => one.seat && one.request.config.provider.startsWith("claude-lead"));

/** Adds `model` and `archive` to `who`'s stand-in handle while preserving its live status tracking. */
function makeRotatable(who: TestSeat): void {
  const handle = agents[who.agent.id] as { current: () => Record<string, unknown>; archive?: () => Promise<void> };
  const current = handle.current;
  handle.current = () => ({ ...current(), model: "claude-opus-5-5" });
  handle.archive = async () => {};
}

/** A turn of `who` begins. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** The mails `who` got since `from` whose subject starts with `signal`. */
const got = (who: TestSeat, from: number, signal: string) =>
  who.inbox.slice(from).filter((mail) => new RegExp(`subject="${signal}\\b`).test(mail));

/** A Supervisor and a rotatable Lead under it that already finished its opening turn. */
async function readyLead(name: string) {
  const from = trackStarts();
  const supervisor = await seat(`sup-${name}`, "claude-supervisor", null, `[Supervisor] ${name}`);
  const lead = await seat(`lead-${name}`, "claude-lead", supervisor.agent.id, `[Lead] ${name}`);
  makeRotatable(lead);
  await turnEnds(lead, "Initial turn complete.");
  await turnEnds(supervisor, "Read initial turn.");
  return { supervisor, lead, from };
}

/** Runs `work` inside `who`'s first RESUME delivery before `host.deliver` returns, advancing the clock until it starts, waiting for it to finish (propagating errors), and restoring `deliver` in `finally`. */
async function duringNextResume(who: TestSeat, work: () => Promise<void>, missing: string): Promise<void> {
  const handle = agents[who.agent.id] as {
    deliver: (text: string, options: { when?: string; messageId?: string }) => Promise<unknown>;
  };
  const deliver = handle.deliver;
  let captured: Promise<void> | null = null;
  handle.deliver = async (text, options) => {
    if (!captured && text.includes("RESUME")) {
      handle.deliver = deliver;
      let finish!: () => void;
      let fail!: (error: unknown) => void;
      captured = new Promise<void>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
      captured.catch(() => {});
      try {
        const receipt = await deliver(text, options);
        await work();
        finish();
        return receipt;
      } catch (error) {
        fail(error);
        throw error;
      }
    }
    return deliver(text, options);
  };
  try {
    for (let minute = 0; minute < 3 && !captured; minute += 1) {
      mock.timers.tick(60_000);
      await settle(() => captured !== null, 40);
    }
    assert.ok(captured, missing);
    await captured;
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    handle.deliver = deliver;
  }
}

const HANDOFF = "CURRENT TASK: parser\nPROGRESS: 50% done\nKEY DECISIONS: none\nACTIVE FILES: parse.ts\nBLOCKERS: none";

test("a rotation handoff cut by reload, session close or daemon restart still starts its successor when resumed, delivering any kept DONE once", async () => {
  for (const mode of ["agent_reloaded", "agent_closed", "daemon_restarted", "kept-done"] as const) {
    const { supervisor, lead, from } = await readyLead(`rot-${mode}`);
    const seen = supervisor.inbox.length;
    await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id, why: "fresh context" });
    assert.match(lead.inbox.at(-1) ?? "", /subject="HANDOFF/, `HANDOFF did not reach Lead (${mode})`);
    await startTurn(lead, `rot-${mode}-handoff`);
    if (mode === "kept-done") {
      await lead.mail({ to: "owner", signal: "DONE", subject: "parser phase 1", body: "Phase 1 merged." });
    }
    await cutTurn(lead, mode === "kept-done" ? "agent_reloaded" : mode);
    await minutes(3);
    assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, `RESUME did not arrive (${mode})`);

    await turnEnds(lead, `${HANDOFF}\nMARKER: ${mode}`);
    const made = successorsSince(from);
    assert.equal(made.length, 1, `expected 1 successor (${mode}), got ${made.length}`);
    assert.match(made[0].request.prompt, new RegExp(`MARKER: ${mode}`));
    assert.match(await supervisor.held(), /ROTATED: lead/, `Supervisor got no ROTATED (${mode})`);
    if (mode === "kept-done") {
      assert.equal(got(supervisor, seen, "DONE").length, 1, "kept DONE was not delivered once on rotated finish");
    }

    await minutes(121);
    assert.equal(got(supervisor, seen, "ROTATION FAILED").length, 0, `spurious ROTATION FAILED (${mode})`);
  }
});

test("a rotation handoff survives a plugin restart and a second consecutive cut before resuming", async () => {
  const { supervisor, lead, from } = await readyLead("rot-restart");
  const seen = supervisor.inbox.length;
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id, why: "fresh context" });
  await startTurn(lead, "rot-restart-handoff");
  await cutTurn(lead, "agent_reloaded");
  await restart();
  await minutes(3);
  assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, "first resume did not arrive after restart");

  await startTurn(lead, "rot-restart-resume-1");
  await cutTurn(lead, "agent_reloaded");
  await minutes(3);
  assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, "second resume did not arrive");

  await turnEnds(lead, `${HANDOFF}\nMARKER: after-restart-and-two-cuts`);
  const made = successorsSince(from);
  assert.equal(made.length, 1, "successor did not start after restart and consecutive cuts");
  assert.match(made[0].request.prompt, /MARKER: after-restart-and-two-cuts/);
  assert.match(await supervisor.held(), /ROTATED: lead/);
  await minutes(121);
  assert.equal(got(supervisor, seen, "ROTATION FAILED").length, 0);
});

test("an unrelated cut turn resumed while HANDOFF waits queued does not rotate prematurely; the queued HANDOFF completes rotation on the next turn", async () => {
  const { supervisor, lead, from } = await readyLead("rot-queued");
  await supervisor.mail({ to: lead.agent.id, subject: "task 2", body: "Finish the encoder first." });
  await startTurn(lead, "rot-queued-work");
  const seen = supervisor.inbox.length;

  const asked = await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id, why: "after this turn" });
  assert.match(asked, /reads the request when its turn ends/);
  assert.doesNotMatch(lead.inbox.at(-1) ?? "", /subject="HANDOFF/, "HANDOFF cut into a running turn");

  await cutTurn(lead, "agent_reloaded");
  await minutes(3);
  assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/);

  const beforeFinish = lead.inbox.length;
  await turnEnds(lead, "Finished the encoder work.");
  assert.equal(successorsSince(from).length, 0, "the unrelated resumed turn triggered rotation prematurely");
  assert.doesNotMatch(await supervisor.held(), /ROTATED: lead/);
  assert.equal(got(supervisor, seen, "ROTATION FAILED").length, 0);
  assert.match(
    lead.inbox.slice(beforeFinish).join("\n"),
    /subject="HANDOFF/,
    "the queued HANDOFF was not delivered after the unrelated resumed turn finished",
  );

  await turnEnds(lead, `${HANDOFF}\nMARKER: queued-handoff`);
  const made = successorsSince(from);
  assert.equal(made.length, 1, "the queued HANDOFF turn did not start the successor");
  assert.match(made[0].request.prompt, /MARKER: queued-handoff/);
  assert.match(await supervisor.held(), /ROTATED: lead/);
});

test("giving up on a cut rotation handoff clears the rotation, sends FAILED once without double-waking the owner, and allows rotating again", async () => {
  const { supervisor, lead, from } = await readyLead("rot-giveup");
  const seen = supervisor.inbox.length;
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id, why: "fresh context" });
  await startTurn(lead, "rot-giveup-0");
  for (let cut = 1; cut <= 3; cut += 1) {
    await cutTurn(lead, "agent_reloaded");
    await minutes(cut + 1);
    assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, `resume ${cut} did not arrive`);
    await startTurn(lead, `rot-giveup-${cut}`);
  }
  await cutTurn(lead, "agent_reloaded");
  assert.equal(got(supervisor, seen, "FAILED").length, 1, "Supervisor did not get FAILED on give-up");
  assert.equal(
    got(supervisor, seen, "ROTATION FAILED").length,
    0,
    "Supervisor was woken twice with both FAILED and ROTATION FAILED",
  );

  // a later normal turn on the seat does not spuriously rotate
  await supervisor.mail({ to: lead.agent.id, subject: "check status", body: "Report current state." });
  await turnEnds(lead, "Status is clean.");
  assert.equal(successorsSince(from).length, 0, "a later turn spuriously rotated after give-up");

  await minutes(121);
  assert.equal(
    got(supervisor, seen, "ROTATION FAILED").length,
    0,
    "a stale rotation expired after give-up and sent ROTATION FAILED",
  );

  // asking for a fresh rotation immediately after give-up (before expiry) is not refused as already asked
  const second = await readyLead("rot-giveup-reask");
  await second.supervisor.call("seatwork_rotate", { agent_id: second.lead.agent.id, why: "first try" });
  await startTurn(second.lead, "rot-giveup-reask-0");
  for (let cut = 1; cut <= 3; cut += 1) {
    await cutTurn(second.lead, "agent_reloaded");
    await minutes(cut + 1);
    await startTurn(second.lead, `rot-giveup-reask-${cut}`);
  }
  await cutTurn(second.lead, "agent_reloaded");
  const again = await second.supervisor.call("seatwork_rotate", {
    agent_id: second.lead.agent.id,
    why: "retry rotate",
  });
  assert.doesNotMatch(again, /already asked/, "the old rotation stayed wedged after give-up");
  assert.match(again, /asked lead/);
  await turnEnds(second.lead, `${HANDOFF}\nMARKER: retried-after-giveup`);
  assert.equal(successorsSince(second.from).length, 1, "the retried rotation did not start a successor");
});

test("giving up on a cut rotation handoff asked by another ancestor tells that asker ROTATION FAILED once while the owner gets FAILED", async () => {
  const from = trackStarts();
  const hq = await seat("hq-rot-giveup", "claude-hq", null, "[HQ] giveup", roomProjectDir());
  const supervisor = await seat("sup-rot-giveup-hq", "claude-supervisor", hq.agent.id, "[Supervisor] giveup-hq");
  const lead = await seat("lead-rot-giveup-hq", "claude-lead", supervisor.agent.id, "[Lead] giveup-hq");
  makeRotatable(lead);
  await turnEnds(lead, "Initial turn complete.");
  await turnEnds(supervisor, "Read initial turn.");

  const supSeen = supervisor.inbox.length;
  const hqSeen = hq.inbox.length;
  await hq.call("seatwork_rotate", { agent_id: lead.agent.id, why: "hq requested" });
  await startTurn(lead, "rot-giveup-hq-0");
  for (let cut = 1; cut <= 3; cut += 1) {
    await cutTurn(lead, "agent_reloaded");
    await minutes(cut + 1);
    assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/);
    await startTurn(lead, `rot-giveup-hq-${cut}`);
  }
  await cutTurn(lead, "agent_reloaded");
  assert.equal(got(supervisor, supSeen, "FAILED").length, 1, "Owner did not get FAILED");
  assert.equal(got(supervisor, supSeen, "ROTATION FAILED").length, 0, "Owner got duplicate ROTATION FAILED");
  assert.equal(got(hq, hqSeen, "ROTATION FAILED").length, 1, "HQ asker did not get ROTATION FAILED");

  await minutes(121);
  assert.equal(got(hq, hqSeen, "ROTATION FAILED").length, 1, "a stale rotation sent a second ROTATION FAILED");
  assert.equal(successorsSince(from).length, 0);
});

test("giving up on an unrelated cut turn while HANDOFF waits queued leaves the queued rotation alive", async () => {
  const { supervisor, lead, from } = await readyLead("rot-queued-giveup");
  await supervisor.mail({ to: lead.agent.id, subject: "task 2", body: "Finish the encoder first." });
  await startTurn(lead, "rot-qgu-0");
  const seen = supervisor.inbox.length;
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id, why: "after this turn" });
  const beforeGiveUp = lead.inbox.length;

  for (let cut = 1; cut <= 3; cut += 1) {
    await cutTurn(lead, "agent_reloaded");
    await minutes(cut + 1);
    assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/);
    await startTurn(lead, `rot-qgu-${cut}`);
  }
  await cutTurn(lead, "agent_reloaded");
  assert.equal(got(supervisor, seen, "FAILED").length, 1);
  assert.equal(got(supervisor, seen, "ROTATION FAILED").length, 0);
  await minutes(1);
  assert.match(
    lead.inbox.slice(beforeGiveUp).join("\n"),
    /subject="HANDOFF/,
    "the queued HANDOFF was not delivered once the unrelated cut gave up",
  );

  await turnEnds(lead, `${HANDOFF}\nMARKER: after-unrelated-giveup`);
  const made = successorsSince(from);
  assert.equal(made.length, 1, "the queued HANDOFF did not complete rotation after unrelated give-up");
  assert.match(made[0].request.prompt, /MARKER: after-unrelated-giveup/);
  assert.match(await supervisor.held(), /ROTATED: lead/);
});

test("when a cut rotation handoff's RESUME finishes before host.deliver returns, the successor still starts and the rotation clears", async () => {
  const { supervisor, lead, from } = await readyLead("r1-rot-fast");
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id, why: "fresh context" });
  await startTurn(lead, "r1-rot-fast-0");
  await cutTurn(lead, "agent_reloaded");

  await duringNextResume(
    lead,
    async () => {
      await startTurn(lead, "r1-rot-fast-resumed");
      await turnEnds(lead, `${HANDOFF}\nMARKER: r1-rot-fast`);
    },
    "RESUME deliver hook did not run",
  );

  const made = successorsSince(from);
  assert.equal(made.length, 1, "fast finish during deliver missed the rotation handoff");
  assert.match(made[0].request.prompt, /MARKER: r1-rot-fast/);
  assert.match(await supervisor.held(), /ROTATED: lead/);
});

test("when a second cut arrives before RESUME #1's host.deliver returns on a rotation handoff, subsequent give-up still clears the rotation", async () => {
  const { supervisor, lead } = await readyLead("r1-rot-fast-giveup");
  const seen = supervisor.inbox.length;
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id, why: "fresh context" });
  await startTurn(lead, "r1-rot-fg-0");
  await cutTurn(lead, "agent_reloaded");

  await duringNextResume(
    lead,
    async () => {
      await startTurn(lead, "r1-rot-fg-1");
      await cutTurn(lead, "agent_reloaded");
    },
    "second cut did not fire during RESUME #1 deliver",
  );

  await minutes(3);
  await startTurn(lead, "r1-rot-fg-2");
  await cutTurn(lead, "agent_reloaded");
  await minutes(4);
  await startTurn(lead, "r1-rot-fg-3");
  await cutTurn(lead, "agent_reloaded");
  assert.equal(got(supervisor, seen, "FAILED").length, 1);

  const reask = await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id, why: "retry after give-up" });
  assert.doesNotMatch(reask, /already asked/, "fast second cut during deliver left rotation wedged after give-up");
  assert.match(reask, /asked lead/);
});
