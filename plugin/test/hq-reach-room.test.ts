import assert from "node:assert/strict";
import { test } from "node:test";
import { roomProjectDir } from "../server/orchestration/registry";
import { pluginRoom } from "./support/plugin";
import { type TestSeat, turnOf } from "./support/seats";

/** HQ, the room's own seat, is replaced while the Supervisors it opened go on: whichever HQ is open writes to them as the one that opened them did, and no other seat gains a way out of its own tree. */

const { agents, call, context, fails, seat, turnEnds } = pluginRoom([
  "claude-hq",
  "claude-supervisor",
  "claude-lead",
  "claude-peer",
]);

const hqSeat = (id: string) => seat(id, "claude-hq", null, "[HQ] room", roomProjectDir());
const archived = (who: TestSeat) =>
  Object.assign(agents[who.agent.id], { current: () => ({ status: "closed", archivedAt: new Date().toISOString() }) });
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
const fromOf = (delivered: string | undefined) => /from="([^"]*)"/.exec(delivered ?? "")?.[1] ?? "";
const codeOf = async (sent: Promise<string>) => {
  const answer = await sent.catch((error: Error) => error.message);
  return /"code":\s*"(\w+)"/.exec(answer)?.[1] ?? /\b([A-Z_]{6,})\b/.exec(answer)?.[1] ?? answer;
};

