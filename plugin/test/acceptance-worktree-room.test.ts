import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs, { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock, test, type TestContext } from "node:test";
import { git, writeFiles } from "./support/git";
import { CONTROLS_DIR, PASEO_HOME } from "../server/paths";
import { roomProjectDir } from "../server/orchestration/registry";
import { registerProject, ROOM_HOME } from "./support/room";
import { parserRepo, type TestSeat, turnOf as begun } from "./support/seats";
import { pluginRoom } from "./support/plugin";
import { startsNoted, turnHeadNoted } from "./support/start";

/** Where a Lead checks a writer's work: in the writer's own worktree when it stands clean at the commit the writer's turn made and nothing may change it, else in a control worktree at that commit. */

const { agents, call, context, seat, endTurn, history, refusesSend, rotatable, turnEnds, inBackground, fails, stop } =
  pluginRoom(["claude-hq", "claude-supervisor", "claude-lead", "claude-peer"], {
    policy: (policy) => void (policy.room.recovery.delaysSeconds = [600, 600, 600]),
  });

const BRIEF = [
  "Outcome: the parser reads one more constant",
  "Write scope: src/parse.js",
  "Acceptance evidence: `npm test` passes",
].join("\n");

/** A Peer's turn that commits what its tree's tracked files hold uncommitted and ends with its answer. */
async function handIn(peer: TestSeat, turnId: string): Promise<void> {
  await call("agent.turn.before", { agent: peer.agent, turnId, turn: begun(turnId) }, context);
  await turnHeadNoted(peer.agent.id);
  if (git(peer.agent.cwd, "status", "--porcelain", "-uno")) git(peer.agent.cwd, "commit", "-qam", `work of ${turnId}`);
  await endTurn(peer, [{ type: "assistant_message", text: "The parser reads one more constant." }], turnId);
}

/** A turn of a seat that changes nothing. */
async function quietTurn(who: TestSeat, turnId: string): Promise<void> {
  await call("agent.turn.before", { agent: who.agent, turnId, turn: begun(turnId) }, context);
  await endTurn(who, [{ type: "assistant_message", text: "Nothing to change." }], turnId);
}

/** Has the app make each worktree as it does, a branch off the project's checkout in a folder of its home; the folders made. */
function worktreesMade(name: string): string[] {
  const made: string[] = [];
  Object.assign(context.paseo, {
    workspaces: {
      create: async (options: { source: { cwd: string; branchName: string } }) => {
        const directory = join(PASEO_HOME, "worktrees", name, String(made.length + 1));
        rmSync(directory, { recursive: true, force: true });
        git(options.source.cwd, "worktree", "add", "-q", "-b", options.source.branchName, directory);
        made.push(directory);
        return { id: `ws-${name}-${made.length}`, directory };
      },
    },
  });
  return made;
}

/** A registered project with a Supervisor, a Lead, and a Peer in a worktree the Lead had the room make, working in `below` of it, its work committed and handed in; folders the project ignores hold `ignored`. */
async function inWorktree(name: string, t: TestContext, below = "", ignored: Record<string, string> = {}) {
  const dir = parserRepo(name);
  appendFileSync(join(dir, ".git", "info", "exclude"), "Library/\nout/\n");
  t.after(() => rmSync(join(ROOM_HOME, "projects.json"), { force: true }));
  registerProject(dir, name);
  const made = worktreesMade(name);
  const sup = await seat(`sup-${name}`, "claude-supervisor", null, "[Supervisor] project", dir);
  const lead = await seat(`lead-${name}`, "claude-lead", sup.agent.id, "[Lead] stream", dir);
  await lead.call("seatwork_worktree", { do: "make", name: "w" });
  const tree = made[0];
  writeFiles(tree, ignored);
  const cwd = join(tree, below);
  mkdirSync(cwd, { recursive: true });
  const peer = await seat(`peer-${name}`, "claude-peer", lead.agent.id, `[Peer] ${name}`, cwd);
  history(peer.agent.id).reset([{ item: { type: "user_message", text: BRIEF } }]);
  await startsNoted(sup.agent.id, lead.agent.id, peer.agent.id);
  appendFileSync(join(tree, "src", "parse.js"), "const n9 = 9;\n");
  await handIn(peer, "p1");
  return { dir, tree, cwd, sup, lead, peer, head: git(tree, "rev-parse", "HEAD") };
}

