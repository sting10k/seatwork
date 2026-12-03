import { PLUGIN_DIR, PROJECT, registerProject, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock, test } from "node:test";
import { editPolicy, pluginRoom } from "./support/plugin";
import { turnOf, type SeatStart, type TestSeat } from "./support/seats";
import { roomProjectDir } from "../server/orchestration/registry";
import { TimelineStore } from "../server/timeline/store";
import { readCards } from "./support/cards";

/** A project's own timeline mode in a room whose mode is another: shadow first, then off after a restart. */

let home = "";
const OWN = join(PROJECT, "..", "own");
const OWN_HOME = join(ROOM_HOME, "projects", "own");
const { agents, call, client, context, endTurn, restart, seat, startsSeats, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "codex-scribe"],
  {
    policy: (policy) => Object.assign(policy.timeline, { mode: "shadow", batchSeconds: 0, digestMinutes: 3 }),
    timers: "clock",
    before: () => {
      home = registerProject(PROJECT, "demo");
    },
  },
);

/** Turns the event loop until `until` holds or `ms` pass on a clock the mocked Date does not stop. */
const settle = async (until: () => boolean, ms = 5_000) => {
  for (const end = performance.now() + ms; !until() && performance.now() < end;)
    await new Promise((resolve) => setImmediate(resolve));
};

let starts: SeatStart[] | null = null;

/** The narrators the app started in the project whose home is `at`, once each stands. */
const narratorsIn = (at: string): TestSeat[] =>
  (starts ?? [])
    .filter((one) => one.request.config.provider.startsWith("codex-scribe/") && one.cwd.startsWith(at) && one.seat)
    .map((one) => one.seat!);

/** HQ registers the own project with `timeline`; its answer. */
let registrations = 0;
async function ownProject(timeline: string): Promise<string> {
  client.projects.list = async () => ({ projects: [{ projectDisplayName: "own", projectRootPath: OWN }] });
  const hq = await seat(`hq-own-${(registrations += 1)}`, "claude-hq", null, "[HQ] room", roomProjectDir());
  return hq.call("seatwork_register_project", { path: OWN, name: "own", timeline });
}

/** A Lead's turn its brief opened, which sets a wake and ends with its plan. */
async function planTurn(lead: TestSeat, turnId: string): Promise<void> {
  mock.timers.tick(1000);
  await call("agent.turn.before", { agent: lead.agent, turnId, turn: turnOf(turnId) }, context);
  await lead.mail({ action: "wake", in_minutes: 60, note: "look at the parser" });
  await turnEnds(lead, "Plan: stream the parser.");
}

/** The newest narrator of the project whose home is `at` and what it was handed, before a Lead's turn ends. */
const standing = (at: string) => {
  const narrator = narratorsIn(at).at(-1) ?? null;
  return { narrator, seen: narrator?.inbox.length ?? 0 };
};

/** The narrator of the project whose home is `at` that was given a turn since `before`: a new one, or the one standing with more handed to it. */
const given = (at: string, before: ReturnType<typeof standing>): TestSeat | undefined => {
  const narrator = narratorsIn(at).at(-1);
  return narrator && (narrator !== before.narrator || narrator.inbox.length > before.seen) ? narrator : undefined;
};

/** The narrator of the project whose home is `at` is given the Lead's turn, a new one in the prompt it starts with, and tells `line` of it, resting on its first item or on the item `on` matches. */
async function narrated(
  at: string,
  before: ReturnType<typeof standing>,
  line = "The Lead went on with its work.",
  on?: RegExp,
): Promise<void> {
  await settle(() => given(at, before) !== undefined);
  const narrator = given(at, before);
  assert.ok(narrator, `no narrator was given the turn in ${at}`);
  const prompt =
    narrator === before.narrator
      ? narrator.inbox.at(-1)!
      : starts!.find((one) => one.seat === narrator)!.request.prompt;
  const item = on ? Number(prompt.match(new RegExp(`^\\[(\\d+)\\] ${on.source}`, "m"))?.[1]) : 1;
  assert.ok(item, `no item matches ${on}:\n${prompt}`);
  await narrator.call("seatwork_narrate", {
    lines: [{ text: line, sources: [item] }],
  });
  await turnEnds(narrator, "Narrated.");
}

