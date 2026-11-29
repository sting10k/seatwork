import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock, test } from "node:test";
import callLimits from "../shared/host.json";
import { pluginRoom } from "./support/plugin";
import { roomProjectDir } from "../server/orchestration/registry";
import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import { projectFolder, turnOf, type TestSeat } from "./support/seats";
import { until } from "./support/until";

/** What the person's devices are told of the room: a question put to them, a seat stopped by its quota, a turn failed for good of a seat nobody above reads, and a run whose Lead work all closed done, each once and only when it is so. */

const {
  call,
  context,
  seat,
  endTurn,
  turnEnds,
  fails,
  notified,
  agents,
  startsSeats,
  inBackground,
  cutTurn,
  restart,
  server,
  client,
} = pluginRoom(["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "pi-peer"], {
  // a Peer on a CLI of a sign-in of its own
  before: () => {
    const table = join(ROOM_HOME, "room", "models.json");
    const models = JSON.parse(readFileSync(table, "utf8"));
    models.peer.tiers.second = { providers: ["pi-peer/pi-small"], thinking: "default", use: "tests", never: "-" };
    writeFileSync(table, JSON.stringify(models));
  },
  timers: "clock",
});

/** A notification as the app took it. */
interface Sent {
  title: string;
  body: string;
  key?: string;
  open?: { type: string; agentId: string };
}

const sent = () => notified as Sent[];
/** The notifications sent since `from`, the count before. */
const since = (from: number) => sent().slice(from);
const titled = (from: number, words: string) => since(from).filter((one) => one.title.endsWith(` · ${words}`));

/** The room's clock moves on a minute, so what closes next closes later than what closed before. */
const later = () => mock.timers.tick(60_000);

/** A secret as a CLI may print it, made of parts so no whole key sits in the source. */
const SECRET = ["sk", "or", "v1", "0123456789abcdef0123456789abcdef"].join("-");

/** A Supervisor and its Lead in a project of their own. */
async function chain(name: string): Promise<{ dir: string; sup: TestSeat; lead: TestSeat }> {
  const dir = projectFolder(`notify-${name}`);
  const sup = await seat(`sup-${name}`, "claude-supervisor", null, `[Supervisor] ${name}`, dir);
  const lead = await seat(`lead-${name}`, "claude-lead", sup.agent.id, `[Lead] ${name}`, dir);
  return { dir, sup, lead };
}

let turns = 0;
/** A turn of `who` begins now; what ends it with `text`. */
async function begins(who: TestSeat): Promise<(text: string) => Promise<unknown>> {
  const turn = turnOf(`turn-${(turns += 1)}`);
  await call("agent.turn.before", { agent: who.agent, turnId: turn.id, turn }, context);
  return (text) => endTurn(who, [{ type: "assistant_message", text }], turn.id.split("@")[0]);
}

/** A turn of a Lead that mails its Owner DONE and ends with the same words, closing its card done. */
async function done(lead: TestSeat, text: string): Promise<void> {
  later();
  const end = await begins(lead);
  await lead.mail({ to: "owner", signal: "DONE", body: text });
  await end(text);
}

/** A Supervisor's run whose Lead closed its work done, its DONE read by the Supervisor in a turn that ended: the person was notified, and nothing is left under it at work. */
async function finished(name: string) {
  const run = await chain(name);
  await done(run.lead, "The parser reads every line.");
  await turnEnds(run.sup, "The parser is done.");
  return run;
}

/** The seat's state as the app lists it, set by hand: what a seat in it shows the room's read of the app. */
function looks(who: TestSeat, state: { status?: string; pendingPermissions?: object[] }): () => void {
  const handle = agents[who.agent.id] as { current: () => object };
  const current = handle.current;
  handle.current = () => ({ ...current(), ...state });
  return () => void (handle.current = current);
}

