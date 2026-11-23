import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { decisionsOn, pluginRoom } from "./support/plugin";
import { projectFolder, type TestSeat } from "./support/seats";

/** How long the asker of a replacement the room did not make reads the old seat's record, as the room's mail says, on the room's own clock. */

const { seat, endTurn, agents, call, context } = pluginRoom(["claude-supervisor", "claude-lead"], {
  timers: "clock",
  policy: decisionsOn,
});

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** The room's minutes pass on its clock, each with its timers run and the work they start settled. */
async function minutes(count: number): Promise<void> {
  for (let minute = 0; minute < count; minute += 1) {
    mock.timers.tick(60_000);
    for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  }
}

/** The clock moved to `at`, and the room's sweep run there. */
async function at(when: number): Promise<void> {
  mock.timers.setTime(when);
  await minutes(11);
}

/** How many entries of `old`'s task `reader` packs. */
async function packed(reader: TestSeat, old: TestSeat): Promise<number> {
  const pack = JSON.parse(await reader.call("seatwork_knowledge", { do: "pack", task: old.agent.id })) as {
    items: unknown[];
  };
  return pack.items.length;
}

test("the asker of a seat archived before its handoff reads its record for the days the room's mail names, and not past them", async () => {
  const project = projectFolder("record-days");
  const supervisor = await seat("sup-record-days", "claude-supervisor", null, "[Supervisor] days", project);
  const lead = await seat("lead-record-days", "claude-lead", supervisor.agent.id, "[Lead] days", project);
  // a newer seat of the project, as the room keeps a project's newest seat whatever its age
  await seat("lead-record-newer", "claude-lead", supervisor.agent.id, "[Lead] newer", project);
  await endTurn(
    lead,
    [
      { type: "user_message", text: "Look into the fourth step." },
      { type: "assistant_message", text: "ERR_DAYS_STEP comes from the store's fourth step." },
    ],
    "t-days",
  );
  // the room's sweep, every few minutes, has seen the seat open
  await minutes(11);
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  // the app archives it and lists it no more
  delete agents[lead.agent.id];
  const archivedAt = Date.now();
  await call("agent.archive.after", { agent: lead.agent }, context);
  const mail =
    supervisor.inbox.find((one) => one.includes("archived before its handoff")) ?? assert.fail("no mail to the asker");
  const days = Number(/(\d+) days/.exec(mail.split("## The old seat's record")[1] ?? "")?.[1]);
  assert.ok(days > 0, "the mail names its days");
  assert.ok((await packed(supervisor, lead)) > 0, "the asker reads the record at once");

  await at(archivedAt + days * DAY_MS - HOUR_MS);
  assert.ok((await packed(supervisor, lead)) > 0, `the asker reads the record within ${days} days`);
  await at(archivedAt + days * DAY_MS + HOUR_MS);
  assert.equal(await packed(supervisor, lead), 0, `the asker reads nothing of the record past ${days} days`);
});
