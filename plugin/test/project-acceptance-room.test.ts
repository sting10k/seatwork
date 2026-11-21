import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { databaseIn } from "../server/acceptance/store";
import { roomProjectDir } from "../server/orchestration/registry";
import { ACCEPTANCE_DIR } from "../server/paths";
import { cardsOf } from "./support/cards";
import { git } from "./support/git";
import { editPolicy, pluginRoom } from "./support/plugin";
import { registerProject, ROOM_HOME } from "./support/room";
import { parserRepo, turnOf, type TestSeat } from "./support/seats";
import { startsNoted, turnHeadNoted } from "./support/start";

/** A project's own `acceptance` mode in its project.json replaces the room's for its seats, either way: off, the room keeps no record of their work handed in, and nothing else of theirs changes; the room's hook is the machine's, which no project holds. */

let quiet = "";
let loud = "";
const SETTINGS = (name: string) => join(ROOM_HOME, "projects", name, "project.json");
const { call, client, context, endTurn, refusesSend, restart, seat, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer"],
  {
    before: () => {
      quiet = parserRepo("quiet");
      loud = parserRepo("loud");
      registerProject(quiet, "quiet", { "project.json": JSON.stringify({ acceptance: { mode: "off" } }) });
      registerProject(loud, "loud");
    },
  },
);

const IN_TURN =
  "the recipient is in a turn: it reads this at its next tool call, or when that turn ends if it makes none";
const AT_END = "the recipient is in a turn: it reads this when that turn ends";

/** The rows the acceptance store gives for `sql`; none before the store is made. */
function rows(sql: string, ...params: string[]): Record<string, unknown>[] {
  const file = databaseIn(ACCEPTANCE_DIR);
  if (!existsSync(file)) return [];
  const store = new DatabaseSync(file, { readOnly: true });
  try {
    return store
      .prepare(sql)
      .all(...params)
      .map((row) => ({ ...row }));
  } finally {
    store.close();
  }
}

/** The mails the room keeps as hand-ins of `writer`. */
const handIns = (writer: string): unknown[] => rows("SELECT report FROM handins WHERE writer = ?", writer);

/** What a hook's answer adds to the seat's context; empty where it adds nothing. */
const addedBy = (answer: string): string =>
  answer ? (JSON.parse(answer).hookSpecificOutput?.additionalContext ?? "") : "";

let turns = 0;
/** A turn of `who` its Owner opens, in which `work` runs. */
async function turn(who: TestSeat, work: () => Promise<unknown> = async () => {}): Promise<string> {
  const turnId = `t${(turns += 1)}`;
  await call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
  await work();
  return turnId;
}

/** A Peer's turn in `tree` that commits a change it made with Edit, as a real turn's items show it. */
async function changedTurn(peer: TestSeat, tree: string, kept: boolean): Promise<void> {
  const turnId = await turn(peer);
  if (kept) await turnHeadNoted(peer.agent.id);
  appendFileSync(join(tree, "src", "parse.js"), `const n${turns + 10} = 1;\n`);
  git(tree, "commit", "-qam", "one more constant");
  const edit = { type: "edit", filePath: join(tree, "src", "parse.js") };
  await endTurn(
    peer,
    [
      { type: "tool_call", callId: `${turnId}-edit`, name: "Edit", status: "completed", error: null, detail: edit },
      { type: "assistant_message", text: "The parser reads one more constant." },
    ],
    turnId,
  );
}

/** A Supervisor, its Lead, the Lead's Peer in a worktree of `folder`, and their starts noted. */
async function team(
  name: string,
  folder: string,
): Promise<{ supervisor: TestSeat; lead: TestSeat; peer: TestSeat; tree: string }> {
  const tree = `${folder}-${name}`;
  git(folder, "worktree", "add", "-q", "-b", name, tree);
  const supervisor = await seat(`sup-${name}`, "claude-supervisor", null, `[Supervisor] ${name}`, folder);
  const lead = await seat(`lead-${name}`, "claude-lead", supervisor.agent.id, `[Lead] ${name}`, folder);
  const peer = await seat(`peer-${name}`, "claude-peer", lead.agent.id, `[Peer] ${name}`, tree);
  await startsNoted(lead.agent.id, peer.agent.id);
  return { supervisor, lead, peer, tree };
}

test("a project whose own settings turn acceptance off keeps no record of its work: its Peer's turns keep no head and its changed turn is not handed in, its ACCEPT keeps no row, its copy has nothing and its DONE's card no base, while the project beside it keeps them", async () => {
  const peers: [string, string, boolean][] = [];
  for (const [name, folder, kept] of [
    ["quiet", quiet, false],
    ["loud", loud, true],
  ] as const) {
    const { lead, peer, tree } = await team(`rec-${name}`, folder);
    peers.push([name, peer.agent.id, kept]);
    await changedTurn(peer, tree, kept);
    assert.equal(handIns(peer.agent.id).length, kept ? 1 : 0, name);
    const copy = await lead.call("seatwork_acceptance", { seat: peer.agent.id });
    assert.match(copy, kept ? /A copy of/ : /acceptance is off where it works/, name);
    const doneTurn = await turn(lead, async () => {
      await lead.mail({ to: peer.agent.id, signal: "ACCEPT", subject: "one more constant", body: "Read and run." });
      await lead.mail({ to: "owner", signal: "DONE", body: "the parser reads one more constant" });
    });
    await endTurn(lead, [{ type: "assistant_message", text: "the parser reads one more constant" }], doneTurn);
    assert.equal(rows("SELECT id FROM accepts WHERE writer = ?", peer.agent.id).length, kept ? 1 : 0, name);
    assert.equal(cardsOf(lead.agent.id).at(-1)?.base != null, kept, `${name}: the DONE's card has a base`);
  }
  // read once both projects' turns are over, so that a head read for the first would be kept by now
  for (const [name, id, kept] of peers) {
    const [heads] = rows("SELECT turn_head, moved_head FROM seats WHERE agent_id = ?", id);
    assert.deepEqual([heads?.turn_head, heads?.moved_head != null], [null, kept], `${name}: the heads its turns moved`);
  }
});

