import { installRoom, PROJECT, registerProject, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import contribute from "../index.server";
import { projectSwitches } from "../server/orchestration/registry";
import bounds from "../shared/knowledge.json";
import settings from "../shared/settings.json";
import { roomSeats, turnOf, type TestSeat } from "./support/seats";
import { fakeServer } from "./support/server";
import { decisionsOn, editPolicy, fetchableRoomPort } from "./support/plugin";

/** Each registered project keeps its files in its home in the room home: its seats read its law and instructions there, and its Supervisor the project's decisions. */

const acme = join(PROJECT, "..", "acme");
const beta = join(PROJECT, "..", "beta");
const home = (name: string) => join(ROOM_HOME, "projects", name);

const paseo = fakeServer();
const { seat, endTurn, context } = roomSeats(paseo);
const output = { log: console.log, error: console.error };
let dispose = async () => {};

/** Writes files under a folder, making the folders they lie in. */
function files(dir: string, texts: Record<string, string>): void {
  for (const [path, text] of Object.entries(texts)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
}

before(() => {
  installRoom(["claude-supervisor", "claude-lead", "claude-peer"]);
  editPolicy(decisionsOn);
  fetchableRoomPort();
  writeFileSync(
    join(ROOM_HOME, "projects.json"),
    JSON.stringify({
      projects: [
        { name: "acme", cwd: acme },
        { name: "beta", cwd: beta },
      ],
    }),
  );
  files(beta, { "src/index.js": "export const beta = 1;\n" });
  files(acme, { "src/parse.js": "export const parse = 1;\n", "docs/rules.md": "ACME-RULE" });
  files(home("acme"), {
    "project.json": JSON.stringify({ instructions: ["docs/rules.md"] }),
    "mission.md": "Parse every duration a person writes.",
    "law.md": "- Commits: one per task",
  });
  console.log = () => {};
  console.error = () => {};
  dispose = contribute(paseo.server);
});

after(async () => {
  await dispose();
  Object.assign(console, output);
});

test("a project's seats read its law and instructions from its home, a mission.md left there reaches none, and nothing is written into its repository", async () => {
  const supervisor = await seat("sup-acme", "claude-supervisor", null, "[Supervisor] acme", acme);
  const lead = await seat("lead-acme", "claude-lead", supervisor.agent.id, "[Lead] acme", acme);
  const peer = await seat("peer-acme", "claude-peer", lead.agent.id, "[Peer] acme", acme);
  assert.match(supervisor.prompt, /## Law \(from .*projects[\\/]acme[\\/]law\.md\)\n- Commits: one per task/);
  assert.match(supervisor.prompt, /ACME-RULE/);
  for (const one of [supervisor, lead, peer]) assert.ok(!one.prompt.includes("Parse every duration"), one.agent.id);
  assert.deepEqual(readdirSync(acme).sort(), ["docs", "src"]);
});

/** A turn in which the person tells `who` a rule of the project, or what `topic` names as a kind, which it records. */
async function ownerDecides(who: TestSeat, topic: string | { kind: string }, statement: string): Promise<void> {
  const named = typeof topic === "string" ? { kind: bounds.decide.ruleKind, topic } : topic;
  const turnId = `${who.agent.id}-${named.kind}-${typeof topic === "string" ? topic : ""}`;
  await paseo.call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
  await who.call("seatwork_decisions", {
    do: "decide",
    whose: bounds.decide.byOwner,
    scope: "project",
    ...named,
    statement,
  });
  await endTurn(
    who,
    [
      { type: "user_message", text: statement },
      { type: "assistant_message", text: "Recorded." },
    ],
    turnId,
  );
}

test("a Supervisor opened in a project with more decisions than its prompt holds starts with the project's purpose and what done looks like, first and whole, then the rest newest first, whole, then by name to the room's bound, then counted; a Peer starts with none", async () => {
  const recorder = await seat("sup-acme-old", "claude-supervisor", null, "[Supervisor] acme", acme);
  const purpose = "Acme parses every duration a person writes into seconds, for the shop's own billing.";
  const done = "Done is every duration form in docs/rules.md parsed, each with a test, on the main branch.";
  await ownerDecides(recorder, { kind: bounds.decide.purposeKind }, purpose);
  await ownerDecides(recorder, { kind: bounds.decide.doneKind }, done);
  const topics = Array.from({ length: 90 }, (_, i) => `rule ${i + 1} of the release list for every shipped build`);
  for (const [i, topic] of topics.entries())
    await ownerDecides(
      recorder,
      topic,
      `Every release keeps rule number ${i + 1} of the owner's list, read aloud at the review, checked by a second seat, written down in the changelog and kept for the next release as it was.`,
    );
  const supervisor = await seat("sup-acme-new", "claude-supervisor", null, "[Supervisor] acme", acme);
  const lines = supervisor.prompt.slice(supervisor.prompt.indexOf("## Decisions in force")).split("\n");
  const whole = lines.filter((line) => line.startsWith("- [project] ")).map((line) => line.split(":")[0].slice(12));
  assert.deepEqual(whole.slice(0, 2), [bounds.decide.purposeKind, bounds.decide.doneKind], "purpose and done lead");
  assert.ok(supervisor.prompt.includes(purpose) && supervisor.prompt.includes(done), "purpose and done are whole");
  const newest = topics.map((topic) => topic.replaceAll(" ", "-")).reverse();
  const byTopic = /Also in force, by topic: (.*)\./.exec(supervisor.prompt)?.[1] ?? "";
  const named = [
    ...whole.slice(2),
    ...byTopic
      .split(", ")
      .filter(Boolean)
      .map((one) => one.split(" ")[0]),
  ];
  assert.deepEqual(named, newest.slice(0, named.length), "newest first");
  assert.ok(named.length > 30, `named ${named.length}: the room's bound is its characters, not a count`);
  const rest = Number(/^(\d+) more: seatwork_decisions do=list/m.exec(supervisor.prompt)?.[1]);
  assert.equal(rest, topics.length - named.length, "the cut is said, and where the rest are read");
  const block = supervisor.prompt.slice(supervisor.prompt.indexOf("## Decisions in force"));
  assert.ok(block.length <= settings.decisionsChars, `${block.length} characters`);
  assert.ok(
    block.length > settings.decisionsChars - 100,
    `${block.length} characters: the block stops short of its bound`,
  );
  const lead = await seat("lead-acme-rules", "claude-lead", supervisor.agent.id, "[Lead] rules", acme);
  assert.ok(lead.prompt.includes(purpose), "a Lead's prompt holds the purpose too");
  const peer = await seat("peer-acme-rules", "claude-peer", lead.agent.id, "[Peer] rules", acme);
  assert.ok(!peer.prompt.includes("rule number"));
});

/** What a seat of the project is shown as in force, one line a decision. */
const inForce = async (who: TestSeat): Promise<string> =>
  (JSON.parse(await who.call("seatwork_decisions", { do: "list" })) as { inForce: string[] }).inForce.join("\n");

test("a Supervisor whose turn a mail opened, with no person's words in it, records a decision and it is in force at once", async () => {
  const supervisor = await seat("sup-beta-m", "claude-supervisor", null, "[Supervisor] beta m", beta);
  const lead = await seat("lead-beta-m", "claude-lead", supervisor.agent.id, "[Lead] beta m", beta);
  await lead.mail({
    to: supervisor.agent.id,
    subject: "deploys",
    body: "Deploys go out on Fridays.",
    needs: "nothing",
  });
  await paseo.call(
    "agent.turn.before",
    { agent: supervisor.agent, turnId: "mail-t1", turn: turnOf("mail-t1") },
    context,
  );
  await supervisor.call("seatwork_decisions", {
    do: "decide",
    whose: bounds.decide.byOwner,
    kind: bounds.decide.ruleKind,
    scope: "project",
    topic: "deploy day",
    statement: "Deploy on Fridays only.",
  });
  assert.match(await inForce(lead), /deploy-day: Deploy on Fridays only\./);
  await endTurn(
    supervisor,
    [
      { type: "user_message", text: supervisor.inbox.at(-1)! },
      { type: "assistant_message", text: "Recorded." },
    ],
    "mail-t1",
  );
  assert.match(await inForce(lead), /deploy-day: Deploy on Fridays only\./, "the turn's end took it back");
});

test("a decision on a topic in force replaces it, and the call's answer carries the statement it replaced", async () => {
  const supervisor = await seat("sup-beta-r", "claude-supervisor", null, "[Supervisor] beta r", beta);
  const decide = (statement: string) =>
    supervisor.call("seatwork_decisions", {
      do: "decide",
      whose: bounds.decide.byOwner,
      kind: "rule",
      scope: "project",
      topic: "branch names",
      statement,
    });
  await decide("Name each branch feat/<task>.");
  const answer = await decide("Name each branch <task>/<what>.");
  assert.ok(answer.includes("Name each branch feat/<task>."), answer);
  const now = await inForce(supervisor);
  assert.match(now, /branch-names: Name each branch <task>\/<what>\./);
  assert.ok(!now.includes("feat/<task>"), now);
});

test("a withdrawal names the topic alone, ends it, and brings back none it had replaced", async () => {
  const supervisor = await seat("sup-beta-w", "claude-supervisor", null, "[Supervisor] beta w", beta);
  const decide = (statement: string) =>
    supervisor.call("seatwork_decisions", {
      do: "decide",
      whose: bounds.decide.byOwner,
      kind: "rule",
      scope: "project",
      topic: "log level",
      statement,
    });
  await decide("Log at info in production.");
  await decide("Log at debug in production.");
  await supervisor.call("seatwork_decisions", { do: "withdraw", kind: "rule", scope: "project", topic: "log level" });
  assert.ok(!(await inForce(supervisor)).includes("log-level"));
  const lead = await seat("lead-beta-w", "claude-lead", supervisor.agent.id, "[Lead] beta w", beta);
  assert.ok(!lead.prompt.includes("Log at"), "a withdrawn topic reached a new seat's prompt");
});

test("a Supervisor, whose role decides for its project alone, records a decision without naming the scope", async () => {
  const supervisor = await seat("sup-beta-s", "claude-supervisor", null, "[Supervisor] beta s", beta);
  await supervisor.call("seatwork_decisions", {
    do: "decide",
    whose: bounds.decide.byOwner,
    kind: "rule",
    topic: "issue labels",
    statement: "Label every issue.",
  });
  assert.match(await inForce(supervisor), /\[project\] issue-labels: Label every issue\./);
});

test("a statement written on several lines, or with runs of spaces, is recorded as one line", async () => {
  const supervisor = await seat("sup-beta-l", "claude-supervisor", null, "[Supervisor] beta l", beta);
  await supervisor.call("seatwork_decisions", {
    do: "decide",
    whose: bounds.decide.byOwner,
    kind: bounds.decide.ruleKind,
    scope: "project",
    topic: "changelog",
    statement: "Every release\n  adds a changelog entry,\r\n\tnewest   first.",
  });
  assert.match(await inForce(supervisor), /changelog: Every release adds a changelog entry, newest first\. \(/);
});

test("a project's purpose is recorded by its kind, with no topic: a second replaces the one in force, and it leads a new seat's decisions", async () => {
  const supervisor = await seat("sup-beta-p", "claude-supervisor", null, "[Supervisor] beta p", beta);
  const purpose = (statement: string) =>
    supervisor.call("seatwork_decisions", {
      do: "decide",
      whose: bounds.decide.byOwner,
      kind: bounds.decide.purposeKind,
      statement,
    });
  await ownerDecides(supervisor, "commit style", "Write each commit message in the imperative.");
  await purpose("Beta counts the words of every page a person uploads.");
  const answer = await purpose("Beta counts the words and the sentences of every page a person uploads.");
  assert.ok(answer.includes("Beta counts the words of every page"), answer);
  const lead = await seat("lead-beta-p", "claude-lead", supervisor.agent.id, "[Lead] beta p", beta);
  const lines = lead.prompt
    .slice(lead.prompt.indexOf("## Decisions in force"))
    .split("\n")
    .filter((line) => line.startsWith("- ["));
  assert.match(lines[0], /purpose: Beta counts the words and the sentences of every page/);
  assert.ok(!lead.prompt.includes("Beta counts the words of every page"), "the replaced purpose stayed");
});

test("a decision given with no kind is refused, and the refusal names each kind", async () => {
  const supervisor = await seat("sup-beta-k", "claude-supervisor", null, "[Supervisor] beta k", beta);
  const kinds = [bounds.decide.purposeKind, bounds.decide.doneKind, bounds.decide.ruleKind];
  await assert.rejects(
    supervisor.call("seatwork_decisions", {
      do: "decide",
      whose: bounds.decide.byOwner,
      topic: "output format",
      statement: "Every result prints with one decimal.",
    }),
    (error: Error) => kinds.every((kind) => error.message.includes(kind)),
  );
  assert.ok(!(await inForce(supervisor)).includes("output-format"));
});

test("a compaction is followed by no retelling of the decisions: the seat's prompt still holds them", async () => {
  const supervisor = await seat("sup-beta-c", "claude-supervisor", null, "[Supervisor] beta c", beta);
  await ownerDecides(supervisor, "review size", "Review at most 300 changed lines in one sitting.");
  const lead = await seat("lead-beta-c", "claude-lead", supervisor.agent.id, "[Lead] beta c", beta);
  assert.match(lead.prompt, /review-size: Review at most 300 changed lines/);
  await endTurn(lead, [
    { type: "compaction", status: "completed" },
    { type: "assistant_message", text: "still working" },
  ]);
  const told = JSON.parse(await lead.call("seatwork_decisions", { do: "list" })) as { notices?: string[] };
  assert.doesNotMatch((told.notices ?? []).join("\n"), /decision|review-size|300 changed lines/i);
  assert.equal(await lead.hook("Bash", { command: "ls" }, beta), "");
});

test("a reviewing seat of a project is told the folder of its project's home its long report goes in", async () => {
  const lead = await seat("lead-reviews", "claude-lead", null, "[Lead] reviews", acme);
  const reviewer = await seat("peer-reviews", "claude-peer", lead.agent.id, "[Peer:review] abc123", acme, "review");
  assert.ok(reviewer.prompt.includes(`\`${join(home("acme"), "reviews")}\``), reviewer.prompt);
});

test("a project's own switches written again within the clock's step, at the same size and time, are read as last written", () => {
  const folder = join(PROJECT, "..", "stamped");
  registerProject(folder, "stamped", { "project.json": JSON.stringify({ acceptance: { mode: "off" } }) });
  const file = join(home("stamped"), "project.json");
  const at = new Date();
  utimesSync(file, at, at);
  assert.equal(projectSwitches(folder).acceptance?.mode, "off");
  writeFileSync(file, `${JSON.stringify({ acceptance: { mode: "on" } })} `);
  utimesSync(file, at, at);
  assert.equal(projectSwitches(folder).acceptance?.mode, "on");
});
