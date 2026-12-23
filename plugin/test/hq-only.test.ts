import { turnOf } from "./support/seats";
import { PROJECT, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { decisionsOn, pluginRoom } from "./support/plugin";

/** A room set up with its own seat alone: every district must run with no worker seat. */

const { call, context, endTurn, seat } = pluginRoom(["claude-hq"], { policy: decisionsOn });

test("with its own seat alone the room starts, the seat runs it, records the room's decisions, and lists projects", async () => {
  const hq = await seat("hq-alone", "claude-hq", null, "HQ", join(ROOM_HOME, "hq-seatwork"));
  const health = JSON.parse(await hq.call("seatwork_room", { do: "health" }));
  for (const reading of health.readings) assert.ok(JSON.parse(await hq.call("seatwork_room", { do: reading })));
  await call("agent.turn.before", { agent: hq.agent, turnId: "t1", turn: turnOf("t1") }, context);
  const decided = JSON.parse(
    await hq.call("seatwork_decisions", {
      do: "decide",
      whose: "owner",
      kind: "rule",
      scope: "room",
      topic: "project spend",
      statement: "Keep each project under five dollars a day.",
    }),
  );
  assert.equal(decided.state, "active");
  await endTurn(
    hq,
    [
      { type: "user_message", text: "giữ mỗi dự án dưới 5 đô một ngày" },
      { type: "assistant_message", text: "Recorded." },
    ],
    "t1",
  );
  const list = JSON.parse(await hq.call("seatwork_decisions", { do: "list" }));
  assert.match(list.inForce[0], /project-spend: Keep each project under five dollars a day/);
  Object.assign(context.paseo.projects, {
    list: async () => ({ projects: [{ projectDisplayName: "Shop", projectRootPath: PROJECT }] }),
  });
  const listed = (await hq.call("seatwork_projects", {})).split("\n");
  assert.deepEqual(
    listed.map((line) => line.split(" | ").slice(1, 3)),
    [["Shop", realpathSync(PROJECT)]],
  );
});

test("a worker seat the room has not set up is refused at its start, and the room goes on", async () => {
  await assert.rejects(
    () => seat("lead-none", "claude-lead", null, "[Lead] x", join(ROOM_HOME, "hq-seatwork")),
    /not a seat the room has set up/,
  );
  const hq = await seat("hq-again", "claude-hq", null, "HQ", join(ROOM_HOME, "hq-seatwork"));
  assert.ok(JSON.parse(await hq.call("seatwork_room", { do: "policy" })).tunable);
});
