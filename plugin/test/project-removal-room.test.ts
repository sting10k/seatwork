import assert from "node:assert/strict";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { MailEngine } from "../server/coordination/engine";
import { KEEP_LOG_DAYS } from "../server/gc";
import { roomProjectDir } from "../server/orchestration/registry";
import { KNOWLEDGE_DIR } from "../server/paths";
import { storeStats } from "../server/sqlite";
import { pluginRoom } from "./support/plugin";
import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import { projectFolder, type TestSeat } from "./support/seats";

/** What HQ is told of a project's seats when it removes the project: the seats the room's records hold of it, archived or not, each under the seat it reported to. */

const { agents, call, client, context, seat, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "codex-scribe"],
  { policy: (policy) => void (policy.timeline.mode = "on") },
);

const DAY_MS = 24 * 60 * 60 * 1000;
let made = 0;

/** HQ, started once for the file. */
let hqSeat: Promise<TestSeat> | null = null;
const hq = () => (hqSeat ??= seat("hq-removal", "claude-hq", null, "[HQ] room", roomProjectDir()));

/** A seat of `provider` under `parent`, with a fresh id. */
const under = (provider: string, parent: TestSeat | null, title: string, cwd: string) =>
  seat(`removal-${(made += 1)}`, provider, parent?.agent.id ?? null, title, cwd);

/** A narrator of the project registered as `name`, in its home's narrator folder. */
function scribeOf(name: string): Promise<TestSeat> {
  const folder = join(ROOM_HOME, "projects", name, "narrator");
  mkdirSync(folder, { recursive: true });
  return under("codex-scribe", null, `Scribe - ${name}`, folder);
}

/** The app archives the seat: it lists it no more; it tells the room through its archive hook where `told`. */
async function archive(who: TestSeat, told = true): Promise<void> {
  const handle = agents[who.agent.id] as { current(): object; archive?: () => Promise<void> };
  const now = handle.current.bind(handle);
  const at = new Date().toISOString();
  handle.current = () => ({ ...now(), archivedAt: at });
  if (told) await call("agent.archive.after", { agent: who.agent, archivedAt: at }, context);
}

/** The app archives a narrator when the room asks, and lists it no more. */
function archivedWhenAsked(who: TestSeat): void {
  const handle = agents[who.agent.id] as { archive?: () => Promise<void> };
  handle.archive = () => archive(who, false);
}

/** The words the app shows of a seat's title, as `<name> - <words>` for a seat it shows by name. */
const appShown = (who: TestSeat) => (agents[who.agent.id] as { current(): { title: string } }).current().title;

/** The line the answer should hold for `who` at `depth`: its role, its name and its title as the app shows them. */
function lineOf(role: string, who: TestSeat, depth: number, words: string, mark = ""): string {
  const shown = appShown(who);
  const name = shown === words ? "" : ` ${shown.slice(0, shown.length - ` - ${words}`.length)}`;
  return `${"  ".repeat(depth)}- ${role}${name} "${words}"${mark}`;
}

/** The lines of the answer's list of seats, after its head; null where it has no head. */
function listed(answer: string): string[] | null {
  const lines = answer.split("\n");
  const head = lines.findIndex((line) => line.startsWith("Seats of "));
  return head < 0 ? null : lines.slice(head + 1);
}

/** The files of the record stores the room holds open. */
const recordsOpen = () =>
  storeStats()
    .map((store) => store.file)
    .filter((file) => file.endsWith("knowledge.db"));

test("a Lead with Peers and a Scribe: every seat of the project the records hold is named, archived or not, each under the seat it reported to, with the words the app shows, and no seat of another project; the project's record is closed, the room's stays open", async () => {
  const root = projectFolder("orchard");
  const other = projectFolder("quarry");
  const boss = await hq();
  const supervisor = await under("claude-supervisor", boss, "[Supervisor] orchard", root);
  const lead = await under("claude-lead", supervisor, "[Lead] Fix the parser and its tests", root);
  const tester = await under("claude-peer", lead, "[Peer] Run the soak tests on every platform we ship", root);
  const docs = await under("claude-lead", supervisor, "[Lead] Write the guide", root);
  const reviewer = await under("claude-peer", lead, "[Peer:review] Review the parser fix", root);
  const scribe = await scribeOf("orchard");
  archivedWhenAsked(scribe);
  const elsewhere = await under("claude-supervisor", boss, "[Supervisor] quarry", other);
  // a turn of each kept in its record: the project's store and the room's are open
  await turnEnds(boss, "Ready.");
  await turnEnds(supervisor, "Ready.");
  const record = join(ROOM_HOME, "projects", "orchard", "knowledge", "knowledge.db");
  const room = join(KNOWLEDGE_DIR, "knowledge.db");
  assert.deepEqual(
    [room, record].map((file) => recordsOpen().includes(file)),
    [true, true],
  );
  for (const one of [tester, reviewer, docs, lead, supervisor, elsewhere]) await archive(one);

  const answer = await boss.call("seatwork_unregister_project", { project: "orchard" });
  assert.equal(recordsOpen().includes(record), false, "the record of a project gone holds its file open");
  assert.equal(recordsOpen().includes(room), true, "the room's record was closed with it");

  assert.match(answer, /^unregistered: orchard at /);
  assert.match(answer, new RegExp(`Its Scribe ${scribe.agent.id} is archived\\.`));
  assert.deepEqual(listed(answer), [
    `- supervisor "orchard"`,
    lineOf("lead", lead, 1, "Fix the parser and its tests"),
    lineOf("peer", tester, 2, "Run the soak tests on every"),
    lineOf("peer", reviewer, 2, "Review the parser fix"),
    lineOf("lead", docs, 1, "Write the guide"),
    `- scribe "Scribe - orchard"`,
  ]);
});