test("a question a seat puts on its Owner's list notifies the person once, by its project and name, opening that seat; asking it again while it is open notifies nothing, and another question goes under a key of its own, as the app keeps one of a key at a time", async () => {
  const dir = projectFolder("notify-asks");
  const sup = await seat("sup-asks", "claude-supervisor", null, "[Supervisor] asks", dir);
  const before = sent().length;
  await sup.call("seatwork_owner", { do: "ask", question: "Ship the parser on Friday?" });
  await sup.call("seatwork_owner", { do: "ask", question: "Ship the parser  on Friday?" });
  const asked = since(before);
  assert.equal(asked.length, 1, JSON.stringify(asked));
  assert.match(asked[0].title, /^notify-asks · .+ · Decision needed$/);
  assert.equal(asked[0].body, "Ship the parser on Friday?");
  assert.deepEqual(asked[0].open, { type: "agent", agentId: sup.agent.id });
  await sup.call("seatwork_owner", { do: "ask", question: "Keep the old format?" });
  const keys = titled(before, "Decision needed").map((one) => one.key);
  assert.equal(keys.length, 2, "a second question was not told");
  assert.notEqual(keys[0], keys[1], "two questions went under one key");
});

test("a notification names a seat with no title of its own by its role, hides a secret in a seat's title, names the project by the name it is registered under, else by its root's folder where the registry cannot be read, a seat in no project by the folder it works in, and a seat at home in the room by itself alone", async () => {
  const dir = join(PROJECT, "..", "notify-named");
  registerProject(dir, "named-work");
  const inside = join(dir, "src");
  mkdirSync(inside, { recursive: true });
  // a folder in no project, reached by a link to it
  const loose = join(PROJECT, "..", "notify-loose");
  mkdirSync(loose, { recursive: true });
  const link = join(PROJECT, "..", "notify-link");
  symlinkSync(loose, link, process.platform === "win32" ? "junction" : "dir");
  // a seat the person opens from a profile with no title of its own
  const untitled = await seat("sup-untitled", "claude-supervisor", null, undefined as unknown as string, inside);
  const keyed = await seat("sup-keyed", "claude-supervisor", null, `[Supervisor] ${SECRET}`, dir);
  const hq = await seat("hq-named", "claude-hq", null, "[HQ] room", roomProjectDir());
  const told = await seat("sup-told", "claude-supervisor", null, "[Supervisor] named-work review", dir);
  const registry = join(ROOM_HOME, "projects.json");
  const kept = readFileSync(registry, "utf8");
  // a room with no registry runs open: its seats work in no project
  rmSync(registry);
  let outside: TestSeat;
  try {
    outside = await seat("sup-outside", "claude-supervisor", null, "[Supervisor] outside", link);
  } finally {
    writeFileSync(registry, kept);
  }
  const before = sent().length;
  await untitled.call("seatwork_owner", { do: "ask", question: "Which port?" });
  await keyed.call("seatwork_owner", { do: "ask", question: "Which host?" });
  await hq.call("seatwork_owner", { do: "ask", question: "Which machine?" });
  await outside.call("seatwork_owner", { do: "ask", question: "Which branch?" });
  writeFileSync(registry, "{ not json");
  try {
    await untitled.call("seatwork_owner", { do: "ask", question: "Which disk?" });
  } finally {
    writeFileSync(registry, kept);
  }
  await told.call("seatwork_owner", { do: "ask", question: "Which reviewer?" });
  const titles = since(before).map((one) => one.title);
  assert.equal(titles.length, 6, titles.join("\n"));
  assert.match(titles[0], /^named-work · (Supervisor|[A-Z][a-z]+ - .*) · Decision needed$/);
  assert.doesNotMatch(titles[0], /supervisor/, "a seat was named by its role's word, not its label");
  assert.match(titles[1], /^named-work · /);
  assert.ok(!titles[1].includes(SECRET.slice(-16)), titles[1]);
  assert.match(titles[2], /^[^·]+ · Decision needed$/, "a seat at home in the room was named by a project");
  assert.match(titles[3], /^notify-loose · .+ · Decision needed$/);
  assert.match(titles[4], /^notify-named · .+ · Decision needed$/);
  assert.match(titles[5], /^[^·]*named-work review · Decision needed$/, "a project its name holds was named twice");
});

