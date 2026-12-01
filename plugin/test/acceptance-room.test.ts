import assert from "node:assert/strict";
import { appendFileSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock, test, type TestContext } from "node:test";
import { git } from "./support/git";
import { PASEO_HOME } from "../server/paths";
import { MAIL_CHARS, registerProject, ROOM_HOME } from "./support/room";
import { atBound } from "./support/mail";
import mailConfig from "../shared/mail.json";
import { parserRepo, type TestSeat, turnOf as begun } from "./support/seats";
import { cardsOf } from "./support/cards";
import { pluginRoom } from "./support/plugin";
import { startsNoted, turnHeadNoted } from "./support/start";
import { databaseIn } from "../server/acceptance/store";
import { ACCEPTANCE_DIR } from "../server/paths";
import { Rounds, SeatRounds } from "../server/orchestration/rounds";

const {
  call,
  client,
  context,
  seat,
  endTurn,
  history: seatHistory,
  inBackground,
  rotatable,
  turnEnds,
} = pluginRoom(["claude-supervisor", "claude-lead", "claude-peer"]);

const BRIEF = [
  "Outcome: the parser reads one more constant",
  "Write scope: src/parse.js",
  "Contract: the constants keep their values",
  "Acceptance evidence: `npm test` passes",
].join("\n");

/** Puts these entries in place of a seat's history in the app, as `host.turn` reads it. */
function history(who: TestSeat, entries: { item: unknown; turnId?: string }[]): void {
  seatHistory(who.agent.id).reset(entries);
}

/** A Peer's turn that edited its work, `file`, commits what its tree's tracked files hold uncommitted, and ends with its answer: what a Peer told nothing of the room hands in. */
async function handIn(peer: TestSeat, turnId: string, file = join("src", "parse.js")): Promise<void> {
  await call("agent.turn.before", { agent: peer.agent, turnId, turn: begun(turnId) }, context);
  await turnHeadNoted(peer.agent.id);
  if (git(peer.agent.cwd, "status", "--porcelain", "-uno").trim())
    git(peer.agent.cwd, "commit", "-qam", `work of ${turnId}`);
  await endTurn(
    peer,
    [
      {
        type: "tool_call",
        callId: `${turnId}-edit`,
        name: "Edit",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: join(peer.agent.cwd, file) },
      },
      { type: "assistant_message", text: "The parser reads one more constant; npm test passes." },
    ],
    turnId,
  );
}

/** A Supervisor, its Lead and a briefed Peer, the Peer's work in its tree, which its first hand-in commits; `project`, the test it is registered for: the folder is a project of the room until the test ends. */
async function briefed(name: string, left: Record<string, string> = {}, brief = BRIEF, project?: TestContext) {
  const dir = parserRepo(name);
  if (project) {
    project.after(() => rmSync(join(ROOM_HOME, "projects.json"), { force: true }));
    registerProject(dir, name);
  }
  const remote = `${dir}-remote.git`;
  rmSync(remote, { recursive: true, force: true });
  git(dir, "init", "-q", "--bare", remote);
  git(dir, "remote", "add", "origin", remote);
  const sup = await seat(`sup-${name}`, "claude-supervisor", null, "[Supervisor] project", dir);
  const lead = await seat(`lead-${name}`, "claude-lead", sup.agent.id, "[Lead] stream", dir);
  const peer = await seat(`peer-${name}`, "claude-peer", lead.agent.id, `[Peer] ${name}`, dir);
  history(peer, [{ item: { type: "user_message", text: brief } }]);
  await startsNoted(sup.agent.id, lead.agent.id, peer.agent.id);
  appendFileSync(join(dir, "src", "parse.js"), "const n9 = 9;\n");
  for (const [path, text] of Object.entries(left)) writeFileSync(join(dir, path), text);
  return { dir, sup, lead, peer };
}

