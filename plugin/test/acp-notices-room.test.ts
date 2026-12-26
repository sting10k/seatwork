import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import bounds from "../shared/knowledge.json";
import mailConfig from "../shared/mail.json";
import { ACP_AGENTS, type AcpAgent } from "../shared/harness";
import { decisionsOn, pluginRoom } from "./support/plugin";
import { ownPath } from "./support/path";
import { ROOM_HOME } from "./support/room";
import { projectFolder, turnOf, type TestSeat } from "./support/seats";

/** What a seat on an ACP agent is told of the room's notices (a rule its Supervisor recorded) by its hooks: taken only by an answer that carries them, so a hook call that cannot never holds them back. */

// a made-up agent with Antigravity's hook but no carrier on any hook's answer: neither before a model call nor on a tool call's answer
(ACP_AGENTS as Record<string, AcpAgent>).lark = {
  ...ACP_AGENTS.agy,
  label: "Lark",
  program: "made-up-lark",
  carriers: ["roomToolResult", "turnEnd"],
};

ownPath();
const { seat, endTurn, call, context } = pluginRoom(["claude-supervisor", "claude-lead", "agy-lead", "lark-lead"], {
  timers: "clock",
  policy: (policy) => {
    decisionsOn(policy);
    policy.acp.agents.agy = { command: "/opt/agy/agy" };
    policy.acp.agents.lark = { command: "/opt/lark/lark" };
  },
  before: () => {
    const table = join(ROOM_HOME, "room", "models.json");
    const models = JSON.parse(readFileSync(table, "utf8"));
    models.seats.lead.alternatives = [
      { provider: "agy-lead/agy-model", thinking: "default" },
      { provider: "lark-lead/lark-model", thinking: "default" },
    ];
    writeFileSync(table, JSON.stringify(models));
    for (const agent of ["agy", "lark"]) {
      const token = join(ROOM_HOME, "acp", agent, "antigravity-cli", "antigravity-oauth-token");
      mkdirSync(dirname(token), { recursive: true });
      writeFileSync(token, "{}");
    }
  },
});

const settle = async () => {
  for (let waited = 0; waited < 10; waited += 1) await new Promise((resolve) => setTimeout(resolve, 10));
};
let turns = 0;
/** A seat records a rule in a turn of its own. */
async function records(who: TestSeat, statement: string): Promise<void> {
  const turnId = `records-${(turns += 1)}`;
  await call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
  await who.call("seatwork_decisions", {
    do: "decide",
    whose: bounds.decide.byOwner,
    kind: bounds.decide.ruleKind,
    topic: statement.slice(0, 12),
    statement,
  });
  await endTurn(
    who,
    [
      { type: "user_message", text: "the rules" },
      { type: "assistant_message", text: "Recorded." },
    ],
    turnId,
  );
  await settle();
}
/** A turn of the seat opens. */
async function opens(who: TestSeat): Promise<void> {
  const turnId = `opens-${(turns += 1)}`;
  await call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
}

test("a Lead on Antigravity is told its Supervisor's rule before its next model call, a tool call coming first, whose answer cannot carry it, and a call the room refuses taking nothing", async () => {
  const folder = projectFolder("agy-notice");
  const supervisor = await seat("sup-agy-notice", "claude-supervisor", null, "[Supervisor] agy", folder);
  const lead = await seat("lead-agy-notice", "agy-lead", supervisor.agent.id, "[Lead] agy", folder);
  await records(supervisor, "Every branch is named for its task.");
  await opens(lead);
  assert.equal(await lead.hook("run_command", { CommandLine: "ls" }, folder, "agy"), '{"decision":"allow"}');
  const hooks = join(ROOM_HOME, "acp", "agy", "room", ".agents", "hooks.json");
  assert.match(await lead.hook("write_file", { Path: hooks, Content: "{}" }, folder, "agy"), /"decision":"deny"/);
  const before = await lead.invocation("agy", 1);
  assert.match(before, /Every branch is named for its task/, `before the next model call: ${before}`);
  assert.equal(await lead.invocation("agy", 2), "{}", "the rule was told twice");
});

test("a Lead on an agent whose hooks carry nothing is told its Supervisor's rule on its next room tool's answer, its tool calls and model calls before it taking nothing", async () => {
  const folder = projectFolder("lark-notice");
  const supervisor = await seat("sup-lark-notice", "claude-supervisor", null, "[Supervisor] lark", folder);
  const lead = await seat("lead-lark-notice", "lark-lead", supervisor.agent.id, "[Lead] lark", folder);
  await records(supervisor, "Every commit names its task.");
  await opens(lead);
  assert.equal(await lead.hook("run_command", { CommandLine: "ls" }, folder, "lark"), '{"decision":"allow"}');
  assert.equal(await lead.invocation("lark", 0), "{}");
  const answer = await lead.call("seatwork_seats", {});
  assert.match(answer, /Every commit names its task/, `the room tool's answer: ${answer}`);
});

test("a Lead on Claude Code whose question tool is refused is told its Supervisor's rule on its next call's answer: the refusal, which carries nothing, takes nothing", async () => {
  const folder = projectFolder("claude-notice");
  const supervisor = await seat("sup-claude-notice", "claude-supervisor", null, "[Supervisor] claude", folder);
  const lead = await seat("lead-claude-notice", "claude-lead", supervisor.agent.id, "[Lead] claude", folder);
  await records(supervisor, "Every task names its test.");
  await opens(lead);
  const refused = await lead.hook("request_user_input", {}, folder);
  assert.doesNotMatch(refused, /Every task names its test/);
  const next = await lead.hook("Bash", { command: "ls" }, folder);
  assert.match(next, /Every task names its test/, `the next call's answer: ${next}`);
});

test("a Lead on an agent whose hooks carry nothing, reading a mail that takes most of a delivery, is told on that room tool's answer only the notes that fit what the answer leaves, the next on the answer after", async () => {
  const folder = projectFolder("lark-parts");
  const supervisor = await seat("sup-lark-parts", "claude-supervisor", null, "[Supervisor] lark parts", folder);
  const lead = await seat("lead-lark-parts", "lark-lead", supervisor.agent.id, "[Lead] lark parts", folder);
  const turnId = `records-${(turns += 1)}`;
  await call("agent.turn.before", { agent: supervisor.agent, turnId, turn: turnOf(turnId) }, context);
  for (const [topic, size] of [
    ["older rule", 6000],
    ["newer rule", bounds.decide.detailChars],
  ] as const)
    await supervisor.call("seatwork_decisions", {
      do: "decide",
      whose: bounds.decide.byOwner,
      kind: bounds.decide.ruleKind,
      topic,
      statement: `The ${topic} holds.`,
      detail: topic[0].repeat(size - "\n  | ".length),
    });
  await endTurn(supervisor, [{ type: "assistant_message", text: "Recorded." }], turnId);
  await settle();
  await opens(lead);
  const { sent } = JSON.parse(
    await supervisor.mail({
      to: lead.agent.id,
      subject: "docs",
      body: "Read the docs first. ".repeat(2550),
      needs: "nothing",
    }),
  ) as { sent: number };
  const first = await lead.call("seatwork_inbox", { id: sent });
  assert.ok(first.length <= mailConfig.deliveryChars, `${first.length} characters`);
  assert.match(first, /Read the docs first\./);
  assert.match(first, /## Decisions in force/);
  assert.doesNotMatch(first, /Detail of/);
  assert.match(await lead.call("seatwork_seats", {}), /Detail of \[project\] newer-rule v1 \(note 2 of 3\)/);
});