test("a seat stopped by its quota notifies the person once as its wait begins: not again when a try of it fails on the same quota, nor for another seat on the same sign-in that runs out meanwhile; a seat on another sign-in is told", async () => {
  const dir = projectFolder("notify-quota");
  const lead = await seat("lead-quota", "claude-lead", null, "[Lead] quota", dir);
  const one = await seat("peer-quota-one", "claude-peer", lead.agent.id, "[Peer] one", dir);
  const two = await seat("peer-quota-two", "claude-peer", lead.agent.id, "[Peer] two", dir);
  const other = await seat("peer-quota-pi", "pi-peer", lead.agent.id, "[Peer] pi", dir);
  const before = sent().length;
  await fails(one, "You've hit your session limit", "rate_limit");
  assert.deepEqual(
    titled(before, "Quota limit").map((item) => item.open?.agentId),
    [one.agent.id],
  );
  assert.match(titled(before, "Quota limit")[0].body, /^out of quota; /);
  // one key for one outage of one sign-in, whichever seat of it ran out first
  assert.match(String(titled(before, "Quota limit")[0].key), /^claude:quota:\d+$/);
  await fails(one, "You've hit your session limit", "rate_limit");
  await fails(two, "You've hit your session limit", "rate_limit");
  assert.equal(titled(before, "Quota limit").length, 1, "one outage of one sign-in was told more than once");
  await fails(other, "429 Too Many Requests: rate limit reached, try again in 30m");
  assert.deepEqual(
    titled(before, "Quota limit").map((item) => item.open?.agentId),
    [one.agent.id, other.agent.id],
  );
  assert.match(String(titled(before, "Quota limit")[1].key), /^pi:quota:\d+$/);
  for (const peer of [one, two, other])
    await call("agent.archive.after", { agent: peer.agent, archivedAt: new Date().toISOString() }, context);
});

test("a turn failed for good of a seat nobody above reads notifies the person once, its error one line with every secret hidden, or in the room's words where it has none, and its next one under a key of its own; one under a seat that reads it by mail notifies nothing", async () => {
  const { sup, lead } = await chain("failed");
  const before = sent().length;
  await fails(lead, "Not logged in · run /login");
  assert.deepEqual(since(before), [], "a failure the seat above reads by mail was told to the person");
  await fails(sup, `Not logged in · run /login\nAuthorization: Bearer ${SECRET}`);
  const failed = titled(before, "Turn failed");
  assert.equal(failed.length, 1);
  assert.deepEqual(failed[0].open, { type: "agent", agentId: sup.agent.id });
  assert.ok(!failed[0].body.includes(SECRET.slice(-16)), failed[0].body);
  assert.match(failed[0].body, /^Not logged in · run \/login Authorization: /);
  mock.timers.tick(1000);
  await fails(sup, "Not logged in · run /login");
  const [first, next] = titled(before, "Turn failed");
  assert.notEqual(first.key, next.key, "two turns failed for good went under one key");
  // a failure the app gave no words for is told in the room's
  const silent = await seat(
    "sup-failed-silent",
    "claude-supervisor",
    null,
    "[Supervisor] silent",
    projectFolder("notify-silent"),
  );
  await fails(silent, "", "authentication_failed");
  assert.deepEqual(
    titled(before, "Turn failed").map((one) => [one.open?.agentId, one.body]),
    [
      [sup.agent.id, failed[0].body],
      [sup.agent.id, "Not logged in · run /login"],
      [silent.agent.id, "Stopped on an unrecovered error."],
    ],
  );
});