test("a fresh HQ writes to the Supervisor an earlier HQ opened as that one did: its mail reaches it, by id or by title, read as the first's; a mail for now, a STOP and a wake reach it too", async () => {
  const first = await hqSeat("hq-first-reach");
  const supervisor = await seat("supervisor-reach", "claude-supervisor", first.agent.id, "[Supervisor] demo");
  await first.mail({ to: supervisor.agent.id, subject: "budget", body: "The room's budget was raised." });
  const fromFirst = fromOf(supervisor.inbox.at(-1));
  assert.ok(fromFirst, "the first HQ's mail did not reach the Supervisor");
  await turnEnds(supervisor, "Noted.");
  archived(first);

  const fresh = await hqSeat("hq-fresh-reach");
  await fresh.mail({ to: supervisor.agent.id, subject: "quota", body: "Your Lead stopped on the plan's limit." });
  const fromFresh = fromOf(supervisor.inbox.at(-1));
  assert.match(supervisor.inbox.at(-1) ?? "", /Your Lead stopped on the plan's limit\./);
  assert.equal(
    fromFresh.replace(fresh.agent.id.slice(0, 8), "<hq>"),
    fromFirst.replace(first.agent.id.slice(0, 8), "<hq>"),
    "the fresh HQ's mail reads otherwise than the first's",
  );
  await turnEnds(supervisor, "Noted.");
  await fresh.mail({ to: "[Supervisor] demo", subject: "by title", body: "Named by its title." });
  assert.match(supervisor.inbox.at(-1) ?? "", /Named by its title\./);
  await turnEnds(supervisor, "Noted.");

  await startTurn(supervisor, "reach-now");
  const now = JSON.parse(
    await fresh.mail({ to: supervisor.agent.id, now: true, subject: "now", body: "Hold the next release." }),
  );
  const handed = JSON.parse(await supervisor.hook("Bash", { command: "ls" }));
  assert.match(
    handed.hookSpecificOutput.additionalContext,
    new RegExp(`<mail id="${now.sent}"[^>]*>\\nHold the next release\\.`),
  );
  await fresh.mail({ to: supervisor.agent.id, signal: "STOP", subject: "halt", body: "Stop the project." });
  assert.match(supervisor.inbox.at(-1) ?? "", /STOP: halt/);
  await turnEnds(supervisor, "Stopped.");

  const wake = JSON.parse(
    await fresh.mail({ action: "wake", to: supervisor.agent.id, in_minutes: 30, note: "Look at the quota again." }),
  );
  assert.equal(typeof wake.wake, "number", JSON.stringify(wake));
});

test("no other seat gains a way out of its own tree: a Supervisor or a Lead writing to another's seats is refused, a Supervisor writing to HQ is refused, and HQ still writes to no Lead", async () => {
  const hq = await hqSeat("hq-reach-trees");
  const one = await seat("supervisor-tree-one", "claude-supervisor", hq.agent.id, "[Supervisor] one");
  const other = await seat("supervisor-tree-other", "claude-supervisor", null, "[Supervisor] other");
  const lead = await seat("lead-tree-one", "claude-lead", one.agent.id, "[Lead] one");
  const otherLead = await seat("lead-tree-other", "claude-lead", other.agent.id, "[Lead] other");
  const otherPeer = await seat("peer-tree-other", "claude-peer", otherLead.agent.id, "[Peer] other");
  const word = { subject: "hello", body: "A word across the trees." };

  assert.equal(
    await codeOf(one.mail({ to: otherLead.agent.id, ...word })),
    "ROUTE_REFUSED",
    "Supervisor to another's Lead",
  );
  assert.equal(
    await codeOf(one.mail({ to: otherPeer.agent.id, ...word })),
    "ROUTE_REFUSED",
    "Supervisor to another's Peer",
  );
  assert.equal(await codeOf(lead.mail({ to: other.agent.id, ...word })), "ROUTE_REFUSED", "Lead to another Supervisor");
  assert.equal(await codeOf(lead.mail({ to: otherPeer.agent.id, ...word })), "ROUTE_REFUSED", "Lead to another's Peer");
  assert.equal(
    await codeOf(one.mail({ to: hq.agent.id, ...word })),
    "ROUTE_REFUSED",
    "Supervisor to the HQ that opened it",
  );
  assert.equal(await codeOf(other.mail({ to: hq.agent.id, ...word })), "ROUTE_REFUSED", "Supervisor to HQ");
  const toLead = JSON.parse(
    await hq.mail({ to: otherLead.agent.id, ...word }).catch((error: Error) => error.message),
  ).error;
  assert.equal(toLead.code, "ROUTE_REFUSED", "HQ to a Lead");
  const offered = toLead.fix.to.map((one: string) => one.split(" ")[0]);
  assert.ok(
    [one, other].every((seat) => offered.includes(seat.agent.id)),
    `HQ is not offered every Supervisor: ${offered}`,
  );
  assert.ok(
    [otherLead, otherPeer].every((seat) => !offered.includes(seat.agent.id)),
    `HQ is offered another tree's seats it may not write to: ${offered}`,
  );
  assert.equal(
    await codeOf(one.mail({ action: "wake", to: otherLead.agent.id, in_minutes: 5, note: "no" })),
    "ROUTE_REFUSED",
    "a wake for another's Lead",
  );
  assert.deepEqual(
    [otherLead, otherPeer, other, hq].map((seat) => seat.inbox.length),
    [0, 0, 0, 0],
    "a refused mail was delivered",
  );
});

test("the room sends HQ nothing at the turn ends of a Supervisor it opened; a first run that fails for good waits on the person's list, and the room tells HQ nothing of it either", async () => {
  const hq = await hqSeat("hq-first-run");
  const done = await seat("supervisor-first-done", "claude-supervisor", hq.agent.id, "[Supervisor] done");
  await turnEnds(done, "STATUS\nThe project is in; nothing asked of you yet.");
  const failing = await seat("supervisor-first-fails", "claude-supervisor", hq.agent.id, "[Supervisor] fails");
  await fails(failing, "Not logged in · run /login");
  const { waiting } = (await call("rpc room.waiting", {}, context)) as { waiting: { agentId: string; what: string }[] };
  assert.deepEqual(
    waiting
      .filter((item) => item.agentId.startsWith("supervisor-first-"))
      .map((item) => `${item.agentId} ${item.what}`),
    ["supervisor-first-fails FAILED"],
  );
  assert.deepEqual(hq.inbox, [], "the room told HQ of a Supervisor's run");
});
