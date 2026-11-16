import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { registerProject } from "./support/room";
import { pluginRoom } from "./support/plugin";
import { parserRepo, turnOf, type TestSeat } from "./support/seats";

/** What a Lead sent up that its Supervisor, archived since, never read reaches the Supervisor that adopts the Lead, whichever comes first: the bounce or the adoption. */

const { agents, call, context, seat, endTurn } = pluginRoom(["claude-supervisor", "claude-lead"], {
  timers: "minute",
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** A minute of the room's clock, and the sweep it sets going: mail waiting for a seat the app archived is bounced. */
async function minutePasses(): Promise<void> {
  mock.timers.tick(60_000);
  for (let waited = 0; waited < 10; waited += 1) await settle();
}

/** A Supervisor in a turn, and the Lead it made, in a project of the room. */
async function busySupervisor(name: string) {
  const dir = parserRepo(name);
  registerProject(dir, name);
  const sup = await seat(`sup-${name}`, "claude-supervisor", null, "[Supervisor] project", dir);
  const lead = await seat(`lead-${name}`, "claude-lead", sup.agent.id, "[Lead] the parser", dir);
  const turn = turnOf(`sup-${name}-turn`);
  await call("agent.turn.before", { agent: sup.agent, turnId: turn.id, turn }, context);
  return { dir, sup, lead };
}

/** A Lead's turn that mails its Owner `signal` with `body`, kept to its turn end, and ends. */
async function reportsUp(lead: TestSeat, turnId: string, signal: string, body: string): Promise<void> {
  const turn = turnOf(turnId);
  await call("agent.turn.before", { agent: lead.agent, turnId: turn.id, turn }, context);
  await lead.mail({ to: "owner", signal, body });
  await endTurn(lead, [{ type: "assistant_message", text: body }], turnId);
}

/** The app archives the seat: it lists it no more and refuses what is handed to it; it tells the room where `told`, else the room learns it at the next delivery to the seat, the minute's sweep or the adoption. */
async function archived(who: TestSeat, told = true): Promise<void> {
  const handle = agents[who.agent.id] as { current(): object };
  const now = handle.current.bind(handle);
  Object.assign(handle, {
    current: () => ({ ...now(), archivedAt: new Date().toISOString() }),
    deliver: async () => {
      throw Object.assign(new Error(`Agent ${who.agent.id} is archived`), { code: "agent_archived" });
    },
  });
  if (told) await call("agent.archive.after", { agent: who.agent, archivedAt: new Date().toISOString() }, context);
}

/** The mails of `signal` a seat was handed. */
const handed = (who: TestSeat, signal: string) =>
  who.inbox.flatMap((text) => text.match(new RegExp(`<mail id="\\d+"[^>]* subject="${signal}[^"]*"`, "g")) ?? []);

for (const order of ["bounced first", "adopted first"] as const)
  test(`a Lead's DONE left for its Supervisor, archived in a turn, reaches the Supervisor that adopts the Lead, once (${order})`, async () => {
    const name = `adopt-done-${order.split(" ")[0]}`;
    const { dir, sup, lead } = await busySupervisor(name);
    await reportsUp(lead, "l1", "DONE", "The parser reads one more constant; npm test passes.");
    assert.deepEqual(handed(sup, "DONE"), [], "the DONE waits for the Supervisor's turn to end");
    await archived(sup, order === "bounced first");
    const next = await seat(`sup-${name}-2`, "claude-supervisor", null, "[Supervisor] project again", dir);
    const receipt = await next.adopt(lead.agent.id);
    assert.equal(handed(next, "DONE").length, 1, next.inbox.join("\n---\n"));
    const done = /<mail id="(\d+)"/.exec(handed(next, "DONE")[0])![1];
    assert.match(receipt, new RegExp(`1 of its mails its old Owner never read wait for you: #${done}\\.`));
    await minutePasses();
    await endTurn(lead, [{ type: "assistant_message", text: "Nothing more to do." }]);
    await minutePasses();
    assert.equal(handed(next, "DONE").length, 1, "once");
    assert.deepEqual(handed(lead, "UNDELIVERABLE"), []);
  });

test("a Lead's ask left for its Supervisor, archived in a turn, stays open for the Supervisor that adopts the Lead before the bounce, and the Lead is told nothing", async () => {
  const name = "adopt-ask";
  const { dir, sup, lead } = await busySupervisor(name);
  await reportsUp(lead, "l1", "DECISION_NEEDED", "v1 or v2 of the grammar?");
  await archived(sup, false);
  const next = await seat(`sup-${name}-2`, "claude-supervisor", null, "[Supervisor] project again", dir);
  await next.adopt(lead.agent.id);
  const [ask] = handed(next, "DECISION_NEEDED");
  assert.ok(ask, next.inbox.join("\n---\n"));
  await minutePasses();
  assert.deepEqual(handed(lead, "UNDELIVERABLE"), []);
  const id = /<mail id="(\d+)"/.exec(ask)![1];
  assert.match(await next.call("seatwork_inbox", { view: "owed" }), new RegExp(`#${id}\\b.*unanswered`));
  await next.mail({ to: lead.agent.id, reply_to: Number(id), body: "v2." });
  assert.match(lead.inbox.at(-1)!, /v2\./);
});

test("a Lead's ask bounced at its Supervisor, archived in a turn, tells the Lead it goes to the seat that adopts it, and does: no seat for the Lead to launch", async () => {
  const name = "adopt-ask-bounced";
  const { dir, sup, lead } = await busySupervisor(name);
  await reportsUp(lead, "l1", "DECISION_NEEDED", "v1 or v2 of the grammar?");
  await archived(sup);
  const [bounced] = lead.inbox.filter((text) => /UNDELIVERABLE/.test(text));
  assert.ok(bounced, lead.inbox.join("\n---\n"));
  assert.match(bounced, /It goes to the seat that adopts you, if one does\./);
  assert.doesNotMatch(bounced, /launch/);
  const next = await seat(`sup-${name}-2`, "claude-supervisor", null, "[Supervisor] project again", dir);
  await next.adopt(lead.agent.id);
  assert.equal(handed(next, "DECISION_NEEDED").length, 1, next.inbox.join("\n---\n"));
});