/** A Lead's turn with `steps` that mails its Owner DONE in `text` and ends with the same words. */
async function doneTurn(who: TestSeat, turnId: string, steps: object[], text: string): Promise<void> {
  await call("agent.turn.before", { agent: who.agent, turnId, turn: begun(turnId) }, context);
  await who.mail({ to: "owner", signal: "DONE", body: text });
  await endTurn(who, [...steps, { type: "assistant_message", text }], turnId);
}

/** The note of a mail tool's answer. */
const noteOf = (receipt: string): string => JSON.parse(receipt).note ?? "";

/** The DONE reports a Supervisor has been handed. */
const dones = (sup: TestSeat) => sup.inbox.filter((text) => /subject="DONE/.test(text));

/** Rows of a table of the acceptance store. */
function rows(sql: string, ...params: string[]): Record<string, unknown>[] {
  const store = new DatabaseSync(databaseIn(ACCEPTANCE_DIR), { readOnly: true });
  try {
    return store
      .prepare(sql)
      .all(...params)
      .map((row) => ({ ...row }));
  } finally {
    store.close();
  }
}

/** What `judge` has been handed of its Peers' work: each mail it read that the room keeps as a hand-in to it. */
const candidates = (judge: TestSeat) => {
  const reports = new Set(
    rows("SELECT report FROM handins WHERE owner = ?", judge.agent.id).map((row) => String(row.report)),
  );
  return judge.inbox.filter((text) => reports.has(/<mail id="(\d+)"/.exec(text)?.[1] ?? ""));
};

/** A Lead and Peer whose committed candidate reached the Lead. */
async function handedIn(name: string, brief = BRIEF) {
  const { dir, sup, lead, peer } = await briefed(name, {}, brief);
  await handIn(peer, "p1");
  assert.equal(candidates(lead).length, 1, "the candidate reached the Lead");
  return { dir, sup, lead, peer };
}

/** The ACCEPTs the acceptance store keeps of a writer's work. */
function accepts(writer: string): { task: string; head: string; base: string }[] {
  const store = new DatabaseSync(databaseIn(ACCEPTANCE_DIR), { readOnly: true });
  try {
    return store.prepare("SELECT task, head, base FROM accepts WHERE writer = ? ORDER BY id").all(writer) as never;
  } finally {
    store.close();
  }
}

/** The Lead's ACCEPT: its answer, and the mail as the Peer reads it. */
async function accept(
  lead: TestSeat,
  peer: TestSeat,
  body = "Read and run.",
): Promise<{ receipt: string; mail: string }> {
  const receipt = await lead.mail({ to: peer.agent.id, signal: "ACCEPT", subject: "one more constant", body });
  return { receipt, mail: peer.inbox.filter((text) => text.includes(body)).at(-1) ?? "" };
}

/** The id of a mail as its reader was handed it. */
const mailId = (envelope: string) => /<mail id="(\d+)"/.exec(envelope)![1];

/** The commit a folder's HEAD stands at. */
const headOf = (dir: string) => git(dir, "rev-parse", "HEAD").trim();

/** The hand-ins of `writers` no verdict judged, by the mail each went up in, oldest first; those that went up to the seat whose task is `owner` when given. */
const unjudged = (writers: readonly string[], owner?: string): string[] =>
  rows(
    `SELECT report FROM handins WHERE verdict IS NULL AND writer IN (SELECT value FROM json_each(?))${owner ? " AND owner = ?" : ""} ORDER BY at, report`,
    JSON.stringify(writers),
    ...(owner ? [owner] : []),
  ).map((row) => String(row.report));

/** A seat the app archived: no longer listed, and the room told. */
async function archived(who: TestSeat): Promise<void> {
  const handle = client.agents.ref(who.agent.id) as { current(): object };
  const now = handle.current.bind(handle);
  Object.assign(handle, { current: () => ({ ...now(), archivedAt: new Date().toISOString() }) });
  await call("agent.archive.after", { agent: who.agent, archivedAt: new Date().toISOString() }, context);
}

/** A Supervisor and a writing Peer it opened itself at its Owner's word, with no Lead between, the Peer's work committed and handed in. */
async function supervisorsPeer(name: string, t: TestContext) {
  const dir = parserRepo(name);
  t.after(() => rmSync(join(ROOM_HOME, "projects.json"), { force: true }));
  registerProject(dir, name);
  const remote = `${dir}-remote.git`;
  rmSync(remote, { recursive: true, force: true });
  git(dir, "init", "-q", "--bare", remote);
  git(dir, "remote", "add", "origin", remote);
  const sup = await seat(`sup-${name}`, "claude-supervisor", null, "[Supervisor] project", dir);
  const peer = await seat(`peer-${name}`, "claude-peer", sup.agent.id, `[Peer] ${name}`, dir);
  history(peer, [{ item: { type: "user_message", text: BRIEF } }]);
  await startsNoted(sup.agent.id, peer.agent.id);
  appendFileSync(join(dir, "src", "parse.js"), "const n9 = 9;\n");
  await handIn(peer, "p1");
  return { dir, sup, peer };
}

test("a Peer a Supervisor opened itself hands in to it, and the Supervisor's ACCEPT is the verdict the room keeps, at the Peer's head", async (t) => {
  const { dir, sup, peer } = await supervisorsPeer("sup-own-accept", t);
  assert.equal(candidates(sup).length, 1, "the candidate reached the Supervisor");
  await accept(sup, peer);
  assert.deepEqual(
    accepts(peer.agent.id).map((one) => one.head),
    [headOf(dir)],
  );
});

test("a Supervisor's own Peer's hand-in closes on the Supervisor's verdict, with no Lead's DONE: it is judged and the answer it was owed is settled", async (t) => {
  const { sup, peer } = await supervisorsPeer("sup-own-close", t);
  assert.match(await sup.call("seatwork_inbox", {}), /you owe an answer/);
  await sup.mail({ to: peer.agent.id, signal: "REJECT", subject: "one more constant", body: "Add its test." });
  assert.deepEqual(
    rows("SELECT verdict FROM handins WHERE writer = ?", peer.agent.id).map((row) => row.verdict),
    ["returned"],
  );
  assert.doesNotMatch(await sup.call("seatwork_inbox", {}), /you owe/);
});

test("a Supervisor judges only a Peer it opened itself: its verdict on a Peer of its Lead's is refused, and the hand-in stays the Lead's to judge", async () => {
  const { sup, lead, peer } = await handedIn("sup-not-around");
  await assert.rejects(
    sup.mail({ to: peer.agent.id, signal: "ACCEPT", subject: "one more constant", body: "Looks right." }),
    /"code":"SIGNAL_OFF_ROUTE"/,
  );
  assert.deepEqual(accepts(peer.agent.id), []);
  await accept(lead, peer);
  assert.equal(accepts(peer.agent.id).length, 1);
});

test("a Lead's verdict on the hand-in of a Peer it archived, sent to the short id its header shows, is recorded on that hand-in and delivered to no one, and its receipt says so; a verdict with no hand-in left to judge is refused as gone (l/doi-don-vi-9 F3)", async () => {
  const { lead, peer } = await handedIn("verdict-archived");
  const report = Number(mailId(candidates(lead).at(-1)!));
  const before = peer.inbox.length;
  await archived(peer);
  const receipt = JSON.parse(
    await lead.mail({
      to: peer.agent.id.slice(0, 8),
      reply_to: report,
      signal: "ACCEPT",
      body: "Accepted on its commit: npm test passes.",
    }),
  ) as { sent: number; state: string };
  assert.ok(receipt.sent > 0, "the verdict was not kept");
  assert.match(receipt.state, new RegExp(`#${report}\\b`), "the receipt does not say which hand-in the verdict is on");
  assert.equal(peer.inbox.length, before, "the archived Peer was handed the verdict");
  await assert.rejects(
    lead.mail({ to: peer.agent.id, signal: "REJECT", body: "Sent back after all." }),
    /"code":"RECIPIENT_GONE"/,
  );
  assert.deepEqual(unjudged([peer.agent.id]), [], "the recorded verdict left the hand-in unjudged");
});

test("a REJECT recorded on the hand-in of a Peer its Lead archived ends no round: it counts nothing on the run card, the task or the seat, and carries no note", async () => {
  const { lead, peer } = await handedIn("verdict-archived-rounds");
  const report = Number(mailId(candidates(lead).at(-1)!));
  const roundsOf = () =>
    cardsOf(lead.agent.id).flatMap((card) => card.seats.filter((row) => row.seat === peer.agent.id));
  const before = roundsOf();
  await archived(peer);
  const receipt = await lead.mail({
    to: peer.agent.id,
    reply_to: report,
    signal: "REJECT",
    subject: "one more constant",
    body: "Name it n10.",
    needs: "nothing",
  });
  assert.match(JSON.parse(receipt).state, new RegExp(`is recorded on its hand-in #${report}\\b`));
  assert.doesNotMatch(receipt, /"note"/);
  assert.deepEqual(roundsOf(), before, "the verdict on a gone seat's hand-in counted a round on the run card");
  assert.deepEqual(
    [
      new Rounds(join(ROOM_HOME, "rounds.json")).open(peer.agent.id),
      new SeatRounds(join(ROOM_HOME, "seat-rounds.json")).count(peer.agent.id),
    ],
    [false, 0],
    "the verdict on a gone seat's hand-in counted its task or its seat again",
  );
});

test("a verdict to the successor of a Peer replaced after its hand-in judges the hand-ins of both", async () => {
  const { dir, lead, peer } = await handedIn("done-rotated-unjudged");
  const first = mailId(candidates(lead).at(-1)!);
  const successor = rotatable(peer, dir);
  await lead.call("seatwork_rotate", { agent_id: peer.agent.id });
  await turnEnds(peer, "HANDOFF\nCURRENT TASK: one more constant\nPROGRESS: handed in\nBLOCKERS: none");
  const next = successor()!;
  appendFileSync(join(dir, "src", "parse.js"), "const n10 = 10;\n");
  await handIn(next, "s1");
  const second = mailId(candidates(lead).at(-1)!);
  assert.deepEqual(unjudged([peer.agent.id, next.agent.id]).sort(), [first, second].sort());
  await accept(lead, next);
  assert.deepEqual(
    unjudged([peer.agent.id, next.agent.id]),
    [],
    "the successor's ACCEPT left a hand-in of its task unjudged",
  );
});

test("a Peer adopted by a new Lead after its Lead was archived brings its unjudged hand-in to the new Lead, until the new Lead's verdict", async () => {
  const { dir, sup, lead, peer } = await handedIn("done-adopted-unjudged");
  const report = mailId(candidates(lead).at(-1)!);
  await archived(lead);
  const next = await seat("lead-done-adopted-unjudged-2", "claude-lead", sup.agent.id, "[Lead] stream again", dir);
  await next.adopt(peer.agent.id);
  assert.deepEqual(
    unjudged([peer.agent.id], next.agent.id),
    [report],
    "the adopted Peer's hand-in was not the new Lead's",
  );
  await accept(next, peer);
  assert.deepEqual(unjudged([peer.agent.id]), []);
});

test("a verdict judges the hand-ins of the seat it goes to, whatever its thread names: a thread naming another Peer's task leaves that Peer's hand-in unjudged", async () => {
  const { dir, lead, peer } = await handedIn("verdict-thread");
  const other = await seat("peer-verdict-thread-b", "claude-peer", lead.agent.id, "[Peer] verdict-thread b", dir);
  history(other, [{ item: { type: "user_message", text: BRIEF } }]);
  await startsNoted(other.agent.id);
  await lead.mail({ to: other.agent.id, thread: "units", subject: "units", body: "Only table units." });
  appendFileSync(join(dir, "src", "parse.js"), "const n10 = 10;\n");
  await handIn(other, "b1");
  const theirs = mailId(candidates(lead).at(-1)!);
  await lead.mail({ to: peer.agent.id, thread: "units", signal: "ACCEPT", subject: "constant", body: "Read and run." });
  assert.deepEqual(
    unjudged([peer.agent.id, other.agent.id]),
    [theirs],
    "the thread moved the verdict to another Peer's task",
  );
});

test("one ACCEPT to two Peers judges the hand-ins of each", async () => {
  const { dir, lead, peer } = await handedIn("verdict-two");
  const other = await seat("peer-verdict-two-b", "claude-peer", lead.agent.id, "[Peer] verdict-two b", dir);
  history(other, [{ item: { type: "user_message", text: BRIEF } }]);
  await startsNoted(other.agent.id);
  appendFileSync(join(dir, "src", "parse.js"), "const n10 = 10;\n");
  await handIn(other, "b1");
  await lead.mail({ to: [peer.agent.id, other.agent.id], signal: "ACCEPT", subject: "both", body: "Read and run." });
  assert.deepEqual(
    unjudged([peer.agent.id, other.agent.id]),
    [],
    "an ACCEPT to two Peers left their hand-ins unjudged",
  );
});

test("a verdict whose reply_to is another seat's hand-in is refused, naming the hand-ins the seat it goes to owes, and nothing is sent", async () => {
  const { dir, lead, peer } = await handedIn("verdict-reply-to");
  const mine = mailId(candidates(lead).at(-1)!);
  const other = await seat("peer-verdict-reply-to-b", "claude-peer", lead.agent.id, "[Peer] verdict-reply-to b", dir);
  history(other, [{ item: { type: "user_message", text: BRIEF } }]);
  await startsNoted(other.agent.id);
  appendFileSync(join(dir, "src", "parse.js"), "const n10 = 10;\n");
  await handIn(other, "b1");
  const theirs = mailId(candidates(lead).at(-1)!);
  const before = peer.inbox.length;
  await assert.rejects(
    lead.mail({
      to: peer.agent.id,
      reply_to: Number(theirs),
      signal: "ACCEPT",
      subject: "constant",
      body: "Read and run.",
    }),
    (error: Error) => /INVALID_ARGUMENT/.test(error.message) && error.message.includes(`#${mine}`),
  );
  assert.equal(peer.inbox.length, before, "the refused verdict reached the Peer");
});

/** Has the app make each worktree as it does, a branch off the project's checkout in a folder of its home, each folder's name opening with `folder`; the folders made. */
function worktreesMade(name: string, folder = ""): string[] {
  const made: string[] = [];
  Object.assign(context.paseo, {
    workspaces: {
      create: async (options: { source: { cwd: string; branchName: string } }) => {
        const directory = join(PASEO_HOME, "worktrees", name, `${folder}${made.length + 1}`);
        rmSync(directory, { recursive: true, force: true });
        git(options.source.cwd, "worktree", "add", "-q", "-b", options.source.branchName, directory);
        made.push(directory);
        return { id: `ws-${name}-${made.length}`, directory };
      },
    },
  });
  return made;
}

test("a Lead's successor is told at its DONE of the worktree the Lead it replaced made, which still stands", async (t) => {
  const name = "worktree-successor";
  const { dir, sup, lead } = await briefed(name, {}, BRIEF, t);
  const made = worktreesMade(name);
  await lead.call("seatwork_worktree", { do: "make", name: "store" });
  const [tree] = made;
  const successor = rotatable(lead, dir);
  await sup.call("seatwork_rotate", { agent_id: lead.agent.id });
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the store\nPROGRESS: a worktree made\nBLOCKERS: none");
  await doneTurn(successor()!, "s1", [], "DONE: the store");
  assert.match(
    dones(sup).at(-1)!,
    new RegExp(`worktrees still there at DONE: ${tree.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")} \\(store\\)`),
    "the successor's DONE did not name the worktree of its task",
  );
});

test("a DONE a Lead sent at the most a header may be, under which its turn's end names the worktrees still standing in folders a header writes long, reaches its Supervisor with every line the room added, within one delivery", async (t) => {
  const name = "worktrees-at-bound";
  const { sup, lead } = await briefed(name, {}, BRIEF, t);
  // a "&" is written as five characters in a header, so a short folder makes a long note
  worktreesMade(name, "&".repeat(20));
  for (let n = 1; n <= 5; n += 1) await lead.call("seatwork_worktree", { do: "make", name: `store${n}` });
  await call("agent.turn.before", { agent: lead.agent, turnId: "at-bound", turn: begun("at-bound") }, context);
  const sent = await atBound(t, (args) => lead.mail(args), {
    to: "owner",
    signal: "DONE",
    subject: "the store",
    body: "x".repeat(MAIL_CHARS),
    thread: "t".repeat(255),
  });
  assert.ok(sent.kept, "the DONE was not kept for the turn's end");
  await endTurn(lead, [{ type: "assistant_message", text: "DONE: the store" }], "at-bound");
  const done = dones(sup).at(-1) ?? "";
  assert.match(
    done,
    /note="the seat ended its turn with DONE; worktrees still there at DONE: [^"]*(&amp;){20}5 \(store5\)/,
  );
  for (const text of sup.inbox)
    assert.ok(text.length <= mailConfig.deliveryChars, `a delivery of ${text.length} characters`);
});

