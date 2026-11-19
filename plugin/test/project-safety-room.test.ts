import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { roomProjectDir } from "../server/orchestration/registry";
import { git } from "./support/git";
import { editPolicy, pluginRoom } from "./support/plugin";
import { registerProject, ROOM_HOME } from "./support/room";
import { parserRepo, turnOf, type TestSeat } from "./support/seats";
import { startsNoted, turnHeadNoted } from "./support/start";

/** A project's own `safety` mode in its project.json replaces the room's for its seats: off, nothing rides their hook and the room keeps no record of their work, while the hook's refusals stay; on, it needs the room's on. */

let quiet = "";
let loud = "";
const SETTINGS = (name: string) => join(ROOM_HOME, "projects", name, "project.json");
const { call, client, context, endTurn, restart, seat, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer"],
  {
    before: () => {
      quiet = parserRepo("quiet");
      loud = parserRepo("loud");
      registerProject(quiet, "quiet", { "project.json": JSON.stringify({ safety: { mode: "off" } }) });
      registerProject(loud, "loud");
    },
  },
);

const IN_TURN =
  "the recipient is in a turn: it reads this at its next tool call, or when that turn ends if it makes none";
const AT_END = "the recipient is in a turn: it reads this when that turn ends";

/** A turn of the seat begins, as the app reports one. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** What a hook's answer adds to the seat's context; empty where it adds nothing. */
const addedBy = (answer: string): string =>
  answer ? (JSON.parse(answer).hookSpecificOutput?.additionalContext ?? "") : "";

/** Turns the event loop until `until` holds or a few seconds pass. */
const settle = async (until: () => boolean) => {
  for (const end = performance.now() + 5_000; !until() && performance.now() < end;)
    await new Promise((resolve) => setTimeout(resolve, 10));
};