/** Where the Lead is told to check the Peer's work, and whether that is the Peer's own worktree. */
async function checkedAt(lead: TestSeat, peer: TestSeat): Promise<{ at: string; own: boolean }> {
  const said = await lead.call("seatwork_acceptance", { seat: peer.agent.id });
  const at = /at (.+?): the commit/.exec(said)?.[1] ?? assert.fail(said);
  return { at, own: /in its own worktree/.test(said) };
}

/** The app shows a seat as `look` says, over what it shows of it now, until the returned call puts it back. */
function appShows(who: { agent: { id: string } }, look: Record<string, unknown>): () => void {
  const handle = agents[who.agent.id] as { current(): object | null };
  const current = handle.current;
  handle.current = () => {
    const now = current.call(handle);
    return now && { ...now, ...look };
  };
  return () => void (handle.current = current);
}

/** A seat the app archived: no longer listed, and the room told. */
async function archived(who: TestSeat): Promise<void> {
  appShows(who, { archivedAt: new Date().toISOString() });
  await call("agent.archive.after", { agent: who.agent, archivedAt: new Date().toISOString() }, context);
}

/** Runs `before` as git is asked for the status of a worktree, just before it reads it, until the returned call stops it. */
function atStatus(t: TestContext, before: () => void): () => void {
  const execFile = childProcess.execFile;
  let ran = false;
  const asked = t.mock.method(childProcess, "execFile", (...args: Parameters<typeof execFile>) => {
    if (!ran && (args[1] as string[] | undefined)?.includes("--no-optional-locks")) {
      ran = true;
      before();
    }
    return (execFile as (...all: unknown[]) => unknown)(...args);
  });
  return () => asked.mock.restore();
}

/** Whether the room's log holds a line with `text`. */
function logged(text: string): boolean {
  const db = new DatabaseSync(join(ROOM_HOME, "operations", "operations.db"), { readOnly: true });
  try {
    return !!db.prepare("SELECT 1 FROM log WHERE instr(line, ?) > 0").get(text);
  } finally {
    db.close();
  }
}

const entries = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).sort() : []);

test("a writer at rest in its own clean worktree, at the commit its turn made, is checked there: what the project ignores stays, a quiet ACCEPT waiting does not stop it, and no control worktree is made", async (t) => {
  const { tree, lead, peer, head } = await inWorktree("own-clean", t, "", { "Library/cache.bin": "warm" });
  const controls = entries(CONTROLS_DIR);
  await lead.mail({ to: peer.agent.id, signal: "ACCEPT", subject: "one more constant", body: "Holds." });
  const said = await lead.call("seatwork_acceptance", { seat: peer.agent.id });
  assert.ok(said.includes(`'s work at ${tree}: the commit ${head.slice(0, 8)} `), said);
  assert.match(said, /in its own worktree/);
  assert.match(said, /seatwork_worktree done lets a worktree go only when it is clean/);
  assert.equal(readFileSync(join(tree, "Library", "cache.bin"), "utf8"), "warm");
  assert.deepEqual(entries(CONTROLS_DIR), controls, "a control worktree was made");
});

