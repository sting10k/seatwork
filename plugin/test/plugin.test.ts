import { delivered } from "./support/mail";
import { deferred, MAIL_CHARS, PROJECT, registerProject, ROOM_HOME, secondFamily, USER_HOME } from "./support/room";
import { turnOf } from "./support/seats";
import { until } from "./support/until";
import { BRIEF, prompt } from "./support/timeline";
import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { incidentOf } from "../server/operations/lines";
import { decisionsOn, loadPolicy } from "../server/policy";
import { HARNESSES, rolePrompt } from "../server/orchestration/seats";
import { acpAgent, capabilitiesOf } from "../shared/harness";
import { addSkill, removeSkill } from "../server/orchestration/local-skills";
import { test, type TestContext } from "node:test";
import { git, repoWith, writeFiles } from "./support/git";
import { agentMessage } from "./support/history";
import { editPolicy, pluginRoom, withPlugin } from "./support/plugin";
import { agentCreate } from "./support/server";
import { PASEO_HOME } from "../server/paths";
import type { TestSeat } from "./support/seats";
import { startsNoted } from "./support/start";
import { tempEnv } from "../server/room/room";
import { toolsOf } from "../server/room/tool-table";

const runtimes = join(ROOM_HOME, "runtimes");

/** Registers a project for one test: the room is in open mode again once the test ends. Its home. */
function registeredFor(t: TestContext, root: string, name: string, files: Record<string, string> = {}): string {
  t.after(() => rmSync(join(ROOM_HOME, "projects.json"), { force: true }));
  return registerProject(root, name, files);
}

/** Deletes, once the test ends, the handoffs it left in the room's folder, where a later test counts the handoff its own rotation wrote. */
function dropsRoomHandoffs(t: TestContext): void {
  const handoffs = join(ROOM_HOME, "handoffs");
  const kept = new Set(existsSync(handoffs) ? readdirSync(handoffs) : []);
  t.after(() => {
    for (const name of existsSync(handoffs) ? readdirSync(handoffs) : [])
      if (!kept.has(name)) rmSync(join(handoffs, name));
  });
}

const {
  call,
  agents,
  context,
  history,
  seat,
  endTurn,
  cutTurn,
  interrupted,
  startsSeats,
  rotatable,
  inBackground,
  stops,
  restart,
} = pluginRoom(
  [
    "claude-hq",
    "claude-supervisor",
    "claude-lead",
    "claude-peer",
    "pi-peer",
    "codex-peer",
    "opencode-peer",
    "codex-scribe",
  ],
  {
    before: () => {
      chmodSync(ROOM_HOME, 0o755); // as a room home made under the usual umask
      // this room's owner gave the Peer a second family on Codex, and one more model on Pi and OpenCode
      secondFamily();
      const table = join(ROOM_HOME, "room", "models.json");
      const models = JSON.parse(readFileSync(table, "utf8"));
      models.peer.tiers.long = {
        providers: ["pi-peer/m-one", "opencode-peer/m-one"],
        thinking: "default",
        use: "the long jobs",
        never: "—",
      };
      writeFileSync(table, JSON.stringify(models));
      mkdirSync(runtimes);
      writeFileSync(join(runtimes, "pi"), ""); // no Pi runtime can be built while this file is in the way
    },
  },
);

function createRequest(provider: string) {
  return agentCreate({ provider, cwd: PROJECT, title: "[Peer] task" });
}

test(
  "the plugin makes the room home private to its owner",
  { skip: process.platform === "win32" && "Windows keeps no mode bits" },
  () => {
    assert.equal(statSync(ROOM_HOME).mode & 0o077, 0);
  },
);

/** `text` as a regular expression matches it, a Windows path's backslashes and all. */
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The env Paseo launches a session with after the room's hook: on a reopening Paseo itself hands in none. */
async function opened(
  provider: string,
  reason: string,
  env: Record<string, string> = {},
): Promise<Record<string, string>> {
  const request = {
    agentId: `opened-${provider}`,
    workspaceId: null,
    provider,
    cwd: PROJECT,
    reason,
    purpose: "interactive",
    env,
  };
  return ((await call("agent.open.before", { request })) as { env: Record<string, string> }).env;
}

test("a seat whose runtime cannot be built is refused, and created on its own home once it can", async () => {
  await assert.rejects(
    async () => call("agent.create.before", createRequest("pi-peer")),
    /pi-peer refused: its runtime could not be built/,
  );
  await assert.rejects(async () => opened("pi-peer", "resume"), "a seat without its home was reopened, on the user's");

  rmSync(join(runtimes, "pi"));
  const created = (await call("agent.create.before", createRequest("pi-peer"))) as { env: Record<string, string> };
  const env = await opened("pi-peer", "create", created.env);
  assert.equal(env.PI_CODING_AGENT_DIR, join(runtimes, "pi", "peer"));
  assert.ok(existsSync(join(env.PI_CODING_AGENT_DIR, "settings.json")));
});

test("a Claude seat is created with the policy's launch flags, its project's settings sources among them, and its role's skills and the room's hook as plugins, beside what its creator asked for", async () => {
  const asked = { extraArgs: { debug: null }, additionalDirectories: ["/elsewhere"] };
  const request = agentCreate({ provider: "claude-peer", cwd: PROJECT, title: "[Peer] task", providerOptions: asked });
  const created = (await call("agent.create.before", request)) as { config: { providerOptions: typeof asked } };

  const plugins = join(ROOM_HOME, "role-skills", "claude", "peer");
  assert.deepEqual(created.config.providerOptions.extraArgs, {
    debug: null,
    "setting-sources": "project,local",
    "strict-mcp-config": null,
    tools: "Bash,Edit,Glob,Grep,Monitor,Read,Skill,Write,WebFetch,WebSearch",
    "system-prompt-snapshot": "off",
    "plugin-dir": plugins,
  });
  assert.deepEqual(created.config.providerOptions.additionalDirectories, ["/elsewhere"]);
  // Claude Code loads each plugin in the folder: the room's, with the role's skills, and the one with the room's hook
  const manifest = (name: string) =>
    JSON.parse(readFileSync(join(plugins, name, ".claude-plugin", "plugin.json"), "utf8"));
  assert.equal(manifest("room").name, "room");
  assert.ok(existsSync(join(plugins, "room", "skills", "test-audit", "SKILL.md")));
  assert.equal(manifest("room-guard").name, "room-guard");
  assert.ok(JSON.parse(readFileSync(join(plugins, "room-guard", "hooks", "hooks.json"), "utf8")).hooks.PreToolUse);
});

test("every seat starts in its harness's mode from the room's table, whatever mode its creator asked for; an agent of the owner's own starts in the mode its creator picked", async () => {
  const modeOf = async (provider: string, modeId?: string) =>
    (
      (await call(
        "agent.create.before",
        agentCreate({ provider, cwd: PROJECT, title: "[Peer] task", ...(modeId ? { modeId } : {}) }),
      )) as { config: { modeId?: string } } | undefined
    )?.config.modeId;
  assert.deepEqual(
    [
      await modeOf("claude-peer", "default"),
      await modeOf("codex-peer"),
      await modeOf("opencode-peer", "plan"),
      await modeOf("claude", "plan"),
      await modeOf("codex", "auto-review"),
      await modeOf("opencode"),
    ],
    ["bypassPermissions", "full-access", "build", "plan", "auto-review", undefined],
  );
  assert.equal(await modeOf("pi"), undefined, "a harness with no modes is given none");
  assert.equal(
    await modeOf("copilot", "agent"),
    "agent",
    "a provider of no harness the room knows keeps the mode asked",
  );
});

test("an OpenCode seat is created with the policy's permissions and its role's skills only, over what its creator asked for", async () => {
  const request = agentCreate({
    provider: "opencode-peer",
    model: "m-one",
    cwd: PROJECT,
    title: "[Peer] task",
    providerOptions: { permission: { webfetch: "allow", task: "allow" } },
  });
  const created = (await call("agent.create.before", request)) as {
    config: { providerOptions: { permission: Record<string, unknown> } };
  };
  const { permission } = created.config.providerOptions;
  assert.equal(permission.webfetch, "allow");
  assert.equal(permission.task, "deny", "the room's denial holds over the creator's");
  assert.equal(permission.question, "deny");
  assert.deepEqual(permission.skill, { "*": "deny", "blast-radius": "allow", "test-audit": "allow" });
});

test("a new seat is held to the model table in force, whatever its creator's prompt still says", async () => {
  const create = async (provider: string, model: string | undefined, cwd = PROJECT, labels = {}) =>
    (
      (await call(
        "agent.create.before",
        agentCreate({ provider, cwd, title: "[Lead] work", model, thinkingOptionId: "low" }, null, undefined, labels),
      )) as { config: { model?: string; thinkingOptionId?: string } }
    ).config;
  const onto = async (provider: string, model: string | undefined, cwd?: string) =>
    (({ model: m, thinkingOptionId: t }) => [m, t])(await create(provider, model, cwd));

  assert.deepEqual(await onto("claude-lead", "claude-haiku-5-5"), ["claude-opus-5-5", "high"]);
  assert.deepEqual(await onto("claude-lead", "claude-opus-5-5"), ["claude-opus-5-5", "low"]);
  for (const provider of ["claude-supervisor", "claude-lead"]) {
    assert.deepEqual(await onto(provider, "claude-fable-5-1"), ["claude-fable-5-1", "low"], provider);
    assert.deepEqual(await onto(provider, "claude-sonnet-5-5"), ["claude-opus-5-5", "high"], provider);
  }
  assert.deepEqual(await onto("claude-peer", "claude-sonnet-5-5"), ["claude-sonnet-5-5", "low"]);
  await assert.rejects(
    create("claude-peer", "claude-opus-4-8"),
    /claude-peer\/claude-opus-4-8 refused: the room's table lists for peer only claude-peer\/claude-haiku-5-5, /,
  );

  const shop = join(PROJECT, "..", "shop");
  registerProject(shop, "shop", {
    "project.json": JSON.stringify({
      models: {
        seats: { lead: { provider: "claude-lead/claude-sonnet-5-5", thinking: "medium" } },
        peer: { tiers: { standard: null } },
      },
    }),
  });
  try {
    assert.deepEqual(await onto("claude-lead", "claude-opus-5-5", shop), ["claude-sonnet-5-5", "medium"]);
    await assert.rejects(
      create("claude-peer", "claude-sonnet-5-5", shop),
      /project shop lists for peer only .*projects[\\/]shop[\\/]project\.json/,
    );
  } finally {
    rmSync(join(ROOM_HOME, "projects.json"));
  }
  assert.deepEqual(await onto("claude-lead", "claude-opus-5-5"), ["claude-opus-5-5", "low"]);
});

const CLAUDE_SWITCHES = {
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_ORG_MEMORY: "1",
  CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: "0",
  CLAUDE_CODE_DISABLE_AGENT_VIEW: "1",
  CLAUDE_CODE_DISABLE_WORKFLOWS: "1",
  CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  CLAUDE_CODE_AUTO_COMPACT_WINDOW: "375000",
};

test("a seat's session opens with the seat's own environment every time, not only when the seat is created", async () => {
  const tmp = (provider: string) => tempEnv(join(ROOM_HOME, "tmp", `opened-${provider}`.slice(0, 8)));
  const hook = (provider: string) => ({ SEATWORK_GATE_SEAT: `opened-${provider}` });
  const withoutUrl = (env: Record<string, string>) => {
    assert.match(env.SEATWORK_GATE_URL, /^http:\/\/127\.0\.0\.1:\d+\/gate\/[\w-]+$/);
    const { SEATWORK_GATE_URL: _url, ...rest } = env;
    return rest;
  };
  for (const reason of ["resume", "refresh", "import"]) {
    assert.deepEqual(
      withoutUrl(await opened("pi-peer", reason)),
      { PI_CODING_AGENT_DIR: join(runtimes, "pi", "peer"), ...tmp("pi-peer"), ...hook("pi-peer") },
      reason,
    );
    assert.deepEqual(
      withoutUrl(await opened("claude-peer", reason)),
      {
        ...CLAUDE_SWITCHES,
        ...tmp("claude-peer"),
        ...hook("claude-peer"),
        ROOM_SKILLS_LIST: join(ROOM_HOME, "role-skills", "claude", "peer", "room", "skills.txt"),
      },
      reason,
    );
  }
  assert.ok(existsSync(tmp("claude-peer").TMPDIR));
  assert.deepEqual(await opened("claude", "resume", { MINE: "1" }), { MINE: "1" });
});

const deleted = { refresh: async () => null, current: () => null };
const archived = { refresh: async () => {}, current: () => ({ status: "idle", archivedAt: "2026-10-01T00:00:00Z" }) };
const silent = { refresh: () => Promise.reject(new Error("connection lost")), current: () => null };

const completed = { kind: "completed" };

