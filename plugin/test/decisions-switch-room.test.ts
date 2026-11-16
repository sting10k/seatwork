import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import bounds from "../shared/knowledge.json";
import { claudeSkillsDir } from "../server/orchestration/runtimes";
import { roomProjectDir } from "../server/orchestration/registry";
import { traits } from "../shared/workflow";
import { decisionsOn, editPolicy, pluginRoom } from "./support/plugin";
import { projectFolder, turnOf } from "./support/seats";

/** The room's decisions are switched by one key of its policy, off as a room is shipped: off, no seat is told to record one, the tool offers none and no prompt carries them; on again, those kept are in force again. */

const { seat, restart, call, context, endTurn } = pluginRoom(["claude-hq", "claude-supervisor", "claude-lead"], {
  timers: "minute",
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

/** The policy changed and the plugin started again on it, and a minute passes with no word from the app. */
async function restartedWith(change: (policy: Record<string, any>) => void): Promise<void> {
  editPolicy(change);
  await restart();
  mock.timers.tick(60_000);
  for (let waited = 0; waited < 10; waited += 1) await settle();
}

const off = (policy: Record<string, any>) => void (policy.knowledge.decisions = "off");

/** The words that would tell a seat to record a decision or show it one in force. */
const RECORDING = /`decide`|Decisions in force/;

test("with the room's decisions off, as it is shipped, no seat is told to record one, HQ's onboard skill names none, the tool offers none, and a call of one is refused", async () => {
  const folder = projectFolder("switch-off");
  const hq = await seat("hq-off", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-off", "claude-supervisor", hq.agent.id, "[Supervisor] off", folder);
  const lead = await seat("lead-off", "claude-lead", supervisor.agent.id, "[Lead] off", folder);
  for (const who of [hq, supervisor, lead]) assert.doesNotMatch(who.prompt, RECORDING, who.agent.id);
  const onboard = readFileSync(join(claudeSkillsDir("hq"), "onboard", "SKILL.md"), "utf8");
  assert.doesNotMatch(onboard, /\bdecide\b|\bdecision/i);
  for (const who of [hq, supervisor, lead]) {
    const shown = JSON.stringify((await who.shown()).find((tool) => tool.name === "seatwork_knowledge"));
    assert.doesNotMatch(shown, /decide|withdraw|"list"/, who.agent.id);
  }
  await assert.rejects(
    supervisor.call("seatwork_knowledge", {
      do: "decide",
      kind: bounds.decide.ruleKind,
      topic: "review depth",
      statement: "Every change gets one review.",
    }),
  );
  const tab = (await call("rpc room.decisions", { folder, earlier: false }, context)) as { off: boolean };
  assert.equal(tab.off, true, "the Decisions tab is told they are off");
});

test("decisions kept while the key is off are in force again, in the open seats' prompts, when it is turned on, and leave them when it is turned off", async () => {
  const folder = projectFolder("switch-back");
  await restartedWith(decisionsOn);
  const supervisor = await seat("sup-back", "claude-supervisor", null, "[Supervisor] back", folder);
  const lead = await seat("lead-back", "claude-lead", supervisor.agent.id, "[Lead] back", folder);
  assert.match(supervisor.prompt, /`decide`/, "on, the Supervisor is told to record");
  await call("agent.turn.before", { agent: supervisor.agent, turnId: "rule", turn: turnOf("rule") }, context);
  await supervisor.call("seatwork_knowledge", {
    do: "decide",
    kind: bounds.decide.ruleKind,
    topic: "merge proof",
    statement: "Every change carries a passing test run before it is merged.",
  });
  await endTurn(supervisor, [{ type: "assistant_message", text: "Recorded." }], "rule");

  await restartedWith(off);
  for (const who of [supervisor, lead]) assert.doesNotMatch(who.prompt, RECORDING, who.agent.id);

  await restartedWith(decisionsOn);
  assert.match(lead.prompt, /merge-proof: Every change carries a passing test run/);
  assert.match(supervisor.prompt, /`decide`/);
  const tab = (await call("rpc room.decisions", { folder, earlier: false }, context)) as {
    off: boolean;
    inForce: { topic: string }[];
  };
  assert.deepEqual([tab.off, tab.inForce.map((one) => one.topic)], [false, ["merge-proof"]]);
  await restartedWith(off);
});

test("with the room's decisions on, a seat whose role records none is offered no `decide` or `withdraw` and keeps `list`, and a seat whose role records them is offered all three", async () => {
  const folder = projectFolder("switch-offer");
  await restartedWith(decisionsOn);
  const hq = await seat("hq-offer", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-offer", "claude-supervisor", hq.agent.id, "[Supervisor] offer", folder);
  const lead = await seat("lead-offer", "claude-lead", supervisor.agent.id, "[Lead] offer", folder);
  const records = new Set<boolean>();
  for (const [who, role] of [
    [hq, "hq"],
    [supervisor, "supervisor"],
    [lead, "lead"],
  ] as const) {
    const recorder = (traits(role).decides ?? []).length > 0;
    records.add(recorder);
    const knowledge = (await who.shown()).find((tool) => tool.name === "seatwork_knowledge");
    const actions: string[] = knowledge?.inputSchema.properties.do.enum ?? [];
    assert.deepEqual(
      ["decide", "withdraw", "list"].map((action) => actions.includes(action)),
      [recorder, recorder, true],
      role,
    );
  }
  assert.deepEqual([...records].sort(), [false, true], "a seat of each kind was opened");
  await restartedWith(off);
});
