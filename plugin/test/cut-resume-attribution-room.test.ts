import assert from "node:assert/strict";
import { join } from "node:path";
import { mock, test } from "node:test";
import { MailStore } from "../server/coordination/store";
import { PROJECT_FILES } from "../server/paths";
import { pluginRoom } from "./support/plugin";
import { PROJECT, registerProject } from "./support/room";
import { turnOf, type SeatStart, type TestSeat } from "./support/seats";

/** A seat's resumed turn after a cut still knows what mail opened or cut into the cut turn: new work after a DONE goes up loudly (and is not woken a second time by the timeline), genuine quiet repeated DONE stays quiet in both mail and timeline, and a give-up leaves no stale cause behind. */

let home = "";
const { call, client, context, cutTurn, fails, restart, seat, startsSeats, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "codex-scribe"],
  {
    policy: (policy) => Object.assign(policy.timeline, { mode: "on", batchSeconds: 0 }),
    timers: "clock",
    before: () => {
      home = registerProject(PROJECT, "cut-attr");
    },
  },
);

/** Turns the event loop until `until` holds or `ms` pass on a clock the mocked Date does not stop. */
const settle = async (until: () => boolean, ms = 1_500) => {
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
/** Has the app start the narrator as a seat of the room when the timeline asks for one. */
function narratorStarts(): void {
  starts ??= startsSeats();
}

/** The narrator the room started last, once it stands. */
const scribe = (): TestSeat | null =>
  starts?.findLast((one) => one.request.config.provider.startsWith("codex-scribe/") && one.seat)?.seat ?? null;

/** A turn of `who` begins. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** The mails `who` got since `from` whose subject starts with `signal`. */
const got = (who: TestSeat, from: number, signal: string) =>
  who.inbox.slice(from).filter((mail) => new RegExp(`subject="${signal}\\b`).test(mail));

/** Archives a seat in the stand-in app so no later timers probe it. */
async function archived(who: TestSeat): Promise<void> {
  const handle = client.agents.ref(who.agent.id) as { current(): object };
  const now = handle.current.bind(handle);
  Object.assign(handle, { current: () => ({ ...now(), archivedAt: new Date().toISOString() }) });
  await call("agent.archive.after", { agent: who.agent, archivedAt: new Date().toISOString() }, context);
}

/** The last mail `lead` sent with `signal` (or subject prefix), as the project's mail store holds it for `to`. */
function storedMail(
  lead: TestSeat,
  to: TestSeat,
  signal: string,
): { id: number; quiet: boolean; state: string | undefined; subject: string } {
  const store = new MailStore(join(home, PROJECT_FILES.mail), 2000);
  try {
    const sent = store.sent(lead.agent.id, 30).filter((mail) => mail.signal === signal);
    assert.ok(sent.length > 0, `the Lead sent no ${signal} mail`);
    const last = sent.reduce((newest, mail) => (mail.id > newest.id ? mail : newest));
    const delivery = store.deliveries(last.id).find((one) => one.seat === to.agent.id);
    return { id: last.id, quiet: delivery?.quiet === true, state: delivery?.state, subject: last.subject };
  } finally {
    store.close();
  }
}

/** Waits for the narrator to receive a new prompt after `seen`, narrates `lines`, and ends its turn. */
async function narrateNext(
  seen: number,
  build: (prompt: string) => { text: string; sources: number[] }[],
): Promise<void> {
  const before = scribe();
  await settle(() => scribe() !== before || (scribe()?.inbox.length ?? 0) > seen);
  const narrator = scribe();
  assert.ok(narrator, "the narrator was not started");
  const prompt = narrator.inbox.slice(seen).join("\n");
  await narrator.call("seatwork_narrate", { lines: build(prompt) });
  await turnEnds(narrator, "Narrated.");
}

/** A Supervisor and its Lead whose first task already closed with DONE, both idle and narrated when `withScribe` is set. */
async function closed(name: string, withScribe = false) {
  if (withScribe) narratorStarts();
  const supervisor = await seat(`sup-${name}`, "claude-supervisor", null, `[Supervisor] ${name}`);
  const lead = await seat(`lead-${name}`, "claude-lead", supervisor.agent.id, `[Lead] ${name}`);
  const scribeSeen = scribe()?.inbox.length ?? 0;
  mock.timers.tick(1_000);
  await startTurn(lead, `${name}-t1`);
  await lead.mail({ to: "owner", signal: "DONE", subject: "task 1", body: "Task 1 merged." });
  await turnEnds(lead, "Task 1 done.");
  if (withScribe) await narrateNext(scribeSeen, () => []);
  await turnEnds(supervisor, "Task 1 accepted.");
  return { supervisor, lead };
}

/** A Peer of `lead` hits a quota limit, sending a room QUOTA notice (`needs: "nothing"`) that opens `lead`'s turn, then is archived so no quota marks run later. */
async function quotaNoticeOpens(lead: TestSeat, peerId: string): Promise<void> {
  const peer = await seat(peerId, "claude-peer", lead.agent.id, "[Peer] lexer");
  const before = lead.inbox.length;
  await fails(peer, "You've hit your session limit · resets 10:10pm (Asia/Ho_Chi_Minh)");
  assert.equal(lead.inbox.length, before + 1, "the room's QUOTA notice did not open the Lead's turn");
  await archived(peer);
}

test("after a DONE, new work from the Supervisor whose kept DONE is cut and resumed goes up loudly at once and the timeline does not wake the Supervisor a second time", async () => {
  const { supervisor, lead } = await closed("task2-tl", true);
  mock.timers.tick(1_000);
  await supervisor.mail({ to: lead.agent.id, subject: "task 2", body: "Build the encoder." });
  await startTurn(lead, "task2-tl-t2");
  const seen = supervisor.inbox.length;
  const scribeSeen = scribe()!.inbox.length;
  await lead.mail({ to: "owner", signal: "DONE", subject: "task 2 encoder", body: "Merged encoder; 12 of 12 pass." });
  await cutTurn(lead, "agent_reloaded");
  await minutes(3);
  assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, "the room did not resume the cut turn");
  assert.equal(got(supervisor, seen, "DONE").length, 0, "the DONE went before the resumed turn ended");

  await turnEnds(lead, "Encoder is merged.");
  assert.equal(got(supervisor, seen, "DONE").length, 1, "Task 2's kept DONE did not wake the Supervisor");
  assert.match(supervisor.inbox[seen], /subject="DONE: task 2 encoder"[\s\S]*12 of 12 pass/);
  const report = storedMail(lead, supervisor, "DONE");
  assert.equal(report.quiet, false, "Task 2's kept DONE was stored quiet");
  assert.equal(report.state, "delivered");
  await turnEnds(supervisor, "Read Task 2 DONE.");

  await narrateNext(scribeSeen, (prompt) => {
    const item = Number(prompt.match(new RegExp(`^\\[(\\d+)\\] [^\\n]*mail m${report.id} `, "m"))?.[1]);
    assert.ok(item > 0, `m${report.id} was not in the narrator prompt:\n${prompt}`);
    return [{ text: "Lead merged the task 2 encoder (12 of 12 pass).", sources: [item] }];
  });

  const afterDone = supervisor.inbox.length;
  await minutes(50);
  assert.deepEqual(
    supervisor.inbox.slice(afterDone),
    [],
    "the timeline woke the Supervisor a second time for a DONE already delivered loudly",
  );
  await archived(lead);
});

