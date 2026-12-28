import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { turnOf } from "./support/seats";
import { until } from "./support/until";

/** A seat's finish as Paseo reports it (agent.backgroundHold): right behind the turn's end, and across a restart of the plugin or the daemon under the work that held it; each is reported once. */

const { agents, call, context, seat, turnEnds, inBackground, holdLost, restart } = pluginRoom(
  ["claude-lead", "claude-peer"],
  {
    timers: "minute",
  },
);

test("a seat held across a restart is reported once: at its finish while the hold lasts, and at the room's first minute where the restart ended the hold", async () => {
  const lead = await seat("lead-restart", "claude-lead", null, "[Lead] restart");
  const held = await seat("peer-restart-held", "claude-peer", lead.agent.id, "[Peer] e2e");
  const lost = await seat("peer-restart-lost", "claude-peer", lead.agent.id, "[Peer] build");
  inBackground(held);
  inBackground(lost);
  await turnEnds(held, "Started the e2e run in the background.");
  await turnEnds(lost, "Watching the build.");
  assert.deepEqual(lead.inbox, [], "a held seat was reported before its finish");

  holdLost(lost);
  await restart();
  // the room's first minute after its start
  mock.timers.tick(60_000);
  await until("the report of the seat the restart let go", () => lead.inbox.length > 0);
  assert.match(
    lead.inbox[0],
    /subject="reply: peer[^"]*"[^>]*>\nWatching the build\./,
    "the seat the restart let go was not reported, or the held one was",
  );
  mock.timers.tick(60_000);

  // a finish reported twice, or the held seat reported early, would come before the held seat's report
  inBackground(held, false);
  await turnEnds(held, "The e2e run passed.");
  await until("the held seat's report", () => lead.inbox.length > 1);
  assert.equal(lead.inbox.length, 2, "a finish was reported twice");
  assert.match(
    lead.inbox[1],
    /subject="reply: peer[^"]*"[^>]*>\nStarted the e2e run in the background\.\n\nThe e2e run passed\./,
  );
});

test("a held seat whose last turn failed while the room was down, closed since, is reported at the room's first minute as failed, not as the turn the room last saw", async () => {
  const lead = await seat("lead-restart-failed", "claude-lead", null, "[Lead] restart");
  const peer = await seat("peer-restart-failed", "claude-peer", lead.agent.id, "[Peer] build");
  inBackground(peer);
  await turnEnds(peer, "Watching the build.");
  // the build's wake turn failed, then the daemon restarted: the app keeps the failure on the closed seat
  holdLost(peer);
  const handle = agents[peer.agent.id] as { current: () => object };
  const before = handle.current;
  handle.current = () => ({ ...before(), status: "closed", lastError: "Invalid API key" });
  await restart();
  mock.timers.tick(60_000);
  await until("the report of the held seat", () => lead.inbox.length > 0);
  assert.equal(lead.inbox.length, 1);
  assert.match(lead.inbox[0], /subject="FAILED: Invalid API key"/);
});

test("a finish Paseo sends right behind a turn's end, before the room has read that turn, still reports it, with its words", async () => {
  const lead = await seat("lead-behind", "claude-lead", null, "[Lead] behind");
  const peer = await seat("peer-behind", "claude-peer", lead.agent.id, "[Peer] behind");
  const turn = turnOf("behind-1");
  await call("agent.turn.before", { agent: peer.agent, turnId: turn.id, turn }, context);
  const item = { type: "assistant_message", text: "The scan is done." };
  const ended = call(
    "agent.turn.after",
    {
      agent: peer.agent,
      turnId: turn.id,
      outcome: { kind: "completed" },
      turn: { ...turn, endedAt: new Date().toISOString() },
      result: {
        finalText: item.text,
        prompts: [],
        items: [{ item, timestamp: new Date().toISOString(), seqStart: 1, seqEnd: 1 }],
        omittedItems: 0,
        rows: null,
      },
    },
    context,
  );
  const finished = call("agent.finish.after", { agent: peer.agent, outcome: { kind: "idle" } }, context);
  await Promise.all([ended, finished]);
  assert.equal(lead.inbox.length, 1, "the finish was read before the turn it ends");
  assert.match(lead.inbox[0], /subject="reply: peer[^"]*"[^>]*>\nThe scan is done\./);
});
