import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { parserRepo, turnOf, type SeatStart, type TestSeat } from "./support/seats";
import { roomProjectDir } from "../server/orchestration/registry";
import { TimelineStore } from "../server/timeline/store";
import { deliveryId } from "../server/paseo/timeline";
import { deliveredRow } from "./support/stand-in-app";
import { readCards } from "./support/cards";
import { MailStore } from "../server/coordination/store";
import { PROJECT_FILES } from "../server/paths";

/** A Lead's turn that ends as progress, through the room's own turn end, its narrator and its minute's pass. */

let home = "";
const { agents, call, client, context, endTurn, inBackground, restart, seat, startsSeats, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "codex-scribe"],
  {
    policy: (policy) => Object.assign(policy.timeline, { mode: "on", batchSeconds: 0 }),
    timers: "clock",
    before: () => {
      home = registerProject(PROJECT, "demo");
    },
  },
);

/** Turns the event loop until `until` holds or `ms` pass on a clock the mocked Date does not stop, as a count of turns is no time: an idle turn on Windows is far shorter than on Linux. */
const settle = async (until: () => boolean, ms = 5_000) => {
  for (const end = performance.now() + ms; !until() && performance.now() < end;)
    await new Promise((resolve) => setImmediate(resolve));
};

/** The starts the app made since a test first let the narrator start, the narrators of every test among them, each in its workspace; and where the running test's own begin. */
let starts: SeatStart[] | null = null;
let from = 0;

/** Has the app start the narrator as a seat of the room when the timeline asks for one, in the background workspace the room makes on the project's narrator folder, and any other seat the room starts. */
function narratorStarts(): void {
  starts ??= startsSeats();
  from = starts.length;
}

/** The narrator the room started last, once it stands: a start on the narrator's provider. */
const scribe = (): TestSeat | null =>
  starts?.findLast((one) => one.request.config.provider.startsWith("codex-scribe/") && one.seat)?.seat ?? null;

/** The seat the room started in the running test outside a workspace, once it stands. */
const successor = (): TestSeat | null =>
  starts?.slice(from).find((one) => one.workspaceId === null && one.seat)?.seat ?? null;

/** The narrator's answer to the Lead's turn that ended last, no line: the narrator the room starts for it, or the one standing, given it next. */
async function narrated(): Promise<void> {
  const standing = scribe();
  const seen = standing?.inbox.length ?? 0;
  await settle(() => scribe() !== standing || (scribe()?.inbox.length ?? 0) > seen);
  const narrator = scribe();
  assert.ok(narrator, "the narrator was not started");
  await narrator.call("seatwork_narrate", { lines: [] });
  await turnEnds(narrator, "Narrated.");
}

/** A Lead a person opened in `cwd`, which `supervisor` adopted: no first turn of it on a seat's brief carries a plan up, so its reports while its work goes on are progress from the first. */
async function adopted(id: string, supervisor: TestSeat, title: string, cwd = PROJECT): Promise<TestSeat> {
  const lead = await seat(id, "claude-lead", null, title, cwd);
  await supervisor.adopt(lead.agent.id);
  return lead;
}

/** A turn of `who` begins. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** A Lead's turn under way sets a wake and ends with `report`, which goes up as progress. */
async function endsAsProgress(lead: TestSeat, report: string): Promise<void> {
  await lead.mail({ action: "wake", in_minutes: 60, note: "look at the parser" });
  await turnEnds(lead, report);
}

/** A Supervisor and a Lead under it, the narrator ready for the Lead's turns. */
async function leadOn(name: string): Promise<{ supervisor: TestSeat; lead: TestSeat }> {
  const supervisor = await seat(`sup-${name}`, "claude-supervisor", null, "[Supervisor] demo");
  const lead = await adopted(`lead-${name}`, supervisor, "[Lead] Payments");
  narratorStarts();
  return { supervisor, lead };
}

/** A Lead's turn that sets a wake and ends with `report`, which goes up as progress. */
async function progressTurn(lead: TestSeat, turnId: string, report: string): Promise<void> {
  await call("agent.turn.before", { agent: lead.agent, turnId, turn: turnOf(turnId) }, context);
  await lead.mail({ action: "wake", in_minutes: 60, note: "look at the parser" });
  await turnEnds(lead, report);
}

test("a turn of another of the room's texts the standing narrator ends while the room's prompt waits for it, as one a restart cut and the room resumed, is no answer of that prompt: the narrator's answer to it is taken (audit 2.1.8)", async () => {
  const { lead } = await leadOn("resumed");
  mock.timers.tick(1000);
  await progressTurn(lead, "r1", "We stream the parser instead.");
  await narrated();
  const narrator = scribe()!;
  const seen = narrator.inbox.length;
  const handle = agents[narrator.agent.id] as { deliver: (...args: unknown[]) => Promise<unknown> };
  const deliver = handle.deliver;
  let handed = 0;
  handle.deliver = (...args) => deliver(...args).finally(() => void (handed += 1));
  await startTurn(narrator, "resumed");
  mock.timers.tick(1000);
  await progressTurn(lead, "r2", "The streaming parser reads the first file.");
  await settle(() => handed > 0);
  assert.equal(narrator.inbox.length, seen, "the prompt waits for the resumed turn's end");
  await endTurn(
    narrator,
    [
      deliveredRow(deliveryId("4711"), "RESUME: your last turn was cut off when its session closed"),
      { type: "assistant_message", text: "Resumed." },
    ],
    "resumed",
  );
  assert.ok(narrator.inbox.length > seen, "the prompt went to the narrator that stands");
  await narrator.call("seatwork_narrate", { lines: [] });
  await turnEnds(narrator, "Narrated.");
  assert.equal(scribe(), narrator, "the narrator was let go");
});

test("after a restart, a narrator the app holds outside its project's narrator folder, as one started where the timeline's store now lies, is archived and not taken up: the next prompt starts a narrator in the narrator folder", async () => {
  const { lead } = await leadOn("moved-scribe");
  mock.timers.tick(1000);
  await progressTurn(lead, "m1", "We stream the parser instead.");
  await narrated();
  const old = scribe()!;
  const handle = agents[old.agent.id] as { current(): object; archive?: () => Promise<void> };
  const shown = handle.current.bind(handle);
  // where a release before started it: a workspace the person's lists show, on the folder the timeline's store now lies in
  const { id: workspaceId } = await client.workspaces.open({ cwd: join(home, "timeline") });
  const elsewhere = { cwd: join(home, "timeline"), workspaceId };
  handle.current = () => ({ ...shown(), ...elsewhere });
  let archived = false;
  handle.archive = async () => {
    archived = true;
    Object.assign(elsewhere, { archivedAt: new Date().toISOString() });
  };
  await restart();
  narratorStarts();
  mock.timers.tick(1000);
  await progressTurn(lead, "m2", "The streaming parser reads the first file.");
  await narrated();
  assert.equal(archived, true, "the narrator outside its folder stands");
  const fresh = scribe()!;
  assert.notEqual(fresh, old, "the narrator outside its folder was taken up");
  assert.equal(starts!.findLast((one) => one.seat === fresh)?.cwd, join(home, "narrator"));
});

/** The Supervisor sets itself a wake-up; once it falls due, it opens the Supervisor's turn, and the mail waiting for it, quiet reports among it, rides along. */
const wakesItselfSoon = (supervisor: TestSeat) =>
  supervisor.mail({ action: "wake", in_minutes: 1, note: "look at the work" });

/** The minutes pass until a text reaches the Supervisor past the `seen` it had; that text. */
async function reachedPast(supervisor: TestSeat, seen: number): Promise<string> {
  for (let minute = 0; minute < 3 && supervisor.inbox.length === seen; minute += 1) {
    mock.timers.tick(60_000);
    await settle(() => supervisor.inbox.length > seen, 250);
  }
  assert.ok(supervisor.inbox.length > seen, "nothing opened the Supervisor's turn");
  return supervisor.inbox.slice(seen).join("\n");
}

/** Another mail opens the Supervisor's turn: a wake-up it set itself falls due; what reached it. */
async function opensItsTurn(supervisor: TestSeat): Promise<string> {
  const seen = supervisor.inbox.length;
  await wakesItselfSoon(supervisor);
  return reachedPast(supervisor, seen);
}

/** A Supervisor that has read its project's timeline so far: the lines of the file's earlier tests are no news to it. */
async function caughtUp(supervisor: TestSeat): Promise<void> {
  await supervisor.call("seatwork_timeline", { do: "read" });
}

test("a report its Supervisor, archived since, never read goes to the Supervisor that adopts the Lead, riding the first mail that opens its turn with no line beside it that only retells the report; no digest says that line after", async () => {
  const dir = parserRepo("report-adopted");
  const at = registerProject(dir, "report-adopted");
  const old = await seat("sup-adopted-from", "claude-supervisor", null, "[Supervisor] report-adopted", dir);
  const lead = await adopted("lead-adopted", old, "[Lead] parser", dir);
  narratorStarts();
  await caughtUp(old);
  mock.timers.tick(1000);
  await progressTurn(lead, "t1", "We drop the two passes and stream the parser instead.");
  await narratedOnReport("We drop the two passes", "Payments streams its parser now.", at);
  const handle = agents[old.agent.id] as { current(): object };
  const now = handle.current.bind(handle);
  Object.assign(handle, { current: () => ({ ...now(), archivedAt: new Date().toISOString() }) });
  await call("agent.archive.after", { agent: old.agent, archivedAt: new Date().toISOString() }, context);
  const next = await seat("sup-adopted-to", "claude-supervisor", null, "[Supervisor] report-adopted again", dir);
  await next.adopt(lead.agent.id);
  // the Lead's question opens the adopter's turn before the room's minute passes again
  const seen = next.inbox.length;
  await lead.mail({ to: next.agent.id, subject: "parser", body: "Does the streaming parser suit the spec?" });
  await settle(() => next.inbox.length > seen, 1000);
  const opening = next.inbox.slice(seen).join("\n");
  assert.match(opening, /We drop the two passes/, "the report did not ride the mail that opened the adopter's turn");
  assert.doesNotMatch(opening, /streams its parser now/, "a line that only retells the report rode beside it");
  await turnEnds(next, "Noted.");
  const after = next.inbox.length;
  await minutes(DIGEST_MINUTES + 2);
  assert.ok(
    next.inbox.slice(after).every((text) => !/streams its parser now/.test(text)),
    "the adopter was told again a line its report told",
  );
});