test("a writer's own worktree is not where its work is checked while it holds a change or a file not committed, stands past the commit, or git cannot read it: a control worktree at the commit is", async (t) => {
  const { tree, lead, peer, head } = await inWorktree("own-unclean", t);
  const control = async (why: string) => {
    const checked = await checkedAt(lead, peer);
    assert.equal(checked.own, false, why);
    assert.equal(git(checked.at, "rev-parse", "HEAD"), head, why);
    assert.equal((await checkedAt(lead, peer)).own, false, why);
  };
  const own = async (why: string) => assert.equal((await checkedAt(lead, peer)).own, true, why);
  await own("clean");
  writeFileSync(join(tree, "scratch.txt"), "left\n");
  await control("an untracked file");
  rmSync(join(tree, "scratch.txt"));
  await own("the untracked file gone");
  appendFileSync(join(tree, "src", "parse.js"), "const n10 = 10;\n");
  await control("a change not committed");
  git(tree, "checkout", "--", "src/parse.js");
  await own("the change undone");
  git(tree, "commit", "-q", "--allow-empty", "-m", "past the turn");
  await control("HEAD past the commit");
  git(tree, "reset", "-q", "--hard", head);
  await own("HEAD back at the commit");
  const index = join(git(tree, "rev-parse", "--absolute-git-dir"), "index");
  const kept = readFileSync(index);
  writeFileSync(index, "not an index");
  await control("an index git cannot read");
  writeFileSync(index, kept);
  await own("the index back");
});

test("a writer's own worktree is not where its work is checked while the writer may still change it, or another seat works there: shown at work, starting, waiting on a person, its work held past its turn, a turn on its way, a resume planned, or another seat open in it", async (t) => {
  const { tree, lead, peer } = await inWorktree("own-busy", t);
  const control = async (why: string) => assert.equal((await checkedAt(lead, peer)).own, false, why);
  const own = async (why: string) => assert.equal((await checkedAt(lead, peer)).own, true, why);
  await own("at rest");
  for (const [why, look] of [
    ["at work", { status: "running" }],
    ["starting", { status: "initializing" }],
    ["waiting on a person", { pendingPermissions: [{}] }],
  ] as const) {
    const back = appShows(peer, look);
    await control(why);
    back();
    await own(`no longer ${why}`);
  }
  // an agent the app lists that the room did not open, in the worktree
  agents["stranger-own-busy"] = {
    refresh: async () => {},
    current: () => ({ status: "idle", provider: "claude", cwd: tree, title: "a stranger", labels: {} }),
  };
  await control("an agent of the app's in the worktree");
  delete agents["stranger-own-busy"];
  await own("the agent gone");
  agents["nowhere-own-busy"] = {
    refresh: async () => {},
    current: () => ({ status: "idle", provider: "claude", title: "an agent in no folder", labels: {} }),
  };
  await own("an agent of the app's in no folder");
  delete agents["nowhere-own-busy"];
  const other = await seat("other-own-busy", "claude-peer", lead.agent.id, "[Peer] another", tree);
  await control("another seat of the room in the worktree");
  await archived(other);
  await own("the other seat archived");
  const unlisted = await seat("unlisted-own-busy", "claude-peer", lead.agent.id, "[Peer] unlisted", tree);
  const shown = appShows(unlisted, { archivedAt: new Date().toISOString() });
  await control("a seat of the room in the worktree the app no longer lists, the room not told");
  shown();
  await archived(unlisted);
  await own("that seat archived");
  inBackground(peer);
  await quietTurn(peer, "held");
  await control("its work held past its turn");
  // the room's own record of its work going stands where the app's status read lags
  const lagging = appShows(peer, { status: "idle" });
  await control("its work held past its turn, the app's read of it at rest");
  lagging();
  inBackground(peer, false);
  await quietTurn(peer, "free");
  await own("its work done");
  refusesSend.add(peer.agent.id);
  await lead.mail({ to: peer.agent.id, signal: "REJECT", subject: "one more constant", body: "Name it n10." });
  await control("a turn on its way");
});

test("a writer whose last turn failed on the model service, with a resume of it planned, is not checked in its own worktree", async (t) => {
  const { lead, peer } = await inWorktree("own-resume", t);
  assert.equal((await checkedAt(lead, peer)).own, true);
  await call("agent.turn.before", { agent: peer.agent, turnId: "f1", turn: begun("f1") }, context);
  await fails(peer, "API Error: 529 Overloaded");
  assert.equal((await checkedAt(lead, peer)).own, false);
});