test("a Supervisor's run notifies Done once its Lead's DONE is read: not at the end of a turn while the DONE is on its way to it, and never again at a later turn; a later run of it is told in turn, under a key of its own", async () => {
  const { dir, sup, lead } = await chain("run");
  const before = sent().length;
  // the Supervisor is in a turn of its own as its Lead closes its work
  const ends = await begins(sup);
  await done(lead, "The parser reads every line.");
  await ends("Nothing needs your Owner.");
  assert.deepEqual(titled(before, "Done"), [], "Done was told before the DONE was read");
  await turnEnds(sup, `The parser is done; the key ${SECRET} is rotated.`);
  const told = titled(before, "Done");
  assert.equal(told.length, 1);
  assert.equal(told[0].title, "notify-run · Done");
  assert.deepEqual(told[0].open, { type: "agent", agentId: sup.agent.id });
  assert.match(told[0].body, /^The parser is done; the key /);
  assert.ok(!told[0].body.includes(SECRET.slice(-16)), told[0].body);
  later();
  await turnEnds(sup, "Yes, the old format stays.");
  await restart();
  await turnEnds(sup, "Still done.");
  assert.equal(titled(before, "Done").length, 1, "a later turn told the same run again");
  const next = await seat("lead-run-two", "claude-lead", sup.agent.id, "[Lead] run two", dir);
  await done(next, "The printer prints every line.");
  await turnEnds(sup, "The printer is done.");
  const keys = titled(before, "Done").map((one) => one.key);
  assert.equal(keys.length, 2, "a later run of the Supervisor was not told");
  assert.notEqual(keys[0], keys[1], "two runs went under one key");
});

test("a Supervisor's turn that fails tells no Done, though its run is done; its next turn that completes does, in the room's words where it said none", async () => {
  const { sup, lead } = await chain("unfinished");
  await done(lead, "The parser reads every line.");
  const before = sent().length;
  await fails(sup, "Not logged in · run /login");
  assert.deepEqual(titled(before, "Done"), [], "a failed turn told Done");
  later();
  await turnEnds(sup, "");
  assert.deepEqual(
    titled(before, "Done").map((one) => one.body),
    ["All work reported DONE."],
  );
});

test("a Supervisor's run is not done while a Lead's card is open, or the card closed last closed archived; it is done when the one closed last closed done, whichever closed first", async () => {
  // a second Lead still at work, then archived with its work unfinished
  const open = await chain("mixed");
  const second = await seat("lead-mixed-two", "claude-lead", open.sup.agent.id, "[Lead] two", open.dir);
  const before = sent().length;
  await done(open.lead, "The parser reads every line.");
  await turnEnds(open.sup, "One part is done.");
  assert.deepEqual(titled(before, "Done"), [], "Done was told with a Lead's card open");
  later();
  await call("agent.archive.after", { agent: second.agent, archivedAt: new Date().toISOString() }, context);
  await turnEnds(open.sup, "The second part was dropped.");
  assert.deepEqual(titled(before, "Done"), [], "Done was told for a run whose last card closed archived");

  // a Lead archived early, the run's last card closed done
  const early = await chain("early");
  const dropped = await seat("lead-early-two", "claude-lead", early.sup.agent.id, "[Lead] early two", early.dir);
  await call("agent.archive.after", { agent: dropped.agent, archivedAt: new Date().toISOString() }, context);
  await done(early.lead, "The parser reads every line.");
  await turnEnds(early.sup, "The parser is done.");
  assert.deepEqual(
    titled(before, "Done").map((one) => one.title),
    ["notify-early · Done"],
  );
});

test("a Supervisor is told nothing of a run of another Supervisor in the same project", async () => {
  const { dir, sup } = await chain("shared");
  const other = await seat("sup-shared-two", "claude-supervisor", null, "[Supervisor] shared two", dir);
  const lead = await seat("lead-shared-two", "claude-lead", other.agent.id, "[Lead] shared two", dir);
  const before = sent().length;
  await done(lead, "The parser reads every line.");
  await turnEnds(sup, "Nothing of mine moved.");
  assert.deepEqual(titled(before, "Done"), []);
  await turnEnds(other, "The parser is done.");
  assert.deepEqual(
    titled(before, "Done").map((one) => one.open?.agentId),
    [other.agent.id],
  );
});