test("a Supervisor with one Peer under it, removed through a link to its folder: both are named, its Scribe is archived, and the app is asked for its agents once", async () => {
  const real = join(PROJECT, "..", "linked-real");
  mkdirSync(real, { recursive: true });
  const link = join(PROJECT, "..", "linked-way");
  symlinkSync(real, link);
  registerProject(link, "linked");
  const boss = await hq();
  const supervisor = await under("claude-supervisor", boss, "[Supervisor] linked", real);
  const peer = await under("claude-peer", supervisor, "[Peer] Run npm soak", real);
  const scribe = await scribeOf("linked");
  archivedWhenAsked(scribe);
  await archive(peer);
  await archive(supervisor);
  const list = client.agents.list;
  let asked = 0;
  client.agents.list = (options?: { subscribe?: object }) => {
    if (!options?.subscribe) asked += 1;
    return list(options);
  };

  const answer = await boss.call("seatwork_unregister_project", { project: "linked" }).finally(() => {
    client.agents.list = list;
  });

  assert.equal(asked, 1, "the app was asked for its agents more than once");
  assert.match(answer, new RegExp(`Its Scribe ${scribe.agent.id} is archived\\.`));
  assert.deepEqual(listed(answer), [
    `- supervisor "linked"`,
    lineOf("peer", peer, 1, "Run npm soak"),
    `- scribe "Scribe - linked"`,
  ]);
});

test("past twelve seats: every seat of an upper level is named before any of a lower one, in tree order, and the rest are counted by role from the records", async () => {
  const root = projectFolder("terraces");
  const boss = await hq();
  const supervisor = await under("claude-supervisor", boss, "[Supervisor] terraces", root);
  const first = await under("claude-lead", supervisor, "[Lead] First wing", root);
  const peers: TestSeat[] = [];
  for (let n = 1; n <= 10; n += 1) peers.push(await under("claude-peer", first, `[Peer] Step ${n}`, root));
  const second = await under("claude-lead", supervisor, "[Lead] Second wing", root);
  const last = await under("claude-peer", second, "[Peer] Last step", root);
  for (const one of [...peers, last, first, second, supervisor]) await archive(one);

  const answer = await boss.call("seatwork_unregister_project", { project: "terraces" });

  assert.deepEqual(listed(answer), [
    `- supervisor "terraces"`,
    lineOf("lead", first, 1, "First wing"),
    ...peers.slice(0, 9).map((peer, at) => lineOf("peer", peer, 2, `Step ${at + 1}`)),
    lineOf("lead", second, 1, "Second wing"),
    "- and 2 more in the records: 2 peer",
  ]);
});

test("past twelve seats, the rest of more than one role are counted by each role the records hold, the largest count first", async () => {
  const root = projectFolder("paddock");
  const boss = await hq();
  const supervisor = await under("claude-supervisor", boss, "[Supervisor] paddock", root);
  const peers: TestSeat[] = [];
  for (let n = 1; n <= 11; n += 1) peers.push(await under("claude-peer", supervisor, `[Peer] Gate ${n}`, root));
  const lead = await under("claude-lead", supervisor, "[Lead] Fence the paddock", root);
  const posts = [
    await under("claude-peer", lead, "[Peer] Set the posts", root),
    await under("claude-peer", lead, "[Peer] Hang the wire", root),
  ];
  for (const one of [...posts, ...peers, lead, supervisor]) await archive(one);

  const answer = await boss.call("seatwork_unregister_project", { project: "paddock" });

  assert.deepEqual(listed(answer), [
    `- supervisor "paddock"`,
    ...peers.map((peer, at) => lineOf("peer", peer, 1, `Gate ${at + 1}`)),
    "- and 3 more in the records: 2 peer, 1 lead",
  ]);
});

