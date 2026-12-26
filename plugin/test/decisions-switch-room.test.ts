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

/** The room's decisions are switched by one key of its policy, off as a room is shipped, apart from the knowledge record's: off, no seat is told to record one, no seat is offered their tool and no prompt carries them; on again, those kept are in force again. */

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

const off = (policy: Record<string, any>) => void (policy.decisions.mode = "off");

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
    const names = (await who.shown()).map((tool) => tool.name);
    assert.deepEqual(
      [names.includes("seatwork_decisions"), names.includes("seatwork_knowledge")],
      [false, true],
      who.agent.id,
    );
  }
  await assert.rejects(
    supervisor.call("seatwork_decisions", {
      do: "decide",
      whose: bounds.decide.byOwner,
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
  await supervisor.call("seatwork_decisions", {
    do: "decide",
    whose: bounds.decide.byOwner,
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

test("with the room's decisions on, a seat whose role records none is offered `list` and `read` alone, a seat whose role records them all four, and the room's own seat lists any project's or every one", async () => {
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
    const decisions = (await who.shown()).find((tool) => tool.name === "seatwork_decisions");
    // a single word is shown as the one value the field takes
    const shown = decisions?.inputSchema.properties.do ?? {};
    const actions: string[] = shown.enum ?? (shown.const ? [shown.const] : []);
    assert.deepEqual(
      ["decide", "withdraw", "list", "read"].map((action) => actions.includes(action)),
      [recorder, recorder, true, true],
      role,
    );
    const fields = Object.keys(decisions?.inputSchema.properties ?? {});
    assert.deepEqual(
      [fields.includes("all"), fields.includes("statement"), fields.includes("detail")],
      [who === hq, recorder, recorder],
      `${role} fields: ${fields.join(", ")}`,
    );
    if (!recorder)
      assert.deepEqual(fields.sort(), ["do", "kind", "scope", "topic"], `${role} is shown list and read alone`);
  }
  assert.deepEqual([...records].sort(), [false, true], "a seat of each kind was opened");
  await restartedWith(off);
});

test("with the record off and the decisions on in the room's policy, no seat is offered seatwork_knowledge or told of it, each is offered seatwork_decisions, HQ records a rule and the seats' prompts carry it", async () => {
  const folder = projectFolder("switch-split");
  await restartedWith((policy) => {
    decisionsOn(policy);
    policy.knowledge.mode = "off";
  });
  const hq = await seat("hq-split", "claude-hq", null, "[HQ] room", roomProjectDir());
  await call("agent.turn.before", { agent: hq.agent, turnId: "rule", turn: turnOf("rule") }, context);
  await hq.call("seatwork_decisions", {
    do: "decide",
    whose: bounds.decide.byOwner,
    kind: bounds.decide.ruleKind,
    scope: "room",
    topic: "merge proof",
    statement: "Every change carries a passing test run before it is merged.",
  });
  await endTurn(hq, [{ type: "assistant_message", text: "Recorded." }], "rule");
  const supervisor = await seat("sup-split", "claude-supervisor", hq.agent.id, "[Supervisor] split", folder);
  assert.match(supervisor.prompt, /merge-proof: Every change carries a passing test run/, "the room's rule leads it");
  await call("agent.turn.before", { agent: supervisor.agent, turnId: "own", turn: turnOf("own") }, context);
  await supervisor.call("seatwork_decisions", {
    do: "decide",
    whose: bounds.decide.byOwner,
    kind: bounds.decide.ruleKind,
    topic: "review depth",
    statement: "Every change gets one review before it is merged.",
  });
  await endTurn(supervisor, [{ type: "assistant_message", text: "Recorded." }], "own");
  const lead = await seat("lead-split", "claude-lead", supervisor.agent.id, "[Lead] split", folder);
  for (const who of [hq, supervisor, lead]) {
    const names = (await who.shown()).map((tool) => tool.name);
    assert.deepEqual(
      [names.includes("seatwork_knowledge"), names.includes("seatwork_decisions")],
      [false, true],
      who.agent.id,
    );
    assert.doesNotMatch(who.prompt, /seatwork_knowledge/, who.agent.id);
  }
  assert.match(supervisor.prompt, /`seatwork_decisions` `decide`/);
  assert.match(lead.prompt, /review-depth: Every change gets one review/);
  const listed = JSON.parse(await lead.call("seatwork_decisions", { do: "list" })) as { inForce: string[] };
  assert.match(listed.inForce.join("\n"), /review-depth/);
  await restartedWith((policy) => {
    off(policy);
    policy.knowledge.mode = "on";
  });
});

test("with the room's decisions on, a call of seatwork_decisions the room refuses is answered as the room answers a refusal: its code, and the call to make next, the list of those in force", async () => {
  const folder = projectFolder("switch-refused");
  await restartedWith(decisionsOn);
  const supervisor = await seat("sup-refused", "claude-supervisor", null, "[Supervisor] refused", folder);
  await call("agent.turn.before", { agent: supervisor.agent, turnId: "gone", turn: turnOf("gone") }, context);
  const refused = await supervisor
    .call("seatwork_decisions", {
      do: "withdraw",
      kind: bounds.decide.ruleKind,
      topic: "line width",
      reason: "Dropped.",
    })
    .then(
      () => "",
      (error: Error) => error.message,
    );
  await endTurn(supervisor, [{ type: "assistant_message", text: "Nothing to withdraw." }], "gone");
  const { error } = JSON.parse(refused) as { error: { code: string; next?: { tool: string; args?: object } } };
  assert.equal(error.code, "BAD_REQUEST");
  assert.deepEqual(error.next, { tool: "seatwork_decisions", args: { do: "list" } });
  await restartedWith(off);
});