test("a Peer its Lead's successor took over, archived with its hand-in to the Lead unjudged, keeps its start past the logs' days: the successor may still judge it", async () => {
  const { dir, sup, lead, peer } = await handedIn("unjudged-taken-over");
  const successor = rotatable(lead, dir);
  await sup.call("seatwork_rotate", { agent_id: lead.agent.id });
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the parser\nPROGRESS: a hand-in waits\nBLOCKERS: none");
  assert.ok(successor(), "the Lead was not replaced");
  await archived(lead);
  await archived(peer);
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 4 * 86_400_000 });
  try {
    await call("rpc room.clean", {}, context);
  } finally {
    mock.timers.reset();
  }
  assert.deepEqual(
    rows("SELECT agent_id FROM seats WHERE agent_id = ?", peer.agent.id),
    [{ agent_id: peer.agent.id }],
    "the start of a Peer whose hand-in the successor may still judge went",
  );
});

test("a Peer archived with its hand-in unjudged, whose Lead a successor then replaced, is not kept for a verdict: its Lead is gone, so its start goes past the logs' days", async () => {
  const { dir, sup, lead, peer } = await handedIn("unjudged-rotated");
  await archived(peer);
  const successor = rotatable(lead, dir);
  await sup.call("seatwork_rotate", { agent_id: lead.agent.id });
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the parser\nPROGRESS: a hand-in waits\nBLOCKERS: none");
  assert.ok(successor(), "the Lead was not replaced");
  // the app archives the replaced Lead, as the rotation asked
  await archived(lead);
  assert.equal(rows("SELECT writer FROM handins WHERE writer = ? AND verdict IS NULL", peer.agent.id).length, 1);
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 4 * 86_400_000 });
  try {
    await call("rpc room.clean", {}, context);
  } finally {
    mock.timers.reset();
  }
  assert.deepEqual(
    rows("SELECT agent_id FROM seats WHERE agent_id = ?", peer.agent.id),
    [],
    "the start of a Peer whose Lead is gone was kept for a verdict no seat can give",
  );
});