test("a project of which the room holds no seat record is told as that, with the days the room keeps an archived seat's record, never as a project that had no seat", async () => {
  projectFolder("fallow");
  const boss = await hq();

  const answer = await boss.call("seatwork_unregister_project", { project: "fallow" });

  assert.equal(listed(answer), null);
  assert.equal(
    answer.split("\n").at(-1),
    `The room holds no seat record of fallow; a seat archived more than about ${KEEP_LOG_DAYS} days ago may no longer be in its records.`,
  );
});

test("a seat the room learned was archived on an earlier UTC day is archived on or before that day, and one archived today carries no day", async (t) => {
  const root = projectFolder("hedgerow");
  const boss = await hq();
  const supervisor = await under("claude-supervisor", boss, "[Supervisor] hedgerow", root);
  const old = await under("claude-peer", supervisor, "[Peer] Plant the hedge", root);
  const recent = await under("claude-peer", supervisor, "[Peer] Trim the hedge", root);
  const then = Date.now() - 2 * DAY_MS;
  t.mock.timers.enable({ apis: ["Date"], now: then });
  await archive(old);
  t.mock.timers.reset();
  await archive(recent);
  await archive(supervisor);

  const answer = await boss.call("seatwork_unregister_project", { project: "hedgerow" });

  const day = new Date(then).toISOString().slice(0, 10);
  assert.deepEqual(listed(answer), [
    `- supervisor "hedgerow"`,
    lineOf("peer", old, 1, "Plant the hedge", ` (archived on or before ${day})`),
    lineOf("peer", recent, 1, "Trim the hedge"),
  ]);
});

test("a seat the app still lists open at the removal is marked open, and one the app archived is not, whether its hook told the room or not", async () => {
  const root = projectFolder("orchard-two");
  const boss = await hq();
  const supervisor = await under("claude-supervisor", boss, "[Supervisor] orchard-two", root);
  const told = await under("claude-peer", supervisor, "[Peer] Told", root);
  const untold = await under("claude-peer", supervisor, "[Peer] Untold", root);
  const scribe = await scribeOf("orchard-two");
  (agents[scribe.agent.id] as { archive?: () => Promise<void> }).archive = async () => {
    throw new Error("the app could not archive it");
  };
  await archive(told);
  await archive(untold, false);
  await archive(supervisor);

  const answer = await boss.call("seatwork_unregister_project", { project: "orchard-two" });

  assert.doesNotMatch(answer, /Its Scribe/);
  assert.deepEqual(listed(answer), [
    `- supervisor "orchard-two"`,
    lineOf("peer", told, 1, "Told"),
    lineOf("peer", untold, 1, "Untold"),
    `- scribe "Scribe - orchard-two" (open)`,
  ]);
});

test("a throw while the list is made drops the list alone: the removal's answer and its Scribe sentence come back, and the room's log keeps what failed", async (t) => {
  const root = projectFolder("spinney");
  const boss = await hq();
  const supervisor = await under("claude-supervisor", boss, "[Supervisor] spinney", root);
  const peer = await under("claude-peer", supervisor, "[Peer] Clear the spinney", root);
  const scribe = await scribeOf("spinney");
  archivedWhenAsked(scribe);
  await archive(peer);
  await archive(supervisor);
  const parentOf = MailEngine.prototype.parentOf;
  t.mock.method(MailEngine.prototype, "parentOf", function (this: MailEngine, id: string) {
    if (id === peer.agent.id) throw new Error("the records could not be walked");
    return parentOf.call(this, id);
  });

  const answer = await boss.call("seatwork_unregister_project", { project: "spinney" });
  t.mock.restoreAll();

  assert.match(answer, /^unregistered: spinney at /);
  assert.match(answer, new RegExp(`Its Scribe ${scribe.agent.id} is archived\\.$`));
  assert.equal(listed(answer), null);
  const { lines } = JSON.parse(
    await boss.call("seatwork_room", { do: "log", q: "the records could not be walked" }),
  ) as {
    lines: unknown[];
  };
  assert.equal(lines.length, 1);
});

test("a removal refused for a seat still open names no seat and lets no Scribe go", async () => {
  const root = projectFolder("copse");
  const boss = await hq();
  const supervisor = await under("claude-supervisor", boss, "[Supervisor] copse", root);
  await under("claude-peer", supervisor, "[Peer] Survey the copse", root).then(archive);
  const scribe = await scribeOf("copse");
  let asked = 0;
  (agents[scribe.agent.id] as { archive?: () => Promise<void> }).archive = async () => void (asked += 1);

  await assert.rejects(boss.call("seatwork_unregister_project", { project: "copse" }), (error: Error) => {
    assert.match(error.message, /still open/);
    assert.doesNotMatch(error.message, /Seats of|Survey|seat record/);
    return true;
  });
  assert.equal(asked, 0, "the Scribe of a project the room kept was archived");
});
