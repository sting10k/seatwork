import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { turnOf, type TestSeat } from "./support/seats";

/** A repeated report over the room's clock: a wake a seat set comes due as the minutes pass. */

const { call, context, seat, turnEnds } = pluginRoom(["claude-supervisor", "claude-lead"], { timers: "clock" });

let reports = 0;
/** A turn of a seat that mails its Owner `signal` with `text` and ends with the same words; `first` runs in the turn before it ends. */
async function reportsUp(who: TestSeat, signal: string, text: string, first?: () => Promise<unknown>) {
  const turnId = `echo-${(reports += 1)}`;
  await call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
  await first?.();
  await who.mail({ to: "owner", signal, body: text });
  return turnEnds(who, text);
}

/** How many mails one prompt brought. */
const mails = (prompt: string | undefined) => prompt?.match(/^<mail /gm)?.length ?? 0;

test("a DONE repeated after a NOTED that rode with the seat's own wake does not start the Owner's turn again, and is not lost", async () => {
  const supervisor = await seat("supervisor-echo", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-echo", "claude-lead", supervisor.agent.id, "[Lead] stream");

  await reportsUp(lead, "DONE", "outcome accepted on the integrated state", () =>
    lead.mail({ action: "wake", in_minutes: 5, note: "look at the release once more" }),
  );
  assert.equal(supervisor.inbox.length, 1);

  await supervisor.mail({ to: lead.agent.id, signal: "NOTED", subject: "keep the branch", body: "Until the release." });
  assert.equal(lead.inbox.length, 0, "a NOTED started the Lead's turn");
  // a minute's pass at a time, each let run out before the next, as the room's sweep of a store does
  for (let minute = 0; minute <= 5 || (lead.inbox.length === 0 && minute < 30); minute += 1) {
    mock.timers.tick(60_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(lead.inbox.length, 1);
  assert.equal(mails(lead.inbox[0]), 2);
  await reportsUp(lead, "DONE", "the release looks as before; nothing further");
  assert.equal(supervisor.inbox.length, 1, "the Supervisor was started for a DONE it already had");

  await reportsUp(lead, "DECISION_NEEDED", "a caller outside the repository depends on the old behavior");
  assert.equal(supervisor.inbox.length, 2);
  assert.equal(mails(supervisor.inbox[1]), 2);
});