test("after a DONE, a repeated DONE kept in a notice-opened turn that is cut and resumed stays quiet in both mail and timeline", async () => {
  const { supervisor, lead } = await closed("qdone-tl", true);
  mock.timers.tick(1_000);
  await quotaNoticeOpens(lead, "peer-qdone-tl");
  await startTurn(lead, "qdone-tl-t2");
  const seen = supervisor.inbox.length;
  const scribeSeen = scribe()!.inbox.length;
  await lead.mail({ to: "owner", signal: "DONE", subject: "task 1 repeated", body: "Still merged." });
  await cutTurn(lead, "agent_reloaded");
  await minutes(3);
  assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, "the room did not resume the cut turn");

  await turnEnds(lead, "Still done.");
  assert.equal(supervisor.inbox.length, seen, "a genuine repeated DONE woke the idle Supervisor");
  const report = storedMail(lead, supervisor, "DONE");
  assert.equal(report.subject, "DONE: task 1 repeated");
  assert.equal(report.quiet, true, "a genuine repeated DONE was not kept quiet");
  assert.equal(report.state, "queued");

  await narrateNext(scribeSeen, (prompt) => {
    const item = Number(prompt.match(new RegExp(`^\\[(\\d+)\\] [^\\n]*mail m${report.id} `, "m"))?.[1]);
    assert.ok(item > 0, `m${report.id} was not in the narrator prompt:\n${prompt}`);
    return [{ text: "Lead repeated that task 1 is done.", sources: [item] }];
  });

  await minutes(50);
  assert.equal(supervisor.inbox.length, seen, "the timeline woke the idle Supervisor for a genuine repeated DONE");

  // a later loud mail carries the queued quiet DONE with it, proving it was kept quiet rather than dropped
  await lead.mail({ to: "owner", subject: "status note", body: "Ready for new work." });
  assert.match(
    supervisor.inbox.slice(seen).join("\n"),
    /subject="DONE: task 1 repeated"/,
    "the quiet repeated DONE did not ride onto the Supervisor's next opening",
  );
  await archived(lead);
});

