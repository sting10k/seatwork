import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { roomProjectDir } from "../server/orchestration/registry";
import operations from "../shared/operations.json";
import { pluginRoom } from "./support/plugin";
import { until } from "./support/until";
import type { SetupCheck } from "../shared/setup";

/** A turn that fails for good, or a session cut past its tries: the line it leaves wakes the room's operator only where no seat above reads the seat and the seat is not the operator's own, and the operator's own seat stopped so is said on the person's screen. */

const { call, context, seat, fails, turnEnds, cutTurn, endTurn, notified } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer"],
  {
    // a service error, or a cut turn, is tried again at the next minute's sweep
    policy: (policy) => void (policy.room.recovery.delaysSeconds = [0, 0, 0]),
    timers: "clock",
    // the setup screen reads the app's agent CLIs: none listed
    client: { providers: { waitForReady: async () => ({ entries: [] }) } },
  },
);

type Seat = Awaited<ReturnType<typeof seat>>;

/** A key shaped as a secret, built from parts so that no scan reads it as one. */
const SECRET = ["sk", "ant", "a1B2c3D4e5F6g7H8i9J0kLmN"].join("-");
const FATAL = "oauth_org_not_allowed";

/** The room's minute passes `count` times on its clock. */
const minutes = (count: number) => {
  for (let minute = 0; minute < count; minute += 1) mock.timers.tick(60_000);
};
const incidentMails = (who: Seat) => who.inbox.filter((one) => /subject="INCIDENT/.test(one));
const ownSeat = async () =>
  ((await call("rpc setup.state", {}, context)) as { checks: SetupCheck[] }).checks.find(
    (check) => check.id === "own-seat",
  );
const waiting = async () =>
  ((await call("rpc room.waiting", {}, context)) as { waiting: { agentId: string; what: string }[] }).waiting;

let operator: Seat | undefined;
/** The room's operator, one for the file: it reads every incident mail. */
const hq = async () => (operator ??= await seat("hq-failed", "claude-hq", null, "[HQ] room", roomProjectDir()));

let witnesses = 0;
/** A seat nobody above reads fails for good now: its line wakes the operator, and the incident mail that tells it tells every line then waking, so a line missing from that mail woke nobody. */
async function witnessTold(room: Seat): Promise<string> {
  const id = `lead-witness-${(witnesses += 1)}`;
  const witness = await seat(id, "claude-lead", null, "[Lead] witness");
  await fails(witness, "Invalid API key · Please run /login");
  // the witnesses make one incident, told again past its retell hours
  minutes(operations.retellHours * 60 + 1);
  // mail waits for the end of the turn an earlier mail started: each such turn ends as the operator reads
  let read = -1;
  await until("the witness's incident", async () => {
    if (incidentMails(room).some((one) => one.includes(id))) return true;
    if (room.inbox.length !== read) await turnEnds(room, "read the incidents");
    read = room.inbox.length;
    return false;
  });
  return incidentMails(room)
    .filter((one) => one.includes(id))
    .join("\n");
}

/** A turn of the seat begins now: a cut needs one running. */
async function begins(one: Seat, turnId: string): Promise<void> {
  const startedAt = new Date().toISOString();
  await call(
    "agent.turn.before",
    { agent: one.agent, turnId, turn: { id: `${turnId}@${startedAt}`, startedAt } },
    context,
  );
}

test("the operator's own seat stopped on a turn failed for good wakes nobody by mail, its line kept for the readings, and the person's screen says it stopped until a turn of it works", async () => {
  const room = await hq();
  assert.equal((await ownSeat())?.ok, true);
  // a quota it waits out puts a line on the person's list, and is no stop
  await fails(room, "You've hit your session limit", "rate_limit");
  assert.match((await waiting()).find((item) => item.agentId === room.agent.id)?.what ?? "", /^out of quota/);
  assert.equal((await ownSeat())?.ok, true, "a quota wait was said as a stop");
  await turnEnds(room, "back");
  await fails(room, `Your organization does not allow OAuth\nAuthorization: Bearer ${SECRET}`, FATAL);
  const said = await ownSeat();
  assert.equal(said?.ok, false);
  assert.match(said?.detail ?? "", /^\[HQ\] room stopped on a failed turn/);
  assert.doesNotMatch(said?.detail ?? "", new RegExp(`${SECRET}|\\n`));
  assert.doesNotMatch(await witnessTold(room), /hq-failed \(hq\)/, "the operator's own failure woke it");
  assert.match(await room.call("seatwork_room", { do: "incidents" }), /turn of hq-failed \(hq\) failed \(fatal\)/);
  await turnEnds(room, "read the incidents");
  assert.equal((await ownSeat())?.ok, true, "a turn that worked left the screen saying it stopped");
});

test("a turn failed for good of a seat nobody above reads by mail wakes the operator, its error one line with its secrets hidden, the same failure in other words one incident; one whose seat above reads it is kept for the digest", async () => {
  const room = await hq();
  // a Supervisor the operator opened reads to nobody above: its route up is closed
  const supervisor = await seat("sup-failed", "claude-supervisor", room.agent.id, "[Supervisor] stream");
  const lead = await seat("lead-failed", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const told = incidentMails(room).length;
  await fails(lead, "The model claude-astra is not available", "model_not_found");
  await until("the FAILED to the seat above", () => supervisor.inbox.some((one) => /subject="FAILED/.test(one)));
  await fails(supervisor, `Your organization does not allow OAuth\nAuthorization: Bearer ${SECRET}`, FATAL);
  minutes(16);
  await until("the incident mail", () => incidentMails(room).length > told);
  const mailed = incidentMails(room).slice(told).join("\n");
  assert.match(mailed, /turn of sup-failed \(supervisor\) failed \(fatal\): "Your organization does not allow OAuth /);
  assert.doesNotMatch(mailed, new RegExp(SECRET), "a secret reached the operator");
  assert.doesNotMatch(mailed, /lead-failed/, "a failure the seat above was mailed woke the operator");
  await fails(supervisor, "Your organization does not allow OAuth for this workspace", FATAL);
  const reading = (
    JSON.parse(await room.call("seatwork_room", { do: "incidents" })) as { incidents: string[] }
  ).incidents.join("\n");
  assert.match(reading, /turn of lead-failed \(lead\) failed \(fatal\): "The model claude-astra is not available"/);
  assert.equal(reading.match(/\(supervisor\) failed \(fatal\)/g)?.length, 1, reading);
  assert.match(
    reading,
    /\(supervisor\) failed \(fatal\): "Your organization does not allow OAuth for this workspace" \(2x/,
  );
});

test("a service fault the room mends is kept for the digest and wakes nobody", async () => {
  const room = await hq();
  const lead = await seat("lead-mended", "claude-lead", null, "[Lead] mended");
  await fails(lead, "API Error: 529 Overloaded");
  minutes(1);
  await until("the resume", () => lead.inbox.length > 0);
  assert.doesNotMatch(await witnessTold(room), /lead-mended/, "a fault the room mends woke the operator");
  assert.match(
    await room.call("seatwork_room", { do: "incidents" }),
    /turn of lead-mended failed \(service\); the room resumes it, nobody is told/,
  );
});

test("a seat whose session closes in its turns past the tries is told FAILED to the seat that reads it by mail; one nobody above reads, as a Supervisor the operator opened, is put FAILED on the person's list, the person notified, and its line wakes the operator, who is mailed no FAILED", async () => {
  const room = await hq();
  const supervisor = await seat("sup-cut", "claude-supervisor", room.agent.id, "[Supervisor] cut");
  const lead = await seat("lead-cut", "claude-lead", supervisor.agent.id, "[Lead] cut");
  const told = incidentMails(room).length;
  // a line the lead's quota wait left goes with the FAILED to the seat above
  await fails(lead, "You've hit your session limit", "rate_limit");
  assert.match((await waiting()).find((item) => item.agentId === lead.agent.id)?.what ?? "", /^out of quota/);
  const sent = notified.length;
  for (const one of [lead, supervisor])
    for (let cut = 1; cut <= 4; cut += 1) {
      await begins(one, `cut-${cut}`);
      await cutTurn(one, "agent_closed");
    }
  await until("the FAILED to the seat above", () => supervisor.inbox.some((one) => /subject="FAILED/.test(one)));
  assert.match(
    supervisor.inbox.find((one) => /subject="FAILED/.test(one)) ?? "",
    /its session closed in the middle of a turn, 3 times/,
  );
  assert.ok(!room.inbox.some((one) => /subject="FAILED/.test(one)), "a FAILED went up a route the room keeps closed");
  assert.equal((await waiting()).find((item) => item.agentId === supervisor.agent.id)?.what, "FAILED");
  assert.equal(
    (await waiting()).find((item) => item.agentId === lead.agent.id),
    undefined,
  );
  assert.deepEqual(
    (notified.slice(sent) as { title: string; body: string; open?: { agentId: string } }[]).map((one) => [
      one.title.split(" · ").at(-1),
      one.open?.agentId,
      one.body,
    ]),
    [["Turn failed", supervisor.agent.id, "Its session closed in the middle of a turn (3 times); work is stopped."]],
  );
  minutes(16);
  await until("the incident mail", () => incidentMails(room).length > told);
  const mailed = incidentMails(room).slice(told).join("\n");
  assert.match(mailed, /turn of sup-cut \(supervisor\) failed \(cut after 3 tries\)/);
  assert.doesNotMatch(mailed, /lead-cut/, "a cut the seat above was mailed woke the operator");
  // a turn of it that works takes its line off the person's list
  await endTurn(supervisor, [{ type: "assistant_message", text: "back at it" }]);
  assert.equal(
    (await waiting()).find((item) => item.agentId === supervisor.agent.id),
    undefined,
  );
});

test("the operator's own seat whose session closes in its turns past the tries wakes nobody by mail, its line kept for the readings, and the person's screen says it stopped", async () => {
  const room = await hq();
  for (let cut = 1; cut <= 4; cut += 1) {
    await begins(room, `own-cut-${cut}`);
    await cutTurn(room, "agent_closed");
  }
  assert.equal((await waiting()).find((item) => item.agentId === room.agent.id)?.what, "FAILED");
  assert.equal((await ownSeat())?.ok, false);
  assert.doesNotMatch(await witnessTold(room), /hq-failed \(hq\) failed \(cut/, "the operator's own cut woke it");
  assert.match(
    await room.call("seatwork_room", { do: "incidents" }),
    /turn of hq-failed \(hq\) failed \(cut after 3 tries\)/,
  );
  await turnEnds(room, "back");
  assert.equal((await ownSeat())?.ok, true);
});
