import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import bounds from "../shared/knowledge.json";
import { roomProjectDir } from "../server/orchestration/registry";
import { decisionsOn, editPolicy, pluginRoom } from "./support/plugin";
import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import { projectFolder, turnOf, type TestSeat } from "./support/seats";

/** A project's own `knowledge` keys in its project.json replace the room's for it: `mode` whether its turns and mail are kept and searched, `decisions` whether its seats record and read decisions. */

const SETTINGS = (name: string) => join(ROOM_HOME, "projects", name, "project.json");
/** Whether a refusal names `file`: as written, or as the JSON of the error that carries it writes a path, each backslash doubled. */
const names = (error: Error, file: string): boolean =>
  error.message.includes(file) || error.message.includes(JSON.stringify(file).slice(1, -1));
const own = (name: string, knowledge: Record<string, string>): string => {
  const folder = join(PROJECT, "..", name);
  registerProject(folder, name, { "project.json": JSON.stringify({ knowledge }) });
  return folder;
};
const { call, client, context, endTurn, restart, seat } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead"],
  {
    timers: "minute",
  },
);

/** The words that would tell a seat to record a decision or show it one in force. */
const RECORDING = /`decide`|Decisions in force/;

/** A turn of `who` its Owner opens, which ends with `text`. */
async function turn(who: TestSeat, turnId: string, text: string): Promise<void> {
  await call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
  await endTurn(who, [{ type: "assistant_message", text }], turnId);
}

/** The actions the knowledge tool offers a seat as its opening laid it. */
const offered = async (who: TestSeat): Promise<string[]> =>
  (await who.shown()).find((tool) => tool.name === "seatwork_knowledge")?.inputSchema.properties.do.enum ?? [];

/** How many hits a search's answer gives; none for an answer that is not one. */
const hits = (answer: string): number => {
  try {
    return JSON.parse(answer).hits?.length ?? 0;
  } catch {
    return 0;
  }
};

/** Asks the knowledge tool until `until` holds of its answer or a few tries pass; the last answer. */
async function searched(who: TestSeat, q: string, until: (answer: string) => boolean): Promise<string> {
  let answer = "";
  for (let tries = 0; tries < 50 && !until(answer); tries += 1) {
    answer = await who.call("seatwork_knowledge", { do: "search", q });
    if (!until(answer)) await new Promise((resolve) => setImmediate(resolve));
  }
  return answer;
}

const rule = (statement: string) => ({ do: "decide", kind: bounds.decide.ruleKind, topic: "merge proof", statement });

test("a project whose own settings turn knowledge off keeps none of its Lead's turns and refuses its search in its own words, while the project beside it finds what its Lead said", async () => {
  const quiet = own("quiet", { mode: "off" });
  const loud = projectFolder("loud");
  const quietLead = await seat("lead-quiet", "claude-lead", null, "[Lead] quiet", quiet);
  const loudLead = await seat("lead-loud", "claude-lead", null, "[Lead] loud", loud);
  await turn(quietLead, "q1", "The tokenizer streams its input now.");
  await turn(loudLead, "l1", "The tokenizer streams its input now.");
  assert.ok(hits(await searched(loudLead, "tokenizer streams", (answer) => hits(answer) > 0)) > 0);
  await assert.rejects(
    quietLead.call("seatwork_knowledge", { do: "search", q: "tokenizer streams" }),
    (error: Error) => error.message.includes("the knowledge district is off") && names(error, SETTINGS("quiet")),
  );
  writeFileSync(SETTINGS("quiet"), "{}");
  assert.equal(
    hits(await quietLead.call("seatwork_knowledge", { do: "search", q: "tokenizer streams" })),
    0,
    "given the room's again, it holds nothing of the turn made while it was off",
  );
});