test("after a DONE, new work's kept DONE stays loud across session close, daemon restart, plugin restart and consecutive cuts", async () => {
  for (const mode of ["agent_closed", "daemon_restarted", "restart-between", "two-cuts"] as const) {
    const { supervisor, lead } = await closed(`mode-${mode}`);
    mock.timers.tick(1_000);
    await supervisor.mail({ to: lead.agent.id, subject: `task 2 (${mode})`, body: "Build the encoder." });
    await startTurn(lead, `mode-${mode}-t2`);
    const seen = supervisor.inbox.length;
    await lead.mail({
      to: "owner",
      signal: "DONE",
      subject: `encoder ${mode}`,
      body: `Merged encoder (${mode}).`,
    });

    if (mode === "agent_closed" || mode === "daemon_restarted") {
      await cutTurn(lead, mode);
      await minutes(3);
    } else if (mode === "restart-between") {
      await cutTurn(lead, "agent_reloaded");
      await restart();
      await minutes(3);
    } else {
      await cutTurn(lead, "agent_reloaded");
      await minutes(3);
      assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, "first resume did not arrive");
      await startTurn(lead, `mode-${mode}-t2-resume-1`);
      await cutTurn(lead, "agent_reloaded");
      await minutes(3);
    }
    assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, `the room did not resume (${mode})`);
    assert.equal(got(supervisor, seen, "DONE").length, 0, `the DONE went before finish (${mode})`);

    await turnEnds(lead, "Encoder is merged.");
    assert.equal(got(supervisor, seen, "DONE").length, 1, `Task 2 DONE was silenced (${mode})`);
    assert.match(supervisor.inbox[seen], new RegExp(`subject="DONE: encoder ${mode}"`));
    assert.equal(storedMail(lead, supervisor, "DONE").quiet, false, `Task 2 DONE was stored quiet (${mode})`);
  }
});

test("after a DONE, a Supervisor mail marked for now handed into a notice-opened turn keeps its cut and resumed DONE loud", async () => {
  const { supervisor, lead } = await closed("cut-in-done");
  mock.timers.tick(1_000);
  await quotaNoticeOpens(lead, "peer-cut-in-done");
  await startTurn(lead, "cut-in-done-t2");
  const seen = supervisor.inbox.length;
  await supervisor.mail({ to: lead.agent.id, now: true, subject: "encoder fix", body: "Also fix the encoder." });
  await lead.mail({ to: "owner", signal: "DONE", subject: "encoder fix", body: "Fixed the encoder." });
  await cutTurn(lead, "agent_reloaded");
  await minutes(3);
  assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, "the room did not resume the cut turn");

  await turnEnds(lead, "Encoder fixed.");
  assert.equal(got(supervisor, seen, "DONE").length, 1, "the cut-in Supervisor mail was lost across cut and resume");
  assert.equal(storedMail(lead, supervisor, "DONE").quiet, false);
});

