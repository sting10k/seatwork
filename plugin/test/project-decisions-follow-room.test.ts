import assert from "node:assert/strict";
import { before, mock, test } from "node:test";
import settings from "../shared/settings.json";
import { roomProjectDir } from "../server/orchestration/registry";
import { pluginRoom } from "./support/plugin";
import { projectFolder, type TestSeat } from "./support/seats";

/** HQ's change of a project's own decisions, to on, to off or back to the room's, lays the project's open seats at rest the prompt and tools in force at once, and not again once its provider's cache of it is cold. */

const { seat, agents, client } = pluginRoom(["claude-hq", "claude-supervisor"], { timers: "clock" });

const settle = async () => {
  for (let waited = 0; waited < 10; waited += 1) await new Promise((resolve) => setTimeout(resolve, 10));
};

/** Minutes pass on the room's clock, its minute's pass running each. */
async function passes(minutes: number): Promise<void> {
  for (let minute = 0; minute < minutes; minute += 1) {
    mock.timers.tick(60_000);
    for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  }
  await settle();
}

/** How many times the room has laid `who`'s prompt again since this was asked. */
function reloads(who: TestSeat): () => number {
  const handle = agents[who.agent.id] as { reload(options: object): Promise<unknown> };
  const reload = handle.reload;
  let done = 0;
  handle.reload = async (options) => {
    const answer = await reload(options);
    done += 1;
    return answer;
  };
  return () => done;
}

// the room's first minute holds its start's look, a reload of its own
before(() => passes(1));

test("a project's own decisions HQ turns on, off and back to the room's, each time, lay an open Supervisor at rest the prompt and tools a new Supervisor of that project starts on at once, and not again once its cache is cold", async () => {
  const folder = projectFolder("switching");
  client.projects.list = async () => ({ projects: [{ projectDisplayName: "switching", projectRootPath: folder }] });
  const hq = await seat("hq-switch", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-switch", "claude-supervisor", hq.agent.id, "[Supervisor] switching", folder);
  const done = reloads(supervisor);
  let fresh = 0;
  for (const [word, offers] of [
    ["on", true],
    ["off", false],
    ["on", true],
    ["room", false],
  ] as const) {
    const before = done();
    await hq.call("seatwork_register_project", { path: folder, name: "switching", decisions: word });
    assert.equal(done(), before + 1, `${word}: not reloaded at once`);
    assert.equal(/`decide`/.test(supervisor.prompt), offers, word);
    assert.equal((await supervisor.listed()).includes("seatwork_decisions"), offers, word);
    const started = await seat(`sup-new-${(fresh += 1)}`, "claude-supervisor", hq.agent.id, "[Supervisor] new", folder);
    assert.equal(supervisor.prompt, started.prompt, word);
    assert.deepEqual(await supervisor.listed(), await started.listed(), word);
    await passes(settings.cacheColdMinutes + 1);
    assert.equal(done(), before + 1, `${word}: reloaded again once cold`);
  }
});