test("a verdict whose reply_to is the hand-in of the Peer a successor replaced reaches the successor", async () => {
  const { dir, lead, peer } = await handedIn("reply-to-successor");
  const report = Number(mailId(candidates(lead).at(-1)!));
  const successor = rotatable(peer, dir);
  await lead.call("seatwork_rotate", { agent_id: peer.agent.id });
  await turnEnds(peer, "HANDOFF\nCURRENT TASK: one more constant\nPROGRESS: handed in\nBLOCKERS: none");
  const next = successor()!;
  const receipt = await lead.mail({
    to: next.agent.id,
    reply_to: report,
    signal: "ACCEPT",
    subject: "constant",
    body: "Holds as handed in.",
  });
  assert.deepEqual(JSON.parse(receipt).to, [`peer ${next.agent.id}`], "the ACCEPT did not go to the successor");
});

test("an ACCEPT given while the writer's newer hand-in waits for its judge unread keeps no accept, and leaves that hand-in unjudged", async () => {
  const { dir, lead, peer } = await handedIn("accept-unread");
  const judged = Number(mailId(candidates(lead).at(-1)!));
  await call("agent.turn.before", { agent: lead.agent, turnId: "l1", turn: begun("l1") }, context);
  appendFileSync(join(dir, "src", "parse.js"), "const n10 = 10;\n");
  const seen = lead.inbox.length;
  await handIn(peer, "p2");
  assert.equal(lead.inbox.length, seen, "the newer hand-in waits for the Lead's turn to end");
  await lead.mail({ reply_to: judged, signal: "ACCEPT", subject: "n9", body: "Read and run." });
  await endTurn(lead, [{ type: "assistant_message", text: "Judged." }], "l1");
  const newer = mailId(lead.inbox.at(-1)!);
  assert.deepEqual(accepts(peer.agent.id), [], "an accept was kept at the head of a hand-in no verdict judged");
  assert.deepEqual(unjudged([peer.agent.id]), [newer], "the verdict on the older hand-in judged the newer one");
});