test("a seat above a Supervisor that watches no Leads itself is told nothing of the run the Supervisor was told of", async () => {
  const dir = projectFolder("notify-above");
  const hq = await seat("hq-above", "claude-hq", null, "[HQ] room", roomProjectDir());
  const sup = await seat("sup-above", "claude-supervisor", hq.agent.id, "[Supervisor] above", dir);
  const lead = await seat("lead-above", "claude-lead", sup.agent.id, "[Lead] above", dir);
  const before = sent().length;
  await done(lead, "The parser reads every line.");
  await turnEnds(sup, "The parser is done.");
  later();
  await turnEnds(hq, "Nothing of mine moved.");
  assert.deepEqual(
    titled(before, "Done").map((one) => one.open?.agentId),
    [sup.agent.id],
  );
});

test("a Supervisor's run is not done while a seat open under it is at work: mail on its way to it, a turn, work held past its turn, a resume planned, its session opening, or a permission asked", async () => {
  const { dir, sup, lead } = await chain("busy");
  const peer = await seat("peer-busy", "claude-peer", sup.agent.id, "[Peer] busy", dir);
  await done(lead, "The parser reads every line.");
  const before = sent().length;
  const notYet = async (state: string, tick = true) => {
    if (tick) later();
    await turnEnds(sup, `Waiting: ${state}.`);
    assert.deepEqual(titled(before, "Done"), [], `Done was told with the Peer at work: ${state}`);
  };

  // mail the Supervisor sent it in its turn, handed to it, which no turn of it carried yet
  const ends = await begins(sup);
  await sup.mail({ to: peer.agent.id, subject: "the tests", body: "Run the tests.", needs: "reply" });
  later();
  await ends("Asked the Peer for the tests.");
  assert.deepEqual(titled(before, "Done"), [], "Done was told with mail on its way to the Peer");

  // a turn, which the app lists as at rest, as its read may lag
  let back = looks(peer, { status: "idle" });
  const runs = await begins(peer);
  await notYet("in a turn");

  // work it left running past its turn
  inBackground(peer);
  await runs("Watching the build.");
  await notYet("its work running in the background");
  back();
  inBackground(peer, false);
  await turnEnds(peer, "The build is green.");

  // a resume the room planned after a service error, before the room's minute sends it
  await fails(peer, "API Error: 502 Bad Gateway");
  await notYet("a resume planned", false);
  await turnEnds(peer, "Back at it.");

  for (const [state, shown] of [
    ["a turn the room has not heard begin", { status: "running" }],
    ["its session opening", { status: "initializing" }],
    ["a permission asked", { pendingPermissions: [{ id: "p-1" }] }],
  ] as const) {
    back = looks(peer, shown as { status?: string; pendingPermissions?: object[] });
    await notYet(state);
    back();
  }
  // the Supervisor's own next turn, begun before the room read the app
  back = looks(sup, { status: "running" });
  await notYet("the Supervisor in a turn again");
  back();
  // the room's own read of the app fails: it does not guess
  const reads = client.agents.list;
  client.agents.list = async () => {
    throw new Error("the daemon is restarting");
  };
  await notYet("the app not read");
  client.agents.list = reads;
  assert.deepEqual(since(before), [], "something else was told meanwhile");

  later();
  await turnEnds(sup, "All of it is done.");
  assert.equal(titled(before, "Done").length, 1);
});