test("after a DONE, prose after cut and resume starts the Supervisor's turn for new work from above, and leaves the DONE standing after a Peer report", async () => {
  const asked = await closed("sibling-new-work");
  const seenAsked = asked.supervisor.inbox.length;
  await asked.supervisor.mail({ to: asked.lead.agent.id, subject: "task 2", body: "Build the export." });
  await startTurn(asked.lead, "sibling-new-work-t2");
  await asked.lead.mail({ action: "wake", in_minutes: 60, note: "check export" });
  await cutTurn(asked.lead, "agent_reloaded");
  await minutes(3);
  assert.match(asked.lead.inbox.at(-1) ?? "", /subject="RESUME/);
  await turnEnds(asked.lead, "First the export columns, then the writer.");
  assert.equal(asked.supervisor.inbox.length, seenAsked + 1, "new-work prose went quiet across cut and resume");
  assert.equal(storedMail(asked.lead, asked.supervisor, "TURN ENDED").quiet, false);

  const stands = await closed("sibling-stands");
  const seenStands = stands.supervisor.inbox.length;
  const peer = await seat("peer-sibling-stands", "claude-peer", stands.lead.agent.id, "[Peer] lexer");
  await turnEnds(peer, "The lexer handles nested quotes now.");
  await startTurn(stands.lead, "sibling-stands-t2");
  await stands.lead.mail({ action: "wake", in_minutes: 60, note: "later check" });
  await cutTurn(stands.lead, "agent_reloaded");
  await minutes(3);
  assert.match(stands.lead.inbox.at(-1) ?? "", /subject="RESUME/);
  await turnEnds(stands.lead, "Noted the lexer; nothing changes.");
  assert.equal(stands.supervisor.inbox.length, seenStands, "standing prose woke the Supervisor across cut and resume");
  assert.equal(storedMail(stands.lead, stands.supervisor, "TURN ENDED").quiet, true);
});

test("giving up on a cut new-work turn leaves no stale cause to make a later notice-opened repeated DONE loud", async () => {
  const { supervisor, lead } = await closed("giveup-no-leak");
  await supervisor.mail({ to: lead.agent.id, subject: "task 2", body: "Build the encoder." });
  await startTurn(lead, "giveup-t2-0");
  const seen = supervisor.inbox.length;
  for (let cut = 1; cut <= 3; cut += 1) {
    await cutTurn(lead, "agent_reloaded");
    await minutes(cut + 1);
    assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/, `resume ${cut} did not arrive`);
    await startTurn(lead, `giveup-t2-${cut}`);
  }
  await cutTurn(lead, "agent_reloaded");
  assert.equal(got(supervisor, seen, "FAILED").length, 1, "the room did not give the Lead up");
  await turnEnds(supervisor, "Noted the failure.");

  const afterFailed = supervisor.inbox.length;
  await quotaNoticeOpens(lead, "peer-giveup-no-leak");
  await startTurn(lead, "giveup-after-t3");
  await lead.mail({ to: "owner", signal: "DONE", subject: "task 1 still done", body: "Still merged." });
  await cutTurn(lead, "agent_reloaded");
  await minutes(3);
  assert.match(lead.inbox.at(-1) ?? "", /subject="RESUME/);
  await turnEnds(lead, "Still done.");
  assert.equal(
    supervisor.inbox.length,
    afterFailed,
    "a stale cut cause leaked past give-up onto a later repeated DONE",
  );
  assert.equal(storedMail(lead, supervisor, "DONE").quiet, true);
});