test("an ACCEPT carries no line to its writer, and is kept at the head a turn of the writer's own last moved HEAD to, with the commit it started on as base", async () => {
  const { dir, lead, peer } = await handedIn("accept-kept");
  const { mail } = await accept(lead, peer);
  assert.doesNotMatch(mail, /\[room\]/);
  const [kept, ...more] = accepts(peer.agent.id);
  assert.equal(more.length, 0);
  assert.equal(kept.head, git(dir, "rev-parse", "HEAD"));
  assert.equal(kept.base, git(dir, "rev-parse", "HEAD~1"));
  assert.ok(kept.task);
});

test("an ACCEPT of work handed in with a file left uncommitted goes to its writer with no note and no waiver, and is kept at the head handed in", async () => {
  const { dir, lead, peer } = await briefed("accept-plain", { "notes.txt": "scratch\n" });
  await handIn(peer, "p1");
  assert.equal(candidates(lead).length, 1);
  const { receipt } = await accept(lead, peer);
  assert.equal(noteOf(receipt), "", "the ACCEPT came back with a note");
  await lead.mail({ to: peer.agent.id, subject: "next", body: "Start the next part." });
  assert.match(peer.inbox.join("\n"), /Read and run\./, "the ACCEPT did not reach the writer");
  assert.deepEqual(
    accepts(peer.agent.id).map((one) => one.head),
    [headOf(dir)],
    "the ACCEPT was not kept",
  );
});