test("a project whose own settings turn decisions on in a room that has them off: its Supervisor is offered them and records one, its new Lead reads it, while HQ and the project beside it stay as the room has them", async () => {
  const decided = own("decided", { decisions: "on" });
  const plain = projectFolder("plain");
  const hq = await seat("hq-on", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-decided", "claude-supervisor", hq.agent.id, "[Supervisor] decided", decided);
  const other = await seat("sup-plain", "claude-supervisor", hq.agent.id, "[Supervisor] plain", plain);
  assert.match(supervisor.prompt, /`decide`/);
  assert.ok((await offered(supervisor)).includes("decide"));
  for (const who of [hq, other]) {
    assert.doesNotMatch(who.prompt, RECORDING, who.agent.id);
    assert.ok(!(await offered(who)).includes("decide"), who.agent.id);
  }
  await call("agent.turn.before", { agent: supervisor.agent, turnId: "r1", turn: turnOf("r1") }, context);
  await supervisor.call("seatwork_knowledge", rule("Every change carries a passing test run before it is merged."));
  await endTurn(supervisor, [{ type: "assistant_message", text: "Recorded." }], "r1");
  const lead = await seat("lead-decided", "claude-lead", supervisor.agent.id, "[Lead] decided", decided);
  assert.match(lead.prompt, /merge-proof: Every change carries a passing test run/);
  const tabs = await Promise.all(
    [decided, plain].map(
      (folder) => call("rpc room.decisions", { folder, earlier: false }, context) as Promise<{ off: boolean }>,
    ),
  );
  assert.deepEqual(
    tabs.map((tab) => tab.off),
    [false, true],
  );
});

test("a project HQ gives back the room's decisions, off: an open Supervisor's old decide is refused in the room's words, and once the room starts again it runs on the prompt a new Supervisor starts on", async () => {
  const folder = own("returned", { decisions: "on" });
  client.projects.list = async () => ({ projects: [{ projectDisplayName: "returned", projectRootPath: folder }] });
  const hq = await seat("hq-back", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-returned", "claude-supervisor", hq.agent.id, "[Supervisor] returned", folder);
  assert.match(supervisor.prompt, /`decide`/);
  assert.doesNotMatch(
    await hq.call("seatwork_register_project", { path: folder, name: "returned", decisions: "room" }),
    /decisions:/,
  );
  await assert.rejects(
    supervisor.call("seatwork_knowledge", rule("Every change gets one review.")),
    /decisions are off in this room/,
  );
  await restart();
  mock.timers.tick(60_000);
  for (let waited = 0; waited < 10; waited += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.doesNotMatch(supervisor.prompt, RECORDING);
  const fresh = await seat("sup-returned-new", "claude-supervisor", hq.agent.id, "[Supervisor] returned", folder);
  assert.equal(supervisor.prompt, fresh.prompt);
});

test("a project HQ turns decisions off for in a room that has them on: an open seat's old tools are refused in the project's words and its next turn is told none stand, HQ's own record of its purpose is refused, and the Decisions tab names its file", async () => {
  editPolicy(decisionsOn);
  await restart();
  const folder = projectFolder("turning");
  client.projects.list = async () => ({ projects: [{ projectDisplayName: "turning", projectRootPath: folder }] });
  const hq = await seat("hq-turn", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-turning", "claude-supervisor", hq.agent.id, "[Supervisor] turning", folder);
  assert.ok((await offered(supervisor)).includes("decide"), "the room's decisions on offer decide");
  await call("agent.turn.before", { agent: supervisor.agent, turnId: "t0", turn: turnOf("t0") }, context);
  await supervisor.call("seatwork_knowledge", rule("Every change carries a passing test run before it is merged."));
  await endTurn(supervisor, [{ type: "assistant_message", text: "Recorded." }], "t0");
  assert.match(
    await hq.call("seatwork_register_project", { path: folder, name: "turning", decisions: "off" }),
    /decisions: off/,
  );
  assert.deepEqual(JSON.parse(readFileSync(SETTINGS("turning"), "utf8")).knowledge, { decisions: "off" });
  const inProject = (error: Error) => error.message.includes("decisions are off") && names(error, SETTINGS("turning"));
  await assert.rejects(supervisor.call("seatwork_knowledge", rule("Every change gets one review.")), inProject);
  await assert.rejects(
    hq.call("seatwork_knowledge", {
      do: "decide",
      kind: bounds.decide.purposeKind,
      project: "turning",
      statement: "A parser that streams.",
    }),
    inProject,
  );
  await call("agent.turn.before", { agent: supervisor.agent, turnId: "t1", turn: turnOf("t1") }, context);
  const told = await supervisor.hook("Bash", { command: "ls" });
  assert.match(told, /No decisions are in force now/);
  const tab = (await call("rpc room.decisions", { folder, earlier: false }, context)) as {
    off: boolean;
    offBy: string | null;
  };
  assert.deepEqual([tab.off, tab.offBy], [true, SETTINGS("turning")]);
  const lead = await seat("lead-turning", "claude-lead", supervisor.agent.id, "[Lead] turning", folder);
  assert.doesNotMatch(lead.prompt, RECORDING);
  assert.doesNotMatch(
    await hq.call("seatwork_register_project", { path: folder, name: "turning", decisions: "room" }),
    /decisions:/,
  );
});