/** A project beside demo that HQ registers, its own settings turning its timeline off unless `timeline` says otherwise. */
const QUIET = join(PROJECT, "..", "quiet");
const QUIET_HOME = join(ROOM_HOME, "projects", "quiet");
const quietSettings = () => JSON.parse(readFileSync(join(QUIET_HOME, "project.json"), "utf8"));

/** HQ registers the project `name` beside the demo with `timeline`, as it gives a project its own model table; its answer. */
let registrations = 0;
async function ownProject(name: string, timeline: string): Promise<string> {
  const root = join(PROJECT, "..", name);
  const hq = await seat(`hq-${name}-${(registrations += 1)}`, "claude-hq", null, "[HQ] room", roomProjectDir());
  return hq.call("seatwork_register_project", { path: root, name, timeline });
}

/** HQ registers the quiet project with `timeline`; its answer. */
const quietProject = (timeline: string) => ownProject("quiet", timeline);

/** The narrators the app started in the narrator folder of the project whose home is `at` since `since`. */
const narratorsIn = (at: string, since: number): SeatStart[] =>
  starts!
    .slice(since)
    .filter((one) => one.request.config.provider.startsWith("codex-scribe/") && one.cwd.startsWith(at));

/** The narrators the app started in the quiet project's narrator folder since `since`. */
const quietNarrators = (since: number): SeatStart[] => narratorsIn(QUIET_HOME, since);

/** What the timeline of the project whose home is `at` keeps: its last line, and the wakes and digests it recorded and did not send. */
function keptIn(at: string): { line: number; shadow: number } {
  const store = new TimelineStore(join(at, "timeline"), 1000);
  const db = new DatabaseSync(join(at, "timeline", "timeline.db"), { readOnly: true });
  try {
    return {
      line: store.lastId(),
      shadow: Number(db.prepare("SELECT count(*) AS n FROM timeline_wakes WHERE sent = 0").get()!.n),
    };
  } finally {
    db.close();
    store.close();
  }
}

/** The room's minute passes `minutes` times. */
async function minutes(count: number): Promise<void> {
  for (let minute = 0; minute < count; minute += 1) {
    mock.timers.tick(60_000);
    await settle(() => false, 100);
  }
}

test("a project whose own settings turn its timeline off: its Lead's first report starts its Supervisor's turn and a later one a mail started goes up quiet, its turns start no narrator and keep no line; the project beside it is narrated as before", async () => {
  await quietProject("off");
  narratorStarts();
  const since = starts!.length;
  const supervisor = await seat("sup-quiet", "claude-supervisor", null, "[Supervisor] quiet", QUIET);
  const lead = await seat("lead-quiet", "claude-lead", supervisor.agent.id, "[Lead] quiet", QUIET);
  const peer = await seat("peer-quiet", "claude-peer", lead.agent.id, "[Peer] quiet", QUIET);
  mock.timers.tick(1000);
  await progressTurn(lead, "q1", "Plan: stream the parser.");
  assert.equal(supervisor.inbox.length, 1, "the first report carries the plan where no narrator tells it");
  await turnEnds(peer, "The parser streams.");
  await turnEnds(lead, "The Peer streams the parser; I review it next.");
  assert.equal(supervisor.inbox.length, 1, "a report a mail started opened the Supervisor's turn");

  const beside = await leadOn("beside-quiet");
  mock.timers.tick(1000);
  const demoNarrators = () =>
    starts!.filter(
      (one) => one.request.config.provider.startsWith("codex-scribe/") && one.cwd.startsWith(home) && one.seat,
    );
  const told = () => demoNarrators().reduce((sum, one) => sum + one.seat!.inbox.length, 0);
  const before = told();
  const had = new Map(demoNarrators().map((one) => [one.seat!, one.seat!.inbox.length]));
  await progressTurn(beside.lead, "b1", "Plan: stream the parser.");
  await settle(() => told() > before);
  const narrator = demoNarrators().find((one) => one.seat!.inbox.length > (had.get(one.seat!) ?? 0))?.seat;
  assert.ok(told() > before && narrator, "the project beside it was not narrated");
  await narrator.call("seatwork_narrate", { lines: [] });
  await turnEnds(narrator, "Narrated.");

  await minutes(2);
  assert.deepEqual(quietNarrators(since), [], "a narrator started for the quiet project");
  const store = new TimelineStore(join(QUIET_HOME, "timeline"), 1000);
  try {
    assert.equal(store.lastId(), 0, "a line was kept for the quiet project");
    assert.deepEqual(store.waiting(10), [], "a turn waits for a narrator");
  } finally {
    store.close();
  }
  const cards = readCards();
  assert.equal(cards.find((card) => card.lead === lead.agent.id)?.timeline, "off");
  assert.equal(cards.find((card) => card.lead === beside.lead.agent.id)?.timeline, "on");
});

test("the Supervisor of a project whose own settings turn its timeline off is refused its timeline in that project's words, not the room's, and the room's clean-up still drops what its timeline kept past its keep", async () => {
  await quietProject("off");
  const supervisor = await seat("sup-quiet-read", "claude-supervisor", null, "[Supervisor] quiet", QUIET);
  await assert.rejects(
    supervisor.call("seatwork_timeline", { do: "read" }),
    /the timeline of quiet is off in its own settings \(`timeline` in [^)]*project\.json\)/,
  );
  const store = new TimelineStore(join(QUIET_HOME, "timeline"), 1000);
  const old = () => store.lines({ afterId: 0, limit: 500 }).some((line) => line.text === "an old line");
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
    await call("rpc room.clean", {}, context);
    assert.equal(old(), false, "the timeline of a project off by its own settings kept a line past its keep");
  } finally {
    store.close();
  }
});

test("HQ gives a project its own timeline mode, or the room's again, as it sets its model table, a word the tool does not take refused with nothing written, and a narrator standing when it goes off is let go at the room's next minute", async () => {
  assert.match(await quietProject("room"), /registered: quiet/);
  assert.equal(quietSettings().timeline, undefined, "room takes the project's own key out");
  for (const mode of ["shadow", "on"]) {
    assert.match(await quietProject(mode), new RegExp(`\\| timeline: ${mode}\\.`));
    assert.deepEqual(quietSettings().timeline, { mode });
  }
  await assert.rejects(quietProject("Off"));
  assert.deepEqual(quietSettings().timeline, { mode: "on" }, "a word the tool does not take wrote the key");
  assert.doesNotMatch(await quietProject("room"), /timeline:/);
  assert.equal(quietSettings().timeline, undefined);

  narratorStarts();
  const since = starts!.length;
  const supervisor = await seat("sup-quiet-on", "claude-supervisor", null, "[Supervisor] quiet", QUIET);
  const lead = await seat("lead-quiet-on", "claude-lead", supervisor.agent.id, "[Lead] quiet", QUIET);
  mock.timers.tick(1000);
  await progressTurn(lead, "qo1", "Plan: stream the parser.");
  await settle(() => quietNarrators(since).some((one) => one.seat));
  const narrator = quietNarrators(since).find((one) => one.seat)?.seat;
  assert.ok(narrator, "the quiet project's timeline, back on, started no narrator");
  let archived = false;
  Object.assign(agents[narrator.agent.id], { archive: async () => void (archived = true) });

  assert.match(await quietProject("off"), /\| timeline: off\./);
  assert.deepEqual(quietSettings().timeline, { mode: "off" });
  await minutes(1);
  await settle(() => archived);
  assert.ok(archived, "the narrator standing in the project was not let go");
});

test("a project whose settings give `timeline` another shape than the room's, or a mode the room does not have, starts no seat until it is fixed, as with a model table it cannot read", async () => {
  const shapes = ["off", { mode: "Off" }, { mode: "on", digestLines: 3 }, {}, ["off"]];
  for (const [index, timeline] of shapes.entries()) {
    const root = join(PROJECT, "..", `unread-${index}`);
    registerProject(root, `unread-${index}`, { "project.json": JSON.stringify({ timeline }) });
    await assert.rejects(
      seat(`sup-unread-${index}`, "claude-supervisor", null, "[Supervisor] unread", root),
      /`timeline` in [^ ]*project\.json is .+, and only \{ "mode": "off" \| "shadow" \| "on" \} is read there/,
      `the seat started under ${JSON.stringify(timeline)}`,
    );
  }
});

const SHADY = join(PROJECT, "..", "shady");
const SHADY_HOME = join(ROOM_HOME, "projects", "shady");

/** The shady project's newest narrator and what it was handed, before a Lead's turn ends. */
const shadyStanding = () => {
  const narrator = narratorsIn(SHADY_HOME, 0).findLast((one) => one.seat)?.seat ?? null;
  return { narrator, seen: narrator?.inbox.length ?? 0 };
};