/** A turn that starts. */
const startTurn = (who: { agent: object }, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

function turnEnds(who: TestSeat, finalMessage: string, outcome: object = completed) {
  return endTurn(who, finalMessage ? [{ type: "assistant_message", text: finalMessage }] : [], null, outcome);
}

/** A git repository beside the project with `files` committed: where a seat starts. */
const gitRepo = (name: string, files: Record<string, string>): string => repoWith(join(PROJECT, "..", name), files);

let changes = 0;
/** A Peer's turn that ends with `message`; with `dir`, its work there changed and committed first: what a Peer hands in. */
async function handsIn(who: TestSeat, message: string, dir?: string) {
  if (!dir) return turnEnds(who, message);
  const file = join(dir, `work-${(changes += 1)}.js`);
  writeFileSync(file, `export const change = ${changes};\n`);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", message);
  await endTurn(who, [
    {
      type: "tool_call",
      callId: `edit-${changes}`,
      name: "Edit",
      status: "completed",
      error: null,
      detail: { type: "edit", filePath: file },
    },
    { type: "assistant_message", text: message },
  ]);
}

const mailId = (envelope: string) => /<mail id="(\d+)"/.exec(envelope)![1];

let reports = 0;
/** A turn of a seat that mails its Owner `signal` with `text` and ends with the same words. */
async function reportsUp(who: TestSeat, signal: string, text: string) {
  await startTurn(who, `report-${(reports += 1)}`);
  await who.mail({ to: "owner", signal, body: text });
  return turnEnds(who, text);
}

/** A Supervisor, a Lead that has written its plan and set a wake to look again, and a Peer under the Lead. */
async function working(name: string) {
  const supervisor = await seat(`supervisor-${name}`, "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat(`lead-${name}`, "claude-lead", supervisor.agent.id, "[Lead] stream");
  const peer = await seat(`peer-${name}`, "claude-peer", lead.agent.id, "[Peer] lens");
  await startTurn(lead, `plan-${name}`);
  await lead.mail({ action: "wake", in_minutes: 60, note: "look at the lens" });
  await turnEnds(lead, "the plan is written and one Peer runs");
  return { supervisor, lead, peer };
}

/** The Peer replies, and the Lead's turn its reply starts ends with `text`. */
async function leadAnswers(peer: TestSeat, lead: TestSeat, text: string) {
  await turnEnds(peer, "a lens reported");
  await turnEnds(lead, text);
}
/** How many mails one prompt brought. */
const mails = (prompt: string | undefined) => prompt?.match(/^<mail /gm)?.length ?? 0;

test("a seat's own DONE mail reaches its Owner once, and only when the seat's turn has ended", async () => {
  const supervisor = await seat("supervisor-report", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-report", "claude-lead", supervisor.agent.id, "[Lead] stream");

  await lead.mail({
    to: "owner",
    signal: "DONE",
    subject: "hours at abc123",
    body: "DONE\nAccepted.",
    needs: "nothing",
  });
  assert.deepEqual(supervisor.inbox, [], "the Supervisor was started while the Lead was still in its turn");

  await turnEnds(lead, "DONE\nAccepted.\nRECAP: integrated abc123 → done");
  assert.equal(supervisor.inbox.length, 1);
  assert.match(supervisor.inbox[0], /subject="DONE: hours at abc123/);
  assert.equal(mails(supervisor.inbox[0]), 1, "the Supervisor got the same report twice");
});

test("a Lead's DONE that asks nothing still starts its Supervisor's turn and leaves it owing nothing (win216 F4)", async () => {
  const supervisor = await seat("supervisor-owes", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-owes", "claude-lead", supervisor.agent.id, "[Lead] stream");

  await lead.mail({ to: "owner", signal: "DONE", subject: "hours at abc123", body: "Accepted on abc123." });
  await turnEnds(lead, "Accepted on abc123.");
  assert.equal(supervisor.inbox.length, 1, "the DONE did not start the Supervisor's turn");
  assert.match(supervisor.inbox[0], /<mail [^>]*subject="DONE: hours at abc123"[^>]*needs="nothing"/);
  const owed = await supervisor.call("seatwork_inbox", { view: "owed" });
  assert.doesNotMatch(owed, /you owe/, "the Supervisor was told it owes the Lead an answer");
});

test("a report a seat mailed itself still reaches its Owner when the turn is cut short", async () => {
  const supervisor = await seat("supervisor-cut", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-cut", "claude-lead", supervisor.agent.id, "[Lead] stream");

  await lead.mail({ to: "owner", signal: "DONE", subject: "hours unit", body: "DONE\nsha abc123", needs: "reply" });
  await turnEnds(lead, "", { kind: "canceled", reason: "archived" });

  assert.equal(supervisor.inbox.length, 1);
  assert.match(supervisor.inbox[0], /subject="DONE: hours unit/);
});

test("a seat that mailed its signal to its Owner is not reported a second time when its turn ends", async () => {
  const supervisor = await seat("supervisor-once", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-once", "claude-lead", supervisor.agent.id, "[Lead] stream");

  await lead.mail({
    to: "owner",
    signal: "DECISION_NEEDED",
    subject: "which unit",
    body: "seconds or minutes?",
  });
  assert.equal(supervisor.inbox.length, 1, "a question asked mid-work goes out at once");

  const said: string[] = [];
  const quiet = console.log;
  console.log = (line: unknown) => void said.push(String(line).replace(/^seatwork: /, ""));
  try {
    await turnEnds(lead, "seconds or minutes?\nRECAP: asked the Owner → waiting");
  } finally {
    console.log = quiet;
  }
  assert.equal(supervisor.inbox.length, 1);
  assert.deepEqual(
    said.filter((line) => incidentOf(line) !== null),
    [],
    "what the room logs of it is no trouble",
  );
});

test("a Lead's change of course reaches its Supervisor at once, asking nothing, and its turn's end sends no second report", async () => {
  const supervisor = await seat("supervisor-course", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-course", "claude-lead", supervisor.agent.id, "[Lead] stream");
  await lead.mail({ action: "wake", in_minutes: 60, note: "look at the store again" });

  await lead.mail({
    to: "owner",
    signal: "COURSE_CHANGED",
    subject: "one log, not a file per record",
    body: "A file per record made the sweep slow; one log keeps it flat.",
  });
  assert.equal(supervisor.inbox.length, 1, "the word goes out at once");
  assert.match(supervisor.inbox[0], /subject="COURSE_CHANGED: one log[^"]*" needs="nothing"/);

  await turnEnds(lead, "switched the store to one log");
  assert.equal(supervisor.inbox.length, 1);
});

test("what the room kept for a turn does not outlive the runtime that closed in it", async () => {
  const supervisor = await seat("supervisor-closed", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-closed", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const asker = await seat("supervisor-closed-a", "claude-supervisor", null, "[Supervisor] project");
  const asking = await seat("lead-closed-a", "claude-lead", asker.agent.id, "[Lead] stream");
  const closes = (who: TestSeat) => cutTurn(who, "agent_closed");

  await startTurn(asking, "ask-1");
  await asking.mail({
    to: "owner",
    signal: "DECISION_NEEDED",
    subject: "which unit",
    body: "seconds or minutes?",
  });
  await closes(asking);
  await turnEnds(asking, "and which rounding?\nRECAP: asked the Owner → waiting");
  assert.equal(asker.inbox.length, 2, "a question from the reopened Lead was taken for the one it had mailed before");

  await reportsUp(lead, "DONE", "outcome accepted on the integrated state");
  await supervisor.mail({
    to: lead.agent.id,
    signal: "NOTED",
    subject: "closed at abc123",
    body: "Nothing is needed back.",
    needs: "nothing",
    priority: "fyi",
  });
  await startTurn(lead, "accepted-1");
  await closes(lead);
  await reportsUp(lead, "DONE", "the Owner asked for the sha: abc123");
  assert.equal(supervisor.inbox.length, 2, "a DONE in a turn no mail started was held back as an echo");
});

/** Puts these entries in place of the history the daemon holds for this seat. */
function hasTimeline(who: TestSeat, entries: { item: unknown; timestamp?: string; turnId?: string }[]) {
  history(who.agent.id).reset(entries);
}

test("a DONE after an Owner's mail that asked for work starts the Owner's turn", async () => {
  const supervisor = await seat("supervisor-asked", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-asked", "claude-lead", supervisor.agent.id, "[Lead] stream");
  await reportsUp(lead, "DONE", "outcome accepted on the integrated state");
  assert.equal(supervisor.inbox.length, 1);

  await supervisor.mail({
    to: lead.agent.id,
    subject: "delete the four temp branches",
    body: "Owner: delete the four temp branches.",
    needs: "nothing",
  });
  assert.equal(lead.inbox.length, 1);
  await reportsUp(lead, "DONE", "four temp branches deleted");
  assert.equal(supervisor.inbox.length, 2, "the DONE that answered the Owner's ask started no turn");
});

test("a Claude Peer whose turn ends with work running in the background wakes its Lead once, after the turn that work wakes, with the words of every turn since its last reply", async () => {
  const lead = await seat("lead-background", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-background", "claude-peer", lead.agent.id, "[Peer] bench");
  inBackground(peer);
  await turnEnds(peer, "Started the bench in the background; I will read it when it ends.");
  await turnEnds(peer, "Bench report: old mean 928.91 ms, new 466.66 ms, 20 runs each, interleaved.");
  assert.deepEqual(lead.inbox, [], "the Lead was woken while the Peer's run still ran");
  inBackground(peer, false);
  await turnEnds(peer, "That notification is only the idle placeholder ending; the report above stands.");
  assert.equal(lead.inbox.length, 1);
  assert.match(
    lead.inbox[0],
    /subject="reply: peer[^"]*"[^>]*>\nStarted the bench[^]*\n\nBench report: old mean 928\.91 ms[^]*\n\nThat notification is only the idle placeholder/,
  );
});

test("a person's Stop of a Peer held by its background work sends nothing up for the turns it stopped, once, and the Peer's next turn reports on its own", async () => {
  const lead = await seat("lead-background-stop", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-background-stop", "claude-peer", lead.agent.id, "[Peer] build");
  inBackground(peer);
  await turnEnds(peer, "Watching the build.");
  await stops(peer);
  assert.deepEqual(lead.inbox, [], "a stopped seat's turns went up as a report");
  inBackground(peer, false);
  await turnEnds(peer, "The build finished green.");
  assert.equal(lead.inbox.length, 1);
  assert.match(lead.inbox[0], /subject="reply: peer[^"]*"[^>]*>\nThe build finished green\./);
  assert.doesNotMatch(lead.inbox[0], /Watching the build/);
});

test("a Peer's turn answers the ask from its Lead that started it, in that ask's thread: the Lead waits for nothing more", async () => {
  const lead = await seat("lead-asks", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-asks", "codex-peer", lead.agent.id, "[Peer] task");

  const asked = JSON.parse(
    await lead.mail({
      to: peer.agent.id,
      subject: "merge main into the branch, then hand in the merge commit",
      body: "Merge main, keep both sides, and hand in the merge commit.",
      needs: "reply",
    }),
  ) as { sent: number; thread: string };
  assert.match(await lead.call("seatwork_inbox", { view: "owed" }), new RegExp(`^you wait for: #${asked.sent} `));
  await turnEnds(peer, "Merged main at def456; both sides are kept and the tests pass.");
  assert.match(lead.inbox.at(-1)!, new RegExp(`subject="reply: peer[^"]*"[^>]*thread="${asked.thread}"`));
  assert.match(await lead.call("seatwork_inbox", { view: "owed" }), /^you owe: #\d+ [^\n]*reply: peer[^\n]*$/);
});

test("a reviewer's REVIEW starts its Lead's turn and owes it no answer: the Lead acts on it or notes why not", async () => {
  // livewin216 F3: every Peer report was owed, so the Lead mailed a Peer that had nothing to do
  const lead = await seat("lead-review-owes", "claude-lead", null, "[Lead] stream");
  const reviewer = await seat(
    "peer-review-owes",
    "claude-peer",
    lead.agent.id,
    "[Peer:review] abc1",
    PROJECT,
    "review",
  );
  await turnEnds(reviewer, "Two findings: the parser drops a sign.");
  assert.equal(lead.inbox.length, 1);
  assert.match(lead.inbox[0], /subject="REVIEW from peer [^"]*" needs="nothing"/);
  assert.equal(await lead.call("seatwork_inbox", { view: "owed" }), "nothing is owed");
  assert.doesNotMatch(await lead.held(), /you owe/);
});

test("a Peer's hand-in stays owed until the Lead's ACCEPT or REJECT, with reply_to or without, and the owed line says what answers it", async () => {
  // livewin216 F3: the owed line asked for "an answer", and the Lead sent a hand-in waiting on review a plain mail
  const repo = gitRepo("handin-owed-repo", { "src/store.js": "export const store = 1;\n" });
  const lead = await seat("lead-handin-owed", "claude-lead", null, "[Lead] stream", repo);
  const peer = await seat("peer-handin-owed", "claude-peer", lead.agent.id, "[Peer] store", repo);
  await startsNoted(peer.agent.id);
  const owed = () => lead.call("seatwork_inbox", { view: "owed" });

  await handsIn(peer, "abc1: the store holds.", repo);
  const first = mailId(lead.inbox.at(-1)!);
  assert.match(await lead.held(), new RegExp(`you owe an answer: #${first} [^\\n]*hand-in[^\\n]*ACCEPT or REJECT`));
  await lead.mail({ to: peer.agent.id, signal: "ACCEPT", subject: "abc1", body: "Holds." });
  assert.equal(await owed(), "nothing is owed", "an ACCEPT without reply_to left the hand-in owed");

  await lead.mail({ to: peer.agent.id, subject: "next: the labels", body: "Add the labels." });
  await handsIn(peer, "abc2: labels in.", repo);
  const second = mailId(lead.inbox.at(-1)!);
  assert.match(await owed(), new RegExp(`^you owe: #${second} `));
  await lead.mail({ reply_to: second, signal: "REJECT", subject: "abc2: one repair", body: "Repair the label order." });
  assert.equal(await owed(), "nothing is owed");

  await handsIn(peer, "abc3: repaired.", repo);
  const third = mailId(lead.inbox.at(-1)!);
  await lead.mail({ reply_to: third, signal: "ACCEPT", subject: "abc3", body: "Holds." });
  assert.equal(await owed(), "nothing is owed");
});

/** The ids of the asks a seat owes, as its owed view lists them. */
const owedIds = async (who: TestSeat) =>
  [...(await who.call("seatwork_inbox", { view: "owed" })).matchAll(/^you owe: #(\d+) /gm)].map((match) => match[1]);

test("a verdict without reply_to answers the Peer's hand-in whether its question came before or after it, and no other Peer's asks", async () => {
  // reaudit-l: every Peer turn is a REPLY, so a verdict settled the newest ask, a question asked after the hand-in
  const repo = gitRepo("verdict-order-repo", { "src/store.js": "export const store = 1;\n" });
  const lead = await seat("lead-verdict-order", "claude-lead", null, "[Lead] stream", repo);
  const first = await seat("peer-verdict-first", "claude-peer", lead.agent.id, "[Peer] store", repo);
  const second = await seat("peer-verdict-second", "claude-peer", lead.agent.id, "[Peer] labels", repo);
  await startsNoted(first.agent.id);
  await startsNoted(second.agent.id);
  await turnEnds(first, "Should the store keep nulls?");
  const firstQuestion = mailId(lead.inbox.at(-1)!);
  // a person's word starts each Peer again before the Lead answers
  await handsIn(first, "abc1: the store holds.", repo);
  await handsIn(second, "abc2: labels in.", repo);
  const secondHandIn = mailId(lead.inbox.at(-1)!);
  await turnEnds(second, "Should the labels be sorted?");
  const secondQuestion = mailId(lead.inbox.at(-1)!);

  await lead.mail({ to: first.agent.id, signal: "ACCEPT", subject: "abc1", body: "Holds." });
  assert.deepEqual(await owedIds(lead), [firstQuestion, secondHandIn, secondQuestion]);
  await lead.mail({ to: second.agent.id, signal: "ACCEPT", subject: "abc2", body: "Holds." });
  assert.deepEqual(
    await owedIds(lead),
    [firstQuestion, secondQuestion],
    "the hand-in stayed owed, its question was settled",
  );
});

test("one verdict answers every hand-in of the Peer before it, by reply_to to any of them or none, and a repair handed in after a REJECT is owed until its own verdict", async () => {
  // reaudit-l: two hand-ins before a verdict left one owed for good
  const repo = gitRepo("verdict-two-repo", { "src/store.js": "export const store = 1;\n" });
  const lead = await seat("lead-verdict-two", "claude-lead", null, "[Lead] stream", repo);
  const peer = await seat("peer-verdict-two", "claude-peer", lead.agent.id, "[Peer] store", repo);
  await startsNoted(peer.agent.id);
  await handsIn(peer, "abc1: the store holds.", repo);
  const one = mailId(lead.inbox.at(-1)!);
  await handsIn(peer, "abc2: and its labels.", repo);
  await lead.mail({
    reply_to: Number(one),
    signal: "REJECT",
    subject: "abc2: one repair",
    body: "Repair the label order.",
  });
  assert.deepEqual(await owedIds(lead), [], "a REJECT naming the first hand-in left the second owed");

  await handsIn(peer, "abc3: repaired.", repo);
  const repair = mailId(lead.inbox.at(-1)!);
  assert.deepEqual(await owedIds(lead), [repair]);
  await handsIn(peer, "abc4: and the docs.", repo);
  await lead.mail({ to: peer.agent.id, signal: "ACCEPT", subject: "abc4", body: "Holds." });
  assert.deepEqual(await owedIds(lead), [], "an ACCEPT without reply_to left a hand-in owed");
});

test("a verdict whose reply_to names the Peer's question or PERMISSION answers the hand-in it judges too, the question by its words, never the PERMISSION", async () => {
  const repo = gitRepo("verdict-reply-repo", { "src/store.js": "export const store = 1;\n" });
  const lead = await seat("lead-verdict-reply", "claude-lead", null, "[Lead] stream", repo);
  const asker = await seat("peer-verdict-asker", "claude-peer", lead.agent.id, "[Peer] store", repo);
  const waiter = await seat("peer-verdict-waiter", "claude-peer", lead.agent.id, "[Peer] labels", repo);
  await startsNoted(asker.agent.id);
  await startsNoted(waiter.agent.id);
  await handsIn(asker, "abc1: the store holds.", repo);
  await turnEnds(asker, "Should the store keep nulls?");
  const question = mailId(lead.inbox.at(-1)!);
  await lead.mail({ reply_to: Number(question), signal: "ACCEPT", subject: "abc1", body: "Holds; keep no nulls." });
  assert.deepEqual(await owedIds(lead), [], "the hand-in the ACCEPT judged stayed owed");

  await handsIn(waiter, "abc2: labels in.", repo);
  await call("agent.permission.before", { agent: waiter.agent, request: { tool: "Bash" } }, context);
  const permission = mailId(lead.inbox.at(-1)!);
  await lead.mail({ reply_to: Number(permission), signal: "REJECT", subject: "abc2: one repair", body: "Sort them." });
  assert.deepEqual(await owedIds(lead), [permission]);
  await lead.mail({ to: waiter.agent.id, signal: "ACCEPT", subject: "abc2", body: "Holds." });
  assert.deepEqual(await owedIds(lead), [permission], "a verdict answered a PERMISSION");
});

test("a mail the Lead sends while it checks a hand-in leaves the hand-in owed until its verdict", async () => {
  // livewin216 F3: the owed line says a hand-in is answered by a verdict, not a mail while the Lead checks, yet a mail cleared it
  const repo = gitRepo("verdict-check-repo", { "src/store.js": "export const store = 1;\n" });
  const lead = await seat("lead-verdict-check", "claude-lead", null, "[Lead] stream", repo);
  const peer = await seat("peer-verdict-check", "claude-peer", lead.agent.id, "[Peer] store", repo);
  await startsNoted(peer.agent.id);
  await handsIn(peer, "abc1: the store holds.", repo);
  const handIn = mailId(lead.inbox.at(-1)!);
  await lead.mail({ reply_to: Number(handIn), subject: "which test?", body: "Which test holds the nulls?" });
  assert.deepEqual(await owedIds(lead), [handIn], "a mail with reply_to answered the hand-in");
  await turnEnds(peer, "test/store.test.js holds them.");
  await lead.mail({ to: peer.agent.id, subject: "and the labels?", body: "Do the labels hold too?" });
  assert.deepEqual(await owedIds(lead), [handIn], "a mail that starts the Peer's turn answered the hand-in");
  await lead.mail({ to: peer.agent.id, signal: "ACCEPT", subject: "abc1", body: "Holds." });
  assert.deepEqual(await owedIds(lead), []);
});

test("a verdict answers the Peer's reply to the Lead's own mail while it checked, an answer or a turn that failed on it", async () => {
  // audit-l6: a verdict answered only the hand-in, so the reply the Lead judged with it stayed owed after it
  const repo = gitRepo("verdict-answer-repo", { "src/store.js": "export const store = 1;\n" });
  const lead = await seat("lead-verdict-answer", "claude-lead", null, "[Lead] stream", repo);
  const peer = await seat("peer-verdict-answer", "claude-peer", lead.agent.id, "[Peer] store", repo);
  await startsNoted(peer.agent.id);
  await handsIn(peer, "abc1: the store holds.", repo);
  await lead.mail({ to: peer.agent.id, subject: "which test?", body: "Which test holds the nulls?" });
  await turnEnds(peer, "test/store.test.js holds them.");
  await lead.mail({ to: peer.agent.id, signal: "ACCEPT", subject: "abc1", body: "Holds." });
  assert.deepEqual(await owedIds(lead), [], "the Peer's answer to the Lead's question stayed owed");

  await lead.mail({ to: peer.agent.id, subject: "next: the labels", body: "Add the labels." });
  await handsIn(peer, "abc2: labels in.", repo);
  await lead.mail({ to: peer.agent.id, subject: "sorted?", body: "Are they sorted?" });
  await turnEnds(peer, "", { kind: "failed", error: { message: "Invalid API key" } });
  assert.match(lead.inbox.at(-1)!, /subject="FAILED: Invalid API key"/);
  await lead.mail({ to: peer.agent.id, signal: "REJECT", subject: "abc2: one repair", body: "Sort them." });
  assert.deepEqual(await owedIds(lead), [], "the turn that failed on the Lead's question stayed owed");
});

test("after a plugin restart the room still knows a Peer's hand-in: a verdict answers it, not the question the Peer asked after it", async () => {
  // the room forgot its hand-ins at a restart, so a verdict answered whatever the Peer asked last
  const repo = gitRepo("verdict-restart-repo", { "src/store.js": "export const store = 1;\n" });
  const lead = await seat("lead-verdict-restart", "claude-lead", null, "[Lead] stream", repo);
  const peer = await seat("peer-verdict-restart", "claude-peer", lead.agent.id, "[Peer] store", repo);
  await startsNoted(peer.agent.id);
  await handsIn(peer, "abc1: the store holds.", repo);
  const handIn = mailId(lead.inbox.at(-1)!);
  await turnEnds(peer, "Should the store keep nulls?");
  const question = mailId(lead.inbox.at(-1)!);
  assert.deepEqual(await owedIds(lead), [handIn, question]);
  await restart();
  assert.deepEqual(await owedIds(lead), [handIn, question], "the restart forgot the hand-in");
  await lead.mail({ to: peer.agent.id, signal: "ACCEPT", subject: "abc1", body: "Holds." });
  assert.deepEqual(await owedIds(lead), [question]);
});

test("a rotated Lead's successor owes the hand-in its predecessor left unanswered, not the review it read", async (t) => {
  dropsRoomHandoffs(t);
  const repo = gitRepo("handin-successor-repo", { "src/store.js": "export const store = 1;\n" });
  const supervisor = await seat("sup-handin-successor", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-handin-successor", "claude-lead", supervisor.agent.id, "[Lead] stream", repo);
  const writer = await seat("peer-handin-successor", "claude-peer", lead.agent.id, "[Peer] store", repo);
  const reviewer = await seat(
    "peer-review-successor",
    "claude-peer",
    lead.agent.id,
    "[Peer:review] abc1",
    repo,
    "review",
  );
  await startsNoted(writer.agent.id);
  await handsIn(writer, "abc1: the store holds.", repo);
  const handIn = mailId(lead.inbox.at(-1)!);
  // a person's word starts the writer again before the Lead answers
  await turnEnds(writer, "Should the store keep nulls?");
  const question = mailId(lead.inbox.at(-1)!);
  await turnEnds(reviewer, "abc1 holds; one low finding.");
  assert.match(lead.inbox.at(-1)!, /subject="REVIEW from peer/);

  const successor = rotatable(lead, repo);
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the store\nPROGRESS: abc1 handed in, reviewed\nBLOCKERS: none");
  const next = successor();
  assert.ok(next, "the successor started");
  assert.deepEqual(await owedIds(next), [handIn, question]);
  await next.mail({ to: writer.agent.id, signal: "ACCEPT", subject: "abc1", body: "Holds." });
  assert.deepEqual(await owedIds(next), [question], "the successor's ACCEPT answered the question, not the hand-in");
});

test("a Lead that a review alone woke and that then comes to rest still wakes its Supervisor", async () => {
  // a review owes no mail, yet the Lead still owes it a judgment: resting on it is the Supervisor's to see
  const supervisor = await seat("sup-review-rest", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-review-rest", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const reviewer = await seat(
    "peer-review-rest",
    "claude-peer",
    lead.agent.id,
    "[Peer:review] abc1",
    PROJECT,
    "review",
  );
  await turnEnds(reviewer, "abc1: one high finding.");
  assert.equal(lead.inbox.length, 1);
  await turnEnds(lead, "Read the review.");
  assert.equal(supervisor.inbox.length, 1);
  assert.match(supervisor.inbox[0], /note="the seat is at rest[^"]*no signal">/);
});

test("a Lead that mails its change of course and then comes to rest tells its Supervisor it rests, naming the word it sent", async () => {
  // the word carried the turn, so the Supervisor was never told the Lead would not move again until someone writes
  const supervisor = await seat("sup-course-rest", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-course-rest", "claude-lead", supervisor.agent.id, "[Lead] stream");
  await lead.mail({
    to: "owner",
    signal: "COURSE_CHANGED",
    subject: "the export waits",
    body: "The export needs the new schema first; I stopped it there.",
  });
  await turnEnds(lead, "stopped the export until the schema lands");
  assert.equal(supervisor.inbox.length, 2);
  assert.match(supervisor.inbox[0], /subject="COURSE_CHANGED: the export waits"/);
  assert.match(supervisor.inbox[1], /subject="turn ended: [^"]*"[^>]* note="the seat is at rest[^"]*COURSE_CHANGED">/);
});

test("a Lead that mails a decision and then its change of course, and comes to rest, is carried by the decision: no word that it rests follows", async () => {
  const supervisor = await seat("sup-decide-course", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-decide-course", "claude-lead", supervisor.agent.id, "[Lead] stream");
  await lead.mail({
    to: "owner",
    signal: "DECISION_NEEDED",
    subject: "which store",
    body: "One log or a file per record? I recommend one log.",
  });
  await lead.mail({
    to: "owner",
    signal: "COURSE_CHANGED",
    subject: "the export waits",
    body: "The export waits on the store.",
  });
  await turnEnds(lead, "waiting on the store");
  assert.equal(supervisor.inbox.length, 2);
  assert.match(supervisor.inbox[0], /subject="DECISION_NEEDED: which store"/);
  assert.match(supervisor.inbox[1], /subject="COURSE_CHANGED: the export waits"/);
});

test("a Lead that answers its Supervisor's question with NOTED and comes to rest starts the Supervisor's turn with the word and that it rests", async () => {
  // NOTED starts no turn, and carried the turn, so the Supervisor was never told the Lead would not move again until someone writes
  const supervisor = await seat("sup-noted-rest", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-noted-rest", "claude-lead", supervisor.agent.id, "[Lead] stream");
  await supervisor.mail({
    to: lead.agent.id,
    subject: "merge order",
    body: "Merge only after a clean ACCEPT: tell me you have it.",
    needs: "reply",
  });
  await lead.mail({ to: "owner", signal: "NOTED", subject: "merge order", body: "Merge only after a clean ACCEPT." });
  assert.equal(supervisor.inbox.length, 0);
  await turnEnds(lead, "noted the merge order");
  assert.equal(supervisor.inbox.length, 1);
  assert.match(supervisor.inbox[0], /subject="NOTED: merge order"/);
  assert.match(supervisor.inbox[0], /subject="turn ended: [^"]*"[^>]* note="the seat is at rest[^"]*NOTED">/);
});

test("a PERMISSION is owed until Paseo resolves it: no mail answers it, and the owed line says where it is answered", async () => {
  const lead = await seat("lead-permission-owed", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-permission-owed", "claude-peer", lead.agent.id, "[Peer] store");
  await call("agent.permission.before", { agent: peer.agent, request: { tool: "Bash" } }, context);
  const asked = mailId(lead.inbox.at(-1)!);
  assert.match(await lead.held(), new RegExp(`#${asked} \\(PERMISSION, \\d+ min\\)[^\\n]*respond_to_permission`));
  await lead.mail({ to: peer.agent.id, subject: "the labels next", body: "Then add the labels." });
  assert.match(await lead.call("seatwork_inbox", { view: "owed" }), new RegExp(`^you owe: #${asked} `));
  await lead.mail({ reply_to: asked, subject: "go ahead", body: "Run it." });
  assert.match(await lead.call("seatwork_inbox", { view: "owed" }), new RegExp(`^you owe: #${asked} `));
  await call("agent.permission.after", { agent: peer.agent }, context);
  assert.equal(await lead.call("seatwork_inbox", { view: "owed" }), "nothing is owed");
});

test("a PERMISSION mail gives its reader what respond_to_permission takes: the waiting seat's whole id and the request's, even where the ask is too long to quote whole", async () => {
  const lead = await seat("lead-permission-ids", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-permission-ids-0123456789", "claude-peer", lead.agent.id, "[Peer] store");
  const request = { name: "Bash", input: { command: "x".repeat(2100) }, id: "ask-7f3" };
  await call("agent.permission.before", { agent: peer.agent, request }, context);
  const asked = lead.inbox.at(-1)!;
  assert.ok(asked.includes(peer.agent.id), asked);
  assert.ok(asked.includes("ask-7f3"), asked);
});

test("a Lead whose turn was cut after it mailed its DONE sends that DONE up once when the turn it resumes in ends, and it is owed no answer", async () => {
  const supervisor = await seat("sup-cut-done", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-cut-done", "claude-lead", supervisor.agent.id, "[Lead] stream");
  await startTurn(lead, "cut-done-1");
  await lead.mail({ to: "owner", signal: "DONE", body: "both steps accepted on main at abc123" });
  await cutTurn(lead, "agent_closed");
  await turnEnds(lead, "both steps accepted on main at abc123");
  const done = supervisor.inbox.join("\n").match(/subject="DONE/g) ?? [];
  assert.equal(done.length, 1);
  assert.equal(await supervisor.call("seatwork_inbox", { view: "owed" }), "nothing is owed");
});

test("a Lead's first report starts its Supervisor's turn; later ones while its work goes on wait, and every one goes, in order, with the Supervisor's turn that next opens", async () => {
  const { supervisor, lead, peer } = await working("status");
  assert.equal(supervisor.inbox.length, 1, "the first report carries the plan: the Supervisor reads it at once");

  const steps = [
    "the first lens reported; waiting for the second",
    "both lenses reported; the Peer repairs",
    "the repair is in; the Peer runs the tests",
  ];
  for (const step of steps) await leadAnswers(peer, lead, step);
  assert.equal(supervisor.inbox.length, 1, "a progress report started the Supervisor's turn");

  await reportsUp(lead, "DECISION_NEEDED", "callers may run at the same time; the brief does not say");
  assert.equal(supervisor.inbox.length, 2);
  const opened = supervisor.inbox[1];
  assert.match(opened, /subject="DECISION_NEEDED"/);
  const at = steps.map((step) => opened.indexOf(step));
  assert.ok(
    at.every((one) => one >= 0),
    `a progress report was not delivered: ${at}`,
  );
  assert.deepEqual(
    [...at].sort((x, y) => x - y),
    at,
    "the progress reports came out of order",
  );
});

test("a Lead's turn that only a mail asking nothing started goes up quiet, whatever its words, and starts no Supervisor turn", async () => {
  const supervisor = await seat("supervisor-noted", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-noted", "claude-lead", supervisor.agent.id, "[Lead] stream");
  await supervisor.mail({
    to: lead.agent.id,
    subject: "main moved before the clean ACCEPT",
    body: "Order it for the next step: ACCEPT first, then merge.",
    needs: "nothing",
  });
  assert.equal(lead.inbox.length, 1);
  await turnEnds(lead, "NOTED: you're right; for stddev I merge only after a clean ACCEPT.");
  assert.equal(supervisor.inbox.length, 0, "a receipt started the Supervisor's turn");
  assert.match(await supervisor.held(), /merge only after a clean ACCEPT/);
});

test("a Lead at rest that answers a note asking nothing with its own NOTED, and stays at rest, starts no Supervisor turn", async () => {
  const supervisor = await seat("supervisor-noted-up", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-noted-up", "claude-lead", supervisor.agent.id, "[Lead] stream");
  await supervisor.mail({
    to: lead.agent.id,
    subject: "main moved before the clean ACCEPT",
    body: "Order it for the next step: ACCEPT first, then merge.",
    needs: "nothing",
  });
  await lead.mail({ to: "owner", signal: "NOTED", subject: "merge order", body: "Merge only after a clean ACCEPT." });
  await turnEnds(lead, "noted the merge order");
  assert.equal(supervisor.inbox.length, 0, "a receipt started the Supervisor's turn");
  assert.match(await supervisor.held(), /NOTED: merge order/);
});

test("a Lead whose first turn a stop order with new words cut, and that answers in its final words, starts its Supervisor's turn once at rest", async () => {
  const supervisor = await seat("supervisor-stopped-brief", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-stopped-brief", "claude-lead", supervisor.agent.id, "[Lead] check tools");
  await startTurn(lead, "brief-stopped");
  await supervisor.mail({
    to: lead.agent.id,
    signal: "STOP",
    subject: "point 1 only",
    body: "Do only point 1. Then end with your short answer.",
  });
  await interrupted(lead);
  await turnEnds(lead, "The docs server is there, with 26 tools.");
  assert.equal(supervisor.inbox.length, 1, "the Lead came to rest and its Supervisor's turn did not start");
  assert.match(supervisor.inbox[0], /with 26 tools/);
});

test("a Lead whose turn a note asking nothing started, and that a stop order then cut, starts its Supervisor's turn once at rest", async () => {
  const supervisor = await seat("supervisor-stopped-note", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-stopped-note", "claude-lead", supervisor.agent.id, "[Lead] bench");
  await supervisor.mail({
    to: lead.agent.id,
    subject: "the demo moved",
    body: "The demo is on Friday now.",
    needs: "nothing",
  });
  await startTurn(lead, "noted-stopped");
  // the fork ends the cut turn before the delivery that cut it returns
  await interrupted(lead);
  await supervisor.mail({
    to: lead.agent.id,
    signal: "STOP",
    subject: "no bench",
    body: "Drop the bench run. Then end with your short answer.",
  });
  await turnEnds(lead, "Dropped the bench run.");
  assert.equal(supervisor.inbox.length, 1, "the Lead came to rest and its Supervisor's turn did not start");
  assert.match(supervisor.inbox[0], /Dropped the bench run/);
});

test("a Lead that comes to rest after the answer to its own ask starts its Supervisor's turn, though the answer asked nothing", async () => {
  const supervisor = await seat("supervisor-answered", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-answered", "claude-lead", supervisor.agent.id, "[Lead] store");
  await startTurn(lead, "ask-store");
  const asked = JSON.parse(
    await lead.mail({ to: "owner", subject: "which store", body: "SQLite or files?", needs: "reply" }),
  ).sent;
  await turnEnds(lead, "I asked which store.");
  const before = supervisor.inbox.length;
  await supervisor.mail({ reply_to: asked, subject: "SQLite", body: "Use SQLite." });
  assert.equal(lead.inbox.length, 1);
  await turnEnds(lead, "Built on SQLite; nothing is left to do.");
  assert.equal(supervisor.inbox.length, before + 1, "the Lead came to rest and its Supervisor's turn did not start");
  assert.match(supervisor.inbox.at(-1)!, /Built on SQLite/);
});

test("a Lead that a note asking nothing started, and that its own work moved on in a turn no mail started, starts its Supervisor's turn once at rest", async () => {
  const supervisor = await seat("supervisor-bare", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-bare", "claude-lead", supervisor.agent.id, "[Lead] bench");
  await supervisor.mail({
    to: lead.agent.id,
    subject: "the demo moved",
    body: "The demo is on Friday now.",
    needs: "nothing",
  });
  inBackground(lead);
  await turnEnds(lead, "Noted; my bench run goes on.");
  inBackground(lead, false);
  await turnEnds(lead, "The bench run failed on the new data; I stopped there.");
  assert.equal(supervisor.inbox.length, 1, "the Lead came to rest and its Supervisor's turn did not start");
  assert.match(supervisor.inbox[0], /bench run failed/);
});

test("a Lead that cancels its own wake-up after a note asking nothing, and so comes to rest, starts its Supervisor's turn, though the plugin restarted between", async () => {
  const supervisor = await seat("supervisor-unwake", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-unwake", "claude-lead", supervisor.agent.id, "[Lead] bench");
  await startTurn(lead, "plan-unwake");
  const wake = JSON.parse(await lead.mail({ action: "wake", in_minutes: 30, note: "look at the bench" })).wake;
  await turnEnds(lead, "Planned; I look at the bench in 30 minutes.");
  await restart();
  const before = supervisor.inbox.length;
  await supervisor.mail({
    to: lead.agent.id,
    subject: "no bench",
    body: "The owner dropped the bench.",
    needs: "nothing",
  });
  await lead.mail({ action: "unwake", id: wake });
  await turnEnds(lead, "Nothing is left: I canceled my look at the bench.");
  assert.equal(supervisor.inbox.length, before + 1, "the Lead came to rest and its Supervisor's turn did not start");
  assert.match(supervisor.inbox.at(-1)!, /canceled my look at the bench/);
});

test("a Lead whose change of course left a wake-up set, and that cancels it after a note asking nothing and so comes to rest, starts its Supervisor's turn", async () => {
  const supervisor = await seat("supervisor-course-unwake", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-course-unwake", "claude-lead", supervisor.agent.id, "[Lead] bench");
  await startTurn(lead, "plan-course-unwake");
  const wake = JSON.parse(await lead.mail({ action: "wake", in_minutes: 30, note: "look at the bench" })).wake;
  await lead.mail({
    to: "owner",
    signal: "COURSE_CHANGED",
    subject: "bench first",
    body: "The bench runs before the docs.",
  });
  await turnEnds(lead, "The bench runs first; I look at it in 30 minutes.");
  const before = supervisor.inbox.length;
  await supervisor.mail({
    to: lead.agent.id,
    subject: "no bench",
    body: "The owner dropped the bench.",
    needs: "nothing",
  });
  await lead.mail({ action: "unwake", id: wake });
  await turnEnds(lead, "Nothing is left: I canceled my look at the bench.");
  assert.equal(supervisor.inbox.length, before + 1, "the Lead came to rest and its Supervisor's turn did not start");
  assert.match(supervisor.inbox.at(-1)!, /canceled my look at the bench/);
});

test("a Lead rotated after its DONE: the successor's first turn starts no Supervisor turn", async (t) => {
  dropsRoomHandoffs(t);
  const supervisor = await seat("supervisor-rotated", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-rotated", "claude-lead", supervisor.agent.id, "[Lead] stream", PROJECT);
  const successor = rotatable(lead, PROJECT);
  await reportsUp(lead, "DONE", "outcome accepted on the integrated state");
  assert.equal(supervisor.inbox.length, 1);

  await supervisor.mail({ to: lead.agent.id, signal: "NOTED", subject: "closed", body: "Nothing is needed back." });
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: none, the work is DONE\nPROGRESS: all accepted\nBLOCKERS: none");
  assert.ok(successor(), "the successor started");
  await turnEnds(successor()!, "I read the handoff: the work is closed and nothing is open.");
  assert.equal(supervisor.inbox.length, 1, "the successor's first turn started the Supervisor's turn");
  assert.match(await supervisor.held(), /the work is closed and nothing is open/);
});

test("a Lead's turn after its DONE that mails no signal, with no word from above, starts no Supervisor turn: the DONE stands, and the words wait for the Supervisor's next mail", async () => {
  const supervisor = await seat("supervisor-stands", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-stands", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const reviewer = await seat("reviewer-stands", "claude-peer", lead.agent.id, "[Peer:review] late", PROJECT, "review");
  await reportsUp(lead, "DONE", "both steps accepted and on main");
  assert.equal(supervisor.inbox.length, 1);

  await turnEnds(reviewer, "I withdraw my note on Infinity: the finite-only answer covers it.");
  assert.equal(lead.inbox.length, 1, "the late review reached the Lead");
  await turnEnds(lead, "The late review changes nothing: the work stays as reported.");
  assert.equal(supervisor.inbox.length, 1, "the Supervisor was woken to read that a DONE still stands");

  await reportsUp(lead, "DECISION_NEEDED", "the owner's follow-up needs a choice of store");
  assert.equal(supervisor.inbox.length, 2);
  assert.equal(mails(supervisor.inbox[1]), 2);
  assert.match(supervisor.inbox[1], /The late review changes nothing/);
});

test("a Lead's DONE, once it goes up, cancels the wake-ups the Lead set for itself before the run that sent it; one set in that run stays", async () => {
  const supervisor = await seat("supervisor-backstop", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-backstop", "claude-lead", supervisor.agent.id, "[Lead] stream");
  await startTurn(lead, "plan-backstop");
  await lead.mail({ action: "wake", in_minutes: 30, note: "check on writer bb6446e2 if no hand-in yet" });
  await turnEnds(lead, "Planned; one writer runs.");
  await new Promise((resolve) => setTimeout(resolve, 5));
  await startTurn(lead, "report-backstop");
  await lead.mail({ action: "wake", in_minutes: 1440, note: "rerun the bench on tomorrow's build, as the DONE says" });
  await lead.mail({ to: "owner", signal: "DONE", body: "iqr sorts once; bench old 928 ms, new 467 ms" });
  await turnEnds(lead, "iqr sorts once; bench old 928 ms, new 467 ms");
  assert.match(supervisor.inbox.at(-1)!, /subject="DONE/);
  const { wakes } = JSON.parse(await lead.mail({ action: "wakes" })) as { wakes: { note: string }[] };
  assert.deepEqual(
    wakes.map((wake) => wake.note),
    ["rerun the bench on tomorrow's build, as the DONE says"],
  );
});

/** The refusal a seat's tool call met, as JSON. */
const refusalOf = (error: unknown) => JSON.parse((error as Error).message).error as { code: string; fix?: any };

test("an ACCEPT to a Peer and a NOTED to a Lead start no turn of the seat they reach: each is read with its next mail that does", async () => {
  const supervisor = await seat("sup-still", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-still", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const writer = await seat("peer-still-w", "claude-peer", lead.agent.id, "[Peer] store");
  await turnEnds(writer, "I read the store; nothing changed yet.");
  await lead.mail({ to: writer.agent.id, signal: "ACCEPT", subject: "seen", body: "The store reads right." });
  assert.deepEqual(writer.inbox, [], "an ACCEPT started a Peer's turn");

  const before = lead.inbox.length;
  await supervisor.mail({ to: lead.agent.id, signal: "NOTED", subject: "carried", body: "Carried to the person." });
  assert.equal(lead.inbox.length, before, "a NOTED started the Lead's turn");

  await lead.mail({ to: writer.agent.id, subject: "one more look", body: "Read abc2 too." });
  assert.equal(writer.inbox.length, 1);
  assert.match(writer.inbox[0], /The store reads right\.[\s\S]*Read abc2 too\./);
});

test("a word that starts no turn is refused to a Peer, which reads every mail as words to act on, with the words the route to it allows", async () => {
  // in a test project, a Lead's receipt to a Peer at rest started the Peer, and the Peer's turn started the Lead's
  const lead = await seat("lead-quiet-peer", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-quiet-peer", "claude-peer", lead.agent.id, "[Peer] store");
  await turnEnds(peer, "Committed abc123: the unit is in.");
  const refused = await lead
    .mail({ to: peer.agent.id, signal: "NOTED", subject: "abc123: under review", body: "Nothing to do now." })
    .then(() => assert.fail("the mail was sent"), refusalOf);
  assert.equal(refused.code, "SIGNAL_OFF_ROUTE");
  assert.deepEqual(refused.fix, { signal: ["ACCEPT", "REJECT", "STOP"] });
  assert.deepEqual(peer.inbox, []);
});

test("a REVIEW sent down is refused, and nothing reaches the reviewer: the room alone names a review, from the turn of a seat that reviews", async () => {
  // 17 mails: Leads sent "please review" as REVIEW, and the room counted each as a review
  const lead = await seat("lead-review-down", "claude-lead", null, "[Lead] stream");
  const reviewer = await seat(
    "peer-review-down",
    "claude-peer",
    lead.agent.id,
    "[Peer:review] abc1",
    PROJECT,
    "review",
  );
  await assert.rejects(
    lead.mail({ to: reviewer.agent.id, signal: "REVIEW", subject: "please review abc1", body: "Read abc1." }),
  );
  assert.deepEqual(reviewer.inbox, []);
});

test("an ACCEPT to a Peer at rest tells its sender the Peer was not started", async () => {
  // in a test project, an ACCEPT that carried the next task left the Peer at rest for 34 minutes
  const lead = await seat("lead-accept-rest", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-accept-rest", "claude-peer", lead.agent.id, "[Peer] store");
  await turnEnds(peer, "Committed abc123: the unit is in.");
  const sent = JSON.parse(
    await lead.mail({ to: peer.agent.id, signal: "ACCEPT", subject: "abc123", body: "Holds. Next: the labels." }),
  );
  assert.match(sent.state, /^not started: /);
  assert.deepEqual(peer.inbox, []);
});

test("a NOTED that answers a Lead's DECISION_NEEDED starts the Lead's turn; one that answers nothing it asked does not", async () => {
  // sw-demo-200#2: the answer to a Lead stopped on its decision came as a word that starts no turn
  const supervisor = await seat("sup-noted-answer", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-noted-answer", "claude-lead", supervisor.agent.id, "[Lead] stream");
  await reportsUp(lead, "DECISION_NEEDED", "one log, or one file per record?");
  const ask = mailId(supervisor.inbox.at(-1)!);
  const before = lead.inbox.length;
  await supervisor.mail({ to: lead.agent.id, signal: "NOTED", subject: "carried", body: "Carried to the person." });
  assert.equal(lead.inbox.length, before);
  await supervisor.mail({ reply_to: ask, signal: "NOTED", subject: "one log", body: "The person chose one log." });
  assert.equal(lead.inbox.length, before + 1, "the answer to the Lead's decision did not start its turn");
  assert.match(lead.inbox.at(-1)!, /Carried to the person\.[\s\S]*The person chose one log\./);
});

test("each seat is listed the signals of its own routes: HQ's only NOTED and STOP", async () => {
  // a Lead shown 23 words picked words that fit none of its routes
  const hq = await seat("hq-shown", "claude-hq", null, "HQ Supervisor", join(ROOM_HOME, "hq-seatwork"));
  const lead = await seat("lead-shown", "claude-lead", null, "[Lead] stream");
  const signalsOf = async (who: TestSeat) => {
    const { signal } = (await who.shown()).find((tool) => tool.name === "seatwork_mail")!.inputSchema.properties;
    return [signal, ...(signal.anyOf ?? [])].find((one) => one.enum).enum;
  };
  assert.deepEqual(await signalsOf(hq), ["STOP", "NOTED"]);
  assert.deepEqual(await signalsOf(lead), [
    "ACCEPT",
    "REJECT",
    "STOP",
    "NOTED",
    "DONE",
    "DECISION_NEEDED",
    "COURSE_CHANGED",
  ]);
});

test("a Peer at rest, which has no mailbox to read, takes a mail to the team at once, and its sender is told it was delivered", async () => {
  // the reply said "read with the recipient's next mail" while the room started the Peer's turn with it
  const lead = await seat("lead-fyi", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-fyi", "claude-peer", lead.agent.id, "[Peer] store");
  const sent = JSON.parse(
    await lead.mail({
      to: "team",
      subject: "main moved",
      body: "Rebase before your next commit.",
      needs: "nothing",
    }),
  );
  assert.deepEqual(peer.inbox, ["main moved\n\nRebase before your next commit."]);
  assert.equal(sent.state, "delivered");
});

test("mail to a seat that is archived, or that the daemon no longer has, is refused and nothing is sent", async () => {
  for (const [state, gone] of Object.entries({ archived, deleted })) {
    const lead = await seat(`lead-to-${state}`, "claude-lead", null, "[Lead] stream");
    const peer = await seat(`peer-${state}`, "claude-peer", lead.agent.id, "[Peer] task");
    agents[peer.agent.id] = gone;

    await assert.rejects(
      lead.mail({ to: peer.agent.id, subject: "seconds", body: "seconds", needs: "reply" }),
      /"code":"RECIPIENT_GONE","message":"peer-\S+ is archived or gone; nothing was sent"/,
      state,
    );
    assert.deepEqual(lead.inbox, [], `${state}: the mail was taken, then came back as undeliverable`);
  }
});

test("a seat is handed over when its owner is gone, and from then on reports to the new owner; one whose owner is open stays with it, whoever in the chain asks for it", async () => {
  const cases = [
    // what the daemon says of the old owner (null: open), who asks for the seat, whether it is refused
    { name: "deleted", owner: deleted, by: "beside", refused: false },
    { name: "archived", owner: archived, by: "beside", refused: false },
    { name: "alive", owner: null, by: "stranger", refused: true },
    // a daemon that does not answer proves nothing about the owner
    { name: "silent", owner: silent, by: "stranger", refused: true },
    { name: "beside", owner: null, by: "beside", refused: true },
    { name: "above", owner: null, by: "above", refused: true },
  ];
  for (const { name, owner, by, refused } of cases) {
    const supervisor = await seat(`supervisor-adopt-${name}`, "claude-supervisor", null, "[Supervisor] project");
    const above = by === "stranger" ? null : supervisor.agent.id;
    const old = await seat(`lead-old-${name}`, "claude-lead", above, "[Lead] stream");
    const adopter =
      by === "above" ? supervisor : await seat(`lead-new-${name}`, "claude-lead", above, "[Lead] stream, continued");
    const peer = await seat(`peer-adopt-${name}`, "claude-peer", old.agent.id, "[Peer] task");
    if (owner) agents[old.agent.id] = owner;

    if (refused) {
      await assert.rejects(
        adopter.adopt(peer.agent.id),
        new RegExp(`${old.agent.id.slice(0, 8)}.*, which is open`),
        name,
      );
      if (owner) continue;
      await turnEnds(peer, "Seconds or minutes?");
      assert.match(old.inbox.at(-1) ?? "", /Seconds or minutes\?/, `${name}: the open owner no longer hears its seat`);
      continue;
    }
    await adopter.adopt(peer.agent.id);
    assert.deepEqual(peer.inbox, [], `${name}: a Peer that knows no Owner was told of a new one`);
    await turnEnds(peer, "Seconds or minutes?");
    assert.equal(adopter.inbox.length, 1, name);
    assert.match(adopter.inbox[0], /subject="reply: peer[\s\S]*Seconds or minutes\?/, name);
    assert.deepEqual(old.inbox, [], name);
  }
});

test("a seat whose folder lies in another project than its Owner's tree is refused, as created and as adopted; a git worktree of the Owner's project is the same project", async (t) => {
  const alpha = gitRepo("tree-alpha", { "a.js": "export const a = 1;\n" });
  const beta = gitRepo("tree-beta", { "b.js": "export const b = 1;\n" });
  registeredFor(t, alpha, "tree-alpha");
  registerProject(beta, "tree-beta");
  const lead = await seat("lead-tree-alpha", "claude-lead", null, "[Lead] alpha", alpha);
  await assert.rejects(
    seat("peer-tree-beta", "claude-peer", lead.agent.id, "[Peer] beta", beta),
    /its folder is outside your project: .*tree-beta lies in .*tree-beta, and its Owner's tree works in .*tree-alpha/,
  );

  const tree = join(PROJECT, "..", "tree-alpha-worktrees", "a");
  git(alpha, "worktree", "add", "-q", "-b", "wt-tree-alpha", tree);
  await seat("peer-tree-worktree", "claude-peer", lead.agent.id, "[Peer] in a worktree", tree);

  const peer = await seat("peer-tree-alpha", "claude-peer", lead.agent.id, "[Peer] alpha", alpha);
  const betaLead = await seat("lead-tree-beta", "claude-lead", null, "[Lead] beta", beta);
  agents[lead.agent.id] = archived;
  await assert.rejects(
    betaLead.adopt(peer.agent.id),
    /seatwork_adopt refused: .*tree-alpha lies in .*tree-alpha, and its Owner's tree works in .*tree-beta/,
  );
});

test("a seat in a git worktree outside its Owner's folder is in its Owner's project, fixed when it was created: it stays there while projects.json cannot be read", async (t) => {
  const gamma = gitRepo("fixed-gamma", { "g.js": "export const g = 1;\n" });
  registeredFor(t, gamma, "fixed-gamma");
  const supervisor = await seat("supervisor-fixed-gamma", "claude-supervisor", null, "[Supervisor] gamma", gamma);
  const tree = join(PROJECT, "..", "fixed-gamma-worktrees", "a");
  git(gamma, "worktree", "add", "-q", "-b", "wt-fixed-gamma", tree);
  const lead = await seat("lead-fixed-gamma", "claude-lead", supervisor.agent.id, "[Lead] in a worktree", tree);

  const made = JSON.parse(
    await lead.call("seatwork_followups", { do: "create", title: "gamma's", text: "Left of gamma.", kind: "next" }),
  ) as { id: string };

  writeFileSync(join(ROOM_HOME, "projects.json"), "{ half written");
  const listed = JSON.parse(await lead.call("seatwork_followups", { do: "list" })) as { followups: { id: string }[] };
  assert.deepEqual(
    listed.followups.map((one) => one.id),
    [made.id],
    "the Lead reads its project's follow-ups while projects.json cannot be read",
  );
});

test("a seat's project is the one fixed when it was created: a project registered since leaves its tree outside, and a seat its Owner creates there is refused", async (t) => {
  rmSync(join(ROOM_HOME, "projects.json"), { force: true });
  const delta = gitRepo("late-delta", { "d.js": "export const d = 1;\n" });
  const lead = await seat("lead-late-delta", "claude-lead", null, "[Lead] delta", delta);
  registeredFor(t, delta, "late-delta");
  await assert.rejects(
    seat("peer-late-delta", "claude-peer", lead.agent.id, "[Peer] delta", delta),
    /its folder is outside your project: .*late-delta lies in .*late-delta, and its Owner's tree works in no registered project/,
  );
});

test("a seat is not handed to an Owner fixed in another project, though the Owner's folder lies in the seat's project now", async (t) => {
  rmSync(join(ROOM_HOME, "projects.json"), { force: true });
  const eps = gitRepo("late-eps", { "e.js": "export const e = 1;\n" });
  const before = await seat("lead-before-eps", "claude-lead", null, "[Lead] before", eps);
  registeredFor(t, eps, "late-eps");
  const owner = await seat("lead-late-eps", "claude-lead", null, "[Lead] eps", eps);
  const peer = await seat("peer-late-eps", "claude-peer", owner.agent.id, "[Peer] eps", eps);
  agents[owner.agent.id] = archived;
  await assert.rejects(
    before.adopt(peer.agent.id),
    /seatwork_adopt refused: .*late-eps lies in .*late-eps, and its Owner's tree works in no registered project/,
  );
});

test("a successor keeps the project its predecessor was fixed in, though its folder lies in a project registered since", async (t) => {
  rmSync(join(ROOM_HOME, "projects.json"), { force: true });
  const zeta = gitRepo("kept-zeta", { "z.js": "export const z = 1;\n" });
  const supervisor = await seat("supervisor-kept-zeta", "claude-supervisor", null, "[Supervisor] zeta", zeta);
  const lead = await seat("lead-kept-zeta", "claude-lead", supervisor.agent.id, "[Lead] zeta", zeta);
  registeredFor(t, zeta, "kept-zeta");
  const outside = /seatwork_followups: .*kept-zeta lies in no project of the room/;
  await assert.rejects(lead.call("seatwork_followups", { do: "list" }), outside);
  const successor = rotatable(lead, zeta);
  dropsRoomHandoffs(t);

  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the parser\nPROGRESS: half of it\nBLOCKERS: none");
  assert.match(await supervisor.held(), /ROTATED: lead/);
  await assert.rejects(successor()!.call("seatwork_followups", { do: "list" }), outside);
});

test("two same-titled seats of one Owner in different projects rotating at once: each successor keeps its own predecessor's project, whichever is heard of first", async (t) => {
  const beta = gitRepo("cross-beta", { "b.js": "export const b = 1;\n" });
  registeredFor(t, PROJECT, "cross-alpha");
  registerProject(beta, "cross-beta");
  const hq = await seat("hq-cross", "claude-hq", null, "HQ Supervisor", join(ROOM_HOME, "hq-seatwork"));
  const [a, b] = [
    await seat("sup-cross-a", "claude-supervisor", hq.agent.id, "[Supervisor] law", PROJECT),
    await seat("sup-cross-b", "claude-supervisor", hq.agent.id, "[Supervisor] law", beta),
  ];
  dropsRoomHandoffs(t);
  for (const [old, cwd] of [
    [a, PROJECT],
    [b, beta],
  ] as const)
    Object.assign(agents[old.agent.id], {
      current: () => ({ status: "idle", provider: old.agent.provider, model: "claude-sonnet-5-5", cwd }),
      archive: async () => {},
    });
  // the app starts the alpha successor slowly, and says the beta successor was created only after it answered its start
  const aEntered = deferred();
  const aGoes = deferred();
  const bHeard = deferred();
  const starts = startsSeats({
    before: async (request) => {
      if (request.cwd === beta) return;
      aEntered.resolve();
      await aGoes.promise;
    },
    heard: async (request) => {
      if (request.cwd === beta) await bHeard.promise;
    },
  });
  const handoff = "HANDOFF\nCURRENT TASK: the law\nPROGRESS: half of it\nBLOCKERS: none";
  await hq.call("seatwork_rotate", { agent_id: a.agent.id });
  await hq.call("seatwork_rotate", { agent_id: b.agent.id });
  const aRotates = turnEnds(a, handoff);
  await aEntered.promise;
  await turnEnds(b, handoff);
  const b2 = starts.find((one) => one.cwd === beta)!;
  bHeard.resolve();
  await b2.created;
  aGoes.resolve();
  await aRotates;

  await seat("lead-cross-b", "claude-lead", b2.seat!.agent.id, "[Lead] law", beta);
});

test("a seat that is gone is not handed over", async () => {
  const old = await seat("lead-old-gone", "claude-lead", null, "[Lead] stream");
  const successor = await seat("lead-new-gone", "claude-lead", null, "[Lead] stream, continued");
  const peer = await seat("peer-adopt-gone", "claude-peer", old.agent.id, "[Peer] task");
  agents[old.agent.id] = archived;

  agents[peer.agent.id] = deleted;
  await assert.rejects(successor.adopt(peer.agent.id), /peer-adopt-gone is archived or gone/);
});

test("a turn that failed for good is listed for the app until that seat works again or is gone, across a closed runtime and a plugin restart; words that open as an ask list nothing, and a seat with a seat above it is not the Owner's", async () => {
  const supervisor = await seat("supervisor-owed", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-owed", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const waiting = async () => {
    const { waiting } = (await call("rpc room.waiting", {}, context)) as {
      waiting: { agentId: string; what: string }[];
    };
    return waiting.filter((item) => item.agentId.endsWith("-owed")).map((item) => `${item.agentId} ${item.what}`);
  };
  const starts = () => startTurn(supervisor, "next");

  const loggedOut = { kind: "failed", error: { message: "Not logged in · run /login" } };
  await turnEnds(lead, "", loggedOut);
  assert.deepEqual(await waiting(), []);

  const cases: [message: string, outcome: object | undefined, listed: string | null][] = [
    // what a seat asks of its Owner it puts on their list itself
    ["DECISION_NEEDED\nkeep or break the old behavior?", undefined, null],
    ["DECISION_NEEDED\nthe deploy key is missing", undefined, null],
    ["", loggedOut, "FAILED"],
    // a failure of the service is the room's to try again first: nothing waits on the Owner
    ["", { kind: "failed", error: { message: "API Error: 529 Overloaded" } }, null],
    ["one Lead is stuck on a review; I answered it\nWORKING\n- Lead stream: repairing", undefined, null],
    ["DONE\nthe hours unit is accepted\nDONE: hours unit usable", undefined, null],
  ];
  for (const [message, outcome, listed] of cases) {
    await turnEnds(supervisor, message, outcome);
    assert.deepEqual(await waiting(), listed ? [`supervisor-owed ${listed}`] : [], message || "a failed turn");
    await starts();
    assert.deepEqual(await waiting(), [], "the seat is at work again, and still listed");
  }

  // a runtime that closes answers nothing: a daemon restart closes every seat
  await turnEnds(supervisor, "", loggedOut);
  assert.deepEqual(await waiting(), ["supervisor-owed FAILED"]);
  const afterRestart = await withPlugin(
    async (again) => (await again.call("rpc room.waiting", {}, context)) as { waiting: { agentId: string }[] },
    context.paseo,
  );
  assert.ok(
    afterRestart.waiting.some((item) => item.agentId === "supervisor-owed"),
    "a plugin restart forgot what waits on the Owner",
  );

  await call("agent.archive.after", { agent: supervisor.agent, archivedAt: "2026-10-12T00:00:00Z" }, context);
  assert.deepEqual(await waiting(), [], "an archived seat");
  await turnEnds(supervisor, "", loggedOut);
  agents[supervisor.agent.id] = deleted;
  assert.deepEqual(await waiting(), [], "a seat the daemon no longer has");
});

test("a seat refused a fourth question, or a settle of a number it has not open, is told the questions it has open, by number", async () => {
  const supervisor = await seat("supervisor-forgets", "claude-supervisor", null, "[Supervisor] project");
  await startTurn(supervisor, "f1");
  const questions = ["Which region goes first?", "Keep the old API?", "Ship on Friday?"];
  for (const question of questions) await supervisor.call("seatwork_owner", { do: "ask", question });
  const refused = async (args: Record<string, unknown>) => {
    const error = await supervisor.call("seatwork_owner", args).then(
      () => assert.fail(`${JSON.stringify(args)} was taken`),
      (thrown: Error) => thrown,
    );
    return JSON.stringify(JSON.parse(error.message));
  };
  for (const args of [
    { do: "ask", question: "Rename the package?" },
    { do: "settle", id: 9 },
  ]) {
    const told = await refused(args);
    for (const [index, question] of questions.entries())
      assert.ok(
        told.includes(JSON.stringify({ id: index + 1, question })),
        `${args.do}: the refusal does not name question ${index + 1}`,
      );
  }
});

test("a question to the Owner as long as the tool's text allows goes on the Owner's list whole; one character more is refused with its length", async () => {
  const supervisor = await seat("supervisor-long-q", "claude-supervisor", null, "[Supervisor] project");
  await startTurn(supervisor, "q1");
  const { properties } = toolsOf("supervisor", false).find((tool) => tool.name === "seatwork_owner")!.inputSchema as {
    properties: Record<string, { description: string }>;
  };
  const most = Number(/at most (\d+) characters/.exec(properties.question.description)?.[1]);
  assert.ok(most > 0, properties.question.description);
  const question = `Which ${"x".repeat(most - "Which ?".length)}?`;
  await supervisor.call("seatwork_owner", { do: "ask", question });
  const { waiting } = (await call("rpc room.waiting", {}, context)) as { waiting: { agentId: string; what: string }[] };
  assert.ok(waiting.some((item) => item.agentId === supervisor.agent.id && item.what === question));
  await assert.rejects(
    supervisor.call("seatwork_owner", { do: "ask", question: `${question}y` }),
    new RegExp(`question\` is ${most + 1} characters, past ${most}`),
  );
});

test("a question a seat puts on its Owner's list stays through its turns, those its Owner writes in among them, and goes when the seat settles it, or with the seat", async () => {
  const supervisor = await seat("supervisor-asks", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-asks", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const waiting = async () => {
    const { waiting } = (await call("rpc room.waiting", {}, context)) as {
      waiting: { agentId: string; what: string }[];
    };
    return waiting.filter((item) => item.agentId.endsWith("-asks")).map((item) => item.what);
  };
  const ask = async (question: string) =>
    (JSON.parse(await supervisor.call("seatwork_owner", { do: "ask", question })) as { asked: number }).asked;
  const ownerWrites = (turnId: string, words: string) =>
    endTurn(
      supervisor,
      [
        { type: "user_message", text: words, clientMessageId: `typed-${turnId}` },
        { type: "assistant_message", text: "the Lead has your answer" },
      ],
      turnId,
    );

  await startTurn(supervisor, "s1");
  const region = await ask("Which region goes first?");
  assert.equal(await ask("Which region goes first?"), region, "a question open already is not listed twice");
  await turnEnds(supervisor, "DECISION_NEEDED\nEurope or Asia first: the plan forks here");
  assert.deepEqual(await waiting(), ["Which region goes first?"], "the seat waits on its Owner once, by its question");

  // a turn the room started, by a Lead's mail or a wake, answers nothing
  for (const turnId of ["s2", "s3"]) {
    await startTurn(supervisor, turnId);
    await turnEnds(supervisor, "the Lead holds");
    assert.deepEqual(await waiting(), ["Which region goes first?"], turnId);
  }

  // the Owner writes: whatever their words answer, the seat that reads them settles
  await startTurn(supervisor, "s4");
  const scratch = await ask("May the reviewer write scratch files in /tmp?");
  await ownerWrites("s4", "Europe first.");
  assert.deepEqual(await waiting(), ["Which region goes first?", "May the reviewer write scratch files in /tmp?"]);

  await startTurn(supervisor, "s5");
  await supervisor.call("seatwork_owner", { do: "settle", id: region });
  const settled = JSON.parse(await supervisor.call("seatwork_owner", { do: "settle", id: scratch })) as {
    open: object[];
  };
  assert.deepEqual([settled.open, await waiting()], [[], []]);
  await assert.rejects(supervisor.call("seatwork_owner", { do: "settle", id: scratch }), /INVALID_ARGUMENT/);
  assert.ok(!(await lead.listed()).includes("seatwork_owner"), "a Lead reports by mail");

  await ask("Publish 2.0.0?");
  await call("agent.archive.after", { agent: supervisor.agent, archivedAt: "2026-10-25T00:00:00Z" }, context);
  assert.deepEqual(await waiting(), [], "an archived seat asks nothing");
});

test("the Room screen is given the seats that still exist, project by project with HQ first, and what waits on the Owner", async () => {
  const beta = join(ROOM_HOME, "project-beta");
  mkdirSync(beta);
  const registry = join(ROOM_HOME, "projects.json");
  writeFileSync(
    registry,
    JSON.stringify({
      projects: [
        { name: "alpha", cwd: PROJECT },
        { name: "beta", cwd: beta },
        { name: "gamma", cwd: join(ROOM_HOME, "project-gamma") },
      ],
    }),
  );
  try {
    const hq = await seat("hq-screen", "claude-hq", null, "HQ Supervisor", join(ROOM_HOME, "hq-seatwork"));
    const supervisor = await seat("supervisor-screen", "claude-supervisor", hq.agent.id, "[Supervisor] alpha");
    const lead = await seat("lead-screen", "claude-lead", supervisor.agent.id, "[Lead] stream");
    const peer = await seat("peer-screen", "claude-peer", lead.agent.id, "[Peer] hours", PROJECT);
    const gone = await seat("peer-screen-archived", "claude-peer", lead.agent.id, "[Peer] old task", PROJECT);
    await seat("supervisor-screen-beta", "claude-supervisor", null, "[Supervisor] beta", beta);
    agents[gone.agent.id] = archived;
    // the Lead is in a turn, so the Peer's report waits for it
    Object.assign(agents[lead.agent.id], { current: () => ({ status: "running" }) });
    await startTurn(lead, "lead-at-work");
    await handsIn(peer, "CANDIDATE\nsha abc123\nRECAP: added the unit → abc123");
    await supervisor.call("seatwork_owner", { do: "ask", question: "Keep or break the old behavior?" });

    const room = (await call("rpc room.status", {}, context)) as {
      waiting: { agentId: string; what: string; project: string }[];
      projects: { name: string; seats: { agentId: string; status: string; held: number; depth: number }[] }[];
    };
    const mine = (row: { agentId: string }) => row.agentId.includes("-screen");

    const listed = new Set(["HQ", "alpha", "beta", "gamma"]);
    assert.deepEqual(
      room.projects
        .filter((project) => listed.has(project.name))
        .map((project) => [
          project.name,
          ...project.seats
            .filter(mine)
            .map((row) => `${"  ".repeat(row.depth)}${row.agentId} ${row.status} ${row.held}`),
        ]),
      [
        ["HQ", "hq-screen idle 0"],
        ["alpha", "supervisor-screen idle 0", "  lead-screen running 1", "    peer-screen idle 0"],
        ["beta", "supervisor-screen-beta idle 0"],
        ["gamma"], // registered, with no seat open
      ],
    );
    assert.deepEqual(
      room.waiting.filter(mine).map((item) => `${item.project} ${item.agentId} ${item.what}`),
      ["alpha supervisor-screen Keep or break the old behavior?"],
    );
  } finally {
    rmSync(registry);
  }
});

test("the Room screen shows a seat in the project it was fixed in: one created in no project stays in none once its folder is registered", async (t) => {
  const late = join(ROOM_HOME, "project-late");
  mkdirSync(late);
  await seat("supervisor-late", "claude-supervisor", null, "[Supervisor] late", late);
  registeredFor(t, late, "late");
  const room = (await call("rpc room.status", {}, context)) as {
    projects: { name: string; seats: { agentId: string }[] }[];
  };
  assert.deepEqual(
    room.projects
      .filter((project) => project.seats.some((row) => row.agentId === "supervisor-late"))
      .map((p) => p.name),
    ["unplaced"],
  );
});

test("in open mode the Room screen groups a seat by the folder it works in", async () => {
  const folder = join(ROOM_HOME, "project-open");
  mkdirSync(folder);
  await seat("supervisor-open", "claude-supervisor", null, "[Supervisor] open", folder);
  const room = (await call("rpc room.status", {}, context)) as {
    projects: { name: string; seats: { agentId: string }[] }[];
  };
  assert.deepEqual(
    room.projects
      .filter((project) => project.seats.some((row) => row.agentId === "supervisor-open"))
      .map((p) => p.name),
    ["project-open"],
  );
});

test("a Supervisor's prompt names no path of the room's own files", async () => {
  const supervisor = await seat("supervisor-header", "claude-supervisor", null, "[Supervisor] project");
  assert.ok(
    !supervisor.prompt.includes(ROOM_HOME),
    "the seat header points a project seat at the room home, where the other roles' files live",
  );
});

test("a mail with no signal is plain words its reader acts on; a signal off its route is refused with the route's words; a Peer reads only the words", async () => {
  const supervisor = await seat("supervisor-form", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-form", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const peer = await seat("peer-form", "claude-peer", lead.agent.id, "[Peer] task");
  const long = { to: peer.agent.id, subject: "run them last", body: "y".repeat(6001), needs: "nothing" };
  const offRoute = await lead.mail({ ...long, signal: "DONE" }).then(() => assert.fail("the mail was sent"), refusalOf);
  assert.deepEqual([offRoute.code, offRoute.fix], ["SIGNAL_OFF_ROUTE", { signal: ["ACCEPT", "REJECT", "STOP"] }]);
  assert.deepEqual([lead.inbox.length, peer.inbox.length], [0, 0]);
  await lead.mail({ to: "owner", signal: "DECISION_NEEDED", subject: "which unit", body: "x".repeat(32_001) });
  assert.match(supervisor.inbox[0], /subject="DECISION_NEEDED: which unit"/);
  assert.match(
    supervisor.inbox[0],
    /x\n\[cut at \d+ of 32001 characters; seatwork_inbox `id: \d+` shows it whole\]\n<\/mail>$/,
  );
  await lead.mail({ ...long, body: "y".repeat(10) });
  assert.equal(peer.inbox.length, 1);
  assert.match(peer.inbox[0], /^run them last\n\ny{10}$/);
});

test("a mail sent with no subject reaches a Peer at rest as its words alone; a seat that knows the room is shown the subject the room made of its first line, in its envelope and its inbox list", async () => {
  const supervisor = await seat("supervisor-made", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-made", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const peer = await seat("peer-made", "claude-peer", lead.agent.id, "[Peer] task");
  const first = `Correction to my brief: edit the two test files ${"w".repeat(80)}`;
  const body = `${first}\nEverything else in the brief stands.`;
  await lead.mail({ to: peer.agent.id, body, needs: "nothing" });
  assert.equal(peer.inbox.at(-1), body);
  await supervisor.mail({ to: lead.agent.id, body, needs: "nothing" });
  const made = `${first.slice(0, 80)}…`;
  assert.ok(lead.inbox.at(-1)!.includes(`subject="${made}"`), lead.inbox.at(-1));
  assert.ok(lead.inbox.at(-1)!.includes(`>\n${body}\n</mail>`), lead.inbox.at(-1));
  assert.ok((await lead.call("seatwork_inbox", { view: "all" })).includes(made));
});

test("a Peer is handed a long mail whole, naming no path to the room's mail, where other seats' mail lies; one longer than it reads whole is refused at the call", async () => {
  const lead = await seat("lead-whole", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-whole", "claude-peer", lead.agent.id, "[Peer] task");
  const body = "y".repeat(MAIL_CHARS);
  await lead.mail({ to: peer.agent.id, subject: "run them last", body, needs: "nothing" });
  assert.equal(peer.inbox.length, 1);
  assert.ok(peer.inbox[0].includes(body), "the Peer was handed part of its mail");
  assert.ok(
    !peer.inbox[0].includes(ROOM_HOME),
    `the Peer was pointed into the room home: ${peer.inbox[0].slice(-200)}`,
  );
  const refused = await lead
    .mail({
      to: peer.agent.id,
      subject: "the whole log",
      body: "z".repeat(MAIL_CHARS + 1),
      needs: "nothing",
    })
    .then(() => assert.fail("the mail was sent"), refusalOf);
  assert.equal(refused.code, "INVALID_ARGUMENT");
  assert.equal(peer.inbox.length, 1);
});

test("a seat's prompt opens with its agent CLI's system prompt, filled in, and a project seat's names nothing above its Owner", async () => {
  const supervisor = await seat("supervisor-shared", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-shared", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const shared = (prompt: string) => prompt.slice(0, prompt.indexOf("\n\n---\n\n# Seat: "));
  assert.match(shared(lead.prompt), /^# The room\n[\s\S]*\n## This runtime: Claude Code\n/);
  assert.equal(shared(supervisor.prompt), shared(lead.prompt));
  assert.match(lead.prompt, /\n\n---\n\n# Seat: lead\n\n# Lead\n/);
  assert.doesNotMatch(lead.prompt, /\bHQ\b|\bHuman\b/);
  for (const harness of ["codex", "pi", "opencode"] as const) {
    const prompt = rolePrompt("lead", {
      harness,
      agent: undefined,
      params: loadPolicy().room.params,
      decisions: decisionsOn(loadPolicy()),
    });
    assert.match(shared(prompt), /^# The room\n[\s\S]*\n## This runtime: /);
    assert.doesNotMatch(prompt, /Claude Code/);
  }
});

test("a Peer's prompt holds no room law: its page and its spec, naming no room, seat or Owner, the same on every agent CLI but for the line on leaving a command running that a Peer reads where its CLI's providers hold it at work while one runs", async () => {
  const lead = await seat("lead-plain", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-plain", "claude-peer", lead.agent.id, "[Peer:review] abc123", PROJECT, "review");
  assert.match(peer.prompt, /^# How you work\n[\s\S]*\n\n---\n\nJudge one exact thing against its contract/);
  // a seat in no project writes the long part of a review in the room's temporary folder, whose path is this test's
  const reviews = join(ROOM_HOME, "tmp", "reviews");
  assert.ok(peer.prompt.includes(`in \`${reviews}\``), "a reviewer is told the folder its long report goes in");
  assert.doesNotMatch(
    peer.prompt.replaceAll(reviews, ""),
    /# The room|# Seat:|\bOwner\b|\bseats?\b|\broom\b|seatwork_|\bLead\b/i,
  );
  const params = loadPolicy().room.params;
  const page = (harness: (typeof HARNESSES)[number] | "acp", agent?: string) =>
    rolePrompt("peer", { harness, agent, params, decisions: decisionsOn(loadPolicy()) });
  const plain = page("claude");
  const held = page("codex");
  const added = held.split("\n").filter((line) => !plain.split("\n").includes(line));
  assert.equal(added.length, 1, "a Codex Peer's page differs from a Claude Peer's by more or less than one line");
  assert.match(added[0], /^- To run a command past the end of your turn, start it with `exec_command` .*`session_id`/);
  assert.equal(held.replace(`${added[0]}\n`, ""), plain);
  for (const harness of HARNESSES)
    assert.equal(page(harness), capabilitiesOf(harness)?.holdBackgroundCommands ? held : plain, harness);
  assert.equal(page("acp", "agy"), plain, "a Peer on the Antigravity profile reads another page than a Claude Peer");
  // the line follows the profile's data, an ACP agent's seat as a built-in CLI's
  const profile = acpAgent("agy") as { holdBackgroundCommands?: boolean };
  const before = profile.holdBackgroundCommands;
  profile.holdBackgroundCommands = true;
  try {
    assert.equal(page("acp", "agy"), held);
  } finally {
    profile.holdBackgroundCommands = before;
  }
  assert.doesNotMatch(plain, /Claude Code|\bOwner\b|\broom\b/);
  assert.doesNotMatch(added[0], /\bOwner\b|\broom\b|\bseats?\b/);
});

test("a Codex seat's prompt lists each of its role's skills at the room's SKILL.md, also where its project has a skill of the same name, and that skill of its project at its own, as a Claude seat is offered both", async () => {
  const repo = gitRepo("skills-repo", {
    "src/a.js": "export const a = 1;\n",
    ".agents/skills/test-audit/SKILL.md": "---\nname: test-audit\ndescription: the project's own\n---\nPROJECT\n",
  });
  const lead = await seat("lead-skills", "claude-lead", null, "[Lead] stream", repo);
  const peer = await seat("peer-skills", "codex-peer", lead.agent.id, "[Peer] task", repo);
  const listed = [...peer.prompt.matchAll(/^- ([\w-]+): .+ \(file: (.+)\)$/gm)].map((m) => [m[1], m[2]]);
  const project = join(repo, ".agents", "skills", "test-audit", "SKILL.md");
  const room = listed.filter(([, file]) => file !== project);
  const own = join(ROOM_HOME, "room", "skills", "peer");
  assert.deepEqual(room.map(([name]) => name).sort(), readdirSync(own).sort());
  for (const [name, file] of room)
    assert.equal(readFileSync(file, "utf8"), readFileSync(join(own, name, "SKILL.md"), "utf8"), name);
  assert.deepEqual(
    listed.filter(([, file]) => file === project),
    [["test-audit", project]],
  );
});

test("a Codex seat's prompt gives each skill's description as Codex read it from the front matter: a folded one whole, a long one cut to Codex's length", async () => {
  const added = { source: { license: "own" }, why: "a seat skipped the notes", by: "hq-1" };
  const front = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\nBody\n`;
  addSkill({
    ...added,
    role: "peer",
    name: "folded-notes",
    files: { "SKILL.md": front("folded-notes", ">-\n  Notes on a folded\n  description.") },
  });
  addSkill({
    ...added,
    role: "peer",
    name: "long-notes",
    files: { "SKILL.md": front("long-notes", "Long words. ".repeat(150).trim()) },
  });
  try {
    const repo = gitRepo("skill-about-repo", { "src/a.js": "export const a = 1;\n" });
    const lead = await seat("lead-about", "claude-lead", null, "[Lead] stream", repo);
    const peer = await seat("peer-about", "codex-peer", lead.agent.id, "[Peer] task", repo);
    const about = new Map([...peer.prompt.matchAll(/^- ([\w-]+): (.*) \(file: .+\)$/gm)].map((m) => [m[1], m[2]]));
    assert.equal(about.get("folded-notes"), "Notes on a folded description.");
    assert.ok(about.get("long-notes")!.startsWith("Long words. Long words."));
    assert.ok(about.get("long-notes")!.length <= 1024, `${about.get("long-notes")!.length} characters`);
  } finally {
    removeSkill("peer", "folded-notes");
    removeSkill("peer", "long-notes");
  }
});

test("a task's rounds are counted by its REJECTs, a plain mail after a candidate none, and the Lead reads the count under the next candidate", async () => {
  const repo = gitRepo("rounds-repo", { "src/a.js": "export const a = 1;\n" });
  const lead = await seat("lead-rounds", "claude-lead", null, "[Lead] stream", repo);
  const peer = await seat("peer-rounds", "claude-peer", lead.agent.id, "[Peer] task", repo);
  await startsNoted(lead.agent.id, peer.agent.id);
  const sendsBack = (subject: string, signal?: string) =>
    lead.mail({ to: peer.agent.id, ...(signal ? { signal } : {}), subject, body: "Repair it.", needs: "nothing" });
  await handsIn(peer, "CANDIDATE abc1\nfirst try", repo);
  assert.doesNotMatch(lead.inbox.at(-1)!, /\[room\]/);
  // a plain mail after a candidate (a rebase first, a probe) sends nothing back
  await sendsBack("rebase on main first");
  await handsIn(peer, "CANDIDATE abc2\nrebased", repo);
  assert.doesNotMatch(lead.inbox.at(-1)!, /\[room\]/);
  assert.doesNotMatch(await sendsBack("abc2: six repairs", "REJECT"), /rejection/);
  await handsIn(peer, "CANDIDATE abc3\nsecond try", repo);
  assert.match(
    lead.inbox.at(-1)!,
    /note="[^"]*\[room\] Second candidate of this task, after one rejection\. [^"]* goes to a new Peer /,
  );
  assert.doesNotMatch(await sendsBack("abc3: the cost of small ingests", "REJECT"), /rejection/);
  await handsIn(peer, "CANDIDATE abc4\nthird try", repo);
  assert.match(lead.inbox.at(-1)!, /\[room\] Candidate 3 of this task: 2 rejections .* your Owner's call/);
  assert.match(
    await sendsBack("abc4 not accepted", "REJECT"),
    /^\{"sent":\d+,"to":\["peer peer-rounds"\].*"note":"Rejection 3 of this task since its last ACCEPT: .*your Owner's call.*DECISION_NEEDED/,
  );
  await handsIn(peer, "CANDIDATE abc5\nfourth try", repo);
  await lead.mail({ to: peer.agent.id, signal: "ACCEPT", subject: "abc5: holds", body: "Released.", needs: "nothing" });
  await lead.mail({ to: peer.agent.id, subject: "next task", body: "Start the next task." });
  await handsIn(peer, "CANDIDATE def1\nnext task", repo);
  assert.doesNotMatch(lead.inbox.at(-1)!, /\[room\]/);
});

test("a STOP from above ends the running turn of its seat and of every seat at work under it; it goes down only", async () => {
  const supervisor = await seat("sup-stop", "claude-supervisor", null, "[Supervisor] law");
  const lead = await seat("lead-stop", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const writer = await seat("peer-stop-a", "claude-peer", lead.agent.id, "[Peer] store");
  const resting = await seat("peer-stop-b", "claude-peer", lead.agent.id, "[Peer] bench");
  const how: Record<string, unknown[]> = {};
  const inTurn = async (who: TestSeat, now: object) => {
    Object.assign(agents[who.agent.id], {
      current: () => now,
      deliver: async (text: string, options: { when: string; messageId: string }) => {
        who.inbox.push(text);
        (how[who.agent.id] ??= []).push(options.when);
        return { messageId: options.messageId, status: "dispatched" };
      },
    });
    await call("agent.turn.before", { agent: who.agent, turnId: "t1", turn: turnOf("t1") }, context);
  };
  await inTurn(lead, { status: "running" });
  await inTurn(writer, { status: "running" });
  // a Claude seat in its turn gets ordinary mail when that turn ends
  await supervisor.mail({
    to: lead.agent.id,
    subject: "the Owner is back",
    body: "No change.",
    needs: "nothing",
  });
  assert.equal(lead.inbox.length, 0);

  const answer = await supervisor.mail({
    to: lead.agent.id,
    signal: "STOP",
    subject: "STOP: STOP: the Owner ended the run",
    body: "Commit nothing more. Reply with the state of each task.",
    needs: "reply",
  });
  assert.match(answer, /"state":"its running turn was ended".*"stopped_with_it":\["peer \[Peer\] store"\]\}$/);
  assert.deepEqual(how[lead.agent.id], ["now"]);
  assert.match(lead.inbox[0], /from="owner" subject="STOP: the Owner ended the run"/);
  assert.deepEqual(noteOf(lead.inbox[0]), {
    said: "the seat above you stopped this work; the turn you were in was ended to bring you this",
    stopped: ["peer peer-sto: store"],
  });
  assert.deepEqual(how[writer.agent.id], ["now"]);
  assert.deepEqual(writer.inbox, [
    "Stop where you are: leave the tree as it is, start nothing new, and tell me what is finished, what is half-done and where it lies.",
  ]);
  assert.equal(resting.inbox.length, 0);

  await assert.rejects(
    lead.mail({ to: "owner", signal: "STOP", subject: "this plan is wrong", body: "See the trace." }),
    /"code":"SIGNAL_OFF_ROUTE"/,
  );
});

const DRAWN = /^\p{Lu}\w*(?: \d+)?, /u;

/** The room's note on a delivered mail: what it says, and the seats it names as stopped with it, each without the name it drew, which a test cannot know, and marked where it is named without one. */
function noteOf(delivered: string): { said: string; stopped: string[] } | null {
  const note = /\snote="([^"]*)"/.exec(delivered)?.[1];
  if (note === undefined) return null;
  const [said, named] = note.split(/(?:^|; )the room stopped with it the seats at work under you: /);
  const stopped = (named ?? "")
    .split("; ")
    .filter(Boolean)
    .map((label) => (DRAWN.test(label) ? label.replace(DRAWN, "") : `no name: ${label}`))
    .sort();
  return { said, stopped };
}

test("a STOP from a Lead to its Peer in a turn ends that turn, and the Peer reads only the Lead's words", async () => {
  const lead = await seat("lead-plain", "claude-lead", null, "[Lead] stream");
  const writer = await seat("peer-plain", "claude-peer", lead.agent.id, "[Peer] store");
  Object.assign(agents[writer.agent.id], { current: () => ({ status: "running" }) });
  await call("agent.turn.before", { agent: writer.agent, turnId: "t1", turn: turnOf("t1") }, context);

  const answer = await lead.mail({
    to: writer.agent.id,
    signal: "STOP",
    subject: "halt",
    body: "Stop the store work.",
  });
  assert.match(answer, /"state":"its running turn was ended"/);
  assert.deepEqual(writer.inbox, ["halt\n\nStop the store work."]);
});

test("a STOP to a seat at rest says nothing of a turn, and names no seat when none under it was at work; its receipt says the same", async () => {
  const supervisor = await seat("sup-rest", "claude-supervisor", null, "[Supervisor] law");
  const lead = await seat("lead-rest", "claude-lead", supervisor.agent.id, "[Lead] stream");
  await seat("peer-rest", "claude-peer", lead.agent.id, "[Peer] bench");

  const answer = await supervisor.mail({ to: lead.agent.id, signal: "STOP", subject: "halt", body: "Stop." });
  assert.match(answer, /"state":"it was at rest","note":"a stop order: your text opens its next turn"\}$/);
  assert.match(lead.inbox[0], /from="owner" subject="STOP: halt"/);
  assert.deepEqual(noteOf(lead.inbox[0]), { said: "the seat above you stopped this work", stopped: [] });
});

test("a STOP to a seat at rest with seats at work under it names each to it, and each one under that knows the room is told of its own; a Peer is told as before", async () => {
  const hq = await seat("hq-stop", "claude-hq", null, "HQ Supervisor", join(ROOM_HOME, "hq-seatwork"));
  const supervisor = await seat("sup-deep", "claude-supervisor", hq.agent.id, "[Supervisor] law");
  const leading = await seat("lead-deep-a", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const alone = await seat("lead-deep-b", "claude-lead", supervisor.agent.id, "[Lead] bench");
  const writer = await seat("peer-deep", "claude-peer", leading.agent.id, "[Peer] store");
  for (const who of [leading, alone, writer]) {
    Object.assign(agents[who.agent.id], { current: () => ({ status: "running" }) });
    await call("agent.turn.before", { agent: who.agent, turnId: "t1", turn: turnOf("t1") }, context);
  }

  const answer = JSON.parse(
    await hq.mail({ to: supervisor.agent.id, signal: "STOP", subject: "halt", body: "Stop the project." }),
  );
  assert.equal(answer.state, "it was at rest");
  assert.deepEqual(answer.stopped_with_it.sort(), ["lead [Lead] bench", "lead [Lead] stream", "peer [Peer] store"]);
  assert.match(supervisor.inbox[0], /subject="STOP: halt"/);
  assert.deepEqual(noteOf(supervisor.inbox[0]), {
    said: "the seat above you stopped this work",
    stopped: ["lead lead-dee: bench", "lead lead-dee: stream", "peer peer-dee: store"],
  });
  assert.match(leading.inbox[0], /from="room" subject="STOP: the work above you was stopped"/);
  assert.equal(leading.inbox[0].match(/<mail /g)?.length, 1, "a seat stopped in its turn is sent its stop once");
  assert.deepEqual(noteOf(leading.inbox[0]), { said: "", stopped: ["peer peer-dee: store"] });
  assert.match(alone.inbox[0], /from="room" subject="STOP: the work above you was stopped"/);
  assert.equal(noteOf(alone.inbox[0]), null);
  assert.deepEqual(writer.inbox, [
    "Stop where you are: leave the tree as it is, start nothing new, and tell me what is finished, what is half-done and where it lies.",
  ]);
});

test("a STOP tells a seat at rest under the stopped one that has seats of its own stopped without starting its turn, and it reads that with the report that opens its next; a seat at rest with none of its own stopped is told nothing", async () => {
  const hq = await seat("hq-told", "claude-hq", null, "HQ Supervisor", join(ROOM_HOME, "hq-seatwork"));
  const supervisor = await seat("sup-told", "claude-supervisor", hq.agent.id, "[Supervisor] law");
  const resting = await seat("lead-told-a", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const quiet = await seat("lead-told-b", "claude-lead", supervisor.agent.id, "[Lead] bench");
  const writer = await seat("peer-told-a", "claude-peer", resting.agent.id, "[Peer] store");
  await seat("peer-told-b", "claude-peer", quiet.agent.id, "[Peer] bench");
  Object.assign(agents[writer.agent.id], { current: () => ({ status: "running" }) });

  const answer = JSON.parse(
    await hq.mail({ to: supervisor.agent.id, signal: "STOP", subject: "halt", body: "Stop the project." }),
  );
  assert.deepEqual(answer.stopped_with_it, ["peer [Peer] store"]);
  assert.equal(writer.inbox.length, 1, "the seat at work was stopped");
  assert.equal(resting.inbox.length, 0, "no turn of the seat at rest was started");

  await endTurn(writer, [{ type: "assistant_message", text: "store.ts is half written; nothing committed." }]);
  assert.equal(resting.inbox.length, 1, "the report opened one turn");
  const mails = resting.inbox[0].match(/<mail [\s\S]*?\n<\/mail>/g) ?? [];
  assert.equal(mails.length, 2);
  assert.match(
    mails.find((one) => one.includes('from="room"')) ?? "",
    /^<mail [^>]*from="room" subject="STOP: the work above you was stopped"[^>]*>\nThis work was stopped\. Start nothing new on it, and take up nothing your seats report as half-done\. Your Owner writes next\.\n<\/mail>$/,
  );
  assert.deepEqual(noteOf(mails.find((one) => one.includes('from="room"')) ?? ""), {
    said: "",
    stopped: ["peer peer-tol: store"],
  });
  assert.ok(
    mails.some((one) => one.includes("store.ts is half written")),
    "with the report that opened the turn",
  );
  assert.equal(quiet.inbox.length, 0);
  // a word that starts no turn would ride with the next mail that does
  await supervisor.mail({ to: quiet.agent.id, subject: "the bench", body: "Hold the bench work.", needs: "nothing" });
  assert.equal(quiet.inbox.length, 1);
  assert.doesNotMatch(quiet.inbox[0], /from="room"/);
});

test("a STOP to seats held between turns by work they left running tells none of them, nor its sender, that a turn was ended; a Peer is told as before", async () => {
  const hq = await seat("hq-held", "claude-hq", null, "HQ Supervisor", join(ROOM_HOME, "hq-seatwork"));
  const supervisor = await seat("sup-held", "claude-supervisor", hq.agent.id, "[Supervisor] law");
  const lead = await seat("lead-held", "claude-lead", supervisor.agent.id, "[Lead] soak");
  const writer = await seat("peer-held", "claude-peer", lead.agent.id, "[Peer] soak");
  for (const [who, said] of [
    [writer, "Started the soak in the background."],
    [lead, "The Peer runs the soak."],
    [supervisor, "The Lead has the soak."],
  ] as const) {
    inBackground(who);
    await endTurn(who, [{ type: "assistant_message", text: said }]);
  }

  const answer = JSON.parse(
    await hq.mail({ to: supervisor.agent.id, signal: "STOP", subject: "halt", body: "Stop the project." }),
  );
  assert.equal(answer.state, "it was between turns, held by work it left running");
  const order = supervisor.inbox.at(-1) ?? "";
  assert.match(order, /subject="STOP: halt"/);
  assert.deepEqual(noteOf(order), {
    said: "the seat above you stopped this work; you were between turns, held by work you left running",
    stopped: ["lead lead-hel: soak", "peer peer-hel: soak"],
  });
  const toLead = lead.inbox.at(-1) ?? "";
  assert.match(
    toLead,
    /from="room" subject="STOP: the work above you was stopped"[^>]*>\nThis work was stopped while you were between turns, held by work you left running\. Stop where you are: leave the tree as it is, start nothing new, and end your turn with what is finished, what is half-done and where it lies\. Your Owner writes next\.\n<\/mail>$/,
  );
  assert.deepEqual(noteOf(toLead), { said: "", stopped: ["peer peer-hel: soak"] });
  assert.equal(
    writer.inbox.at(-1),
    "Stop where you are: leave the tree as it is, start nothing new, and tell me what is finished, what is half-done and where it lies.",
  );
});

test("a STOP that lands after a seat's turn ended and before its finish, while the app already runs its next turn, tells the reader, a seat under and the sender of a turn, not of a hold; a seat under held in the same call is told of its hold", async () => {
  const hq = await seat("hq-next", "claude-hq", null, "HQ Supervisor", join(ROOM_HOME, "hq-seatwork"));
  const supervisor = await seat("sup-next", "claude-supervisor", hq.agent.id, "[Supervisor] law");
  const lead = await seat("lead-next", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const held = await seat("lead-next-held", "claude-lead", supervisor.agent.id, "[Lead] soak");
  inBackground(held);
  await endTurn(held, [{ type: "assistant_message", text: "The soak runs in the background." }]);
  for (const [who, said] of [
    [lead, "The Peer has the store."],
    [supervisor, "The Lead has the store."],
  ] as const) {
    // the turn's end is heard and its finish not yet: the seat stays at work in the room's record
    inBackground(who);
    await endTurn(who, [{ type: "assistant_message", text: said }]);
    // the fork's manager opens the next turn when the provider accepts it (agent-manager.ts openActiveTurn), before its hook reaches the room: read from the fork's code, not a recording
    Object.assign(agents[who.agent.id], {
      current: () => ({ status: "running", activeTurn: { turnId: "next", startedAt: new Date().toISOString() } }),
    });
  }

  const answer = JSON.parse(
    await hq.mail({ to: supervisor.agent.id, signal: "STOP", subject: "halt", body: "Stop the project." }),
  );
  assert.equal(answer.state, "its running turn was ended");
  assert.equal(
    noteOf(supervisor.inbox.at(-1) ?? "")?.said,
    "the seat above you stopped this work; the turn you were in was ended to bring you this",
  );
  assert.match(
    lead.inbox.at(-1) ?? "",
    /from="room" subject="STOP: the work above you was stopped"[^>]*>\nThis work was stopped, and your running turn was ended for it\. /,
  );
  assert.match(
    held.inbox.at(-1) ?? "",
    />\nThis work was stopped while you were between turns, held by work you left running\. /,
  );
});

test("a seat not at work is told of the stop before the seats under it are stopped, so a report that comes while a later stop is still being handed carries the room's word", async () => {
  const hq = await seat("hq-first", "claude-hq", null, "HQ Supervisor", join(ROOM_HOME, "hq-seatwork"));
  const supervisor = await seat("sup-first", "claude-supervisor", hq.agent.id, "[Supervisor] law");
  const resting = await seat("lead-first", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const peers = [
    await seat("peer-first-a", "claude-peer", resting.agent.id, "[Peer] store"),
    await seat("peer-first-b", "claude-peer", resting.agent.id, "[Peer] bench"),
  ];
  // as the fork's plugin delivery is read (not recorded): a `now` answers once the turn it starts has begun (deliverNow), the room awaits each stop in turn, and a slow start (a Codex turn/start) keeps the second waiting
  const late = deferred();
  const handed: TestSeat[] = [];
  for (const peer of peers) {
    await call("agent.turn.before", { agent: peer.agent, turnId: "t1", turn: turnOf("t1") }, context);
    Object.assign(agents[peer.agent.id], {
      deliver: async (text: string, options: { messageId: string }) => {
        peer.inbox.push(text);
        handed.push(peer);
        if (handed.length > 1) await late.promise;
        return { messageId: options.messageId, status: "dispatched" };
      },
    });
  }

  const stopping = hq.mail({ to: supervisor.agent.id, signal: "STOP", subject: "halt", body: "Stop the project." });
  await until("both stops handed", () => handed.length === 2);
  await endTurn(handed[0], [{ type: "assistant_message", text: "Half of it is written; nothing committed." }]);
  assert.equal(resting.inbox.length, 1, "the report opened one turn");
  assert.match(resting.inbox[0], /Half of it is written/);
  assert.match(resting.inbox[0], /from="room" subject="STOP: the work above you was stopped"/);
  late.resolve();
  await stopping;
});

test("seatwork_seats shows an orchestrating seat every open seat under it: its state, its context, its cost, its last signal, its rounds and what it owes", async () => {
  const lead = await seat("lead-view", "claude-lead", null, "[Lead] stream");
  const writer = await seat("peer-view-a", "claude-peer", lead.agent.id, "[Peer] store");
  const scout = await seat("peer-view-b", "claude-peer", lead.agent.id, "[Peer] scout-01", PROJECT, "scout");
  const gone = await seat("peer-view-c", "claude-peer", lead.agent.id, "[Peer] bench");
  await handsIn(writer, "CANDIDATE abc1\nfirst try");
  await lead.mail({
    to: writer.agent.id,
    signal: "REJECT",
    subject: "abc1: two repairs",
    body: "Repair.",
    needs: "nothing",
  });
  await lead.mail({
    to: writer.agent.id,
    subject: "which fixture?",
    body: "Name it.",
    needs: "reply",
  });
  Object.assign(agents[writer.agent.id], {
    current: () => ({ status: "running", lastUsage: { contextWindowUsedTokens: 267_241, totalCostUsd: 6.133 } }),
  });
  Object.assign(agents[scout.agent.id], { current: () => ({ status: "idle", pendingPermissions: [{}] }) });
  Object.assign(agents[gone.agent.id], { current: () => ({ status: "idle", archivedAt: "2026-10-13T12:00:00Z" }) });

  const view = await lead.call("seatwork_seats", {});
  // each Peer is shown by the name it drew, which the test cannot know
  const [head, ...lines] = view.split("\n").map((line) => line.replace(/^(- peer) \p{Lu}\w*(?: \d+)? /u, "$1 "));
  assert.match(head, /^2 open seats under you, 1 at work\b/);
  assert.equal(lines.length, 2, "the archived seat is not shown");
  const fields = lines.map((line) => line.split(" · "));
  assert.deepEqual(fields[0].slice(0, 3), ["- peer [Peer] store", "peer-view-a", "at work"]);
  for (const [field, shown] of [
    ["context", /^context 267K tokens$/],
    ["cost", /^\$6\.13$/],
    ["rounds", /^1 rejection\b/],
    ["what it owes", /^owes an answer\b/],
  ] as const)
    assert.ok(
      fields[0].some((one) => shown.test(one)),
      `the writer's ${field} is shown: ${lines[0]}`,
    );
  assert.deepEqual(fields[1], ["- peer [Peer] scout-01", "peer-view-b", "waiting for a permission"]);
});

test("the reviewers a Lead launched in one turn report together: the Lead is woken once, by the last of them", async () => {
  const lead = await seat("lead-gate", "claude-lead", null, "[Lead] stream");
  const lens = await seat(
    "lens-gate",
    "codex-peer",
    lead.agent.id,
    "[Peer:search] abc1: correctness",
    PROJECT,
    "search",
  );
  const review = await seat("peer-gate-r", "claude-peer", lead.agent.id, "[Peer:review] abc1", PROJECT, "review");
  const scout = await seat("peer-gate-s", "claude-peer", lead.agent.id, "[Peer] scout-01 closure", PROJECT, "scout");
  const writer = await seat("peer-gate-w", "claude-peer", lead.agent.id, "[Peer] store");
  await turnEnds(lens, "REVIEW\nACCEPTABLE: holds");
  await turnEnds(review, "REVIEW\nNOT YET: one case");
  assert.equal(lead.inbox.length, 0);
  await turnEnds(scout, "REVIEW\ntwo findings");
  assert.equal(lead.inbox.length, 1);
  assert.equal(mails(lead.inbox[0]), 3);
  assert.match(
    lead.inbox[0],
    /subject="REVIEW from peer \[Peer:search\] abc1: correctness"[^>]*note="held for the 2 others of its review round">\n/,
  );
  assert.match(
    lead.inbox[0],
    /subject="REVIEW from peer \[Peer\] scout-01 closure" needs="nothing" thread="m\d+" note="this round's 3 answers came from these model families: [^"]*">\n/,
  );

  // a writer is no reviewer: its candidate waits for nobody
  await handsIn(writer, "CANDIDATE abc2\ndone");
  assert.equal(lead.inbox.length, 2);
});

test("a Supervisor's view of its Lead counts the reports held for the Lead's round, apart from the mail waiting for it", async () => {
  const supervisor = await seat("sup-held", "claude-supervisor", null, "[Supervisor] held");
  const lead = await seat("lead-held", "claude-lead", supervisor.agent.id, "[Lead] held");
  const first = await seat(
    "peer-held-a",
    "claude-peer",
    lead.agent.id,
    "[Peer:review] abc1: correctness",
    PROJECT,
    "review",
  );
  await seat("peer-held-b", "claude-peer", lead.agent.id, "[Peer:review] abc1: compatibility", PROJECT, "review");
  await turnEnds(first, "REVIEW\nACCEPTABLE: holds");
  assert.equal(lead.inbox.length, 0, "held for the other reviewer");
  const view = await supervisor.call("seatwork_seats", {});
  const line = view.split("\n").find((one) => one.includes("lead-held"))!;
  assert.match(line, / · 1 report held for a round, due in \d+ min$/);
  assert.doesNotMatch(line, /mails? held for it/, "a held report is not mail waiting for the seat");
});

test("the last answer of a round says which model families its answers came from, whatever their briefs ask", async () => {
  const brief = (question: string) =>
    [
      "Outcome: decide the store's layout before any code.",
      "Write scope: none, the seat reads only",
      "Non-goals: no change to the CLI or its flags",
      "Acceptance evidence: a REVIEW with a position and its reasons",
      `Question: ${question}`,
    ].join("\n");
  const answers = (who: TestSeat, question: string) =>
    endTurn(who, [
      { type: "user_message", text: brief(question) },
      { type: "assistant_message", text: "REVIEW\nposition: one log" },
    ]);
  const lead = await seat("lead-family", "claude-lead", null, "[Lead] stream");
  const lenses = [
    await seat("family-a", "claude-peer", lead.agent.id, "[Peer:review] layout", PROJECT, "review"),
    await seat("family-b", "claude-peer", lead.agent.id, "[Peer:review] layout", PROJECT, "review"),
    await seat("family-c", "codex-peer", lead.agent.id, "[Peer:review] layout", PROJECT, "review"),
  ];
  const questions = ["one log with offsets?", "how are records compacted?", "what does a crash leave behind?"];
  for (const [i, lens] of lenses.entries()) await answers(lens, questions[i]);
  assert.equal(lead.inbox.length, 1);
  assert.equal(
    lead.inbox[0].match(/this round's 3 answers came from these model families: anthropic 2, openai 1/g)?.length,
    1,
  );
  assert.doesNotMatch(lead.inbox[0], /one question/, "briefs that ask different questions were read as one");

  const other = await seat("lead-family-2", "claude-lead", null, "[Lead] stream");
  const mixed = [
    await seat("family-d", "claude-peer", other.agent.id, "[Peer:review] layout", PROJECT, "review"),
    await seat("family-e", "codex-peer", other.agent.id, "[Peer:review] layout", PROJECT, "review"),
  ];
  await answers(mixed[0], questions[0]);
  assert.equal(other.inbox.length, 0);
  await answers(mixed[1], questions[0]);
  assert.equal(other.inbox.length, 1);
  assert.match(other.inbox[0], /this round's 2 answers came from these model families: anthropic 1, openai 1/);
});

test("a copy of a writer's candidate is asked for by its Owner or a seat beside it under that Owner, and by no other seat", async () => {
  const supervisor = await seat("sup-copy", "claude-supervisor", null, "[Supervisor] copy");
  const lead = await seat("lead-copy", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const beside = await seat("lead-copy-b", "claude-lead", supervisor.agent.id, "[Lead] beside");
  const writer = await seat("peer-copy-w", "claude-peer", lead.agent.id, "[Peer] store");
  const other = await seat("lead-copy-2", "claude-lead", null, "[Lead] other");
  // no seat committed anything: a seat let through reaches the copy's own answer, that there is nothing to copy
  for (const [asker, of] of [
    [lead, writer],
    [beside, lead],
  ])
    assert.match(
      await asker.call("seatwork_acceptance", { seat: of.agent.id }),
      new RegExp(`^${of.agent.id} has no commit past its start yet: there is nothing to copy`),
    );
  assert.match(
    await other.call("seatwork_acceptance", { seat: writer.agent.id }).catch((error: Error) => error.message),
    /"code":"NOT_YOUR_SEAT"/,
  );
});

test("a reviewer archived before its report holds its round back no longer", async () => {
  const lead = await seat("lead-gate2", "claude-lead", null, "[Lead] stream");
  const first = await seat(
    "lens-gate2-a",
    "codex-peer",
    lead.agent.id,
    "[Peer:review] abc1: correctness",
    PROJECT,
    "review",
  );
  const second = await seat(
    "lens-gate2-b",
    "claude-peer",
    lead.agent.id,
    "[Peer:review] abc1: compatibility",
    PROJECT,
    "review",
  );
  await turnEnds(first, "REVIEW\nACCEPTABLE");
  assert.equal(lead.inbox.length, 0);
  await call("agent.archive.after", { agent: second.agent, archivedAt: new Date().toISOString() }, context);
  assert.equal(lead.inbox.length, 1);
  assert.match(lead.inbox[0], /subject="REVIEW from peer \[Peer:review\] abc1: correctness/);
});

test("a turn that fails on the model service is not reported: the room resumes the seat, and tells the Owner when its tries are used or the account is refused", async () => {
  const lead = await seat("lead-recover", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-recover", "claude-peer", lead.agent.id, "[Peer] store");
  const other = await seat("peer-recover-b", "claude-peer", lead.agent.id, "[Peer] bench");
  const fails = (who: TestSeat, message: string) => turnEnds(who, "", { kind: "failed", error: { message } });

  await fails(peer, "API Error: 529 Overloaded");
  assert.equal(lead.inbox.length, 0);
  assert.match(
    await lead.call("seatwork_seats", {}),
    /- peer \w+(?: \d+)? \[Peer\] store · peer-recover · its last turn failed on a service error; the room resumes it at \d{4}-\d\d-\d\d \d\d:\d\d UTC, try 1 of 3\n/,
  );
  await fails(peer, "API Error: 529 Overloaded");
  await fails(peer, "socket hang up");
  assert.equal(lead.inbox.length, 0);
  await fails(peer, "socket hang up");
  assert.equal(lead.inbox.length, 1);
  assert.match(
    lead.inbox[0],
    /from="\w+(?: \d+)?, peer peer-rec[^"]*" subject="FAILED: socket hang up"[^>]*note="the seat's turn failed, and again after the room's 3 tries; its work is stopped: a mail to it starts it again, or archive it and brief a new seat">\n/,
  );

  // a quota is waited out, the seat above told once; an account the service refuses is the Owner's at once
  await fails(other, "You've hit your session limit · resets 10:10pm (Asia/Ho_Chi_Minh)");
  assert.equal(lead.inbox.length, 2);
  assert.match(lead.inbox[1], /subject="QUOTA: [^"]*: out of quota, the room waits for it"/);
  assert.match(
    await lead.call("seatwork_seats", {}),
    /peer-recover-b · out of quota; the room (?:looks at its quota again|resumes it) at \d{4}-\d\d-\d\d \d\d:\d\d UTC; its failure named \d{4}-\d\d-\d\d \d\d:\d\d UTC/,
  );
  await fails(other, "Invalid API key");
  assert.equal(lead.inbox.length, 3);
  assert.match(
    lead.inbox[2],
    /subject="FAILED: Invalid API key"[^>]*note="the seat's turn failed; its work is stopped: a mail to it starts it again, or archive it and brief a new seat">\n/,
  );
});

test("seatwork_seats shows a seat the app closed while it rested as at rest, and one closed or reloaded with its last turn failed as failed", async () => {
  const lead = await seat("lead-closed", "claude-lead", null, "[Lead] stream");
  const resting = await seat("peer-closed-rest", "claude-peer", lead.agent.id, "[Peer] store");
  const closedFailed = await seat("peer-closed-failed", "claude-peer", lead.agent.id, "[Peer] bench");
  const reloadedFailed = await seat("peer-reloaded-failed", "claude-peer", lead.agent.id, "[Peer] docs");
  const shown = (who: TestSeat, status: string, lastError?: string) => {
    const handle = agents[who.agent.id] as { current: () => object };
    const before = handle.current;
    handle.current = () => ({ ...before(), status, ...(lastError ? { lastError } : {}) });
  };
  shown(resting, "closed");
  shown(closedFailed, "closed", "Process exited with code 1");
  shown(reloadedFailed, "idle", "socket hang up");

  const seats = await lead.call("seatwork_seats", {});
  assert.match(seats, /peer-closed-rest · at rest/);
  assert.match(seats, /peer-closed-failed · its last turn failed: Process exited with code 1/);
  assert.match(seats, /peer-reloaded-failed · its last turn failed: socket hang up/);
});

test("seatwork_rotate replaces a seat with a fresh one: its handoff and brief start the successor, its seats and task go over, it is archived", async () => {
  const supervisor = await seat("sup-rot", "claude-supervisor", null, "[Supervisor] law");
  const lead = await seat("lead-rot", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const peer = await seat("peer-rot", "claude-peer", lead.agent.id, "[Peer] store");
  const starts = startsSeats();
  let archived = false;
  const state = { status: "idle", provider: "claude-lead", model: "claude-opus-5-5", cwd: PROJECT };
  Object.assign(agents[lead.agent.id], {
    current: () => ({
      ...state,
      thinkingOptionId: "medium",
      ...(archived ? { archivedAt: "x" } : {}),
    }),
    archive: async () => void (archived = true),
  });
  hasTimeline(lead, [prompt(BRIEF)]);
  const { sent: noted } = JSON.parse(
    await supervisor.mail({
      to: lead.agent.id,
      subject: "the store's format is settled",
      body: "Offsets stay 32-bit.",
      needs: "nothing",
      priority: "fyi",
    }),
  ) as { sent: number };

  assert.match(
    await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id, why: "346K tokens of context" }),
    /^asked lead lead-rot for its handoff\. When it answers, the room starts its successor/,
  );
  assert.match(
    lead.inbox.at(-1)!,
    /from="room" subject="HANDOFF: [^"]*"[^>]*>\nA fresh seat will continue your work \(346K tokens of context\)\. Nothing about the work changes, and nothing you did is lost\.\n[\s\S]*\nBLOCKERS: /,
  );

  await turnEnds(
    lead,
    "HANDOFF\n**CURRENT TASK:** the store's fourth round\nPROGRESS: done 2ea3368; to do: mixed-state reads\nKEY DECISIONS: a log with offset indexes\nACTIVE FILES: src/store.js, uncommitted\nBLOCKERS: none",
  );
  assert.equal(starts.length, 1);
  const created = starts.map((one) => one.request);
  const successor = starts[0].seat;
  assert.deepEqual(created[0].config, {
    provider: "claude-lead/claude-opus-5-5",
    thinkingOptionId: "medium",
  });
  assert.deepEqual(
    [created[0].parent, created[0].title, created[0].cwd],
    [supervisor.agent.id, "[Lead] stream (2)", PROJECT],
  );
  assert.match(
    created[0].prompt!,
    /^You continue the work of a seat that was replaced\. Nothing else changed: its brief stands, and the tree is as that seat left it\.\n\n## The brief in force\n[\s\S]*Outcome: [\s\S]*## The handoff\nHANDOFF\n\*\*CURRENT TASK:\*\* the store's fourth round\n[\s\S]*BLOCKERS: none\n[\s\S]*trust the tree/,
  );
  assert.match(
    created[0].prompt!,
    /## The mail threads it was in[^\n]*\n- m\d+: 1 mail, the last #\d+ "HANDOFF: write your handoff[^"]*" from room\.\n/,
  );
  for (const folder of ["handoffs", "mail"])
    assert.ok(!created[0].prompt!.includes(join(ROOM_HOME, folder)), `the successor was pointed into ${folder}`);
  assert.deepEqual(readdirSync(join(ROOM_HOME, "handoffs")).filter((name) => name.endsWith(".md")).length, 1);
  assert.equal(archived, true);
  // the old seat's reply is in the handoff file, not in its Owner's mail; the notice waits for the next mail
  assert.equal(supervisor.inbox.length, 0);
  const rotated = await supervisor.held();
  assert.match(
    rotated,
    new RegExp(`ROTATED: lead \\[Lead\\] stream continues in a fresh seat[\\s\\S]*\\(${successor!.agent.id}\\)`),
  );
  assert.ok(!rotated.includes(join(ROOM_HOME, "handoffs")), "the seat above was pointed into the handoffs");
  assert.deepEqual(peer.inbox, [], "a Peer that knows no Owner was told of a new one");
  await turnEnds(peer, "Seconds or minutes?");
  assert.match(successor!.inbox.at(-1)!, /subject="reply: peer[\s\S]*Seconds or minutes\?/);
  // the successor reads by its number a mail its predecessor read, which asked nothing and stayed
  assert.match(await successor!.call("seatwork_inbox", { id: noted }), /subject="the store's format is settled"/);
});

test("a Peer replaced is asked for its handoff, and its successor started, in its Owner's voice", async () => {
  const lead = await seat("lead-rot-p", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-rot-p", "claude-peer", lead.agent.id, "[Peer] store");
  const starts = startsSeats();
  Object.assign(agents[peer.agent.id], {
    current: () => ({ status: "idle", provider: "claude-peer", model: "claude-sonnet-5-5", cwd: PROJECT }),
    archive: async () => {},
  });
  hasTimeline(peer, [prompt(BRIEF)]);

  await lead.call("seatwork_rotate", { agent_id: peer.agent.id, why: "the owner asked for another model" });
  assert.match(
    peer.inbox[0],
    /^I am moving this work to a fresh session \(the owner asked for another model\)\. Nothing about the work changes, and nothing you did is lost\.\n[\s\S]*\nBLOCKERS: /,
  );
  assert.doesNotMatch(peer.inbox[0], /<mail|\bseat\b|\broom\b|\bOwner\b|successor/);

  await turnEnds(
    peer,
    "HANDOFF\nCURRENT TASK: the store\nPROGRESS: done 2ea3368; to do: reads\nKEY DECISIONS: a log\nACTIVE FILES: src/store.js\nBLOCKERS: none",
  );
  assert.equal(starts.length, 1);
  const created = starts.map((one) => one.request);
  assert.match(
    created[0].prompt!,
    /^You continue work begun in an earlier session\. Nothing else changed: my request stands, and the tree is as that session left it\.\n\n## My request\nProject: [\s\S]*## The handoff/,
  );
  // the brief is the Lead's own words; what the room wrote around it names nothing of the room
  assert.doesNotMatch(created[0].prompt!.replace(BRIEF, ""), /\bseat\b|\broom\b|\bOwner\b|mail threads|seatwork_/);

  const other = await seat("peer-rot-q", "claude-peer", lead.agent.id, "[Peer] reads");
  await lead.call("seatwork_rotate", { agent_id: other.agent.id });
  assert.match(
    other.inbox[0],
    /^I am moving this work to a fresh session\. Nothing about the work changes, and nothing you did is lost\.\n/,
  );
});

test("a seat's reply to a handoff request is its handoff in its own words, headings or none; a turn that failed leaves the seat, and whoever asked is told", async () => {
  const supervisor = await seat("sup-rot2", "claude-supervisor", null, "[Supervisor] law");
  const lead = await seat("lead-rot2", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const stays = await seat("lead-rot3", "claude-lead", supervisor.agent.id, "[Lead] other");
  const starts = startsSeats();
  const prompts = () => starts.map((one) => one.request.prompt);
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  assert.match(
    lead.inbox.at(-1)!,
    /subject="HANDOFF: [^"]*"[^>]*>\nA fresh seat will continue your work\. Nothing about the work changes, and nothing you did is lost\.\n/,
  );
  assert.match(
    await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id }),
    /was already asked for its handoff/,
  );
  const words =
    "I am in the middle of the review of the store: rounds one to three are done, the fourth reads mixed states.";
  await turnEnds(lead, words);
  assert.equal(prompts().length, 1);
  assert.ok(prompts()[0].includes(`## The handoff\n${words}\n`), "the successor reads the reply as the seat wrote it");

  await supervisor.call("seatwork_rotate", { agent_id: stays.agent.id });
  await turnEnds(stays, "", { kind: "failed", error: { message: "socket hang up" } });
  assert.equal(prompts().length, 1);
  assert.match(
    supervisor.inbox.join("\n"),
    /subject="ROTATION FAILED: lead \[Lead\] other stays as it is[\s\S]*its turn failed before it wrote a handoff/,
  );
});

test("every turn of a Peer goes up to its Lead as a reply in its own words, and nothing is sent back to the Peer", async () => {
  const repo = gitRepo("eyes-repo", { "src/store.js": "export const store = 1;\n" });
  const lead = await seat("lead-eyes", "claude-lead", null, "[Lead] stream", repo);
  const peer = await seat("peer-eyes", "claude-peer", lead.agent.id, "[Peer] store", repo);
  const scout = await seat("peer-eyes-s", "claude-peer", lead.agent.id, "[Peer] scout-01 closure", repo, "scout");
  await startsNoted(lead.agent.id, peer.agent.id, scout.agent.id);

  await handsIn(peer, "abc1: the store holds.", repo);
  assert.deepEqual(peer.inbox, [], "the room sent the Peer something of its own");
  assert.equal(lead.inbox.length, 1);
  assert.match(lead.inbox[0], /subject="reply: peer [^"]*"[^>]*>\nabc1: the store holds\./);

  await lead.mail({
    to: peer.agent.id,
    signal: "REJECT",
    subject: "abc1: one repair",
    body: "Repair it.",
    needs: "reply",
  });
  await handsIn(peer, "abc2: repaired.", repo);
  assert.equal(lead.inbox.length, 2);
  assert.match(lead.inbox[1], /\nabc2: repaired\./);

  // a reviewer's turn comes as a REVIEW
  await turnEnds(peer, "Which unit?");
  assert.equal(lead.inbox.length, 3);
  assert.match(lead.inbox[2], /subject="reply: peer [^"]*" needs="reply" thread="m\d+">\nWhich unit\?/);
  await turnEnds(scout, "Two findings.");
  assert.equal(lead.inbox.length, 4);
  assert.match(lead.inbox[3], /subject="REVIEW from peer/);
});

test("a Peer's reply goes up under the REPLY signal, whatever its title holds, and a Codex Peer's in its own words, without the rule Paseo sets between its messages", async () => {
  const lead = await seat("lead-reply-signal", "claude-lead", null, "[Lead] stream");
  const writer = await seat("peer-reply-signal", "codex-peer", lead.agent.id, "[Peer] Add variance to stats");
  const judge = await seat(
    "peer-reply-arch",
    "claude-peer",
    lead.agent.id,
    "[Peer:arch] Judge the variance algorithm",
    PROJECT,
    "arch",
  );
  // Paseo's Codex agent opens each message of a turn after its first with a Markdown rule
  await endTurn(writer, [
    { type: "assistant_message", text: "I'll write variance with its tests." },
    { type: "assistant_message", text: "\n\n---\n\nCommitted 5f6330a on seatwork/sw-3id.1." },
  ]);
  assert.match(lead.inbox[0], /">\nCommitted 5f6330a on seatwork\/sw-3id\.1\.\n<\/mail>$/);
  await turnEnds(judge, "## What I would ship\n\nShifted two-pass.");
  const replies = await lead.call("seatwork_inbox", { view: "all", signal: "REPLY" });
  assert.equal(replies.split("\n").length, 2, replies);
  assert.match(replies, /Add variance to stats/);
  assert.match(replies, /Judge the variance algorithm/);
});

test("a seat's ended turn is kept in the record: another seat finds it and reads around it", async () => {
  const lead = await seat("lead-record", "claude-lead", null, "[Lead] record");
  const peer = await seat("peer-record", "claude-peer", lead.agent.id, "[Peer] record");
  await startTurn(peer, "turn-r");
  await endTurn(
    peer,
    [
      { type: "user_message", text: "Fix the flaky session refresh" },
      {
        type: "tool_call",
        callId: "1",
        name: "Skill",
        status: "completed",
        error: null,
        detail: { type: "plain_text", label: "debugging" },
      },
      {
        type: "tool_call",
        callId: "2",
        name: "Bash",
        status: "completed",
        error: null,
        detail: { type: "shell", command: "npm test", exitCode: 1, output: "session refresh: timeout" },
      },
      { type: "assistant_message", text: "The refresh timer raced the logout; fixed with a lock." },
    ],
    "turn-r",
  );
  const found = JSON.parse(
    await lead.call("seatwork_knowledge", { do: "search", q: "refresh race", also: ["session timeout"] }),
  );
  assert.ok(found.hits.length >= 2, JSON.stringify(found));
  const failed = found.hits.find((hit: { kind: string }) => hit.kind === "shell");
  assert.equal(failed.exitCode, 1);
  const around = JSON.parse(
    await lead.call("seatwork_knowledge", { do: "expand", address: failed.address, around: 1 }),
  );
  assert.deepEqual(
    around.entries.map((entry: { kind: string }) => entry.kind),
    ["tool", "shell", "say"],
  );
  assert.equal(around.entries[0].text, "Skill debugging");
  const refused = await lead.call("seatwork_knowledge", { do: "search" }).then(
    () => "",
    (error: Error) => error.message,
  );
  assert.equal(JSON.parse(refused).error.code, "BAD_REQUEST");
});

test("what another seat sent a seat through Paseo is kept as that seat's words, its brief as the brief, and never as the person's", async () => {
  const hq = await seat("hq-sender", "claude-hq", null, "HQ Supervisor", join(ROOM_HOME, "hq-seatwork"));
  const sup = await seat("sup-sender", "claude-supervisor", hq.agent.id, "[Supervisor] sender");
  const lead = await seat("lead-sender", "claude-lead", sup.agent.id, "[Lead] sender");
  const said = (text: string) => ({ type: "assistant_message", text });
  await startTurn(lead, "sender-1");
  await endTurn(
    lead,
    [agentMessage({ id: sup.agent.id }, "Add the minutes flag to the duration parser"), said("Planned.")],
    "sender-1",
  );
  await startTurn(lead, "sender-2");
  await endTurn(
    lead,
    [agentMessage({ id: sup.agent.id }, "Keep the hours flag parsing too"), said("Noted.")],
    "sender-2",
  );
  await startTurn(hq, "sender-3");
  await endTurn(
    hq,
    [agentMessage({ id: sup.agent.id }, "DONE: the parser takes minutes", "n-1", "finished"), said("Seen.")],
    "sender-3",
  );
  const found = async (agent: string, kinds: string[]) =>
    JSON.parse(
      await hq.call("seatwork_knowledge", { do: "search", q: "minutes flag parser hours", agent, kinds }),
    ).hits.map((hit: { text: string }) => hit.text.replace(/[[\]]/g, ""));
  assert.deepEqual(await found(lead.agent.id, ["owner"]), [], "a seat's words were kept as the person's");
  assert.deepEqual(await found(lead.agent.id, ["prompt"]), ["Add the minutes flag to the duration parser"]);
  assert.deepEqual(await found(lead.agent.id, ["mail"]), ["Keep the hours flag parsing too"]);
  assert.deepEqual(await found(hq.agent.id, ["owner"]), [], "Paseo's word that a seat finished is no person's");
});

test("each turn the app ends is kept once in the record, with the words typed into it while it ran", async () => {
  const lead = await seat("lead-whole", "claude-lead", null, "[Lead] whole");
  const peer = await seat("peer-whole", "claude-peer", lead.agent.id, "[Peer] whole");
  const said = (text: string) => ({ type: "assistant_message", text });
  const asked = (text: string) => ({ type: "user_message", text });
  const first = [asked("Add the hours flag"), said("Hours flag added to the duration parser.")];
  const second = [
    asked("Now the minutes flag"),
    said("Started on minutes."),
    asked("Also keep the old flag working"),
    said("Minutes flag added; the old flag still parses."),
  ];
  for (const [turnId, timeline] of [
    ["turn-w1", first],
    ["turn-w2", second],
  ] as const) {
    await startTurn(peer, turnId);
    await endTurn(peer, timeline, turnId);
  }
  const kept = async (q: string) => {
    const { hits } = JSON.parse(await lead.call("seatwork_knowledge", { do: "search", q, agent: peer.agent.id }));
    const { entries } = JSON.parse(
      await lead.call("seatwork_knowledge", { do: "expand", address: hits[0].address, around: 20 }),
    );
    return entries.map((entry: { text: string }) => entry.text);
  };
  assert.deepEqual(await kept("hours flag"), ["Add the hours flag", "Hours flag added to the duration parser."]);
  assert.deepEqual(
    await kept("old flag"),
    [
      "Now the minutes flag",
      "Started on minutes.",
      "Also keep the old flag working",
      "Minutes flag added; the old flag still parses.",
    ],
    "the earlier turn is not kept again, and words typed into the running turn stay with it",
  );
});

test("a seat whose runtime closed and opened again numbers its turns from one again: each turn is kept whole and apart, and the person's words of the new session are found", async () => {
  const hq = await seat("hq-reopened", "claude-hq", null, "HQ", join(ROOM_HOME, "hq-seatwork"));
  const said = (text: string) => ({ type: "assistant_message", text });
  const asked = (text: string) => ({ type: "user_message", text });
  // Paseo 0.13 numbers a session's turns from one (claude/agent.ts createTurnId) and keeps the timeline of a runtime opened again
  await startTurn(hq, "foreground-turn-1");
  await endTurn(hq, [asked("Ship the duration parser on Friday"), said("Planned for Friday.")], "foreground-turn-1");
  await call("agent.open.before", {
    request: {
      agentId: hq.agent.id,
      workspaceId: null,
      provider: hq.agent.provider,
      cwd: hq.agent.cwd,
      reason: "resume",
      purpose: "interactive",
      env: {},
    },
  });
  await startTurn(hq, "foreground-turn-1");
  await endTurn(
    hq,
    [asked("Hold the release until the changelog is written"), said("Holding the release.")],
    "foreground-turn-1",
  );
  const turnOf = async (q: string) => {
    const { hits } = JSON.parse(await hq.call("seatwork_knowledge", { do: "search", q, kinds: ["owner"] }));
    assert.equal(hits.length, 1, `the person's words "${q}" are found once`);
    const { entries } = JSON.parse(
      await hq.call("seatwork_knowledge", { do: "expand", address: hits[0].address, around: 20 }),
    );
    return entries.map((entry: { text: string }) => entry.text);
  };
  assert.deepEqual(await turnOf("release changelog"), [
    "Hold the release until the changelog is written",
    "Holding the release.",
  ]);
  assert.deepEqual(await turnOf("duration parser Friday"), [
    "Ship the duration parser on Friday",
    "Planned for Friday.",
  ]);
});

test("a turn that ends with no words of the seat's own sends up its outcome, never the prompt that opened it", async () => {
  const lead = await seat("lead-silent", "claude-lead", null, "[Lead] silent");
  const peer = await seat("peer-silent", "claude-peer", lead.agent.id, "[Peer] silent");
  const prompt = {
    type: "user_message",
    text: "DECISION_NEEDED if the parser tests fail; end with DONE once they pass",
  };
  await startTurn(peer, "turn-silent");
  await endTurn(peer, [prompt], "turn-silent");
  const report = lead.inbox.at(-1) ?? "";
  assert.match(report, /no final message; outcome completed/);
  assert.doesNotMatch(
    report,
    /subject="(DECISION_NEEDED|DONE)/,
    "the brief's protocol words are not the seat's report",
  );
  const own = { id: "users-own-agent", parentAgentId: null, provider: "claude", cwd: PROJECT, title: "mine" };
  await startTurn({ agent: own }, "turn-own");
  await endTurn({ agent: own }, [prompt], "turn-own");
  const found = JSON.parse(await lead.call("seatwork_knowledge", { do: "search", q: "parser tests", agent: own.id }));
  assert.deepEqual(found.hits, [], "an agent of the user's own is none of the room's business");
});

/** A room seat as Paseo creates it, with the servers its creator `passed`: what Paseo saves with it, and the servers its opening at creation is given beside those; none of them under a name it saved, or the opening would fail. */
async function createdWith(id: string, provider: string, passed: Record<string, unknown> = {}) {
  const made = (await call(
    "agent.create.before",
    agentCreate({ provider, cwd: PROJECT, title: "[Lead] servers", mcpServers: passed }, null, id),
  )) as { env: Record<string, string>; config: { mcpServers?: Record<string, unknown> } };
  const saved = made.config.mcpServers ?? {};
  const given = await serversOpened(id, provider, "create", saved, made.env);
  await call(
    "agent.create.after",
    { agent: { id, parentAgentId: null, provider, cwd: PROJECT, title: "[Lead] servers", workspaceId: null } },
    context,
  );
  return { saved, given };
}

/** The MCP servers Paseo opens a seat's session with beside the `saved` ones, as the room's hook answers; none under a saved name. */
async function serversOpened(
  id: string,
  provider: string,
  reason: string,
  saved: Record<string, unknown>,
  env: Record<string, string> = {},
): Promise<Record<string, any>> {
  const request = { agentId: id, workspaceId: null, provider, cwd: PROJECT, reason, purpose: "interactive", env };
  const given = ((await call("agent.open.before", { request }, context)) as { mcpServers: Record<string, any> })
    .mcpServers;
  assert.deepEqual(
    Object.keys(given).filter((name) => Object.hasOwn(saved, name)),
    [],
    `${id} was given a server under a name it saved`,
  );
  return given;
}

/** The lines the room logs while `work` runs. */
async function linesOf(work: () => Promise<unknown>): Promise<string[]> {
  const said: string[] = [];
  const quiet = console.log;
  console.log = (line: unknown) => void said.push(String(line).replace(/^seatwork: /, ""));
  try {
    await work();
  } finally {
    console.log = quiet;
  }
  return said;
}

const SERVERS = {
  docs: { type: "http", url: "https://docs.example/mcp", headersFrom: { Authorization: "SEATWORK_TEST_DOCS_KEY" } },
  browser: { type: "stdio", command: "npx", args: ["browser-mcp"] },
};
const DOCS = { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "docs-secret" } };
const BROWSER = { type: "stdio", command: "npx", args: ["browser-mcp"] };

/** Runs `work` with the policy's servers set and the docs server's secret in the environment, and the policy's servers emptied after. */
async function withServers(roles: Record<string, string[]>, work: () => Promise<void>): Promise<void> {
  process.env.SEATWORK_TEST_DOCS_KEY = "docs-secret";
  editPolicy((policy) => {
    policy.mcp.servers = SERVERS;
    Object.assign(policy.mcp.roles, roles);
  });
  try {
    await work();
  } finally {
    delete process.env.SEATWORK_TEST_DOCS_KEY;
    editPolicy((policy) => {
      policy.mcp.servers = {};
      for (const role of Object.keys(roles)) policy.mcp.roles[role] = [];
    });
  }
}

test("a seat's role servers are given at each opening and never saved with it, so the role's gain or loss reaches it at its next opening; what its creator passed is saved, less a name its role holds, and never given again", async () => {
  await withServers({ lead: ["docs"] }, async () => {
    const lead = await createdWith("lead-mcp", "claude-lead", {
      mine: { type: "http", url: "x" },
      docs: { type: "http", url: "z" },
    });
    assert.deepEqual(lead.saved, { mine: { type: "http", url: "x" } });
    assert.deepEqual(lead.given, { docs: DOCS });
    const again = await linesOf(async () =>
      assert.deepEqual(await serversOpened("lead-mcp", "claude-lead", "refresh", lead.saved), { docs: DOCS }),
    );
    assert.deepEqual(
      again.filter((line) => line.includes("mcp")),
      [],
      "an opening that gives what the last gave says nothing",
    );
    // the role gains browser, and a server under the name its creator's was saved by
    editPolicy((policy) => {
      policy.mcp.servers.mine = { type: "http", url: "https://mine.example/mcp" };
      policy.mcp.roles.lead = ["docs", "browser", "mine"];
    });
    const gained = await linesOf(async () =>
      assert.deepEqual(await serversOpened("lead-mcp", "claude-lead", "resume", lead.saved), {
        docs: DOCS,
        browser: BROWSER,
      }),
    );
    assert.deepEqual(
      gained.filter((line) => line.includes("lead-mcp")),
      ["mcp: lead-mcp opens with browser given anew"],
    );
    editPolicy((policy) => void (policy.mcp.roles.lead = ["browser"]));
    const lost = await linesOf(async () =>
      assert.deepEqual(await serversOpened("lead-mcp", "claude-lead", "refresh", lead.saved), { browser: BROWSER }),
    );
    assert.deepEqual(
      lost.filter((line) => line.includes("lead-mcp")),
      ["mcp: lead-mcp opens with docs no more"],
    );
  });
});

test("a seat told nothing of the room saves none of the servers its creator passed, under whatever name, and is given exactly its role's", async () => {
  await withServers({ peer: ["browser"] }, async () => {
    const passed = {
      seatwork: { type: "http", url: "x" },
      paseo: { type: "http", url: "y" },
      browser: { type: "http", url: "z" },
    };
    const peer = await createdWith("peer-mcp", "claude-peer", passed);
    assert.deepEqual(peer.saved, {});
    assert.deepEqual(peer.given, { browser: BROWSER });
    assert.deepEqual(await serversOpened("peer-mcp", "claude-peer", "resume", peer.saved), { browser: BROWSER });
    assert.deepEqual((await createdWith("sup-mcp", "claude-supervisor")).given, {});
  });
});

test("what the app saved with a seat is the room's own fact across a plugin restart; a seat an earlier version created is given only the role's servers its record in the app does not hold, read once", async (t) => {
  const record = join(PASEO_HOME, "agents", "home-me-proj", "lead-older.json");
  t.after(() => rmSync(join(PASEO_HOME, "agents"), { recursive: true, force: true }));
  await withServers({ lead: ["docs"] }, async () => {
    const fresh = await createdWith("lead-fresh", "claude-lead", { mine: { type: "http", url: "x" } });
    // as an earlier version registered a seat, and as the app saved it with the role's server of that day
    writeFileSync(
      join(ROOM_HOME, "registry-log.jsonl"),
      `${JSON.stringify({ agentId: "lead-older", parentAgentId: null, role: "lead", provider: "claude-lead", title: "[Lead] older", cwd: PROJECT, project: null })}\n`,
      { flag: "a" },
    );
    mkdirSync(join(PASEO_HOME, "agents", "home-me-proj"), { recursive: true });
    const older = { docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "old" } } };
    writeFileSync(record, JSON.stringify({ id: "lead-older", config: { mcpServers: older } }));
    // the role gains browser, and a server under the name the fresh seat's creator's was saved by
    editPolicy((policy) => {
      policy.mcp.servers.mine = { type: "http", url: "https://mine.example/mcp" };
      policy.mcp.roles.lead = ["docs", "browser", "mine"];
    });
    await restart();
    assert.deepEqual(await serversOpened("lead-fresh", "claude-lead", "refresh", fresh.saved), {
      docs: DOCS,
      browser: BROWSER,
    });
    editPolicy((policy) => void (policy.mcp.roles.lead = ["docs", "browser"]));
    const said = await linesOf(async () =>
      assert.deepEqual(await serversOpened("lead-older", "claude-lead", "refresh", older), { browser: BROWSER }),
    );
    assert.deepEqual(
      said.filter((line) => line.includes("lead-older")),
      ["mcp: lead-older opens with browser given anew"],
    );
    rmSync(record);
    assert.deepEqual(await serversOpened("lead-older", "claude-lead", "resume", older), { browser: BROWSER });
  });
});

test("a seat whose saved servers cannot be known is given none of its role's, so it opens on what it saved alone, and the room's log says which and why", async (t) => {
  t.after(() => rmSync(join(PASEO_HOME, "agents"), { recursive: true, force: true }));
  await withServers({ lead: ["docs"] }, async () => {
    const missing = await linesOf(async () =>
      assert.deepEqual(await serversOpened("lead-unknown", "claude-lead", "resume", {}), {}),
    );
    assert.deepEqual(
      missing.filter((line) => line.includes("lead-unknown")).length,
      1,
      "one line names the seat and why",
    );
    mkdirSync(join(PASEO_HOME, "agents", "p"), { recursive: true });
    writeFileSync(join(PASEO_HOME, "agents", "p", "lead-unknown.json"), '{"id": "lead-unknown", "config"');
    const broken = await linesOf(async () =>
      assert.deepEqual(await serversOpened("lead-unknown", "claude-lead", "resume", {}), {}),
    );
    assert.match(broken.find((line) => line.includes("lead-unknown")) ?? "", /cannot be known: its record is not JSON/);
  });
});

test("a seat is given the tools its role may call, each loaded up front; a Peer is given none", async () => {
  const defined = JSON.parse(readFileSync(join(__dirname, "..", "shared", "tools.json"), "utf8")).tools as Record<
    string,
    { callers: "any" | "spawners" | "project spawners" | "room" | "watchers" | "narrators" | "personal" }
  >;
  const of = (...callers: string[]) => Object.keys(defined).filter((name) => callers.includes(defined[name].callers));
  const hq = await seat("hq-tools", "claude-hq", null, "HQ Supervisor", join(ROOM_HOME, "hq-seatwork"));
  const sup = await seat("sup-tools", "claude-supervisor", null, "[Supervisor] tools");
  const lead = await seat("lead-tools", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-tools", "claude-peer", lead.agent.id, "[Peer] task");
  assert.deepEqual(await peer.listed(), [], "a Peer was given the room's tools");
  assert.deepEqual(await lead.listed(), of("any", "spawners", "project spawners"));
  assert.deepEqual(await sup.listed(), of("any", "spawners", "project spawners", "watchers", "personal"));
  assert.deepEqual(await hq.listed(), of("any", "spawners", "room", "watchers", "personal"));
  // Claude defers an MCP tool behind its tool search unless the tool asks to load
  for (const one of [hq, sup, lead])
    assert.deepEqual(
      (await one.shown()).filter((tool) => tool.alwaysLoad !== true).map((tool) => tool.name),
      [],
      one.agent.id,
    );
});

test("the mail tool finds its recipient by itself, by the start of an id, by a title, or as the team; a wrong name is answered with the right ones", async () => {
  const sup = await seat("sup-address", "claude-supervisor", null, "[Supervisor] billing");
  const one = await seat("lead-address-one", "claude-lead", sup.agent.id, "[Lead] hours unit");
  const two = await seat("lead-address-two", "claude-lead", sup.agent.id, "[Lead] days unit");
  const note = { subject: "start", body: "Go.", needs: "nothing" };

  // a seat with no seat under it has one place to write to
  assert.match(
    await one.mail({ signal: "DECISION_NEEDED", subject: "which unit", body: "Seconds or minutes?" }),
    /^\{"sent":\d+,"to":\["owner"\],"thread":"m\d+","state":"delivered"\}$/,
  );
  assert.match(
    sup.inbox[0],
    /from="\w+(?: \d+)?, lead lead-add: hours unit" subject="DECISION_NEEDED: which unit" needs="decision"/,
  );
  await assert.rejects(
    sup.mail(note),
    /"code":"NO_RECIPIENT".*"fix":\{"to":\["lead-address-one \(\w+(?: \d+)?, lead lead-add: hours unit\)","lead-address-two \(\w+(?: \d+)?, lead lead-add: days unit\)"\]\}/,
  );
  await sup.mail({ ...note, to: "days unit" });
  await sup.mail({ ...note, to: "lead-address-o", subject: "start too" });
  assert.deepEqual([one.inbox.length, two.inbox.length], [1, 1]);
  await assert.rejects(sup.mail({ ...note, to: "lead-address" }), /"code":"AMBIGUOUS_RECIPIENT".*names 2 seats/);
  await assert.rejects(
    sup.mail({ ...note, to: "nobody" }),
    /"code":"UNKNOWN_RECIPIENT".*"fix":\{"to":\["lead-address-one /,
  );

  assert.match(
    await sup.mail({
      to: "team",
      subject: "main moved",
      body: "Rebase before your next commit.",
      needs: "nothing",
    }),
    /"to":\["lead lead-address-one","lead lead-address-two"\],"thread":"m\d+","state":"read with the recipient's next mail"/,
  );
  assert.deepEqual([one.inbox.length, two.inbox.length], [1, 1]);
  assert.match(await two.held(), /subject="main moved" needs="nothing" thread="m\d+" as="team">\nRebase before/);
  await assert.rejects(
    sup.mail({ to: "team", subject: "who is free?", body: "Say so.", needs: "reply" }),
    /"code":"TEAM_ASKS_NOTHING"/,
  );

  // a mail down to the asker that starts its turn settled its first ask: it asks again
  const ask = JSON.parse(await one.mail({ signal: "DECISION_NEEDED", subject: "which rounding", body: "Up or down?" }))
    .sent as number;
  assert.match(await sup.call("seatwork_inbox", { view: "owed" }), new RegExp(`^you owe: #${ask} `));
  const answer = { reply_to: `#${ask}`, subject: "down", body: "Down.", needs: "nothing" };
  const sent = JSON.parse(await sup.mail(answer)) as { sent: number; thread: string };
  assert.equal(sent.thread, `m${ask}`);
  assert.deepEqual(JSON.parse(await sup.mail(answer)), {
    sent: sent.sent,
    thread: sent.thread,
    replayed: true,
    state: "delivered",
  });
  assert.equal(await sup.call("seatwork_inbox", { view: "owed" }), "nothing is owed");
  assert.match(
    await one.call("seatwork_inbox", { thread: sent.thread }),
    new RegExp(
      `^#${ask} [^\\n]* DECISION_NEEDED: which rounding · needs decision, answered by #${sent.sent} [^\\n]*\\n#${sent.sent} [^\\n]* owner · down `,
    ),
  );
  assert.match(await one.call("seatwork_inbox", { q: "rounding", signal: "DECISION_NEEDED" }), new RegExp(`^#${ask} `));
});

test("a Lead's thread view names no file of its project's mail: it reads the thread through the tool, whole with `bodies`, and is told how many older mails a `limit` left out and how to read them", async (t) => {
  const root = gitRepo("thread-view", { "notes.txt": "x\n" });
  const home = registeredFor(t, root, "thread-view");
  const sup = await seat("sup-thread-view", "claude-supervisor", null, "[Supervisor] project", root);
  const lead = await seat("lead-thread-view", "claude-lead", sup.agent.id, "[Lead] stream", root);
  const first = JSON.parse(
    await sup.mail({ to: lead.agent.id, subject: "the store", body: "Build the store.", needs: "nothing" }),
  ) as { thread: string };
  for (const step of ["one", "two"])
    await sup.mail({
      to: lead.agent.id,
      thread: first.thread,
      subject: `step ${step}`,
      body: `Step ${step}.`,
      needs: "nothing",
    });
  const view = await lead.call("seatwork_inbox", { thread: first.thread });
  assert.equal(view.split("\n").length, 3, view);
  assert.ok(!view.includes(join(home, "mail")), `the Lead was pointed into the project's mail: ${view}`);
  assert.match(
    await lead.call("seatwork_inbox", { thread: first.thread, bodies: true }),
    /Build the store\.[\s\S]*Step two\./,
  );
  assert.match(
    await lead.call("seatwork_inbox", { thread: first.thread, limit: 1 }),
    /^#\d+ [^\n]*step two[^\n]*\n2 older mails of this thread are not shown: ask with a larger `limit`/,
  );
});

test("a Lead has the app make a Peer's worktree where it keeps its own, and the worktree is let go once merged", async (t) => {
  const project = gitRepo("placed-project", { "src/store.js": "export const store = 1;\n" });
  const home = registeredFor(t, project, "placed-project", { "law.md": "Keep the store fast." });
  const made: Record<string, unknown>[] = [];
  const archived: string[] = [];
  const trees = new Map<string, string>();
  Object.assign(context.paseo, {
    workspaces: {
      // as the app does: a branch off the checkout, in a folder of its home
      create: async (options: { source: { cwd: string; branchName: string } }) => {
        made.push(options);
        const id = `ws-${made.length}`;
        const directory = join(PASEO_HOME, "worktrees", "placed01", options.source.branchName.replace(/\//g, "-"));
        git(options.source.cwd, "worktree", "add", "-q", "-b", options.source.branchName, directory);
        trees.set(id, directory);
        return { id, directory };
      },
      archive: async (id: string) => {
        archived.push(id);
        git(project, "worktree", "remove", "--force", trees.get(id)!);
        return { requestId: "r", workspaceId: id, archivedAt: "now", error: null };
      },
    },
  });
  const supervisor = await seat("sup-placed", "claude-supervisor", null, "[Supervisor] placed", project);
  const lead = await seat("lead-placed", "claude-lead", supervisor.agent.id, "[Lead] placed", project);
  const make = async (name: string) =>
    JSON.parse(await lead.call("seatwork_worktree", { do: "make", name })) as { worktree: string; workspaceId: string };
  const mine = await make("store");
  const sibling = await make("cache");
  assert.deepEqual(made[0], {
    title: "store",
    source: { kind: "worktree", cwd: project, action: "branch-off", branchName: "seatwork/store" },
  });
  assert.equal((await make("store")).workspaceId, mine.workspaceId, "asked again, the same worktree");

  // a writer in a worktree the room made shares its tree with no seat, so it names no scope
  const peer = await seat("peer-placed", "claude-peer", lead.agent.id, "[Peer] store", mine.worktree);
  assert.match(peer.prompt, new RegExp(`Project: placed-project\nRoot: ${escaped(mine.worktree)}\n`));
  assert.match(peer.prompt, /Keep the store fast\./);

  await reportsUp(lead, "DONE", "the store is rewritten");
  assert.match(supervisor.inbox.at(-1)!, /worktrees still there at DONE: [^;]*placed01[\\/]seatwork-/);
  const done = () => lead.call("seatwork_worktree", { do: "done", name: "store" });
  Object.assign(agents[peer.agent.id], {
    current: () => ({ status: "idle", provider: "claude-peer", cwd: mine.worktree }),
  });
  await assert.rejects(done(), /peer-placed still works in .*: archive it first/);
  Object.assign(agents[peer.agent.id], { current: () => ({ status: "idle", archivedAt: "2026-10-23T00:00:00Z" }) });
  writeFileSync(join(mine.worktree, "src", "store.js"), "export const store = 2;\n");
  await assert.rejects(done(), /has changes not committed/);
  git(mine.worktree, "commit", "-qam", "store 2");
  await assert.rejects(done(), /has commits the project's checked-out branch lacks/);
  git(project, "merge", "-q", "--squash", "seatwork/store");
  git(project, "commit", "-qm", "store 2, squashed");
  assert.match(await done(), /"removed"/, "a squash merge read as commits the branch lacks");
  assert.deepEqual(archived, [mine.workspaceId]);
  const parent = join(PASEO_HOME, "worktrees", "placed01");
  assert.ok(existsSync(parent), "the app's folder for the project's worktrees stays while one is still in it");
  writeFileSync(join(sibling.worktree, "dropped.txt"), "x\n");
  await lead.call("seatwork_worktree", { do: "done", name: "cache", discard: true });
  assert.deepEqual(archived, [mine.workspaceId, sibling.workspaceId]);
  assert.ok(!existsSync(parent), "the last worktree let go takes the app's emptied folder for the project along");
  await reportsUp(lead, "DONE", "the store is accepted");
  assert.doesNotMatch(supervisor.inbox.at(-1)!, /worktrees still there/);
});

test("a worktree emptied by hand, its folder left behind as Windows does while a seat holds it, is no worktree: asked again it is not handed back, and letting it go reads no git there", async (t) => {
  const project = gitRepo("emptied-project", { "src/store.js": "export const store = 1;\n" });
  registeredFor(t, project, "emptied-project");
  const made: string[] = [];
  const archived: string[] = [];
  Object.assign(context.paseo, {
    workspaces: {
      create: async (options: { source: { cwd: string; branchName: string } }) => {
        const directory = join(PASEO_HOME, "worktrees", "emptied1", `${made.length}`);
        git(options.source.cwd, "worktree", "add", "-q", "-b", options.source.branchName, directory);
        made.push(directory);
        return { id: `ws-e${made.length}`, directory };
      },
      archive: async (id: string) => {
        archived.push(id);
        return { requestId: "r", workspaceId: id, archivedAt: "now", error: null };
      },
    },
  });
  const lead = await seat("lead-emptied", "claude-lead", null, "[Lead] emptied", project);
  const make = async (name: string) =>
    JSON.parse(await lead.call("seatwork_worktree", { do: "make", name })) as { worktree: string };
  const first = await make("store");
  git(project, "worktree", "remove", first.worktree);
  mkdirSync(first.worktree);
  await assert.rejects(make("store"), /store names the worktree .* already/, "an emptied folder was handed back");
  const second = await make("store-again");
  assert.notEqual(second.worktree, first.worktree);
  git(project, "worktree", "remove", second.worktree);
  mkdirSync(second.worktree);
  const done = JSON.parse(await lead.call("seatwork_worktree", { do: "done", name: "store-again" })) as Record<
    string,
    unknown
  >;
  assert.deepEqual(archived, ["ws-e2"]);
  assert.equal(done.removed, undefined, "a folder the app left is not said to be removed");
  assert.equal(done.left, second.worktree);
});

/** A project and a Lead in it whose worktrees the app makes in `parent`, by default a folder named as Paseo 0.13 names a project's in its worktrees root, and removes as Paseo does: before it answers an archive, logging only what it could not remove, which `remove` does. */
async function worktreesRemovedBy(
  t: TestContext,
  name: string,
  remove: (tree: string) => void,
  parent = join(PASEO_HOME, "worktrees", name.padEnd(8, "0").slice(0, 8)),
) {
  const project = gitRepo(`${name}-project`, { "src/store.js": "export const store = 1;\n" });
  registeredFor(t, project, `${name}-project`);
  const archived: string[] = [];
  const trees = new Map<string, string>();
  Object.assign(context.paseo, {
    workspaces: {
      create: async (options: { source: { cwd: string; branchName: string } }) => {
        const id = `ws-${name}-${trees.size + 1}`;
        const directory = join(parent, options.source.branchName.replace(/\//g, "-"));
        git(options.source.cwd, "worktree", "add", "-q", "-b", options.source.branchName, directory);
        trees.set(id, directory);
        return { id, directory };
      },
      archive: async (id: string) => {
        archived.push(id);
        remove(trees.get(id)!);
        git(project, "worktree", "prune");
        return { requestId: "r", workspaceId: id, archivedAt: "now", error: null };
      },
    },
  });
  const lead = await seat(`lead-${name}`, "claude-lead", null, `[Lead] ${name}`, project);
  const make = () => lead.call("seatwork_worktree", { do: "make", name: "store" });
  const tree = (JSON.parse(await make()) as { worktree: string }).worktree;
  const done = async () =>
    JSON.parse(await lead.call("seatwork_worktree", { do: "done", name: "store", discard: true })) as Record<
      string,
      string
    >;
  return { make, tree, archived, done };
}

test("a worktree folder the app archives but cannot remove is the room's to finish: the seat is told what is still in it, a second call asks the app again, and the room's pass removes it with the app's emptied folder", async (t) => {
  let holding = true;
  const { make, tree, archived, done } = await worktreesRemovedBy(t, "held", (tree) => {
    // all but the file a program holds open, as Windows lets the app remove
    for (const name of readdirSync(tree))
      if (!holding || name !== "server.log") rmSync(join(tree, name), { recursive: true, force: true });
    if (!holding) rmSync(tree, { recursive: true, force: true });
  });
  writeFileSync(join(tree, "server.log"), "listening\n");
  const first = await done();
  assert.equal(first.left, tree);
  assert.match(first.next, /still in it: server\.log/);
  assert.match(first.next, /the room removes it once nothing holds it/);
  await assert.rejects(make(), /the room is still removing .*, the worktree named store/);
  assert.equal((await done()).left, tree, "asked again, the app tries again");
  assert.equal(archived.length, 2);
  holding = false;
  await call("rpc room.clean", {}, context);
  assert.equal(archived.length, 3, "the room's pass asks the app once more");
  assert.ok(!existsSync(tree), "the folder is removed once nothing holds it");
  assert.ok(!existsSync(join(tree, "..")), "the app's emptied folder for the project goes with it");
  await assert.rejects(done(), /no worktree the room made is named by store/);
});

test("a worktree the app reports in a folder that is not its own for the project's worktrees leaves that folder alone, emptied as it is", async (t) => {
  // as if the app named a folder of the person's: one outside its worktrees root, named as its own are
  const parent = join(PROJECT, "..", "not-paseo", "abcd1234");
  const { tree, done } = await worktreesRemovedBy(t, "foreign", (tree) => rmSync(tree, { recursive: true }), parent);
  assert.equal((await done()).removed, tree);
  assert.ok(existsSync(parent), "a folder the app does not keep its worktrees in is not the room's to remove");
});

test(
  "on Windows a worktree folder a program runs from stays when the app archives it: the seat is told the program and its file, and the room removes the folder once the program ends",
  { skip: process.platform !== "win32" && "only Windows keeps a folder a program holds" },
  async (t) => {
    const { tree, done } = await worktreesRemovedBy(t, "running", (tree) => {
      try {
        rmSync(tree, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Paseo tries a held folder for a few seconds, then logs it and answers all the same
      }
    });
    // a program run from the worktree, as esbuild's service runs from a project's node_modules
    const program = join(tree, "PING.EXE");
    copyFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "PING.EXE"), program);
    const running = spawn(program, ["-n", "120", "127.0.0.1"], { cwd: tree, stdio: "ignore" });
    const ended = new Promise((resolve) => running.once("exit", resolve));
    t.after(() => running.kill());
    await new Promise((resolve) => running.once("spawn", resolve));
    const first = await done();
    assert.equal(first.left, tree);
    assert.match(first.next, new RegExp(`PING\\.EXE \\(pid ${running.pid}\\)`, "i"));
    assert.match(first.next, /still in it: [^;]*PING\.EXE/i);
    running.kill();
    await ended;
    await call("rpc room.clean", {}, context);
    assert.ok(!existsSync(tree), "the folder is removed once the program ended");
    assert.ok(!existsSync(join(tree, "..")), "the app's emptied folder for the project goes with it");
  },
);

test("a project's own instruction files follow the room's, its list for every role before its role's, read from its root by a seat in a linked worktree too; a file named twice is read once", async () => {
  const project = gitRepo("instructed", { "src/a.js": "export const a = 1;\n" });
  const tree = join(PROJECT, "..", "instructed-trees", "a");
  git(project, "worktree", "add", "-q", "-b", "wt-instructed", tree);
  // written after the worktree was made: only the project's root holds them
  writeFiles(project, {
    "docs/all.md": "PROJECT-ALL-RULE",
    "docs/peer.md": "PROJECT-PEER-RULE",
    "docs/lead.md": "PROJECT-LEAD-RULE",
  });
  writeFiles(USER_HOME, { "notes/mine.md": "HOME-NOTE-RULE" });
  writeFileSync(join(ROOM_HOME, "AGENTS.md"), "ROOM-RULE");
  const registry = join(ROOM_HOME, "projects.json");
  registerProject(project, "instructed", {
    "project.json": JSON.stringify({
      instructions: {
        peer: ["docs/peer.md", "~/notes/mine.md"],
        all: ["docs/all.md", join(ROOM_HOME, "AGENTS.md")],
        lead: ["docs/lead.md"],
      },
    }),
  });
  const rules = (text: string) => text.match(/[A-Z-]+-RULE/g);
  try {
    const supervisor = await seat("sup-instructed", "claude-supervisor", null, "[Supervisor] instructed", project);
    const lead = await seat("lead-instructed", "claude-lead", supervisor.agent.id, "[Lead] instructed", project);
    assert.deepEqual(rules(lead.prompt), ["ROOM-RULE", "PROJECT-ALL-RULE", "PROJECT-LEAD-RULE"]);
    const peer = await seat("peer-instructed", "claude-peer", lead.agent.id, "[Peer] instructed", tree);
    assert.deepEqual(rules(peer.prompt), ["ROOM-RULE", "PROJECT-ALL-RULE", "PROJECT-PEER-RULE", "HOME-NOTE-RULE"]);
  } finally {
    rmSync(registry);
    rmSync(join(ROOM_HOME, "AGENTS.md"));
  }
});

test("a seat being replaced takes no mail: what comes in while its successor starts is the successor's", async () => {
  const supervisor = await seat("sup-window", "claude-supervisor", null, "[Supervisor] law");
  const lead = await seat("lead-window", "claude-lead", supervisor.agent.id, "[Lead] stream");
  const peer = await seat("peer-window", "claude-peer", lead.agent.id, "[Peer] store");
  const entered = deferred();
  const starting = deferred();
  const starts = startsSeats({
    before: () => {
      entered.resolve();
      return starting.promise;
    },
  });
  Object.assign(agents[lead.agent.id], {
    current: () => ({ status: "idle", provider: "claude-lead", model: "claude-opus-5-5", cwd: PROJECT }),
    archive: async () => {},
  });
  hasTimeline(lead, [prompt(BRIEF)]);
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  const ended = turnEnds(lead, "HANDOFF\nCURRENT TASK: the store\nPROGRESS: done 2ea3368\nBLOCKERS: none");
  await entered.promise;
  const before = lead.inbox.length;
  await turnEnds(peer, "Seconds or minutes?");
  assert.equal(lead.inbox.length, before, "the old seat is woken by nothing while it is replaced");
  starting.resolve();
  await ended;
  assert.match(starts[0].seat!.inbox.join("\n"), /subject="reply: peer[\s\S]*Seconds or minutes\?/);
});

test("a STOP goes to one seat and is sent every time; the team is no target for it", async () => {
  const lead = await seat("lead-stop-team", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-stop-team", "claude-peer", lead.agent.id, "[Peer] store");
  await assert.rejects(
    lead.mail({ to: "team", signal: "STOP", subject: "everything", body: "Stop.", needs: "nothing" }),
    /"code":"STOP_GOES_DOWN"/,
  );
  const stop = {
    to: peer.agent.id,
    signal: "STOP",
    subject: "the plan is wrong",
    body: "Stop where you are.",
    needs: "nothing",
  };
  const first = JSON.parse(await lead.mail(stop)) as { sent: number; replayed?: boolean };
  const again = JSON.parse(await lead.mail(stop)) as { sent: number; replayed?: boolean };
  assert.notEqual(again.sent, first.sent);
  assert.equal(again.replayed, undefined);
});

test("the seat asked for its handoff is archived first: whoever asked is told, and nothing is started", async () => {
  const supervisor = await seat("sup-gone", "claude-supervisor", null, "[Supervisor] law");
  const lead = await seat("lead-gone", "claude-lead", supervisor.agent.id, "[Lead] stream");
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  await call("agent.archive.after", { agent: lead.agent, archivedAt: new Date().toISOString() }, context);
  assert.match(
    supervisor.inbox.at(-1) ?? (await supervisor.held()),
    /subject="ROTATION FAILED: \[Lead\] stream was archived before its handoff"/,
  );
});

test("a rotation that archives the old seat itself tells whoever asked it was rotated, not that it failed", async () => {
  const supervisor = await seat("sup-own-archive", "claude-supervisor", null, "[Supervisor] law");
  const lead = await seat("lead-own-archive", "claude-lead", supervisor.agent.id, "[Lead] stream");
  startsSeats();
  Object.assign(agents[lead.agent.id], {
    current: () => ({ status: "idle", provider: "claude-lead", model: "claude-opus-5-5", cwd: PROJECT }),
    // the app says a seat is archived while the archive is under way
    archive: () => call("agent.archive.after", { agent: lead.agent, archivedAt: new Date().toISOString() }, context),
  });
  hasTimeline(lead, [prompt(BRIEF)]);
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the store\nPROGRESS: done 2ea3368\nBLOCKERS: none");
  const told = `${supervisor.inbox.join("\n")}\n${await supervisor.held()}`;
  assert.match(told, /ROTATED: lead \[Lead\] stream/);
  assert.doesNotMatch(told, /ROTATION FAILED/);
});

test("an ask from a seat that is archived is owed no more", async () => {
  const supervisor = await seat("sup-asker-gone", "claude-supervisor", null, "[Supervisor] law");
  const lead = await seat("lead-asker-gone", "claude-lead", supervisor.agent.id, "[Lead] stream");
  await supervisor.mail({
    to: lead.agent.id,
    subject: "which fixture?",
    body: "Name it.",
    needs: "reply",
  });
  assert.match(await lead.call("seatwork_inbox", { view: "owed" }), /you owe: [^\n]*which fixture\?/);
  Object.assign(agents[supervisor.agent.id], {
    current: () => ({ status: "idle", archivedAt: new Date().toISOString() }),
  });
  await call("agent.archive.after", { agent: supervisor.agent, archivedAt: new Date().toISOString() }, context);
  assert.doesNotMatch(await lead.call("seatwork_inbox", { view: "owed" }), /you owe/);
});

test("an ask to a seat whose way back to the sender is closed goes as needing nothing, and the sender is told", async () => {
  const hq = await seat("hq-asks-down", "claude-hq", null, "HQ Supervisor", join(ROOM_HOME, "hq-seatwork"));
  const supervisor = await seat("sup-asked-up", "claude-supervisor", hq.agent.id, "[Supervisor] law");
  const sent = JSON.parse(
    await hq.mail({
      to: supervisor.agent.id,
      subject: "record it",
      body: "Record it.",
      needs: "reply",
    }),
  ) as { note?: string };
  assert.match(sent.note ?? "", /cannot write back to you/);
  assert.match(supervisor.inbox.at(-1) ?? (await supervisor.held()), /subject="record it" needs="nothing"/);
});

test("the room's own seat runs the room through its tool", async () => {
  const hq = await seat("hq-ops", "claude-hq", null, "HQ Supervisor", join(ROOM_HOME, "hq-seatwork"));
  const lead = await seat("lead-ops", "claude-lead", null, "[Lead] ops", PROJECT);
  const peer = await seat("peer-ops", "claude-peer", lead.agent.id, "[Peer] ops", PROJECT);
  await endTurn(peer, [
    { type: "tool_call", name: "Skill", status: "completed", detail: { type: "plain_text", label: "test-audit" } },
    { type: "assistant_message", text: "read the tests" },
  ]);
  const { skills } = JSON.parse(await hq.call("seatwork_room", { do: "skills" }));
  assert.deepEqual(
    skills.loads.filter((one: { skill: string }) => one.skill === "test-audit"),
    [{ role: "peer", skill: "test-audit", loads: 1 }],
  );
  assert.deepEqual(skills.never.peer, ["blast-radius"]);
  const policy = JSON.parse(await hq.call("seatwork_room", { do: "policy" }));
  assert.equal(policy.tunable["knowledge.keepDays"].value, 60);
  const refused = await hq
    .call("seatwork_room", { do: "tune", path: "knowledge.keepDays", value: 30 })
    .catch((error: Error) => error.message);
  assert.deepEqual(JSON.parse(refused).error, {
    code: "BAD_REQUEST",
    message: "read knowledge in this turn first",
    retryable: false,
    next: { tool: "seatwork_room", args: { do: "knowledge" } },
  });
  const skill = {
    do: "skill",
    action: "add",
    role: "peer",
    name: "flaky-retry",
    files: {
      "SKILL.md": "---\nname: flaky-retry\ndescription: A test that passes only on a retry.\n---\nFind the race.\n",
    },
    source: { license: "own" },
    reason: "Peers retried a flaky test three times in one task",
  };
  assert.deepEqual(JSON.parse(await hq.call("seatwork_room", skill)).done, {
    added: "peer/flaky-retry",
    files: ["SKILL.md"],
  });
  assert.match(
    await hq.call("seatwork_room", { ...skill, name: "test-audit" }).catch((error: Error) => error.message),
    /"code":"BAD_REQUEST".*the room ships a skill named test-audit/,
  );
  assert.ok(!(await lead.listed()).includes("seatwork_room"));
});
