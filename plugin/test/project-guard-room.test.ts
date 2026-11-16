import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { roomProjectDir } from "../server/orchestration/registry";
import { pluginRoom } from "./support/plugin";
import { PROJECT, ROOM_HOME } from "./support/room";

/** The room's project guard, as the register tool's answer tells HQ of it: off while the room has no projects.json, on from the registration that writes it, and on while the file stays, with no project left in it. */

const { client, seat } = pluginRoom(["claude-hq", "claude-supervisor"]);

test("from the registration that says it turned the project guard on, a Supervisor starts only inside a registered project, also once every project has left; before it, anywhere", async () => {
  rmSync(join(ROOM_HOME, "projects.json"), { force: true });
  const elsewhere = join(PROJECT, "..", "guard-elsewhere");
  mkdirSync(elsewhere, { recursive: true });
  client.projects.list = async () => ({ projects: [{ projectDisplayName: "guarded", projectRootPath: PROJECT }] });
  const hq = await seat("hq-guard", "claude-hq", null, "[HQ] room", roomProjectDir());
  let made = 0;
  const supervisorIn = (cwd: string) =>
    seat(`supervisor-guard-${(made += 1)}`, "claude-supervisor", hq.agent.id, "[Supervisor] guarded", cwd);

  await supervisorIn(elsewhere);

  const first = await hq.call("seatwork_register_project", { path: PROJECT });
  assert.match(first, /this registration turned the room's project guard on/i);
  await assert.rejects(supervisorIn(elsewhere), "a Supervisor started outside the registered project");

  await hq.call("seatwork_unregister_project", { project: "guarded" });
  await assert.rejects(supervisorIn(elsewhere), "with every project gone, a Supervisor started anywhere");

  const again = await hq.call("seatwork_register_project", { path: PROJECT });
  assert.match(again, /the room's project guard was on already/i);
  await supervisorIn(PROJECT);
  await assert.rejects(supervisorIn(elsewhere), "a Supervisor started outside the registered project");
});