test("a Lead's DONE goes up as written, after its ACCEPT of work handed in with a file left uncommitted", async () => {
  const { sup, lead, peer } = await briefed("done-as-written", { "notes.txt": "scratch\n" });
  await handIn(peer, "p1");
  await accept(lead, peer);
  await doneTurn(lead, "l1", [], "DONE: one more constant");
  assert.equal(dones(sup).length, 1, "the DONE did not go up");
  assert.match(dones(sup)[0], /DONE: one more constant/);
  assert.doesNotMatch(dones(sup)[0], /\[room\]/, "the room wrote under the DONE");
});

test("the run's card counts a REJECT and the ACCEPT after it as two rounds of the writer", async () => {
  const { dir, lead, peer } = await briefed("accept-counted");
  await handIn(peer, "p1");
  await lead.mail({ to: peer.agent.id, signal: "REJECT", subject: "one more constant", body: "Name it n10." });
  appendFileSync(join(dir, "src", "parse.js"), "const n10 = 10;\n");
  await handIn(peer, "p2");
  await accept(lead, peer);
  const [card] = cardsOf(lead.agent.id);
  assert.deepEqual(
    card.seats.filter((row) => row.seat === peer.agent.id).map((row) => [row.rounds, row.rejects]),
    [[2, 1]],
  );
});