/** The shady project's narrator is given the Lead's turn, a new one in the prompt it starts with, and answers with `answer`. */
async function shadyNarrated(before: ReturnType<typeof shadyStanding>, answer: Record<string, unknown>): Promise<void> {
  const told = () => {
    const narrator = shadyStanding().narrator;
    return narrator && (narrator !== before.narrator || narrator.inbox.length > before.seen) ? narrator : null;
  };
  await settle(() => told() !== null);
  const narrator = told();
  assert.ok(narrator, "the project in shadow was not narrated");
  await narrator.call("seatwork_narrate", answer);
  await turnEnds(narrator, "Narrated.");
}

test("a project in shadow by its own settings in a room that is on: its Lead's turns are narrated and kept, no digest or wake goes to its Supervisor and the ones it would have sent are recorded, its Lead's first report starts its Supervisor's turn, and its card says shadow", async () => {
  assert.match(await ownProject("shady", "shadow"), /\| timeline: shadow\./);
  narratorStarts();
  const supervisor = await seat("sup-shady", "claude-supervisor", null, "[Supervisor] shady", SHADY);
  const lead = await seat("lead-shady", "claude-lead", supervisor.agent.id, "[Lead] shady", SHADY);
  const peer = await seat("peer-shady", "claude-peer", lead.agent.id, "[Peer] shady", SHADY);
  mock.timers.tick(1000);
  let before = shadyStanding();
  await progressTurn(lead, "s1", "Plan: stream the parser.");
  assert.equal(supervisor.inbox.length, 1, "the first report carries the plan where no digest tells it");
  await turnEnds(supervisor, "Read the plan.");
  await shadyNarrated(before, { lines: [] });
  // a turn a report from below started goes up quiet, so the line told of it is one the Supervisor has not seen
  before = shadyStanding();
  await turnEnds(peer, "The parser streams.");
  await turnEnds(lead, "The Peer streams the parser; I review it next.");
  await shadyNarrated(before, { lines: [{ text: "The Lead went on with its work.", sources: [1] }] });
  const digestMinutes: number = JSON.parse(readFileSync(join(__dirname, "..", "paseo", "policy.json"), "utf8")).timeline
    .digestMinutes;
  await minutes(digestMinutes + 2);
  assert.deepEqual(
    supervisor.inbox.filter((text) => /subject="TIMELINE: /.test(text)),
    [],
    "a digest or wake went from a project in shadow",
  );
  const kept = keptIn(SHADY_HOME);
  assert.ok(kept.line > 0, "the project in shadow kept no line");
  assert.ok(kept.shadow > 0, "the digest a project in shadow would have sent was not recorded");
  assert.equal(readCards().find((card) => card.lead === lead.agent.id)?.timeline, "shadow");
});

/** The narrator of the project whose home is `at` answers the prompt that shows the report holding `report`: `line` on that report. */
async function narratedOnReport(report: string, line: string, at = home): Promise<void> {
  const shown = () =>
    (starts ?? [])
      .filter((one) => one.request.config.provider.startsWith("codex-scribe/") && one.cwd.startsWith(at) && one.seat)
      .flatMap((one) => [one.request.prompt, ...one.seat!.inbox].map((prompt) => ({ narrator: one.seat!, prompt })))
      .findLast((one) => one.prompt.includes(report));
  await settle(() => shown() !== undefined);
  const found = shown();
  assert.ok(found, "no narrator was shown the report");
  const item = found.prompt.match(/^\[(\d+)\] [^\n]*sent as its report/m)?.[1];
  assert.ok(item, "the narrator was shown no report");
  await found.narrator.call("seatwork_narrate", { lines: [{ text: line, sources: [Number(item)] }] });
  await turnEnds(found.narrator, "Narrated.");
}

/** The last report a Lead's turn sent up, as the mail store of the project whose home is `at` holds it: its id, its delivery to `to`, and the file it was written to. */
function reportOf(lead: TestSeat, to: TestSeat, at = home): { id: number; state: string | undefined; file: string } {
  const store = new MailStore(join(at, PROJECT_FILES.mail), 2000);
  try {
    const sent = store.sent(lead.agent.id, 20).filter((mail) => mail.signal === "TURN ENDED");
    const last = sent.reduce((newest, mail) => (mail.id > newest.id ? mail : newest));
    return {
      id: last.id,
      state: store.deliveries(last.id).find((one) => one.seat === to.agent.id)?.state,
      file: readFileSync(store.get(last.id)!.file!, "utf8"),
    };
  } finally {
    store.close();
  }
}

/** The narrator of the project whose home is `at` answers the prompt that shows `report` with `lines`, each resting on the items holding its words, `report` itself meaning the turn's report. */
async function narratedWith(report: string, lines: { text: string; on: string[] }[], at = home): Promise<void> {
  const shown = () =>
    (starts ?? [])
      .filter((one) => one.request.config.provider.startsWith("codex-scribe/") && one.cwd.startsWith(at) && one.seat)
      .flatMap((one) => [one.request.prompt, ...one.seat!.inbox].map((prompt) => ({ narrator: one.seat!, prompt })))
      .findLast((one) => one.prompt.includes(report));
  await settle(() => shown() !== undefined);
  const found = shown();
  assert.ok(found, "no narrator was shown the report");
  // an item runs from its number to the next item's or the next head
  const items = found.prompt.split(/^(?=\[\d+\] |\S.*:$)/m).filter((one) => /^\[\d+\] /.test(one));
  const item = (words: string) => {
    const one = items.find((text) => (words === report ? /sent as its report/.test(text) : text.includes(words)));
    assert.ok(one, `no item holds: ${words}\n${found.prompt}`);
    return Number(one.slice(1, one.indexOf("]")));
  };
  await found.narrator.call("seatwork_narrate", {
    lines: lines.map((line) => ({ text: line.text, sources: line.on.map(item) })),
  });
  await turnEnds(found.narrator, "Narrated.");
}

test("a Lead's quiet progress report still waiting when its turn is narrated with a line the Supervisor does not know stays in its mail and reaches its next opening whole", async () => {
  const { supervisor, lead } = await leadOn("told");
  await caughtUp(supervisor);
  mock.timers.tick(1000);
  await progressTurn(
    lead,
    "t1",
    "Twelve of forty parser cases pass on the streaming branch. The rest fail on nested quotes, which I take next.",
  );
  assert.equal(reportOf(lead, supervisor).state, "queued", "the report went up quiet and waits");
  await narratedOnReport("Twelve of forty", "Payments has the streaming parser passing a third of its cases.");
  assert.equal(reportOf(lead, supervisor).state, "queued", "the narrated report left the Supervisor's mail");
  assert.match(
    await opensItsTurn(supervisor),
    /The rest fail on nested quotes, which I take next\./,
    "the report did not reach the Supervisor's opening whole",
  );
});

test("a Lead's progress report that reached its Supervisor before its turn was narrated stays as it went: its lines are the Supervisor's, and no digest brings them", async () => {
  const { supervisor, lead } = await leadOn("reached");
  await caughtUp(supervisor);
  mock.timers.tick(1000);
  await progressTurn(lead, "t1", "Nine of forty parser cases pass on the streaming branch.");
  assert.match(await opensItsTurn(supervisor), /Nine of forty/, "the report rode into the Supervisor's turn");
  await turnEnds(supervisor, "Noted.");
  await narratedOnReport("Nine of forty", "Payments has the streaming parser passing a third of its cases.");
  assert.doesNotMatch(
    await opensItsTurn(supervisor),
    /passing a third/,
    "a digest told the Supervisor its report's lines",
  );
});

test("a progress report re-addressed to the Supervisor that took its rotated predecessor's place before the turn was narrated stays in the successor's mail and reaches its opening", async () => {
  const dir = parserRepo("report-told-rotated");
  const at = registerProject(dir, "report-told-rotated");
  const hq = await seat("hq-told-rotates", "claude-hq", null, "[HQ] room", roomProjectDir());
  const old = await seat("sup-told-rotated", "claude-supervisor", hq.agent.id, "[Supervisor] report-told-rotated", dir);
  const lead = await adopted("lead-told-rotated", old, "[Lead] parser", dir);
  narratorStarts();
  Object.assign(agents[old.agent.id], {
    current: () => ({ status: "idle", provider: "claude-supervisor", model: "claude-opus-5-5", cwd: dir }),
    archive: async () => {},
  });
  await hq.call("seatwork_rotate", { agent_id: old.agent.id });
  await startTurn(old, "h1");
  mock.timers.tick(1000);
  await progressTurn(lead, "t1", "Seven of forty parser cases pass on the streaming branch.");
  await endTurn(
    old,
    [{ type: "assistant_message", text: "HANDOFF\nCURRENT TASK: watch the parser\nPROGRESS: none\nBLOCKERS: none" }],
    "h1",
  );
  const next = successor();
  assert.ok(next, "the room started no successor");
  await turnEnds(next, "Took over.");
  assert.equal(reportOf(lead, next, at).state, "queued", "the report did not go on to the successor");
  await narratedOnReport("Seven of forty", "Payments has the streaming parser passing a third of its cases.", at);
  assert.equal(reportOf(lead, next, at).state, "queued", "the narrated report left the successor's mail");
  assert.match(await opensItsTurn(next), /Seven of forty parser cases pass/, "the report did not reach the successor");
});

test("a Lead's report marks only itself known to the Supervisor it reached: a line on that report alone is no news to it, while a line on a step of the turn, on the Lead's mail to a Peer, or on the report and a step together still is", async () => {
  const { supervisor, lead } = await leadOn("narrow");
  const peer = await seat("peer-narrow", "claude-peer", lead.agent.id, "[Peer] quotes");
  await caughtUp(supervisor);
  mock.timers.tick(1000);
  await startTurn(lead, "n1");
  await lead.mail({ action: "wake", in_minutes: 60, note: "look at the parser" });
  await lead.mail({ to: peer.agent.id, subject: "quotes", body: "Fix the nested quotes in the lexer." });
  const report = "Fourteen of forty lexer cases pass on the narrow branch.";
  await endTurn(
    lead,
    [
      { type: "assistant_message", text: "I traced the failures to nested quotes." },
      { type: "assistant_message", text: report },
    ],
    "n1",
  );
  assert.match(await opensItsTurn(supervisor), /Fourteen of forty/, "the report did not reach the Supervisor");
  await turnEnds(supervisor, "Noted.");
  await narratedWith(report, [
    { text: "Payments has a third of its parser cases passing.", on: [report] },
    { text: "Payments traced its failing cases to nested quotes.", on: ["traced the failures"] },
    { text: "Payments set a Peer on the lexer's nested quotes.", on: ["Fix the nested quotes"] },
    { text: "Payments passes a third of its cases and found why the rest fail.", on: [report, "traced the failures"] },
  ]);
  const opened = await opensItsTurn(supervisor);
  for (const told of ["traced its failing cases", "set a Peer on the lexer", "found why the rest fail"])
    assert.match(opened, new RegExp(told), `a line the report does not hold was kept from the Supervisor: ${told}`);
  assert.doesNotMatch(opened, /has a third of its parser cases passing/, "a line on the report alone was told again");
});

/** The minutes pass, `most` at the longest, until a text reaches `who` past the `seen` it had; each text that reached it since, apart, as each opened a turn of it. */
async function promptsPast(who: TestSeat, seen: number, most = 3): Promise<string[]> {
  for (let minute = 0; minute < most && who.inbox.length === seen; minute += 1) {
    mock.timers.tick(60_000);
    await settle(() => who.inbox.length > seen, 250);
  }
  return who.inbox.slice(seen);
}

/** The body of the mail `id` a text holds; null where it holds none. */
function mailIn(text: string, id: number): string | null {
  return new RegExp(`<mail id="${id}"[^>]*>\\n([\\s\\S]*?)\\n</mail>`).exec(text)?.[1] ?? null;
}

/** The body of the pointer a text holds, a TIMELINE mail the timeline of the project whose home is `at` kept as a digest of no line; null for none. */
function pointerIn(text: string, at = home): string | null {
  const store = new TimelineStore(join(at, "timeline"), 1000);
  try {
    for (const [, id, body] of text.matchAll(/<mail id="(\d+)"[^>]*subject="TIMELINE: [^>]*>\n([\s\S]*?)\n<\/mail>/g))
      if (store.wakesByMail(Number(id)).some((wake) => wake.tier === "digest" && wake.lineIds.length === 0))
        return body;
    return null;
  } finally {
    store.close();
  }
}

/** Whether a text is a TIMELINE mail or carries a digest that rode it. */
const timelineIn = (text: string) => /subject="TIMELINE: |^TIMELINE: /m.test(text);

test("a line resting only on a Lead's quiet report still waiting for its Supervisor rides no opening, after a restart and a read of the report by its id too: the report reaches the opening whole beside the line it does not tell, and no later opening brings the line", async () => {
  const { supervisor, lead } = await leadOn("withheld");
  await caughtUp(supervisor);
  mock.timers.tick(1000);
  await startTurn(lead, "w1");
  await lead.mail({ action: "wake", in_minutes: 60, note: "look at the parser" });
  const report =
    "Eighteen of forty parser cases pass on the withheld branch. The rest fail on escapes, which I take next.";
  await endTurn(
    lead,
    [
      { type: "assistant_message", text: "I split the tokenizer from the reader." },
      { type: "assistant_message", text: report },
    ],
    "w1",
  );
  const { id } = reportOf(lead, supervisor);
  await narratedWith(report, [
    { text: "Payments split its tokenizer from its reader.", on: ["split the tokenizer"] },
    { text: "Payments has nearly half its parser cases passing.", on: [report] },
  ]);
  await restart();
  await startTurn(supervisor, "w-read");
  assert.match(await supervisor.call("seatwork_inbox", { id: String(id) }), /which I take next\./);
  const seen = supervisor.inbox.length;
  await turnEnds(supervisor, "Read it.");
  assert.equal(reportOf(lead, supervisor).state, "queued", "the report read by its id left the Supervisor's queue");
  await wakesItselfSoon(supervisor);
  const prompts = await promptsPast(supervisor, seen);
  const opening = prompts.find((text) => mailIn(text, id)?.includes("The rest fail on escapes, which I take next."));
  assert.ok(opening, `the report reached no opening whole:\n${prompts.join("\n---\n")}`);
  assert.match(opening, /split its tokenizer/, "the line the report does not tell was kept from the opening");
  for (const text of prompts)
    assert.doesNotMatch(text, /nearly half its parser cases/, "a line on the report alone rode beside it");
  await turnEnds(supervisor, "Noted.");
  assert.doesNotMatch(
    await opensItsTurn(supervisor),
    /nearly half its parser cases|split its tokenizer/,
    "a later opening brought a line again",
  );
});

test("a line resting only on a Lead's quiet report still waiting rides the first call of a Supervisor's turn no mail opened, as no report came with it; no later opening brings it again, and the report still reaches a later opening whole", async () => {
  const { supervisor, lead } = await leadOn("unopened");
  await caughtUp(supervisor);
  mock.timers.tick(1000);
  const report =
    "Twenty-two of forty parser cases pass on the unopened branch. The rest fail on unicode, which I take next.";
  await progressTurn(lead, "u1", report);
  await narratedOnReport("Twenty-two of forty", "Payments has over half its parser cases passing.");
  const { id, state } = reportOf(lead, supervisor);
  assert.equal(state, "queued", "the report reached the Supervisor");
  const seen = supervisor.inbox.length;
  await startTurn(supervisor, "u-own");
  assert.match(
    await supervisor.hook("Bash", { command: "git status" }, PROJECT),
    /over half its parser cases/,
    "a turn no mail opened was kept from a line its report, still waiting, would tell",
  );
  await turnEnds(supervisor, "Where things stand.");
  await wakesItselfSoon(supervisor);
  const prompts = await promptsPast(supervisor, seen);
  assert.ok(
    prompts.some((text) => mailIn(text, id)?.includes("The rest fail on unicode, which I take next.")),
    `the report reached no later opening whole:\n${prompts.join("\n---\n")}`,
  );
  for (const text of prompts) assert.doesNotMatch(text, /over half its parser cases/, "a line shown was told again");
});

test("a Supervisor's turn a mail opened, its Lead's quiet report riding that mail, holds no line resting only on that report in its opening nor at its first call", async () => {
  const { supervisor, lead } = await leadOn("mail-opened");
  await caughtUp(supervisor);
  mock.timers.tick(1000);
  const report =
    "Twenty-four of forty parser cases pass on the opened branch. The rest fail on tabs, which I take next.";
  await progressTurn(lead, "m1", report);
  await narratedOnReport("Twenty-four of forty", "Payments has three fifths of its parser cases passing.");
  assert.equal(reportOf(lead, supervisor).state, "queued", "the report reached the Supervisor");
  const seen = supervisor.inbox.length;
  await lead.mail({ to: supervisor.agent.id, subject: "tabs", body: "Do tabs count as indentation in the spec?" });
  await settle(() => supervisor.inbox.length > seen, 1000);
  const prompts = supervisor.inbox.slice(seen);
  assert.equal(prompts.length, 1, "the mail opened no turn of the Supervisor");
  assert.match(prompts[0], /which I take next\./, "the report did not ride the mail that opened the turn");
  assert.doesNotMatch(prompts[0], /three fifths/, "a line on the report rode beside it");
  // the turn the mail opened begins, as the app reports it after the text that opens it
  await startTurn(supervisor, "m-turn");
  assert.doesNotMatch(
    await supervisor.hook("Bash", { command: "git status" }, PROJECT),
    /three fifths/,
    "a line on the report the opening mail brought rode the turn's first call",
  );
  await turnEnds(supervisor, "Noted.");
});

test("a Lead's first report on the brief its Supervisor wrote reaches the Supervisor in a turn at that turn's end: a line resting on that report alone rides neither a call of that turn nor a digest before the report, nor an opening after it", async () => {
  const supervisor = await seat("sup-loud-busy", "claude-supervisor", null, "[Supervisor] demo");
  const lead = await seat("lead-loud-busy", "claude-lead", supervisor.agent.id, "[Lead] Payments");
  narratorStarts();
  await caughtUp(supervisor);
  await startTurn(supervisor, "loud-busy");
  const seen = supervisor.inbox.length;
  mock.timers.tick(1000);
  const report = "I build the parser as a lexer and a streaming reader. The lexer comes first, then its tests.";
  await progressTurn(lead, "l1", report);
  await narratedOnReport("The lexer comes first", "Payments starts its parser with the lexer.");
  assert.equal(supervisor.inbox.length, seen, "the report cut into the Supervisor's turn");
  assert.doesNotMatch(
    await supervisor.hook("Bash", { command: "git status" }, PROJECT),
    /starts its parser with the lexer/,
    "a line on the report rode the turn's call before the report came",
  );
  await minutes(DIGEST_MINUTES + 2);
  assert.doesNotMatch(
    await supervisor.hook("Bash", { command: "git log" }, PROJECT),
    /starts its parser with the lexer/,
    "a line on the report rode a later call before the report came",
  );
  await turnEnds(supervisor, "Looked at the store.");
  const { id } = reportOf(lead, supervisor);
  const opened = supervisor.inbox.slice(seen);
  assert.ok(
    opened.some((text) => mailIn(text, id)?.includes("then its tests.")),
    `the report did not open the Supervisor's next turn whole:\n${opened.join("\n---\n")}`,
  );
  for (const text of opened)
    assert.doesNotMatch(text, /starts its parser with the lexer/, "a line on the report came before or beside it");
  await turnEnds(supervisor, "Noted.");
  const after = supervisor.inbox.length;
  await minutes(DIGEST_MINUTES + 2);
  assert.doesNotMatch(
    await opensItsTurn(supervisor),
    /starts its parser with the lexer/,
    "an opening told the line again",
  );
  for (const text of supervisor.inbox.slice(after))
    assert.doesNotMatch(text, /starts its parser with the lexer/, "a digest told the line again");
});

test("a line resting on a Lead's loud first report, which its Supervisor got, is news to the Supervisor the project opens once that one is archived: what an archived Supervisor knew counts for no other, and the next one gets the line once, by a digest", async () => {
  const dir = parserRepo("loud-archived");
  const at = registerProject(dir, "loud-archived");
  const gone = await seat("sup-loud-gone", "claude-supervisor", null, "[Supervisor] loud-archived", dir);
  const lead = await seat("lead-loud-gone", "claude-lead", gone.agent.id, "[Lead] parser", dir);
  narratorStarts();
  await caughtUp(gone);
  mock.timers.tick(1000);
  const seen = gone.inbox.length;
  await progressTurn(
    lead,
    "g1",
    "I build the parser as a lexer and a streaming reader. The lexer comes first, then its tests.",
  );
  assert.ok(
    gone.inbox.slice(seen).some((text) => text.includes("then its tests.")),
    "the report did not reach the Supervisor",
  );
  await narratedOnReport("The lexer comes first", "Payments starts its parser with the lexer.", at);
  await turnEnds(gone, "Noted.");
  const handle = agents[gone.agent.id] as { current(): object };
  const shown = handle.current.bind(handle);
  Object.assign(handle, { current: () => ({ ...shown(), archivedAt: new Date().toISOString() }) });
  await call("agent.archive.after", { agent: gone.agent, archivedAt: new Date().toISOString() }, context);
  const next = await seat("sup-loud-next", "claude-supervisor", null, "[Supervisor] loud-archived again", dir);
  await minutes(DIGEST_MINUTES + 2);
  await turnEnds(next, "Noted.");
  await minutes(DIGEST_MINUTES + 2);
  assert.equal(
    next.inbox.filter((text) => text.includes("starts its parser with the lexer")).length,
    1,
    "the line the archived Supervisor knew did not reach the next one once",
  );
});

/** The app refuses each text for `who` that `holds` as too long to hand over, as it refuses one past its limit, until the undo it returns. */
function refusesLong(who: TestSeat, holds: (text: string) => boolean = () => true): () => void {
  const handle = agents[who.agent.id] as { deliver: (text: string, options: object) => Promise<unknown> };
  const deliver = handle.deliver;
  handle.deliver = async (text, options) => {
    if (holds(text))
      throw Object.assign(new Error("Plugin delivery refused: text_too_long"), { code: "text_too_long" });
    return deliver(text, options);
  };
  return () => {
    handle.deliver = deliver;
  };
}

/** How many of the texts `who` got past `seen`, and of the answers to its calls given, say `words`. */
const told = (who: TestSeat, seen: number, words: RegExp, calls: readonly string[] = []) =>
  [...who.inbox.slice(seen), ...calls].filter((text) => words.test(text)).length;

test("a Lead's loud report the app refuses as too long while its Supervisor stays the project's watcher: the line resting on that report alone, narrated after the bounce, reaches the Supervisor once, by a digest, and no call or later digest tells it again", async () => {
  const dir = parserRepo("loud-long");
  const at = registerProject(dir, "loud-long");
  const sup = await seat("sup-loud-long", "claude-supervisor", null, "[Supervisor] loud-long", dir);
  const lead = await seat("lead-loud-long", "claude-lead", sup.agent.id, "[Lead] parser", dir);
  narratorStarts();
  await caughtUp(sup);
  mock.timers.tick(1000);
  const seen = sup.inbox.length;
  const undo = refusesLong(sup);
  await progressTurn(
    lead,
    "ll1",
    "I build the parser as a lexer and a streaming reader. The lexer comes first, then its tests.",
  );
  undo();
  assert.equal(reportOf(lead, sup, at).state, "bounced", "the app took the report");
  await narratedOnReport("The lexer comes first", "Payments starts its parser with the lexer.", at);
  await minutes(DIGEST_MINUTES + 2);
  assert.equal(
    told(sup, seen, /starts its parser with the lexer/),
    1,
    "no digest brought the line its bounced report never told",
  );
  await startTurn(sup, "ll-own");
  const asked = await sup.hook("Bash", { command: "git status" }, dir);
  await turnEnds(sup, "Looked.");
  await minutes(DIGEST_MINUTES + 2);
  assert.equal(told(sup, seen, /starts its parser with the lexer/, [asked]), 1, "the line was told again");
});

test("a Lead's loud report waiting for its Supervisor in a turn when its line is narrated, the room restarted, then refused as too long at that turn's end: the line, counted told while the report was on its way, reaches the Supervisor once after the bounce, by a digest", async () => {
  const dir = parserRepo("loud-late");
  const at = registerProject(dir, "loud-late");
  const sup = await seat("sup-loud-late", "claude-supervisor", null, "[Supervisor] loud-late", dir);
  const lead = await seat("lead-loud-late", "claude-lead", sup.agent.id, "[Lead] parser", dir);
  narratorStarts();
  await caughtUp(sup);
  await startTurn(sup, "late-busy");
  mock.timers.tick(1000);
  const seen = sup.inbox.length;
  await progressTurn(
    lead,
    "lt1",
    "I build the parser as a lexer and a streaming reader. The lexer comes first, then its tests.",
  );
  await narratedOnReport("The lexer comes first", "Payments starts its parser with the lexer.", at);
  assert.equal(reportOf(lead, sup, at).state, "queued", "the report did not wait for the Supervisor's turn to end");
  await minutes(DIGEST_MINUTES + 2);
  assert.equal(told(sup, seen, /starts its parser with the lexer/), 0, "the line went before its report could");
  await restart();
  const undo = refusesLong(sup, (text) => text.includes("then its tests."));
  await turnEnds(sup, "Looked at the store.");
  undo();
  assert.equal(reportOf(lead, sup, at).state, "bounced", "the app took the report");
  await minutes(DIGEST_MINUTES + 2);
  assert.equal(
    told(sup, seen, /starts its parser with the lexer/),
    1,
    "no digest brought the line its bounced report never told",
  );
  await turnEnds(sup, "Noted.");
  await minutes(DIGEST_MINUTES + 2);
  assert.equal(told(sup, seen, /starts its parser with the lexer/), 1, "the line was told again");
});

test("a Lead's own mail to its Supervisor the app refuses as too long while the Supervisor stays the project's watcher: the line resting on that mail alone reaches the Supervisor once, by a digest", async () => {
  const dir = parserRepo("mail-long");
  const at = registerProject(dir, "mail-long");
  const sup = await seat("sup-mail-long", "claude-supervisor", null, "[Supervisor] mail-long", dir);
  const lead = await seat("lead-mail-long", "claude-lead", sup.agent.id, "[Lead] parser", dir);
  narratorStarts();
  await caughtUp(sup);
  mock.timers.tick(1000);
  const seen = sup.inbox.length;
  await startTurn(lead, "ml1");
  const undo = refusesLong(sup, (text) => text.includes("drop the second pass"));
  await lead.mail({ to: "owner", subject: "the parser", body: "I mean to drop the second pass and stream the input." });
  undo();
  const report = "I build the parser as a lexer and a streaming reader.";
  await turnEnds(lead, report);
  await narratedWith(report, [{ text: "Payments drops its second parser pass.", on: ["drop the second pass"] }], at);
  await turnEnds(sup, "Noted.");
  await minutes(DIGEST_MINUTES + 2);
  assert.equal(
    told(sup, seen, /drops its second parser pass/),
    1,
    "no digest brought the line its bounced mail never told",
  );
  await minutes(DIGEST_MINUTES + 2);
  assert.equal(told(sup, seen, /drops its second parser pass/), 1, "the line was told again");
});

test("a DONE a Lead kept in its turn, refused as too long when it goes up: the line resting on that DONE alone reaches the Supervisor once, by a digest", async () => {
  const dir = parserRepo("kept-long");
  const at = registerProject(dir, "kept-long");
  const sup = await seat("sup-kept-long", "claude-supervisor", null, "[Supervisor] kept-long", dir);
  const lead = await seat("lead-kept-long", "claude-lead", sup.agent.id, "[Lead] parser", dir);
  narratorStarts();
  await caughtUp(sup);
  mock.timers.tick(1000);
  const seen = sup.inbox.length;
  await startTurn(lead, "kl1");
  await lead.mail({
    to: "owner",
    signal: "DONE",
    subject: "the parser",
    body: "Merged the streaming parser; 41 of 41 tests pass.",
  });
  const undo = refusesLong(sup, (text) => text.includes("41 of 41 tests pass"));
  await turnEnds(lead, "The parser is in.");
  undo();
  await narratedWith(
    "The parser is in.",
    [{ text: "Payments merged its streaming parser.", on: ["41 of 41 tests pass"] }],
    at,
  );
  await minutes(DIGEST_MINUTES + 2);
  assert.equal(
    told(sup, seen, /merged its streaming parser/),
    1,
    "no digest brought the line its bounced DONE never told",
  );
  await minutes(DIGEST_MINUTES + 2);
  assert.equal(told(sup, seen, /merged its streaming parser/), 1, "the line was told again");
});

test("a DONE a Lead kept, its turns handed to the narrator while its background work held them, reaches its Supervisor once its finish posts it, a minute's pass falling while the finish holds it taken: no line that only retells that DONE comes beside it", async () => {
  const dir = parserRepo("kept-taken");
  const at = registerProject(dir, "kept-taken");
  const sup = await seat("sup-kept-taken", "claude-supervisor", null, "[Supervisor] kept-taken", dir);
  const lead = await seat("lead-kept-taken", "claude-lead", sup.agent.id, "[Lead] parser", dir);
  narratorStarts();
  await caughtUp(sup);
  mock.timers.tick(1000);
  const seen = sup.inbox.length;
  inBackground(lead);
  await startTurn(lead, "kt0");
  await lead.mail({
    to: "owner",
    signal: "DONE",
    subject: "the parser",
    body: "Merged the streaming parser; 41 of 41 tests pass.",
  });
  await turnEnds(lead, "Watching the bench.");
  // the room keeps 20 turns toward a finish and hands them to the narrator at the next turn's start
  for (let n = 1; n < 20; n += 1) {
    await startTurn(lead, `kt${n}`);
    await turnEnds(lead, `bench step ${n}`);
  }
  await startTurn(lead, "kt20");
  await narratedWith(
    "bench step 19",
    [{ text: "Payments merged its streaming parser.", on: ["41 of 41 tests pass"] }],
    at,
  );
  await minutes(1);
  // mail waiting for the Lead's turn to end is handed to it by its finish after the finish took the DONE, before it posts it
  await sup.mail({ to: lead.agent.id, subject: "the bench", body: "Keep the bench numbers." });
  const handle = agents[lead.agent.id] as { deliver: (text: string, options: object) => Promise<unknown> };
  const deliver = handle.deliver;
  let release = () => {};
  let held = false;
  handle.deliver = async (text, options) => {
    if (!held) {
      held = true;
      await new Promise<void>((done) => (release = done));
    }
    return deliver(text, options);
  };
  inBackground(lead, false);
  const ending = turnEnds(lead, "The bench is done.");
  await settle(() => held);
  assert.ok(held, "the finish handed the Lead no mail");
  await minutes(1);
  release();
  await ending;
  handle.deliver = deliver;
  await settle(() => told(sup, seen, /41 of 41 tests pass/) > 0);
  assert.ok(told(sup, seen, /41 of 41 tests pass/) > 0, "the DONE did not reach the Supervisor");
  const asked = await sup.hook("Bash", { command: "git status" }, dir);
  await turnEnds(sup, "Read the DONE.");
  await minutes(DIGEST_MINUTES + 2);
  await turnEnds(sup, "Noted.");
  await minutes(DIGEST_MINUTES + 2);
  assert.equal(
    told(sup, seen, /merged its streaming parser/, [asked]),
    0,
    "a line that only retells the DONE came beside it",
  );
});

/** A Lead's turn a WAKE opened, its wake-up set by the Lead for itself once (`own`), by its Supervisor (`above`) or by the Lead as one that repeats (`repeats`): where `step`, the turn mails a Peer first, then it ends with a report that goes up quiet, as a wake-up of the Lead's own still waits; the narrator rests `line` on the WAKE, the report and that mail; how many times the Supervisor is handed `line` by the opening the report comes in, a call of that turn and the digests after, and whether the report came in that opening. */
async function wokeTurn(
  name: string,
  setter: "own" | "above" | "repeats",
  line: string,
  step = false,
): Promise<{ told: number; reported: boolean }> {
  const { supervisor, lead } = await leadOn(name);
  const peer = step ? await seat(`peer-${name}`, "claude-peer", lead.agent.id, "[Peer] quotes") : null;
  await caughtUp(supervisor);
  mock.timers.tick(1000);
  const note = "Look again at the lexer's nested quotes.";
  await startTurn(lead, `${name}-0`);
  if (setter === "repeats") await lead.mail({ action: "wake", every_minutes: 5, times: 3, note });
  else {
    await lead.mail({ action: "wake", in_minutes: 60, note: "Check the parser's benchmarks." });
    if (setter === "own") await lead.mail({ action: "wake", in_minutes: 5, note });
    else await supervisor.mail({ action: "wake", to: lead.agent.id, in_minutes: 5, note });
  }
  const waits = `I wait on the ${name} lexer.`;
  await turnEnds(lead, waits);
  await narratedWith(waits, []);
  const woken = lead.inbox.length;
  await minutes(6);
  assert.ok(
    lead.inbox.slice(woken).some((text) => /WAKE: Look again/.test(text)),
    "the WAKE did not reach the Lead",
  );
  if (peer) await lead.mail({ to: peer.agent.id, subject: "quotes", body: "Fix the nested quotes in the lexer." });
  const report = `Fourteen of forty lexer cases pass on the ${name} branch.`;
  await turnEnds(lead, report);
  assert.equal(reportOf(lead, supervisor).state, "queued", "the report did not go up quiet");
  await narratedWith(report, [
    { text: line, on: ["Look again at the lexer", report, ...(peer ? ["Fix the nested quotes"] : [])] },
  ]);
  const seen = supervisor.inbox.length;
  const opened = await opensItsTurn(supervisor);
  const asked = await supervisor.hook("Bash", { command: "git status" }, PROJECT);
  await turnEnds(supervisor, "Noted.");
  await minutes(DIGEST_MINUTES + 2);
  return {
    told: told(supervisor, seen, new RegExp(line.slice(0, 30)), [asked]),
    reported: opened.includes(report),
  };
}

test("a line resting on the WAKE of a wake-up the Lead set for itself and on its quiet report retells that report: the turn is told once, by the report, and the line never comes beside it", async () => {
  const got = await wokeTurn("own-wake", "own", "Payments looked again at its lexer: fourteen of forty cases pass.");
  assert.deepEqual(got, { told: 0, reported: true });
});

test("a line resting on the WAKE of a wake-up the Lead set for itself, on its quiet report and on its mail to a Peer, which the report does not tell, is news to the Supervisor: it comes once", async () => {
  const got = await wokeTurn(
    "own-wake-step",
    "own",
    "Payments looked again at its lexer and set a Peer on its nested quotes.",
    true,
  );
  assert.deepEqual(got, { told: 1, reported: true });
});

test("a line resting on the WAKE of a wake-up the Supervisor set for its Lead and on the Lead's quiet report is news to the Supervisor: the setter's word narrows who knows the line, and it comes once", async () => {
  const got = await wokeTurn(
    "above-wake",
    "above",
    "Payments looked again at its lexer, as asked: fourteen of forty pass.",
  );
  assert.deepEqual(got, { told: 1, reported: true });
});

test("a line resting on the WAKE of a wake-up the Lead set to repeat and on its quiet report is news to the Supervisor: the room's count in that WAKE narrows who knows the line, and it comes once", async () => {
  const got = await wokeTurn(
    "repeat-wake",
    "repeats",
    "Payments looks again at its lexer on a schedule: fourteen of forty pass.",
  );
  assert.deepEqual(got, { told: 1, reported: true });
});

test("a Lead's loud report at rest its Supervisor, in a turn and archived since, never got opens the turn of the Supervisor that adopts the Lead with no line beside it that only retells the report; no call of that turn or later digest says that line", async () => {
  const dir = parserRepo("loud-adopted");
  const at = registerProject(dir, "loud-adopted");
  const old = await seat("sup-loud-from", "claude-supervisor", null, "[Supervisor] loud-adopted", dir);
  const lead = await adopted("lead-loud-adopted", old, "[Lead] parser", dir);
  narratorStarts();
  await caughtUp(old);
  await startTurn(old, "from-busy");
  mock.timers.tick(1000);
  // a Lead with no seat under it, no wake-up and no mail to start it comes to rest: its report goes loud
  await startTurn(lead, "la1");
  await turnEnds(lead, "We drop the two passes and stream the parser instead.");
  assert.equal(reportOf(lead, old, at).state, "queued", "the report did not wait for the Supervisor's turn to end");
  await narratedOnReport("We drop the two passes", "Payments streams its parser now.", at);
  const handle = agents[old.agent.id] as { current(): object };
  const now = handle.current.bind(handle);
  Object.assign(handle, { current: () => ({ ...now(), archivedAt: new Date().toISOString() }) });
  await call("agent.archive.after", { agent: old.agent, archivedAt: new Date().toISOString() }, context);
  const next = await seat("sup-loud-to", "claude-supervisor", null, "[Supervisor] loud-adopted again", dir);
  const seen = next.inbox.length;
  await next.adopt(lead.agent.id);
  await settle(() => next.inbox.length > seen, 1000);
  const opening = next.inbox.slice(seen).join("\n");
  assert.match(opening, /We drop the two passes/, "the report did not open the adopter's turn");
  assert.doesNotMatch(opening, /streams its parser now/, "a line that only retells the report rode beside it");
  const asked = await next.hook("Bash", { command: "git status" }, dir);
  await turnEnds(next, "Noted.");
  const after = next.inbox.length;
  await minutes(DIGEST_MINUTES + 2);
  assert.equal(
    told(next, after, /streams its parser now/, [asked]),
    0,
    "the adopter was told again a line its report told",
  );
});

test("a line told only by a Lead's quiet report still waiting, though a note of the same turn reached the Supervisor, makes the Supervisor's digest due once it waited digestMinutes; as every line due waits on that report, it goes as a pointer naming the report by its id, with no line, opens the Supervisor's turn with the report, and goes once", async () => {
  const { supervisor, lead } = await leadOn("pointer");
  await caughtUp(supervisor);
  mock.timers.tick(1000);
  await supervisor.mail({ to: lead.agent.id, body: "Add a JSON export of the orders." });
  await startTurn(lead, "p1");
  // a note up of the same turn tells the Supervisor nothing of the plan its report states
  const noted = supervisor.inbox.length;
  await lead.mail({ to: supervisor.agent.id, subject: "orders table", body: "The orders table has no date index." });
  await settle(() => supervisor.inbox.length > noted, 500);
  if (supervisor.inbox.length > noted) await turnEnds(supervisor, "Noted.");
  const report = "I build the JSON export on the streaming writer, then its tests.";
  await endsAsProgress(lead, report);
  const { id, state } = reportOf(lead, supervisor);
  assert.equal(state, "queued", "the report went up loud");
  await narratedWith(report, [{ text: "Payments plans a JSON export of its orders.", on: [report] }]);
  const seen = supervisor.inbox.length;
  const prompts = await promptsPast(supervisor, seen, DIGEST_MINUTES + 2);
  assert.equal(prompts.length, 1, "no single text opened the Supervisor's turn once the line waited digestMinutes");
  const [opening] = prompts;
  const pointer = pointerIn(opening);
  assert.ok(pointer, `no pointer opened the Supervisor's turn:\n${opening}`);
  assert.match(pointer, new RegExp(`\\bm${id}\\b`), "the pointer does not name the report by its id");
  assert.match(opening, /then its tests\./, "the report did not open the Supervisor's turn with the pointer");
  assert.doesNotMatch(opening, /plans a JSON export/, "a line the report tells went beside it");
  assert.doesNotMatch(opening, /came with this turn/, "a digest of no line rode the pointer");
  await turnEnds(supervisor, "Noted.");
  await minutes(DIGEST_MINUTES + 2);
  assert.equal(
    supervisor.inbox.slice(seen).filter(timelineIn).length,
    1,
    "the pointer, or a line it pointed to, went again",
  );
});

test("a quiet report that went on to the Supervisor that took its rotated predecessor's place after its turn was narrated takes with it the wait of a line resting on it alone; a line resting on it and on the predecessor's own mail is the successor's news, beside the report in its opening", async () => {
  const dir = parserRepo("waits-heir");
  const at = registerProject(dir, "waits-heir");
  const hq = await seat("hq-waits-heir", "claude-hq", null, "[HQ] room", roomProjectDir());
  const old = await seat("sup-waits-heir", "claude-supervisor", hq.agent.id, "[Supervisor] waits-heir", dir);
  const lead = await adopted("lead-waits-heir", old, "[Lead] parser", dir);
  narratorStarts();
  Object.assign(agents[old.agent.id], {
    current: () => ({ status: "idle", provider: "claude-supervisor", model: "claude-opus-5-5", cwd: dir }),
    archive: async () => {},
  });
  mock.timers.tick(1000);
  await old.mail({ to: lead.agent.id, body: "Take the string escapes next." });
  await hq.call("seatwork_rotate", { agent_id: old.agent.id });
  await startTurn(old, "h1");
  // the report comes while the predecessor writes its handoff, so it waits for it when the turn is narrated
  await startTurn(lead, "e1");
  const report = "Twenty of forty parser cases pass on the heir branch; the escapes come next.";
  await endsAsProgress(lead, report);
  assert.equal(reportOf(lead, old, at).state, "queued", "the report reached the predecessor");
  await narratedWith(
    report,
    [
      { text: "The parser Lead has half its cases passing.", on: [report] },
      { text: "The parser Lead takes the string escapes it was given.", on: [report, "Take the string escapes"] },
    ],
    at,
  );
  await endTurn(
    old,
    [{ type: "assistant_message", text: "HANDOFF\nCURRENT TASK: watch the parser\nPROGRESS: none\nBLOCKERS: none" }],
    "h1",
  );
  const next = successor();
  assert.ok(next, "the room started no successor");
  await turnEnds(next, "Took over.");
  const { id, state } = reportOf(lead, next, at);
  assert.equal(state, "queued", "the report did not go on to the successor");
  await minutes(1);
  const seen = next.inbox.length;
  await wakesItselfSoon(next);
  const prompts = await promptsPast(next, seen);
  const opening = prompts.find((text) => mailIn(text, id)?.includes("the escapes come next."));
  assert.ok(opening, `the report reached no opening of the successor:\n${prompts.join("\n---\n")}`);
  assert.match(
    opening,
    /takes the string escapes it was given/,
    "a line the successor was never told was kept from it",
  );
  const created = starts!.slice(from).find((one) => one.seat === next)!.request.prompt;
  for (const text of [created, ...next.inbox])
    assert.doesNotMatch(text, /has half its cases passing/, "a line on the report alone was told beside it");
});

const DIGEST_MINUTES: number = JSON.parse(readFileSync(join(__dirname, "..", "paseo", "policy.json"), "utf8")).timeline
  .digestMinutes;

const HUSHED = join(PROJECT, "..", "hushed");
const HUSHED_HOME = join(ROOM_HOME, "projects", "hushed");

test("in shadow, a line told only by a Lead's quiet report still waiting is recorded once as the pointer the room would send, and nothing goes to the Supervisor: the report stays in its queue", async () => {
  assert.match(await ownProject("hushed", "shadow"), /\| timeline: shadow\./);
  narratorStarts();
  const supervisor = await seat("sup-hushed", "claude-supervisor", null, "[Supervisor] hushed", HUSHED);
  const lead = await adopted("lead-hushed", supervisor, "[Lead] hushed", HUSHED);
  mock.timers.tick(1000);
  const opened = lead.inbox.length;
  await supervisor.mail({ to: lead.agent.id, body: "Add a YAML export of the orders." });
  await settle(() => lead.inbox.length > opened);
  const report = "I build the YAML export on the streaming writer.";
  await endsAsProgress(lead, report);
  assert.equal(reportOf(lead, supervisor, HUSHED_HOME).state, "queued", "the report went up loud");
  const recorded = keptIn(HUSHED_HOME).shadow;
  await narratedWith(report, [{ text: "The hushed Lead plans a YAML export.", on: [report] }], HUSHED_HOME);
  await minutes(DIGEST_MINUTES + 4);
  assert.equal(keptIn(HUSHED_HOME).shadow - recorded, 1, "the pointer was recorded other than once");
  assert.deepEqual(supervisor.inbox.filter(timelineIn), [], "a digest or pointer went from a project in shadow");
  assert.equal(reportOf(lead, supervisor, HUSHED_HOME).state, "queued", "a report was released in shadow");
});

const QUIET_CHARS: number = JSON.parse(readFileSync(join(__dirname, "..", "paseo", "policy.json"), "utf8")).mail
  .quietChars;

/** Words of about `chars` characters that begin with `first` and end with `last`. */
const longWords = (first: string, chars: number, last: string) =>
  `${first} ${"The export plan holds as written. ".repeat(Math.ceil(chars / 34)).slice(0, chars)} ${last}`;

test("a Lead's quiet report longer than quiet mail was once shown reaches its Supervisor's opening whole, and no line that only retells it rides beside it, while a line on a step of its turn does", async () => {
  const { supervisor, lead } = await leadOn("long-whole");
  await caughtUp(supervisor);
  mock.timers.tick(1000);
  await startTurn(lead, "lw1");
  await lead.mail({ action: "wake", in_minutes: 60, note: "look at the parser" });
  const first = "Twenty-six of forty parser cases pass on the long branch.";
  const last = "Last: the escapes in strings come next.";
  const report = longWords(first, QUIET_CHARS * 3, last);
  await endTurn(
    lead,
    [
      { type: "assistant_message", text: "I rewrote the string reader." },
      { type: "assistant_message", text: report },
    ],
    "lw1",
  );
  await narratedWith(first, [
    { text: "Payments has two thirds of its parser cases passing.", on: [first] },
    { text: "Payments rewrote its string reader.", on: ["rewrote the string reader"] },
  ]);
  const { id } = reportOf(lead, supervisor);
  const seen = supervisor.inbox.length;
  await wakesItselfSoon(supervisor);
  const prompts = await promptsPast(supervisor, seen);
  const opening = prompts.find((text) => mailIn(text, id)?.includes(last));
  assert.ok(opening, `the report did not reach an opening whole:\n${prompts.join("\n---\n")}`);
  assert.doesNotMatch(opening, /\[cut at /, "the report was cut");
  assert.match(opening, /rewrote its string reader/, "a line on a step of the turn was kept from the opening");
  for (const text of prompts)
    assert.doesNotMatch(text, /two thirds of its parser/, "a line retelling it rode beside it");
  await turnEnds(supervisor, "Noted.");
});

test("a digest due behind a quiet report that does not fit its delivery: the pointer opens the Supervisor's turn with the older report that fits, the plan's report waits, the turn's first call holds none of its lines, and after a restart the next opening brings it whole, its lines never shown", async () => {
  const { supervisor, lead } = await leadOn("behind");
  const other = await adopted("lead-behind-b", supervisor, "[Lead] Search");
  await caughtUp(supervisor);
  const big = QUIET_CHARS * 52;
  mock.timers.tick(1000);
  // the older report, as long as a report is shown, goes up first and is narrated with no line
  const otherFirst = "The search index is rebuilt on the behind branch.";
  const otherLast = "Last: the search ranking comes next.";
  await progressTurn(other, "b0", longWords(otherFirst, big, otherLast));
  await narratedWith(otherFirst, []);
  const older = reportOf(other, supervisor).id;
  mock.timers.tick(1000);
  await supervisor.mail({ to: lead.agent.id, body: "Add a CSV import of the orders." });
  await startTurn(lead, "b1");
  const first = "I build the CSV import on the streaming reader, then its tests.";
  const last = "Last: the import's error report comes after its tests.";
  await endsAsProgress(lead, longWords(first, big, last));
  const plan = reportOf(lead, supervisor);
  assert.equal(plan.state, "queued", "the plan's report went up loud");
  await narratedWith(first, [{ text: "Payments plans a CSV import of its orders.", on: [first] }]);
  const known = new TimelineStore(join(home, "timeline"), 1000);
  const planLines = known.lines({ afterId: 0, limit: 1000 }).filter((line) => line.seat === lead.agent.id);
  const waiting = planLines.map((line) => line.id);
  known.close();
  assert.equal(waiting.length, 1, "the plan's report is not told by one line");
  const seen = supervisor.inbox.length;
  const opened = await promptsPast(supervisor, seen, DIGEST_MINUTES + 2);
  assert.equal(opened.length, 1, "no single text opened the Supervisor's turn once the line waited digestMinutes");
  const pointer = pointerIn(opened[0]);
  assert.ok(pointer, `no pointer opened the Supervisor's turn:\n${opened[0]}`);
  assert.match(pointer, new RegExp(`\\bm${plan.id}\\b`), "the pointer does not name the plan's report");
  assert.ok(mailIn(opened[0], older)?.includes(otherLast), "the older report that fits did not ride the pointer whole");
  assert.equal(mailIn(opened[0], plan.id), null, "the plan's report fitted where it should not");
  for (const line of planLines)
    assert.ok(!opened[0].includes(line.text), `a line the plan's report tells rode the pointer: ${line.text}`);
  assert.equal(reportOf(lead, supervisor).state, "queued", "the plan's report left the queue");
  // the turn the pointer opened begins, as the app reports it after the text that opens it
  await startTurn(supervisor, "b-turn");
  assert.doesNotMatch(
    await supervisor.hook("Bash", { command: "git status" }, PROJECT),
    /plans a CSV import/,
    "a turn a mail opened carried a line its waiting report tells",
  );
  await turnEnds(supervisor, "Noted.");
  await restart();
  await wakesItselfSoon(supervisor);
  const later = await promptsPast(supervisor, seen + 1);
  const brought = later.filter((text) => mailIn(text, plan.id)?.includes(last));
  assert.equal(brought.length, 1, `the plan's report did not reach one later opening whole:\n${later.join("\n---\n")}`);
  assert.ok(mailIn(brought[0], plan.id)!.includes(first), "the plan's report reached its reader cut");
  for (const text of later) assert.doesNotMatch(text, /plans a CSV import/, "a line retelling the plan rode beside it");
  assert.equal(supervisor.inbox.length - seen, 2, "the plan reached the Supervisor in other than two openings");
  assert.equal(reportOf(lead, supervisor).state, "delivered", "the plan's report did not reach the Supervisor");
  await turnEnds(supervisor, "Noted.");
  await minutes(1);
  const after = new TimelineStore(join(home, "timeline"), 1000);
  try {
    const lines = after.linesById(waiting);
    assert.ok(
      lines.every((line) => line.knownTo.includes(supervisor.agent.id)),
      "the plan's lines are not known once its report reached",
    );
    const unshown = after.lines({ afterId: 0, limit: 1000, unshownTo: supervisor.agent.id }).map((line) => line.id);
    assert.ok(
      waiting.every((id) => unshown.includes(id)),
      "a line its report tells was shown to the Supervisor",
    );
  } finally {
    after.close();
  }
});

test("when more waits stand than one pass reads and the pass has moved past an adopted Lead's report, adopting that Lead brings its report with no duplicate riding line while another Lead's unpassed news still rides", async () => {
  const dir = parserRepo("adopt-many-leads");
  const at = registerProject(dir, "adopt-many-leads");
  const old = await seat("sup-many-from", "claude-supervisor", null, "[Supervisor] adopt-many-leads", dir);
  const lead1 = await adopted("lead-many-one", old, "[Lead] parser", dir);
  const lead2 = await adopted("lead-many-two", old, "[Lead] billing", dir);
  narratorStarts();
  await caughtUp(old);
  await startTurn(old, "many-busy");
  mock.timers.tick(1000);

  await startTurn(lead1, "many-l1");
  const report = "We drop the two passes and stream the parser instead.";
  await turnEnds(lead1, report);
  assert.equal(reportOf(lead1, old, at).state, "queued", "Lead 1's report did not wait for the Supervisor");
  await narratedOnReport("We drop the two passes", "Payments streams its parser now.", at);

  mock.timers.tick(1000);
  await startTurn(lead2, "many-l2");
  for (let i = 0; i < 55; i += 1)
    await lead2.mail({ to: old.agent.id, subject: `billing part ${i}`, body: `Billing part ${i} ready.` });
  const batch = "Finished fifty-five billing parts.";
  await turnEnds(lead2, batch);
  await narratedWith(
    batch,
    [
      {
        text: "Billing sent fifty-five parts.",
        on: Array.from({ length: 55 }, (_, i) => `Billing part ${i} ready.`),
      },
    ],
    at,
  );
  // narrating lead2's batch ran one pass, moving the round past Lead 1's earlier wait

  const handle = agents[old.agent.id] as { current(): object };
  const now = handle.current.bind(handle);
  Object.assign(handle, { current: () => ({ ...now(), archivedAt: new Date().toISOString() }) });
  await call("agent.archive.after", { agent: old.agent, archivedAt: new Date().toISOString() }, context);

  const next = await seat("sup-many-to", "claude-supervisor", null, "[Supervisor] adopt-many-leads again", dir);
  const seen = next.inbox.length;
  await next.adopt(lead1.agent.id);
  await settle(() => next.inbox.length > seen, 2000);
  const opening = next.inbox.slice(seen).join("\n");
  assert.match(opening, /We drop the two passes/, "Lead 1's report did not open the adopter's turn");
  assert.doesNotMatch(opening, /streams its parser now/, "a line retelling the passed report rode beside it");
  assert.match(opening, /Billing sent fifty-five parts/, "another Lead's unpassed news did not ride");

  const asked = await next.hook("Bash", { command: "git status" }, dir);
  await turnEnds(next, "Noted.");
  const after = next.inbox.length;
  await minutes(DIGEST_MINUTES + 2);
  assert.equal(
    told(next, after, /streams its parser now/, [asked]),
    0,
    "the adopter was told again a line its passed report told",
  );
  assert.equal(
    next.inbox.slice(after).filter((text) => pointerIn(text) !== null).length,
    0,
    "a spurious pointer went for an already-delivered passed report",
  );
});

test("when one Lead leaves more waits than one pass reads, after a restart adopting that Lead suppresses lines on reports passed within the transfer limit while preserving legitimate lines on older unpassed mails", async () => {
  const dir = parserRepo("adopt-limit");
  const at = registerProject(dir, "adopt-limit");
  const old = await seat("sup-limit-from", "claude-supervisor", null, "[Supervisor] adopt-limit", dir);
  const lead = await adopted("lead-limit", old, "[Lead] parser", dir);
  narratorStarts();
  await caughtUp(old);
  await startTurn(old, "limit-busy");
  mock.timers.tick(1000);

  await startTurn(lead, "limit-batch");
  for (let i = 0; i < 55; i += 1)
    await lead.mail({ to: old.agent.id, subject: `step ${i}`, body: `Step ${i} of the lexer is ready.` });
  const early = "Sent fifty-five early lexer steps.";
  await turnEnds(lead, early);
  await narratedWith(
    early,
    [
      { text: "Payments started step zero of the lexer.", on: ["Step 0 of the lexer is ready."] },
      {
        text: "Payments sent fifty-four more lexer steps.",
        on: Array.from({ length: 54 }, (_, i) => `Step ${i + 1} of the lexer is ready.`),
      },
    ],
    at,
  );

  mock.timers.tick(1000);
  await startTurn(lead, "limit-final");
  const target = "We switch to the single-pass streaming parser.";
  await turnEnds(lead, target);
  assert.equal(reportOf(lead, old, at).state, "queued", "the target report did not wait for the Supervisor");
  await narratedOnReport("single-pass streaming parser", "Payments switches to a single-pass parser.", at);

  const handle = agents[old.agent.id] as { current(): object };
  const now = handle.current.bind(handle);
  Object.assign(handle, { current: () => ({ ...now(), archivedAt: new Date().toISOString() }) });
  await call("agent.archive.after", { agent: old.agent, archivedAt: new Date().toISOString() }, context);
  await restart();

  const next = await seat("sup-limit-to", "claude-supervisor", null, "[Supervisor] adopt-limit again", dir);
  const seen = next.inbox.length;
  await next.adopt(lead.agent.id);
  await settle(() => next.inbox.length > seen, 2000);
  const opening = next.inbox.slice(seen).join("\n");
  assert.match(opening, /single-pass streaming parser/, "the newest report did not open the adopter's turn");
  assert.doesNotMatch(
    opening,
    /switches to a single-pass parser/,
    "a line retelling a passed report past the first pass rode beside it",
  );
  assert.match(
    opening,
    /started step zero of the lexer/,
    "a legitimate line on an older mail never passed past the transfer limit was lost",
  );

  const asked = await next.hook("Bash", { command: "git status" }, dir);
  await turnEnds(next, "Noted.");
  const after = next.inbox.length;
  await minutes(DIGEST_MINUTES + 2);
  assert.equal(
    told(next, after, /switches to a single-pass parser/, [asked]),
    0,
    "the adopter was told again a line its passed report told",
  );
});
