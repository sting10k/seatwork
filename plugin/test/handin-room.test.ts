import assert from "node:assert/strict";
import { appendFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { git } from "./support/git";
import { pluginRoom } from "./support/plugin";
import { ROOM_HOME } from "./support/room";
import { parserRepo, turnOf, type TestSeat } from "./support/seats";
import { startsNoted, turnHeadNoted } from "./support/start";
import { databaseIn } from "../server/acceptance/store";
import { ACCEPTANCE_DIR } from "../server/paths";

const { call, context, seat, endTurn } = pluginRoom(["claude-lead", "claude-peer"]);

/** A shell step of a turn as the fork's result gives it. */
const shell = (command: string) => ({
  type: "tool_call",
  status: "completed",
  detail: { type: "shell", command, exitCode: 0, output: "" },
});

/** An edit step of a turn by a file tool, of `file`. */
const edit = (file: string) => ({
  type: "tool_call",
  callId: `edit-${file}`,
  name: "Edit",
  status: "completed",
  error: null,
  detail: { type: "edit", filePath: file },
});

/** A Lead and a seat it opened in a worktree of its tree, `spec` its spec when given; the worktree. */
async function opened(name: string, spec?: string) {
  const dir = parserRepo(name);
  const tree = `${dir}-wt`;
  rmSync(tree, { recursive: true, force: true });
  git(dir, "worktree", "add", "-q", "-b", name, tree);
  const lead = await seat(`lead-${name}`, "claude-lead", null, "[Lead] stream", dir);
  const peer = await seat(`peer-${name}`, "claude-peer", lead.agent.id, `[Peer] ${name}`, tree, spec);
  await startsNoted(lead.agent.id, peer.agent.id);
  return { tree, lead, peer };
}

/** A turn of `who` that does `work`, after the room noted the HEAD it began on for a seat it notes one of (`noted`), and ends with `steps` and `text`. */
async function turn(
  who: TestSeat,
  turnId: string,
  work: () => void,
  steps: object[],
  text: string,
  noted = true,
): Promise<void> {
  await call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
  if (noted) await turnHeadNoted(who.agent.id);
  work();
  await endTurn(who, [...steps, { type: "assistant_message", text }], turnId);
}

/** The ids of the asks a seat owes, as its owed view lists them. */
const owedIds = async (who: TestSeat) =>
  [...(await who.call("seatwork_inbox", { view: "owed" })).matchAll(/^you owe: #(\d+) /gm)].map((match) =>
    Number(match[1]),
  );

/** The mails the room keeps as hand-ins of `writer`. */
function handIns(writer: string): unknown[] {
  const store = new DatabaseSync(databaseIn(ACCEPTANCE_DIR), { readOnly: true });
  try {
    return store
      .prepare("SELECT report FROM handins WHERE writer = ? ORDER BY at, report")
      .all(writer)
      .map((row) => row.report);
  } finally {
    store.close();
  }
}

/** Commits one more constant in `tree`. */
const commit = (tree: string) => () => {
  appendFileSync(join(tree, "src", "parse.js"), "const n9 = 9;\n");
  git(tree, "commit", "-qam", "one more constant");
};

test("a Peer's turn that commits, through its shell alone, hands its work in", async () => {
  const { tree, peer } = await opened("handin-commits");
  await turn(peer, "p1", commit(tree), [shell("python make.py && git commit -qam 'one more constant'")], "Done.");
  assert.equal(handIns(peer.agent.id).length, 1, "the commit was not handed in");
});

test("a Peer's turn that changes a file of its tree by a file tool and commits nothing goes up as a plain reply: nothing is handed in, and a plain mail settles its question", async () => {
  const { tree, lead, peer } = await opened("handin-edits");
  const file = join(tree, "src", "parse.js");
  const question = "Should the parser read n9 as a constant too?";
  await turn(peer, "p1", () => appendFileSync(file, "const n9 = 9;\n"), [edit(file)], question);
  assert.deepEqual(handIns(peer.agent.id), [], "an uncommitted edit was handed in");
  const asked = Number(/<mail id="(\d+)"/.exec(lead.inbox.find((text) => text.includes(question))!)![1]);
  assert.deepEqual(await owedIds(lead), [asked], "the Peer's question was not owed an answer");
  await lead.mail({ reply_to: asked, subject: "n9", body: "Yes, as a constant." });
  assert.deepEqual(await owedIds(lead), [], "the plain answer left the Peer's reply owed");
});

test("a Peer's turn that commits nothing hands nothing in, a scratch file outside its tree written", async () => {
  const { tree, peer } = await opened("handin-none");
  const scratch = join(ROOM_HOME, "scratch.txt");
  await turn(
    peer,
    "p1",
    () => writeFileSync(scratch, "notes\n"),
    [shell("npm test"), edit(scratch)],
    "The tests pass.",
  );
  assert.deepEqual(handIns(peer.agent.id), [], "a turn that changed no work was handed in");
  await turn(peer, "p2", commit(tree), [shell("git commit -qam 'one more constant'")], "Done.");
  assert.equal(handIns(peer.agent.id).length, 1, "the next turn's commit was not handed in");
});

test("a Peer's turn that answers its Lead's plain mail and commits nothing leaves the Lead's seats view saying nothing of the candidate before it", async () => {
  const { tree, lead, peer } = await opened("handin-answers");
  await turn(peer, "p1", commit(tree), [shell("git commit -qam 'one more constant'")], "Done.");
  const said = async () =>
    (await lead.call("seatwork_seats", {})).split("\n").find((line) => line.includes(peer.agent.id))!;
  assert.match(await said(), /last turn ended with CANDIDATE/);
  await lead.mail({ to: peer.agent.id, subject: "n9", body: "Why a constant and not a parameter?" });
  await endTurn(peer, [{ type: "assistant_message", text: "A constant: the grammar fixes it." }]);
  assert.doesNotMatch(await said(), /last turn ended with/, "the answer's turn was told as the candidate's");
});

test("a seat of a spec that writes nothing never hands work in, though its turn changed a file of its tree and committed", async () => {
  const { tree, lead, peer } = await opened("handin-review", "review");
  const file = join(tree, "src", "parse.js");
  await turn(
    peer,
    "r1",
    commit(tree),
    [edit(file), shell("git commit -qam 'one more constant'")],
    "accept: holds.",
    false,
  );
  assert.ok(
    lead.inbox.some((text) => text.includes("accept: holds.")),
    "the review did not reach the Lead",
  );
  assert.deepEqual(handIns(peer.agent.id), [], "the review was taken for a hand-in");
});

test("a commit made in a Peer's tree between its turns, as by its Lead, is none of its next turn's work", async () => {
  const { tree, peer } = await opened("handin-between");
  await turn(peer, "p1", commit(tree), [shell("git commit -qam 'one more constant'")], "Done.");
  assert.equal(handIns(peer.agent.id).length, 1);
  appendFileSync(join(tree, "README.md"), "The parser reads ten constants.\n");
  git(tree, "add", "README.md");
  git(tree, "commit", "-qm", "Say what the parser reads");
  await turn(peer, "p2", () => {}, [shell("npm test")], "The tests pass.");
  assert.equal(handIns(peer.agent.id).length, 1, "another seat's commit was taken for the Peer's");
});

test("a commit made in a turn that failed is handed in by the turn that completes the work", async () => {
  const { tree, lead, peer } = await opened("handin-failed");
  await call("agent.turn.before", { agent: peer.agent, turnId: "p1", turn: turnOf("p1") }, context);
  await turnHeadNoted(peer.agent.id);
  commit(tree)();
  await endTurn(peer, [shell("git commit -qam 'one more constant'")], "p1", {
    kind: "failed",
    error: { message: "API Error: 529 Overloaded" },
  });
  assert.deepEqual(handIns(peer.agent.id), [], "a failed turn was handed in");
  const told = (await lead.call("seatwork_seats", {})).split("\n").find((line) => line.includes(peer.agent.id))!;
  assert.doesNotMatch(told, /last turn ended with/, "the failed turn was told as a candidate");
  await call("agent.turn.before", { agent: peer.agent, turnId: "p2", turn: turnOf("p2") }, context);
  await endTurn(peer, [{ type: "assistant_message", text: "Committed; npm test passes." }], "p2");
  assert.equal(handIns(peer.agent.id).length, 1, "the commit of the failed turn was not handed in");
});

test("the acceptance copy holds the commit a turn of the writer's own last moved HEAD to; a writer with no commit past its start is told there is nothing to copy", async () => {
  const { tree, lead, peer } = await opened("handin-copy");
  const file = join(tree, "src", "parse.js");
  await turn(peer, "p1", () => appendFileSync(file, "const n9 = 9;\n"), [edit(file)], "Done, uncommitted.");
  const none = await lead.call("seatwork_acceptance", { seat: peer.agent.id });
  assert.match(none, /no commit past its start/, none);
  await turn(peer, "p2", () => git(tree, "commit", "-qam", "one more constant"), [shell("git commit")], "Committed.");
  const sha = git(tree, "rev-parse", "HEAD").trim();
  appendFileSync(file, "const n10 = 10;\n");
  const said = await lead.call("seatwork_acceptance", { seat: peer.agent.id });
  const copy = /at (.+?): the commit/.exec(said)?.[1];
  assert.ok(copy, said);
  assert.match(said, new RegExp(`the commit ${sha.slice(0, 8)} `));
  const text = readFileSync(join(copy, "src", "parse.js"), "utf8");
  assert.match(text, /const n9 = 9;/);
  assert.doesNotMatch(text, /n10/, "the copy took what the tree gained after the turn");
});

test("of two Peers taking turns in one tree, each one's copy holds the commit its own turn made: one whose turns committed nothing has none, though the other's commit moved the tree's HEAD", async () => {
  const dir = parserRepo("handin-turns");
  const lead = await seat("lead-handin-turns", "claude-lead", null, "[Lead] stream", dir);
  const a = await seat("peer-a-handin-turns", "claude-peer", lead.agent.id, "[Peer] parser", dir);
  const b = await seat("peer-b-handin-turns", "claude-peer", lead.agent.id, "[Peer] readme", dir);
  await startsNoted(lead.agent.id, a.agent.id, b.agent.id);
  await turn(a, "a1", commit(dir), [shell("git commit -qam 'one more constant'")], "Done.");
  const own = git(dir, "rev-parse", "HEAD").trim();
  await turn(b, "b1", () => {}, [shell("npm test")], "The tests pass; nothing to change yet.");
  const none = await lead.call("seatwork_acceptance", { seat: b.agent.id });
  assert.match(none, /no commit past its start/, none);
  const ofA = await lead.call("seatwork_acceptance", { seat: a.agent.id });
  assert.match(ofA, new RegExp(`the commit ${own.slice(0, 8)} `), ofA);
  await turn(
    b,
    "b2",
    () => {
      appendFileSync(join(dir, "README.md"), "The parser reads ten constants.\n");
      git(dir, "add", "README.md");
      git(dir, "commit", "-qm", "Say what the parser reads");
    },
    [shell("git commit -qam 'Say what the parser reads'")],
    "Committed.",
  );
  const mine = git(dir, "rev-parse", "HEAD").trim();
  const ofB = await lead.call("seatwork_acceptance", { seat: b.agent.id });
  assert.match(ofB, new RegExp(`the commit ${mine.slice(0, 8)} `), ofB);
});

/** Every row of every table of the acceptance store, as text. */
function acceptanceRecord(): string {
  const store = new DatabaseSync(databaseIn(ACCEPTANCE_DIR), { readOnly: true });
  try {
    const tables = store
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row) => String(row.name));
    return JSON.stringify(tables.map((name) => [name, store.prepare(`SELECT * FROM "${name}"`).all()]));
  } finally {
    store.close();
  }
}

test("a writer's tool calls of every kind leave the acceptance record as it was: the hook reads none of them", async () => {
  const { tree, peer } = await opened("handin-calls");
  await call("agent.turn.before", { agent: peer.agent, turnId: "p1", turn: turnOf("p1") }, context);
  await turnHeadNoted(peer.agent.id);
  const before = acceptanceRecord();
  for (const [tool, input] of [
    ["Bash", { command: "rm -rf build" }],
    ["Write", { file_path: join(tree, "a.ts"), content: "x" }],
    ["Edit", { file_path: join(tree, "a.ts"), old_string: "x", new_string: "y" }],
    ["Read", { file_path: join(tree, "a.ts") }],
    ["Grep", { pattern: "x" }],
    ["WebFetch", { url: "https://example.com" }],
    ["mcp__docs__search", { q: "parser" }],
  ] as const) {
    await peer.hook(tool, input, tree);
  }
  assert.equal(acceptanceRecord(), before);
  await endTurn(peer, [{ type: "assistant_message", text: "Done." }], "p1");
});