test("an acceptance copy is the commit a turn of the writer's own last moved HEAD to, with what the tree gained since left out, and the installed dependencies linked", async () => {
  const { dir, lead, peer } = await handedIn("accept-copy");
  mkdirSync(join(dir, "node_modules"));
  appendFileSync(join(dir, "src", "parse.js"), "const n10 = 10;\n");
  const said = await lead.call("seatwork_acceptance", { seat: peer.agent.id });
  const copy = /at (.+?): the commit/.exec(said)![1];
  const text = readFileSync(join(copy, "src", "parse.js"), "utf8");
  assert.match(text, /const n9 = 9;/);
  assert.doesNotMatch(text, /n10/);
  assert.ok(lstatSync(join(copy, "node_modules")).isSymbolicLink(), "the installed dependencies are linked");
  assert.ok(copy.startsWith(ROOM_HOME), "the copy lies in the room home, where GC clears it");
});

test("a Lead's DONE held by its background work goes up once, at the end of the turn that work wakes, with that turn's words", async () => {
  const { sup, lead, peer } = await handedIn("done-held");
  await accept(lead, peer);
  inBackground(lead);
  await doneTurn(lead, "l1", [], "DONE: one more constant\nthe integration run is still going");
  assert.deepEqual(dones(sup), [], "the DONE went up while the Lead's run still ran");
  inBackground(lead, false);
  await doneTurn(lead, "l2", [], "DONE: one more constant\nthe integration run passed");
  assert.equal(dones(sup).length, 1);
  assert.match(dones(sup)[0], /the integration run passed/);
});

