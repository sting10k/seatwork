import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";

/** The room's own look for due wake-ups: a WAKE comes in the second its time comes, not at the minute's pass, and the look's clock goes with the room. */

const { seat, restart, stop } = pluginRoom(["claude-supervisor", "claude-lead"], { timers: "clock" });

const timeouts = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;
const wakes = (inbox: readonly string[]) => inbox.filter((text) => /subject="WAKE: /.test(text));

/** The room's clock moves one second, and that second's work is let run out. */
async function aSecond(): Promise<void> {
  mock.timers.tick(1000);
  await new Promise((resolve) => setTimeout(resolve, 5));
}

test("a WAKE comes at the room's look in the second its time comes, not at the minute's pass", async () => {
  const supervisor = await seat("supervisor-second", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-second", "claude-lead", supervisor.agent.id, "[Lead] second");
  // ten seconds after the room's start, the minute's pass comes fifty seconds after any time set now
  for (let second = 0; second < 10; second += 1) await aSecond();
  const set = JSON.parse(await lead.mail({ action: "wake", in_minutes: 1, note: "look at the run" }));
  const due = Date.parse(set.at);
  while (Date.now() + 1000 < due) await aSecond();
  assert.deepEqual(wakes(lead.inbox), [], "not before its time");
  await aSecond();
  assert.equal(Date.now(), due);
  assert.equal(wakes(lead.inbox).length, 1, "in the second its time came");
  assert.match(wakes(lead.inbox)[0], /subject="WAKE: look at the run"/);
});

test("the room's look for due wake-ups is a clock of the room's own, released when the room stops", async () => {
  // the room's timers run on the process's own clock here, so the process counts them
  mock.timers.reset();
  await restart();
  await stop();
  const stopped = timeouts();
  await restart();
  await stop();
  assert.equal(timeouts(), stopped, "a stopped room left its clock behind");
});
