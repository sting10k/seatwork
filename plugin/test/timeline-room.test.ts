import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { turnOf } from "./support/seats";
import { agentCreate } from "./support/server";
import { roomProjectDir } from "../server/orchestration/registry";
import { ensureRuntime, runtimeDir, toollessRefusal } from "../server/orchestration/runtimes";
import { loadPolicy } from "../server/policy";
import { loginStoreOn } from "./support/acp";

/** The narrator and the timeline in a running room: where the narrator may start, what it reads, and what its turns and a Lead's report set going. */

let home = "";
const { agents, call, context, seat, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "codex-scribe", "agy-scribe"],
  {
    policy: (policy) => {
      policy.timeline.mode = "on";
      policy.acp.agents.agy = { ...policy.acp.agents.agy, command: "/opt/agy/agy" };
    },
    // the Scribe may also sit on Antigravity, so a start there meets only the room's hold on a seat with no tool
    before: () => {
      home = registerProject(PROJECT, "demo");
      const table = join(ROOM_HOME, "room", "models.json");
      const models = JSON.parse(readFileSync(table, "utf8"));
      models.seats.scribe.alternatives = [{ provider: "agy-scribe/agy-model", thinking: "default" }];
      writeFileSync(table, JSON.stringify(models));
    },
  },
);

