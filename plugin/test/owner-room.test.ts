import { PROJECT } from "./support/room";
import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginRoom } from "./support/plugin";

const { call, context, seat } = pluginRoom(["claude-supervisor", "claude-lead", "claude-peer"]);

test("a seat's command runs with nothing from the room on it, nothing waits on the person, and the app is told the room's seats", async () => {
  const peer = await seat("peer-kept", "claude-peer", null, "[Peer] kept", PROJECT);
  assert.equal(await peer.hook("Bash", { command: "npm test" }), "", "the command runs");
  const waiting = (await call("rpc room.waiting", {}, context)) as { waiting: unknown[]; seats: string[] };
  assert.deepEqual(waiting.waiting, []);
  assert.ok(
    waiting.seats.includes(peer.agent.id),
    "the app is told the room's seats, to put the room on their composer",
  );
});