/** The TIMELINE mails a seat got: digests and wakes. */
const timelineMail = (who: TestSeat) => who.inbox.filter((text) => /subject="TIMELINE: /.test(text));

/** The mail a seat got but the timeline's. */
const reports = (who: TestSeat) => who.inbox.filter((text) => !/subject="TIMELINE: /.test(text));

/** The room's minute passes `count` times. */
async function minutes(count: number): Promise<void> {
  for (let minute = 0; minute < count; minute += 1) {
    mock.timers.tick(60_000);
    await settle(() => false, 100);
  }
}

/** The wakes and digests the timeline of the project whose home is `at` recorded and did not send. */
function recorded(at: string): number {
  const store = new TimelineStore(join(at, "timeline"), 1000);
  const db = new DatabaseSync(join(at, "timeline", "timeline.db"), { readOnly: true });
  try {
    return Number(db.prepare("SELECT count(*) AS n FROM timeline_wakes WHERE sent = 0").get()!.n);
  } finally {
    db.close();
    store.close();
  }
}

/** A line written past any keep into the timeline of the project whose home is `at`. */
function oldLine(at: string): void {
  const store = new TimelineStore(join(at, "timeline"), 1000);
  try {
    store.addLine({
      at: "2000-01-01T00:00:00.000Z",
      seat: "gone-seat",
      name: "Gone",
      role: "lead",
      text: "an old line",
      sources: [],
      byCode: true,
      kind: "fact",
      tier: "store",
      truncated: false,
      model: null,
    });
  } finally {
    store.close();
  }
}

/** Whether the timeline of the project whose home is `at` still keeps the old line. */
function keepsOld(at: string): boolean {
  const store = new TimelineStore(join(at, "timeline"), 1000);
  try {
    return store.lines({ afterId: 0, limit: 500 }).some((line) => line.text === "an old line");
  } finally {
    store.close();
  }
}

/** A Peer's report starts its Lead's turn, whose report goes up quiet, and the narrator of the project whose home is `at` tells `line` of it, resting on a step the Lead said before its last words: a line its Supervisor was not told. */
async function toldQuietly(peer: TestSeat, lead: TestSeat, at: string, line: string): Promise<void> {
  const before = standing(at);
  await turnEnds(peer, "The parser streams.");
  await endTurn(lead, [
    { type: "assistant_message", text: "I read the Peer's streaming parser." },
    { type: "assistant_message", text: "The Peer streams the parser; I review it next." },
  ]);
  await narrated(at, before, line, /[^\n]*I read the Peer's streaming parser/);
}

/** A turn of the Supervisor its Owner opens: what its first shell call is told. */
let opened = 0;
async function ownerOpens(supervisor: TestSeat, root: string): Promise<string> {
  const turnId = `${supervisor.agent.id}-owner-${(opened += 1)}`;
  await call("agent.turn.before", { agent: supervisor.agent, turnId, turn: turnOf(turnId) }, context);
  const told = await supervisor.hook("Bash", { command: "git status" }, root, "claude");
  await turnEnds(supervisor, "Where things stand.");
  return told;
}

/** A turn of the Lead its brief did not open in which it asks its Supervisor a question, which opens the Supervisor's turn: the texts it was handed. */
async function mailsUp(lead: TestSeat, supervisor: TestSeat, turnId: string): Promise<string> {
  const had = supervisor.inbox.length;
  mock.timers.tick(1000);
  await call("agent.turn.before", { agent: lead.agent, turnId, turn: turnOf(turnId) }, context);
  await lead.mail({ to: "owner", subject: "the parser", body: "Which file format comes first?" });
  await turnEnds(lead, "Asked which format comes first.");
  await settle(() => supervisor.inbox.length > had, 1000);
  assert.ok(supervisor.inbox.length > had, "the question did not reach the Supervisor");
  return supervisor.inbox.slice(had).join("\n");
}

/** A Supervisor and its Lead in the project at `root`. */
async function team(name: string, root: string): Promise<{ supervisor: TestSeat; lead: TestSeat }> {
  const supervisor = await seat(`sup-${name}`, "claude-supervisor", null, `[Supervisor] ${name}`, root);
  const lead = await seat(`lead-${name}`, "claude-lead", supervisor.agent.id, `[Lead] ${name}`, root);
  return { supervisor, lead };
}

test("a project on by its own settings in a room in shadow: its Supervisor gets the digest, while the project beside it with no key of its own stays in shadow", async () => {
  assert.match(await ownProject("on"), /\| timeline: on\./);
  starts = startsSeats();
  const own = await team("own", OWN);
  const beside = await team("beside", PROJECT);

  const ownNarrator = standing(OWN_HOME);
  await planTurn(own.lead, "o1");
  await turnEnds(own.supervisor, "Read the plan.");
  await narrated(OWN_HOME, ownNarrator);
  // the report of the turn of its brief reached the Supervisor; a later one goes up quiet, its line the digest's
  const ownLater = standing(OWN_HOME);
  await planTurn(own.lead, "o1b");
  await narrated(OWN_HOME, ownLater, "The own Lead went on streaming the parser.");
  await minutes(4);
  assert.ok(timelineMail(own.supervisor).length > 0, "no digest reached the Supervisor of a project that is on");
  const ownPeer = await seat("peer-own", "claude-peer", own.lead.agent.id, "[Peer] own", OWN);
  await toldQuietly(ownPeer, own.lead, OWN_HOME, "The own Lead went on with its work.");
  assert.ok(
    (await ownerOpens(own.supervisor, OWN)).includes("The own Lead went on with its work."),
    "a turn opened for another reason did not carry the lines of a project that is on",
  );
  await toldQuietly(ownPeer, own.lead, OWN_HOME, "The own Lead kept on with its work.");
  const ownAsked = standing(OWN_HOME);
  assert.ok(
    (await mailsUp(own.lead, own.supervisor, "o2")).includes("The own Lead kept on with its work."),
    "a mail that opened the Supervisor's turn did not carry the lines of a project that is on",
  );
  await turnEnds(own.supervisor, "Answered.");
  await narrated(OWN_HOME, ownAsked, "The own Lead asked which format comes first.");

  const besideNarrator = standing(home);
  const shadowed = recorded(home);
  await planTurn(beside.lead, "b1");
  assert.equal(reports(beside.supervisor).length, 1, "the first report in shadow did not start the Supervisor's turn");
  await turnEnds(beside.supervisor, "Read the plan.");
  await narrated(home, besideNarrator);
  const peer = await seat("peer-beside", "claude-peer", beside.lead.agent.id, "[Peer] beside", PROJECT);
  await toldQuietly(peer, beside.lead, home, "The Lead went on with its work.");
  assert.equal(reports(beside.supervisor).length, 1, "a report a mail started opened the Supervisor's turn");
  assert.ok(
    !(await ownerOpens(beside.supervisor, PROJECT)).includes("The Lead went on with its work."),
    "a turn of a project in shadow carried a digest",
  );
  await minutes(4);
  assert.deepEqual(timelineMail(beside.supervisor), [], "a project in the room's shadow sent a digest");
  assert.ok(recorded(home) > shadowed, "the room's shadow recorded nothing it would have sent");
  await toldQuietly(peer, beside.lead, home, "The Lead kept on with its work.");
  const besideAsked = standing(home);
  assert.ok(
    !(await mailsUp(beside.lead, beside.supervisor, "b2")).includes("The Lead kept on with its work."),
    "a mail that opened the turn of a project in shadow carried a digest",
  );
  await turnEnds(beside.supervisor, "Answered.");
  await narrated(home, besideAsked, "The Lead asked which format comes first.");

  const cards = readCards();
  assert.equal(cards.find((card) => card.lead === own.lead.agent.id)?.timeline, "on");
  assert.equal(cards.find((card) => card.lead === beside.lead.agent.id)?.timeline, "shadow");
});

test("a project on by its own settings in a room that is off: its narrator answers the turn it was given before the room restarted, its Supervisor gets the digest and reads its timeline, and its Lead's report of a later turn no mail started goes up quiet, while the project beside it has no timeline", async () => {
  // the narrator is given a turn, then the room restarts on its policy's mode off before it answers
  const own = await team("own-off", OWN);
  let ownNarrator = standing(OWN_HOME);
  await planTurn(own.lead, "oo1");
  await settle(() => given(OWN_HOME, ownNarrator) !== undefined);
  assert.ok(given(OWN_HOME, ownNarrator), "no narrator was given the turn before the restart");
  editPolicy((policy) => (policy.timeline.mode = "off"));
  await restart();
  await narrated(OWN_HOME, ownNarrator);
  const beside = await team("beside-off", PROJECT);

  await turnEnds(own.supervisor, "Read the plan.");
  const read = reports(own.supervisor).length;
  ownNarrator = standing(OWN_HOME);
  await planTurn(own.lead, "oo2");
  assert.equal(reports(own.supervisor).length, read, "a report of a turn no mail started opened the Supervisor's turn");
  await narrated(OWN_HOME, ownNarrator, "The Lead went on with its work.");
  await minutes(4);
  assert.ok(timelineMail(own.supervisor).length > 0, "no digest reached the Supervisor of a project that is on");
  assert.equal(
    ((await own.supervisor.call("seatwork_timeline", { do: "read" })) as string).includes('"mode":"on"'),
    true,
  );

  const besideNarrators = narratorsIn(home).length;
  await planTurn(beside.lead, "bo1");
  assert.equal(
    reports(beside.supervisor).length,
    1,
    "the first report with no timeline did not start the Supervisor's turn",
  );
  await minutes(2);
  assert.equal(narratorsIn(home).length, besideNarrators, "a narrator started for a project in a room that is off");
  await assert.rejects(
    beside.supervisor.call("seatwork_timeline", { do: "read" }),
    /the timeline is off in this room's policy/,
  );

  const cards = readCards();
  assert.equal(cards.find((card) => card.lead === own.lead.agent.id)?.timeline, "on");
  assert.equal(cards.find((card) => card.lead === beside.lead.agent.id)?.timeline, "off");
});

test("in a room that is off, the clean-up drops what is past its keep from the timeline of a project on by its own settings and leaves the others as the room's mode has them, and the project's narrator is let go at the next minute once it takes the room's mode again", async () => {
  oldLine(OWN_HOME);
  oldLine(home);
  await call("rpc room.clean", {}, context);
  assert.equal(keepsOld(OWN_HOME), false, "the project that is on kept a line past its keep");
  assert.equal(keepsOld(home), true, "a timeline the room's off mode leaves alone was cleaned");

  const narrator = narratorsIn(OWN_HOME).at(-1);
  assert.ok(narrator, "no narrator stands in the project that is on");
  let archived = false;
  Object.assign(agents[narrator.agent.id], { archive: async () => void (archived = true) });
  assert.doesNotMatch(await ownProject("room"), /timeline:/);
  await minutes(1);
  await settle(() => archived);
  assert.ok(archived, "the narrator of a project that took the room's off mode again was not let go");
});

test("in a room whose policy has no timeline key, a project on by its own settings has no timeline: no narrator starts, its Lead's first report starts its Supervisor's turn, and its timeline is refused in the room's words", async () => {
  editPolicy((policy) => delete policy.timeline);
  await restart();
  assert.match(await ownProject("on"), /\| timeline: on\./);
  const own = await team("own-keyless", OWN);
  const narrators = narratorsIn(OWN_HOME).length;
  await planTurn(own.lead, "ok1");
  assert.equal(
    reports(own.supervisor).length,
    1,
    "the first report with no timeline did not start the Supervisor's turn",
  );
  await minutes(2);
  assert.equal(narratorsIn(OWN_HOME).length, narrators, "a narrator started with no timeline key in the room's policy");
  await assert.rejects(
    own.supervisor.call("seatwork_timeline", { do: "read" }),
    /the timeline is off in this room's policy/,
  );
});

test("in a room whose knowledge district is off, a Supervisor's turn its Owner opens still carries the timeline's lines it has not seen at its first call", async () => {
  const shipped = JSON.parse(readFileSync(join(PLUGIN_DIR, "paseo", "policy.json"), "utf8"));
  editPolicy((policy) => {
    policy.timeline = { ...shipped.timeline, mode: "on", batchSeconds: 0, digestMinutes: 3 };
    policy.knowledge.mode = "off";
  });
  await restart();
  const bare = await team("bare", PROJECT);
  const before = standing(home);
  await planTurn(bare.lead, "k1");
  await narrated(home, before);
  await minutes(4);
  const peer = await seat("peer-bare", "claude-peer", bare.lead.agent.id, "[Peer] bare", PROJECT);
  await toldQuietly(peer, bare.lead, home, "The bare Lead went on with its work.");
  assert.ok(
    (await ownerOpens(bare.supervisor, PROJECT)).includes("The bare Lead went on with its work."),
    "a turn opened for another reason carried no digest while the knowledge district is off",
  );
});