/** A turn of a seat begins. */
const startTurn = (who: { agent: object }, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** A seat's start asked of the room, refused or not. */
const start = (provider: string, cwd: string) =>
  call("agent.create.before", agentCreate({ provider, cwd, title: "a seat" }));

test("the narrator starts only in its project's narrator folder, on its role page alone, and nothing else starts there", async () => {
  const folder = join(home, "narrator");
  mkdirSync(folder, { recursive: true });
  await assert.rejects(start("claude-lead", folder), /is the narrator folder of demo, it holds only its narrator/);
  await assert.rejects(start("codex-scribe", PROJECT), /the room starts it itself, in a project's narrator folder/);
  const scribe = await seat("scribe-place", "codex-scribe", null, "Scribe - demo", folder);
  assert.match(scribe.prompt, /^# How you work\n\nYou keep the timeline of one project/);
  assert.doesNotMatch(scribe.prompt, /demo|\bseatwork_(?!narrate\b)/, "nothing of the project or the room");
  assert.match(scribe.prompt, /\bseatwork_narrate\b/, "its answer");
});

test("the narrator is given its answer tool alone at its opening, and its call reaches the timeline", async () => {
  const folder = join(home, "narrator");
  mkdirSync(folder, { recursive: true });
  const scribe = await seat("scribe-tool", "codex-scribe", null, "Scribe - demo", folder);
  assert.deepEqual(await scribe.listed(), ["seatwork_narrate"]);
  await assert.rejects(scribe.call("seatwork_narrate", { lines: [], courses: [] }), /no episodes wait for your answer/);
  const lead = await seat("lead-narrate", "claude-lead", null, "[Lead] demo");
  assert.ok(!(await lead.listed()).includes("seatwork_narrate"));
});

test("a narrator's turn reaches no record, no report and no Owner", async () => {
  const supervisor = await seat("sup-narrated", "claude-supervisor", null, "[Supervisor] demo");
  const folder = join(home, "narrator");
  mkdirSync(folder, { recursive: true });
  const scribe = await seat("scribe-turn", "codex-scribe", null, "Scribe - demo", folder);
  await turnEnds(supervisor, "Ready.");
  await turnEnds(scribe, "Done.");
  assert.equal(supervisor.inbox.length, 0, "nothing went up from the narrator");
  const db = new DatabaseSync(join(home, "knowledge", "knowledge.db"), { readOnly: true });
  try {
    const kept = db.prepare("SELECT count(*) AS n FROM sources WHERE agent = ?").get("scribe-turn") as { n: number };
    assert.equal(kept.n, 0, "the narrator's turn is no part of the record");
    const own = db.prepare("SELECT count(*) AS n FROM sources WHERE agent = ?").get("sup-narrated") as { n: number };
    assert.equal(own.n, 1, "the Supervisor's turn is");
  } finally {
    db.close();
  }
});

test("with the timeline on, a Lead's words while its work goes on, past the turn of its brief, start no Supervisor turn, whatever word they open with; a DECISION_NEEDED it mails does", async () => {
  const supervisor = await seat("sup-status", "claude-supervisor", null, "[Supervisor] demo");
  const lead = await seat("lead-status", "claude-lead", supervisor.agent.id, "[Lead] stream");
  await startTurn(lead, "plan");
  await lead.mail({ action: "wake", in_minutes: 60, note: "look at the writer" });
  await turnEnds(lead, "the plan is written and one Peer runs");
  await turnEnds(supervisor, "Read the plan.");
  const seen = supervisor.inbox.length;
  await turnEnds(lead, "the writer has its tests; the store comes next");
  assert.equal(supervisor.inbox.length, seen, "the timeline tells the Supervisor what matters");
  await turnEnds(lead, "Not DONE: the writer is blocked on the store choice; I look again within the hour.");
  assert.equal(supervisor.inbox.length, seen, "words that name a signal were read as one");
  await startTurn(lead, "ask");
  await lead.mail({ to: "owner", signal: "DECISION_NEEDED", body: "the brief does not say which store" });
  await turnEnds(lead, "I asked which store.");
  assert.equal(supervisor.inbox.length, seen + 1);
  assert.match(supervisor.inbox[seen], /subject="DECISION_NEEDED"/);
});

test("with the timeline on, a Lead that comes to rest with no signal mailed wakes its Supervisor with its words, as words", async () => {
  const supervisor = await seat("sup-rests", "claude-supervisor", null, "[Supervisor] demo");
  const lead = await seat("lead-rests", "claude-lead", supervisor.agent.id, "[Lead] stream");
  await turnEnds(lead, "DONE: both steps are accepted and on main.");
  assert.equal(supervisor.inbox.length, 1);
  assert.match(supervisor.inbox[0], /subject="turn ended: lead [^"]*"[^>]*note="the seat is at rest[^"]*no signal">/);
});

test("a narrator starts with no tool but its answer: on Codex in a mode short of full access and a read-only sandbox in its home; not on Pi, which refuses each call, nor on OpenCode, whose provider options Paseo takes cannot deny every tool but one", async () => {
  const folder = join(home, "narrator");
  mkdirSync(folder, { recursive: true });
  const started = (await start("codex-scribe", folder)) as { config: { modeId?: string; model?: string } };
  assert.equal(started.config.modeId, "auto", "never full-access");
  const codex = readFileSync(join(runtimeDir({ harness: "codex", role: "scribe" }), "config.toml"), "utf8");
  assert.match(codex, /^sandbox_mode = "read-only"$/m);
  // the model table gives the narrator one seat: Pi's home is laid as a start would lay it
  ensureRuntime({ harness: "pi", role: "scribe" }, loadPolicy());
  // Pi loads the extension and calls its default export with its API: every tool call it is handed is blocked
  const extension = require(join(runtimeDir({ harness: "pi", role: "scribe" }), "extensions", "room-toolless.ts"));
  const handlers = new Map<string, (event: object) => Promise<unknown>>();
  extension.default({
    on: (name: string, handler: (event: object) => Promise<unknown>) => handlers.set(name, handler),
  });
  for (const toolName of ["bash", "read", "edit", "write"]) {
    const answer = (await handlers.get("tool_call")?.({ toolName, input: {} })) as { block?: boolean } | undefined;
    assert.equal(answer?.block, true, toolName);
  }
  assert.match(toollessRefusal("scribe", "pi") ?? "", /answers through seatwork_narrate, and pi refuses every call/);
  assert.equal(toollessRefusal("scribe", "codex"), null);
  assert.notEqual(toollessRefusal("scribe", "opencode"), null);
});

test("a narrator's seat on an ACP agent, signed in and set up, is refused at its start: the room knows no way to hold an ACP agent to no tool", async (t) => {
  loginStoreOn(t, [process.platform]);
  const folder = join(home, "narrator");
  mkdirSync(folder, { recursive: true });
  await assert.rejects(start("agy-scribe", folder), /agy-scribe refused: a scribe seat starts with no tool/);
});

test("HQ sees each project's Scribe among its seats, and a project leaving the registry takes its Scribe with it", async () => {
  const hq = await seat("hq-scribes", "claude-hq", null, "[HQ] room", roomProjectDir());
  const folder = join(home, "narrator");
  mkdirSync(folder, { recursive: true });
  await seat("scribe-leaves", "codex-scribe", null, "Scribe - demo", folder);
  // the earlier tests of this file left two narrators of the project standing too
  const scribes = ["scribe-place", "scribe-turn", "scribe-leaves"];
  const archived: string[] = [];
  for (const id of scribes) Object.assign(agents[id], { archive: async () => void archived.push(id) });
  const listed = await hq.call("seatwork_seats", {});
  assert.deepEqual(
    scribes.filter((id) => listed.includes(id)),
    scribes,
  );
  // the Supervisors and Leads the earlier tests left open in the project are archived first, as the room asks before a project leaves
  for (const handle of Object.values(agents) as { current(): { cwd?: string } | null }[]) {
    const now = handle.current();
    if (now?.cwd === PROJECT)
      Object.assign(handle, { current: () => ({ ...now, archivedAt: new Date().toISOString() }) });
  }
  await hq.call("seatwork_unregister_project", { project: "demo" });
  assert.deepEqual(archived.sort(), [...scribes].sort());
});