test("a Supervisor's run is not done while a seat it opened has yet to reach it, nor at the end of a turn in which it asked its Owner a question", async () => {
  const { sup, lead } = await chain("opening");
  await done(lead, "The parser reads every line.");
  const before = sent().length;
  let heard = () => {};
  const arrives = new Promise<void>((resolve) => (heard = resolve));
  const starts = startsSeats({ heard: () => arrives });
  const ends = await begins(sup);
  await sup.call("seatwork_open", {
    role: "peer",
    tier: "light",
    title: "Review the parser",
    brief: "Review the parser change.",
  });
  await ends("Opened a reviewer.");
  assert.deepEqual(titled(before, "Done"), [], "Done was told with a seat on its way under the Supervisor");
  heard();
  await starts[0].created;
  await call("agent.archive.after", { agent: starts[0].seat!.agent, archivedAt: new Date().toISOString() }, context);

  const asks = await begins(sup);
  await sup.call("seatwork_owner", { do: "ask", question: "Merge it now?" });
  await asks("Asked whether to merge.");
  assert.deepEqual(titled(before, "Done"), [], "Done was told in the turn that asked the Owner");
  await turnEnds(sup, "Merged on your word.");
  assert.equal(titled(before, "Done").length, 1);
});

test("a Supervisor's run is not done while a seat a Lead under it opened has yet to reach it, and a seat that never reaches it holds the run no longer than a seat may take to start", async () => {
  const { sup, lead } = await chain("opening-below");
  const before = sent().length;
  startsSeats({ heard: () => new Promise(() => {}) });
  later();
  const opens = await begins(lead);
  await lead.call("seatwork_open", {
    role: "peer",
    tier: "light",
    title: "Check the parser",
    brief: "Check the parser change.",
  });
  await lead.mail({ to: "owner", signal: "DONE", body: "The parser reads every line; a checker looks at it." });
  await opens("The parser reads every line; a checker looks at it.");
  await turnEnds(sup, "The parser is done.");
  assert.deepEqual(titled(before, "Done"), [], "Done was told with a seat on its way under the Supervisor's Lead");
  mock.timers.tick(callLimits.startSeconds * 1000 + 1000);
  await turnEnds(sup, "The parser is done; the checker never came.");
  assert.equal(titled(before, "Done").length, 1);
});

test("a Supervisor's run is not done while mail the app refused waits to go again to a seat under it", async () => {
  const { dir, sup, lead } = await chain("refused-mail");
  const peer = await seat("peer-refused-mail", "claude-peer", sup.agent.id, "[Peer] refused mail", dir);
  await done(lead, "The parser reads every line.");
  const before = sent().length;
  const handle = agents[peer.agent.id] as { deliver: (...args: unknown[]) => Promise<unknown> };
  const deliver = handle.deliver;
  handle.deliver = async () => {
    throw Object.assign(new Error("the queue is full"), { code: "queue_full" });
  };
  try {
    const ends = await begins(sup);
    await sup.mail({ to: peer.agent.id, subject: "the tests", body: "Run the tests.", needs: "reply" });
    later();
    await ends("Asked the Peer for the tests.");
  } finally {
    handle.deliver = deliver;
  }
  assert.deepEqual(titled(before, "Done"), [], "Done was told with mail waiting to go again to the Peer");
});

test("a text a turn the app cut may have read holds the run no more once the seat's next turn ended", async () => {
  const { dir, sup, lead } = await chain("cut");
  const peer = await seat("peer-cut", "claude-peer", sup.agent.id, "[Peer] cut", dir);
  await done(lead, "The parser reads every line.");
  const before = sent().length;
  const ends = await begins(sup);
  await sup.mail({ to: peer.agent.id, subject: "the tests", body: "Run the tests.", needs: "reply" });
  later();
  await ends("Asked the Peer for the tests.");
  later();
  await begins(peer);
  await cutTurn(peer, "daemon_restarted");
  later();
  await turnEnds(peer, "Back at it.");
  later();
  await turnEnds(sup, "The parser is done.");
  assert.equal(titled(before, "Done").length, 1);
});