test("what changes while git reads a writer's own worktree is read again after it: the writer set to work, another seat come in, HEAD moved, or its folder gone, and its work is checked in a control worktree", async (t) => {
  const { tree, cwd, lead, peer, head } = await inWorktree("own-meanwhile", t, "out");
  const control = async (why: string, during: () => void) => {
    const done = atStatus(t, during);
    const checked = await checkedAt(lead, peer).finally(done);
    assert.equal(checked.own, false, why);
    assert.equal(git(checked.at, "rev-parse", "HEAD"), head, why);
  };
  assert.equal((await checkedAt(lead, peer)).own, true);
  let back = () => {};
  await control("the writer set to work", () => (back = appShows(peer, { status: "running" })));
  back();
  await control("another seat come in", () => {
    agents["stranger-meanwhile"] = {
      refresh: async () => {},
      current: () => ({ status: "idle", provider: "claude", cwd: tree, title: "a stranger", labels: {} }),
    };
  });
  delete agents["stranger-meanwhile"];
  await control("HEAD moved", () => git(tree, "commit", "-q", "--allow-empty", "-m", "meanwhile"));
  git(tree, "reset", "-q", "--hard", head);
  assert.equal((await checkedAt(lead, peer)).own, true);
  git(tree, "commit", "-q", "--allow-empty", "-m", "past");
  await control("HEAD back at the commit only while git reads", () => git(tree, "reset", "-q", "--hard", head));
  git(tree, "reset", "-q", "--hard", head);
  assert.equal((await checkedAt(lead, peer)).own, true);
  await control("its folder gone", () => rmSync(cwd, { recursive: true }));
  mkdirSync(cwd);
  assert.equal((await checkedAt(lead, peer)).own, true);
  rmSync(cwd, { recursive: true });
  assert.equal((await checkedAt(lead, peer)).own, false, "a folder gone before git read the worktree");
});

test("a Peer's successor in the worktree its predecessor worked in, the predecessor archived, is checked in that worktree", async (t) => {
  const { tree, lead, peer, head } = await inWorktree("own-rotated", t);
  const successor = rotatable(peer, tree);
  await lead.call("seatwork_rotate", { agent_id: peer.agent.id });
  await turnEnds(peer, "HANDOFF\nCURRENT TASK: one more constant\nPROGRESS: handed in\nBLOCKERS: none");
  const next = successor()!;
  await archived(peer);
  const said = await lead.call("seatwork_acceptance", { seat: next.agent.id });
  assert.ok(said.includes(`'s work at ${tree}: the commit ${head.slice(0, 8)} `), said);
  assert.match(said, /in its own worktree/);
});

test("an archived writer whose worktree was let go is checked in a control worktree of its project's repository at the commit its turn made", async (t) => {
  const { dir, tree, lead, peer, head } = await inWorktree("own-gone", t);
  await archived(peer);
  git(dir, "worktree", "remove", "--force", tree);
  const checked = await checkedAt(lead, peer);
  assert.equal(checked.own, false);
  assert.equal(git(checked.at, "rev-parse", "HEAD"), head);
  assert.match(readFileSync(join(checked.at, "src", "parse.js"), "utf8"), /const n9 = 9;/);
  assert.equal(logged("own worktree was not read"), false, "a worktree let go was logged as one not read");
});

test("a writer in its project's own checkout is checked in a control worktree, nothing said in the log", async (t) => {
  const dir = parserRepo("own-none");
  t.after(() => rmSync(join(ROOM_HOME, "projects.json"), { force: true }));
  registerProject(dir, "own-none");
  const sup = await seat("sup-own-none", "claude-supervisor", null, "[Supervisor] project", dir);
  const lead = await seat("lead-own-none", "claude-lead", sup.agent.id, "[Lead] stream", dir);
  const peer = await seat("peer-own-none", "claude-peer", lead.agent.id, "[Peer] own-none", dir);
  history(peer.agent.id).reset([{ item: { type: "user_message", text: BRIEF } }]);
  await startsNoted(sup.agent.id, lead.agent.id, peer.agent.id);
  appendFileSync(join(dir, "src", "parse.js"), "const n9 = 9;\n");
  await handIn(peer, "p1");
  const checked = await checkedAt(lead, peer);
  assert.equal(checked.own, false);
  assert.equal(git(checked.at, "rev-parse", "HEAD"), git(dir, "rev-parse", "HEAD"));
  assert.equal(logged("own worktree was not read"), false, "a writer in no worktree was logged as one not read");
});