test("in a project whose own settings turn acceptance off, a mail for now the app did not take into the reader's turn is read at its next tool call and a question tool is still refused", async () => {
  const supervisor = await seat("sup-now", "claude-supervisor", null, "[Supervisor] quiet", quiet);
  const lead = await seat("lead-now", "claude-lead", supervisor.agent.id, "[Lead] quiet", quiet);
  refusesSend.add(lead.agent.id);
  await turn(lead);
  const sent = JSON.parse(
    await supervisor.mail({ to: lead.agent.id, now: true, subject: "use the MCP", body: "Work through the docs MCP." }),
  );
  assert.equal(sent.state, IN_TURN);
  assert.match(addedBy(await lead.hook("Bash", { command: "ls" })), /Work through the docs MCP\./);
  const asked = JSON.parse(await lead.hook("request_user_input", {}));
  assert.equal(asked.hookSpecificOutput.permissionDecision, "deny");
  await turnEnds(lead, "Switched to the MCP.");
});

test("in a room whose acceptance is off, a project that turns it on hands its Peer's changed turn in, and the project beside it does not", async () => {
  editPolicy((policy) => (policy.acceptance.mode = "off"));
  writeFileSync(SETTINGS("quiet"), JSON.stringify({ acceptance: { mode: "on" } }));
  await restart();
  try {
    for (const [name, folder, kept] of [
      ["on", quiet, true],
      ["room", loud, false],
    ] as const) {
      const { peer, tree } = await team(`turned-${name}`, folder);
      await changedTurn(peer, tree, kept);
      assert.equal(handIns(peer.agent.id).length, kept ? 1 : 0, name);
    }
  } finally {
    writeFileSync(SETTINGS("quiet"), JSON.stringify({ acceptance: { mode: "off" } }));
    editPolicy((policy) => (policy.acceptance.mode = "on"));
    await restart();
  }
});

test("a room whose hook is off keeps its record of work handed in: no hook answers its seats, and a mail for now the app did not take into the reader's turn is said to wait for the turn's end", async () => {
  editPolicy((policy) => (policy.hook.mode = "off"));
  await restart();
  try {
    const { supervisor, lead, peer, tree } = await team("unhooked", loud);
    await changedTurn(peer, tree, true);
    assert.equal(handIns(peer.agent.id).length, 1);
    assert.equal(await lead.hook("request_user_input", {}), "");
    refusesSend.add(lead.agent.id);
    await turn(lead);
    const sent = JSON.parse(
      await supervisor.mail({ to: lead.agent.id, now: true, subject: "now", body: "Stop there." }),
    );
    assert.equal(sent.state, AT_END);
    await turnEnds(lead, "Stopped.");
  } finally {
    editPolicy((policy) => (policy.hook.mode = "on"));
    await restart();
  }
});

test("a project whose project.json gives the room's hook, by its name or its earlier one, or acceptance in a shape the room does not read, starts no seat until it is fixed, the file and the key named", async () => {
  for (const given of [
    { hook: { mode: "off" } },
    { safety: { mode: "off" } },
    { acceptance: "off" },
    { acceptance: { mode: "maybe" } },
    { acceptance: { mode: "off", extra: 1 } },
  ]) {
    writeFileSync(SETTINGS("loud"), JSON.stringify(given));
    const key = Object.keys(given)[0];
    await assert.rejects(
      seat(`lead-bad-${turns++}`, "claude-lead", null, "[Lead] bad", loud),
      (error: Error) => error.message.includes(`\`${key}\``) && error.message.includes(SETTINGS("loud")),
      JSON.stringify(given),
    );
  }
  writeFileSync(SETTINGS("loud"), "{}");
});

test("HQ sets a project's own acceptance on or off and gives it back to the room, the projects list showing it only while the project holds its own; a word it does not take writes nothing", async () => {
  client.projects.list = async () => ({ projects: [{ projectDisplayName: "loud", projectRootPath: loud }] });
  const hq = await seat("hq-own", "claude-hq", null, "[HQ] room", roomProjectDir());
  const own = () => JSON.parse(readFileSync(SETTINGS("loud"), "utf8")).acceptance;
  for (const word of ["off", "on"]) {
    const answer = await hq.call("seatwork_register_project", { path: loud, name: "loud", acceptance: word });
    assert.match(answer, new RegExp(`acceptance: ${word}`));
    assert.deepEqual(own(), { mode: word });
    assert.match(await hq.call("seatwork_projects", {}), new RegExp(`acceptance: ${word}`));
  }
  assert.doesNotMatch(
    await hq.call("seatwork_register_project", { path: loud, name: "loud", acceptance: "room" }),
    /acceptance:/,
  );
  assert.equal(own(), undefined);
  await assert.rejects(hq.call("seatwork_register_project", { path: loud, name: "loud", acceptance: "maybe" }));
  assert.equal(own(), undefined, "a word not taken wrote nothing");
});