test("an ACCEPT is kept at the head its writer handed in, whatever another Peer committed and handed in on top; both accepts are kept", async () => {
  const { dir, lead, peer } = await handedIn("accept-other-seat");
  const taken = headOf(dir);
  const other = await seat("other-accept-other-seat", "claude-peer", lead.agent.id, "[Peer] another task", dir);
  history(other, [{ item: { type: "user_message", text: BRIEF } }]);
  await startsNoted(other.agent.id);
  appendFileSync(join(dir, "src", "parse.js"), "const n10 = 10;\n");
  await accept(lead, peer, "Holds.");
  await handIn(other, "o1");
  await accept(lead, peer, "Holds, again.");
  await accept(lead, other, "Holds too.");
  assert.deepEqual(rows("SELECT writer, head FROM accepts WHERE accepter = ? ORDER BY id", lead.agent.id), [
    { writer: peer.agent.id, head: taken },
    { writer: other.agent.id, head: headOf(dir) },
  ]);
});

test("an ACCEPT to the successor of a Peer handed over after its hand-in reads that hand-in: its accept is kept at that hand-in's head", async (t) => {
  const { dir, lead, peer } = await briefed("accept-rotated", {}, BRIEF, t);
  await handIn(peer, "p1");
  const taken = headOf(dir);
  const successor = rotatable(peer, dir);
  await lead.call("seatwork_rotate", { agent_id: peer.agent.id });
  await turnEnds(peer, "HANDOFF\nCURRENT TASK: one more constant\nPROGRESS: handed in\nBLOCKERS: none");
  const next = successor()!;
  await lead.mail({ to: next.agent.id, signal: "ACCEPT", subject: "one more constant", body: "Holds." });
  assert.deepEqual(
    accepts(next.agent.id).map(({ head }) => head),
    [taken],
  );
});