test("a writer in the second worktree of its project is checked in that one", async (t) => {
  const { lead } = await inWorktree("own-second", t);
  const made = JSON.parse(await lead.call("seatwork_worktree", { do: "make", name: "v" })) as { worktree: string };
  const second = await seat("second-own", "claude-peer", lead.agent.id, "[Peer] second", made.worktree);
  history(second.agent.id).reset([{ item: { type: "user_message", text: BRIEF } }]);
  await startsNoted(second.agent.id);
  appendFileSync(join(made.worktree, "src", "parse.js"), "const n11 = 11;\n");
  await handIn(second, "s1");
  const said = await lead.call("seatwork_acceptance", { seat: second.agent.id });
  assert.ok(
    said.includes(`'s work at ${made.worktree}: the commit ${git(made.worktree, "rev-parse", "--short=8", "HEAD")} `),
    said,
  );
  assert.match(said, /in its own worktree/);
});

test("a writer whose worktree was let go, its folder left on disk by the app, is checked in a control worktree", async (t) => {
  const { tree, lead, peer, head } = await inWorktree("own-left", t);
  Object.assign(context.paseo.workspaces, { archive: async () => ({}) });
  await archived(peer);
  assert.equal((await checkedAt(lead, peer)).own, true);
  assert.match(await lead.call("seatwork_worktree", { do: "done", name: "w", discard: true }), /left/);
  assert.equal(existsSync(tree), true);
  const checked = await checkedAt(lead, peer);
  assert.equal(checked.own, false);
  assert.equal(git(checked.at, "rev-parse", "HEAD"), head);
});

test("the room's clean-up retires a control worktree idle past the logs' days, and git's worktree list forgets it", async (t) => {
  const { dir, tree, lead, peer } = await inWorktree("controls-gc", t);
  writeFileSync(join(tree, "scratch.txt"), "left\n");
  const { at } = await checkedAt(lead, peer);
  await call("rpc room.clean", {}, context);
  assert.ok(existsSync(at), "a control worktree in its keep went");
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 4 * 86_400_000 });
  try {
    await call("rpc room.clean", {}, context);
  } finally {
    mock.timers.reset();
  }
  assert.equal(existsSync(dirname(at)), false);
  assert.ok(!git(dir, "worktree", "list").includes(dirname(at)), "git still lists it");
});

test("a project taken out of the room takes its control worktrees with it; the room's stop waits for their deletion, at most its bound", async (t) => {
  const { tree, sup, lead, peer } = await inWorktree("controls-removed", t);
  writeFileSync(join(tree, "scratch.txt"), "left\n");
  const { at } = await checkedAt(lead, peer);
  for (const one of [peer, lead, sup]) await archived(one);
  const hq = await seat("hq-controls", "claude-hq", null, "[HQ] room", roomProjectDir());
  const rm = fs.promises.rm;
  let started = () => {};
  const deleting = new Promise<void>((done) => (started = done));
  let finish = () => {};
  const held = new Promise<void>((done) => {
    const timer = setTimeout(done, 8000);
    finish = () => {
      clearTimeout(timer);
      done();
    };
  });
  t.after(() => finish());
  t.mock.method(fs.promises, "rm", async (...args: Parameters<typeof rm>) => {
    started();
    // a deletion of many files, still going when the room stops
    await held;
    return rm(...args);
  });
  await hq.call("seatwork_unregister_project", { project: "controls-removed" });
  assert.equal(existsSync(dirname(at)), false, "the control worktree was not moved aside");
  await deleting;
  const began = Date.now();
  await stop();
  const waited = Date.now() - began;
  assert.ok(waited >= 1000 && waited < 5000, `the stop waited ${waited} ms`);
});