test("a seat archived under a Supervisor holds its run open no more, though mail it never read still waits for it", async () => {
  const { dir, sup, lead } = await chain("archived");
  const peer = await seat("peer-archived", "claude-peer", sup.agent.id, "[Peer] archived", dir);
  await done(lead, "The parser reads every line.");
  const before = sent().length;
  await begins(peer);
  await sup.mail({ to: peer.agent.id, subject: "the tests", body: "Run the tests too.", needs: "reply" });
  await call("agent.archive.after", { agent: peer.agent, archivedAt: new Date().toISOString() }, context);
  later();
  await turnEnds(sup, "The parser is done; the Peer is let go.");
  assert.equal(titled(before, "Done").length, 1);
});

test("a run already done before the room first ran with notifications is not news; a run open then and done after is", async () => {
  const old = await finished("upgrade-old");
  const live = await chain("upgrade-live");
  // the room home as an earlier version left it: cards, and no mark of what the person was told
  const db = new DatabaseSync(join(ROOM_HOME, "operations", "operations.db"));
  try {
    db.prepare("DELETE FROM marks WHERE name LIKE 'notify:%'").run();
  } finally {
    db.close();
  }
  await restart();
  const before = sent().length;
  later();
  await turnEnds(old.sup, "Nothing new.");
  assert.deepEqual(titled(before, "Done"), [], "a run done before the room ran with notifications was told");
  await done(live.lead, "The parser reads every line.");
  await turnEnds(live.sup, "The parser is done.");
  assert.deepEqual(
    titled(before, "Done").map((one) => one.title),
    ["notify-upgrade-live · Done"],
  );
});

test("with notifications off the room sends nothing, and turning them on tells nothing that happened while they were off, though a seat under the run was still at work then", async () => {
  const policy = join(ROOM_HOME, "policy.json");
  const was = readFileSync(policy, "utf8");
  const set = (notify: boolean) => {
    const changed = JSON.parse(was);
    changed.owner.notify = notify;
    writeFileSync(policy, JSON.stringify(changed));
  };
  try {
    set(false);
    await restart();
    const before = sent().length;
    const { dir, sup, lead } = await chain("off");
    const peer = await seat("peer-off", "claude-peer", sup.agent.id, "[Peer] off", dir);
    await begins(peer);
    await done(lead, "The parser reads every line.");
    await turnEnds(sup, "The parser is done; the Peer still checks it.");
    await sup.call("seatwork_owner", { do: "ask", question: "Keep going?" });
    await fails(sup, "Not logged in · run /login");
    assert.deepEqual(since(before), []);
    set(true);
    await restart();
    await call("agent.archive.after", { agent: peer.agent, archivedAt: new Date().toISOString() }, context);
    later();
    await turnEnds(sup, "Nothing new.");
    assert.deepEqual(titled(before, "Done"), [], "a run done while notifications were off was told");
  } finally {
    writeFileSync(policy, was);
    await restart();
  }
});

test("a notification the app does not take is kept for the operator's digest and wakes nobody", async () => {
  const notifications = (server as { notifications: { send: unknown } }).notifications;
  const send = notifications.send;
  notifications.send = async () => {
    throw new Error("Request failed: the app refused the notification");
  };
  try {
    const sup = await seat("sup-refused", "claude-supervisor", null, "[Supervisor] refused", projectFolder("refused"));
    await sup.call("seatwork_owner", { do: "ask", question: "Ship it?" });
  } finally {
    notifications.send = send;
  }
  await until("the line kept", () => incidentKeys(/^notification was not sent: /).length > 0);
  assert.deepEqual(
    incidentKeys(/^notification was not sent: /).map((key) => key.startsWith("digest|")),
    [true],
  );
});

/** The keys of the incidents in the room's operations store whose line matches `line`. */
function incidentKeys(line: RegExp): string[] {
  const db = new DatabaseSync(join(ROOM_HOME, "operations", "operations.db"), { readOnly: true });
  try {
    return (db.prepare("SELECT key, line FROM incidents").all() as { key: string; line: string }[])
      .filter((row) => line.test(row.line))
      .map((row) => row.key);
  } finally {
    db.close();
  }
}