/** The rows the safety store gives for `sql`; none before the store is made. */
function rows(sql: string, ...params: string[]): Record<string, unknown>[] {
  const file = join(ROOM_HOME, "safety", "safety.db");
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

test("a mail for now to a Lead in its turn rides no hook in a project whose own settings turn safety off, its sender told it is read at the turn's end; in the project beside it the next tool call carries it", async () => {
  for (const [name, folder, carried] of [
    ["quiet", quiet, false],
    ["loud", loud, true],
  ] as const) {
    const supervisor = await seat(`sup-now-${name}`, "claude-supervisor", null, `[Supervisor] ${name}`, folder);
    const lead = await seat(`lead-now-${name}`, "claude-lead", supervisor.agent.id, `[Lead] ${name}`, folder);
    await startTurn(lead, `now-${name}`);
    const sent = JSON.parse(
      await supervisor.mail({
        to: lead.agent.id,
        now: true,
        subject: "use the MCP",
        body: "Work through the docs MCP.",
      }),
    );
    assert.equal(sent.state, carried ? IN_TURN : AT_END, name);
    const added = addedBy(await lead.hook("Bash", { command: "ls" }));
    assert.equal(added.includes("Work through the docs MCP."), carried, name);
    await turnEnds(lead, "Switched to the MCP.");
    await settle(() => lead.inbox.some((text) => text.includes("Work through the docs MCP.")));
    assert.equal(
      lead.inbox.some((text) => text.includes("Work through the docs MCP.")),
      !carried,
      `${name}: the turn's end delivers what no hook carried`,
    );
  }
});

test("the hook still refuses a question tool for a seat of a project whose own settings turn safety off", async () => {
  const lead = await seat("lead-ask", "claude-lead", null, "[Lead] ask", quiet);
  const asked = JSON.parse(await lead.hook("request_user_input", {}));
  assert.equal(asked.hookSpecificOutput.permissionDecision, "deny");
});

test("a Peer's committed turn in a project whose own settings turn safety off keeps no record of its work, so it hands nothing in, its copy is refused and its Lead's ACCEPT is kept nowhere, while one in the project beside it is kept", async () => {
  const writers = new Map<string, [string, boolean]>();
  for (const [name, folder, kept] of [
    ["quiet", quiet, false],
    ["loud", loud, true],
  ] as const) {
    const tree = `${folder}-wt`;
    git(folder, "worktree", "add", "-q", "-b", `hand-${name}`, tree);
    const lead = await seat(`lead-hand-${name}`, "claude-lead", null, `[Lead] ${name}`, folder);
    const peer = await seat(`peer-hand-${name}`, "claude-peer", lead.agent.id, `[Peer] ${name}`, tree);
    await startsNoted(peer.agent.id);
    await call("agent.turn.before", { agent: peer.agent, turnId: "p1", turn: turnOf("p1") }, context);
    if (kept) await turnHeadNoted(peer.agent.id);
    appendFileSync(join(tree, "src", "parse.js"), "const n9 = 9;\n");
    git(tree, "commit", "-qam", "one more constant");
    const edit = { type: "edit", filePath: join(tree, "src", "parse.js") };
    await endTurn(
      peer,
      [
        { type: "tool_call", callId: "p1-edit", name: "Edit", status: "completed", error: null, detail: edit },
        { type: "assistant_message", text: "Done." },
      ],
      "p1",
    );
    assert.equal(handIns(peer.agent.id).length, kept ? 1 : 0, name);
    writers.set(name, [peer.agent.id, kept]);
    const copy = await lead.call("seatwork_safety", { seat: peer.agent.id });
    assert.match(copy, kept ? /A copy of/ : /safety is off where it works/, name);
    await lead.mail({ to: peer.agent.id, signal: "ACCEPT", subject: "one more constant", body: "Read and run." });
    assert.equal(rows("SELECT id FROM accepts WHERE writer = ?", peer.agent.id).length, kept ? 1 : 0, name);
  }
  // a head read at a turn's start lands after the turn's end: by the time the second project's run is over, the first's has
  for (const [name, [writer, kept]] of writers) {
    const heads = rows("SELECT turn_head, moved_head FROM seats WHERE agent_id = ?", writer)[0] ?? {};
    assert.equal(Boolean(heads.turn_head || heads.moved_head), kept, `${name}: the heads of its turn are kept`);
  }
});

test("a Peer's turn that began while its project kept a record and ended after the project's own settings turned safety off hands nothing in and keeps no head it moved to", async () => {
  const tree = `${loud}-flip`;
  git(loud, "worktree", "add", "-q", "-b", "hand-flip", tree);
  const lead = await seat("lead-flip", "claude-lead", null, "[Lead] flip", loud);
  const peer = await seat("peer-flip", "claude-peer", lead.agent.id, "[Peer] flip", tree);
  await startsNoted(peer.agent.id);
  await call("agent.turn.before", { agent: peer.agent, turnId: "f1", turn: turnOf("f1") }, context);
  await turnHeadNoted(peer.agent.id);
  writeFileSync(SETTINGS("loud"), JSON.stringify({ safety: { mode: "off" } }));
  try {
    appendFileSync(join(tree, "src", "parse.js"), "const n10 = 10;\n");
    git(tree, "commit", "-qam", "one more constant");
    await endTurn(peer, [{ type: "assistant_message", text: "Done." }], "f1");
    assert.equal(handIns(peer.agent.id).length, 0);
    assert.equal(rows("SELECT moved_head FROM seats WHERE agent_id = ?", peer.agent.id)[0]?.moved_head, null);
  } finally {
    writeFileSync(SETTINGS("loud"), "{}");
  }
});

test("a project's own safety on in a room whose safety is off: HQ's tool refuses it with nothing written, and a key written by hand refuses the project's next seat start", async () => {
  editPolicy((policy) => (policy.safety.mode = "off"));
  await restart();
  try {
    client.projects.list = async () => ({ projects: [{ projectDisplayName: "loud", projectRootPath: loud }] });
    const hq = await seat("hq-safety", "claude-hq", null, "[HQ] room", roomProjectDir());
    const before = existsSync(SETTINGS("loud")) ? readFileSync(SETTINGS("loud"), "utf8") : null;
    await assert.rejects(
      hq.call("seatwork_register_project", { path: loud, name: "loud", safety: "on" }),
      /safety\.mode on in the room's policy/,
    );
    assert.equal(existsSync(SETTINGS("loud")) ? readFileSync(SETTINGS("loud"), "utf8") : null, before);
    writeFileSync(SETTINGS("loud"), JSON.stringify({ safety: { mode: "on" } }));
    await assert.rejects(
      seat("lead-safety-on", "claude-lead", null, "[Lead] on", loud),
      (error: Error) => error.message.includes(SETTINGS("loud")) && /the room's safety is off/.test(error.message),
    );
  } finally {
    writeFileSync(SETTINGS("loud"), "{}");
    editPolicy((policy) => (policy.safety.mode = "on"));
    await restart();
  }
});

test("HQ sets a project's own safety and gives it back to the room, and the projects list shows it only while the project holds its own", async () => {
  client.projects.list = async () => ({ projects: [{ projectDisplayName: "loud", projectRootPath: loud }] });
  const hq = await seat("hq-own", "claude-hq", null, "[HQ] room", roomProjectDir());
  assert.match(await hq.call("seatwork_register_project", { path: loud, name: "loud", safety: "off" }), /safety: off/);
  assert.deepEqual(JSON.parse(readFileSync(SETTINGS("loud"), "utf8")).safety, { mode: "off" });
  assert.match(await hq.call("seatwork_projects", {}), /safety: off/);
  const back = await hq.call("seatwork_register_project", { path: loud, name: "loud", safety: "room" });
  assert.doesNotMatch(back, /safety:/);
  assert.equal(JSON.parse(readFileSync(SETTINGS("loud"), "utf8")).safety, undefined);
  await assert.rejects(hq.call("seatwork_register_project", { path: loud, name: "loud", safety: "maybe" }));
  assert.equal(JSON.parse(readFileSync(SETTINGS("loud"), "utf8")).safety, undefined, "a word not taken wrote nothing");
});

test("a project whose project.json gives a switch in a shape the room does not read starts no seat until it is fixed, the file and the key named", async () => {
  for (const given of [
    { safety: "off" },
    { safety: { mode: "on", extra: 1 } },
    { knowledge: { mode: "maybe" } },
    { knowledge: {} },
  ]) {
    writeFileSync(SETTINGS("loud"), JSON.stringify(given));
    const key = Object.keys(given)[0];
    await assert.rejects(
      seat(`lead-bad-${key}-${JSON.stringify(given).length}`, "claude-lead", null, "[Lead] bad", loud),
      (error: Error) => error.message.includes(`\`${key}\``) && error.message.includes(SETTINGS("loud")),
      JSON.stringify(given),
    );
  }
  writeFileSync(SETTINGS("loud"), "{}");
});
