import { PROJECT, registerProject } from "./support/room";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { parserRepo, turnOf, type TestSeat } from "./support/seats";
import { roomProjectDir } from "../server/orchestration/registry";
import { TimelineStore } from "../server/timeline/store";
import { deliveryId } from "../server/paseo/timeline";
import { deliveredRow } from "./support/stand-in-app";

/** A Lead's turn that ends as progress, through the room's own turn end, its narrator and its minute's pass. */

let home = "";
const { agents, call, context, endTurn, restart, seat, turnEnds } = pluginRoom(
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

/** The narrator, once the room started it in the project's timeline folder. */
let scribe: TestSeat | null = null;

/** Has the app start the narrator as a seat of the room when the timeline asks for one, in the timeline folder of the project whose home is `at`. */
function narratorStarts(at = home): void {
  context.paseo.workspaces.ref = () => ({
    agents: {
      create: async (options: { agentId: string; config: { provider: string }; title: string }) => {
        const started = await seat(
          options.agentId,
          options.config.provider.split("/")[0],
          null,
          options.title,
          join(at, "timeline"),
        );
        scribe = started;
        return { id: started.agent.id };
      },
    },
  });
}

/** The narrator's answer to the Lead's turn that ended last, its course `now` after `dropped`: the narrator the room starts for it, or the one standing, given it next. */
async function narrated(now: string, dropped: string | null): Promise<void> {
  const standing = scribe;
  const seen = standing?.inbox.length ?? 0;
  await settle(() => scribe !== standing || (scribe?.inbox.length ?? 0) > seen);
  assert.ok(scribe, "the narrator was not started");
  const narrator: TestSeat = scribe;
  await narrator.call("seatwork_narrate", {
    lines: [],
    courses: [{ episode: 1, same: false, now, dropped, reason_quote: null, asked: null }],
  });
  await turnEnds(narrator, "Narrated.");
}

/** The narrator's answer to the Lead's turn that ended last: its course stands. */
async function narratedSame(): Promise<void> {
  const standing = scribe;
  const seen = standing?.inbox.length ?? 0;
  await settle(() => scribe !== standing || (scribe?.inbox.length ?? 0) > seen);
  await scribe!.call("seatwork_narrate", { lines: [], courses: [{ episode: 1, same: true }] });
  await turnEnds(scribe!, "Narrated.");
}

/** A turn of `who` begins. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** A Lead's turn under way sets a wake and ends with `report`, which goes up as progress. */
async function endsAsProgress(lead: TestSeat, report: string): Promise<void> {
  await lead.mail({ action: "wake", in_minutes: 60, note: "look at the parser" });
  await turnEnds(lead, report);
}

/** A Supervisor and a Lead under it on `course`, the narrator ready for the Lead's turns. */
async function leadOn(name: string, course: string): Promise<{ supervisor: TestSeat; lead: TestSeat }> {
  const supervisor = await seat(`sup-${name}`, "claude-supervisor", null, "[Supervisor] demo");
  const lead = await seat(`lead-${name}`, "claude-lead", supervisor.agent.id, "[Lead] Payments");
  const known = new TimelineStore(join(home, "knowledge"), 1000);
  known.setCourse(lead.agent.id, course, new Date().toISOString(), null);
  known.close();
  narratorStarts();
  return { supervisor, lead };
}

/** A Lead's turn that sets a wake and ends with `report`, which goes up as progress. */
async function progressTurn(lead: TestSeat, turnId: string, report: string): Promise<void> {
  await call("agent.turn.before", { agent: lead.agent, turnId, turn: turnOf(turnId) }, context);
  await lead.mail({ action: "wake", in_minutes: 60, note: "look at the parser" });
  await turnEnds(lead, report);
}

/** How many of the TIMELINE mails a seat got carried a wake, as the timeline of the project whose home is `at` recorded them: a digest of new lines alone wakes it for nothing. */
function wakesIn(who: TestSeat, at: string): number {
  const ids = who.inbox.flatMap((text) =>
    [...text.matchAll(/<mail id="(\d+)"[^>]*subject="TIMELINE: /g)].map((found) => Number(found[1])),
  );
  const store = new TimelineStore(join(at, "knowledge"), 1000);
  try {
    return ids.filter((id) => store.wakesByMail(id).some((wake) => wake.tier === "now")).length;
  } finally {
    store.close();
  }
}

/** Whether the timeline woke the Supervisor within five minutes of the room's clock, past the wakes it had. */
async function wokenIn5(supervisor: TestSeat, at = home): Promise<boolean> {
  const had = wakesIn(supervisor, at);
  const woken = () => wakesIn(supervisor, at) > had;
  for (let minute = 0; minute < 5 && !woken(); minute += 1) {
    mock.timers.tick(60_000);
    await settle(woken, 250);
  }
  return woken();
}

test("a Lead's first course, set in the turn its brief opened, and its change of course, as the narrator read them, wake no one (win215 F4, live240 F1)", async () => {
  const supervisor = await seat("sup-first-course", "claude-supervisor", null, "[Supervisor] demo");
  const lead = await seat("lead-first-course", "claude-lead", supervisor.agent.id, "[Lead] Payments");
  narratorStarts();

  mock.timers.tick(1000);
  await progressTurn(lead, "f1", "Plan: stream the parser.");
  await narrated("a streaming parser", null);
  assert.equal(await wokenIn5(supervisor), false, "a plan that only follows the brief woke the Supervisor");

  await progressTurn(lead, "f2", "We drop streaming and parse in two passes.");
  await narrated("the parser in two passes", "a streaming parser");
  assert.equal(await wokenIn5(supervisor), false, "the narrator's reading of a course change woke the Supervisor");
});

/** A Lead sends its DONE, which closes its work, and the narrator keeps its course: new work it sets after, with no mail from above, is the course line that wakes. */
async function closesWork(lead: TestSeat, turnId: string): Promise<void> {
  mock.timers.tick(1000);
  await startTurn(lead, turnId);
  await lead.mail({ to: "owner", signal: "DONE", subject: "the parser", body: "Merged; 41 of 41 tests pass." });
  await turnEnds(lead, "The parser is done.");
  await narratedSame();
  mock.timers.tick(1000);
}

/** A Lead on `course` that closed its work with a DONE. */
async function doneOn(name: string, course: string): Promise<{ supervisor: TestSeat; lead: TestSeat }> {
  const placed = await leadOn(name, course);
  await closesWork(placed.lead, `${name}-done`);
  return placed;
}

test("a course a Lead sets after its DONE wakes its Supervisor only when no mail from above reached it since: new work the Supervisor gave is no change, work it started on its own is", async () => {
  const given = await doneOn("given-work", "the parser in two passes");
  await given.supervisor.mail({ to: given.lead.agent.id, body: "Add a CSV export of the orders." });
  await startTurn(given.lead, "g1");
  await endsAsProgress(given.lead, "I build the CSV export on the streaming writer.");
  await narrated("the CSV export on the streaming writer", null);
  assert.equal(await wokenIn5(given.supervisor), false, "the Supervisor was woken by the work it gave");

  const own = await doneOn("own-work", "the parser in two passes");
  const peer = await seat("peer-own-work", "claude-peer", own.lead.agent.id, "[Peer] writer", PROJECT);
  await turnEnds(peer, "The CSV writer is slow on large rows; a streaming one would fix it.");
  await startTurn(own.lead, "o1");
  await endsAsProgress(own.lead, "I build a streaming CSV writer.");
  await narrated("a streaming CSV writer", null);
  assert.ok(await wokenIn5(own.supervisor), "the Supervisor was told nothing of work no one above asked for");
});

test("a turn of another of the room's texts the standing narrator ends while the room's prompt waits for it, as one a restart cut and the room resumed, is no answer of that prompt: the narrator's answer to it is taken (audit 2.1.8)", async () => {
  const { lead } = await leadOn("resumed", "the parser in two passes");
  mock.timers.tick(1000);
  await progressTurn(lead, "r1", "We stream the parser instead.");
  await narrated("a streaming parser", "two passes");
  const narrator = scribe!;
  const seen = narrator.inbox.length;
  mock.timers.tick(1000);
  await progressTurn(lead, "r2", "The streaming parser reads the first file.");
  await settle(() => narrator.inbox.length > seen);
  assert.ok(narrator.inbox.length > seen, "the prompt went to the narrator that stands");
  await endTurn(narrator, [
    deliveredRow(deliveryId("4711"), "RESUME: your last turn was cut off when its session closed"),
    { type: "assistant_message", text: "Resumed." },
  ]);
  await narrator.call("seatwork_narrate", { lines: [], courses: [{ episode: 1, same: true }] });
  await turnEnds(narrator, "Narrated.");
  assert.equal(scribe, narrator, "the narrator was let go");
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

test("a report the room delivered into its Supervisor's turn, opened by other mail, told it that turn: the new work after a DONE the narration then keeps wakes it no more (win218 F3a)", async () => {
  const { supervisor, lead } = await doneOn("report-read", "the parser in two passes");
  await caughtUp(supervisor);
  mock.timers.tick(1000);
  await progressTurn(lead, "t1", "We drop the two passes and stream the parser instead.");
  assert.match(await opensItsTurn(supervisor), /We drop the two passes/, "the report rode into the Supervisor's turn");
  await narrated("a streaming parser", null);
  assert.equal(await wokenIn5(supervisor), false, "the Supervisor was woken for a report it had been given");
});

test("a report delivered into its Supervisor's turn after the narration was kept stops the wake of the new work its Lead set after a DONE", async () => {
  const { supervisor, lead } = await doneOn("report-later", "the parser in two passes");
  await caughtUp(supervisor);
  mock.timers.tick(1000);
  await progressTurn(lead, "t1", "We stream the parser now.");
  await narrated("a streaming parser", null);
  assert.match(
    await opensItsTurn(supervisor),
    /We stream the parser now/,
    "the report rode into the Supervisor's turn",
  );
  assert.equal(await wokenIn5(supervisor), false, "the Supervisor was woken for a report it had been given");
});

test("a report delivered to its Supervisor after a restart of the room tells it the turn whose lines were kept before the restart, the new work its Lead set after a DONE among them", async () => {
  const { supervisor, lead } = await doneOn("report-restart", "the parser in two passes");
  await caughtUp(supervisor);
  mock.timers.tick(1000);
  await progressTurn(lead, "t1", "We drop the two passes and stream the parser instead.");
  await narrated("a streaming parser", null);
  const seen = supervisor.inbox.length;
  await wakesItselfSoon(supervisor);
  await restart();
  assert.match(await reachedPast(supervisor, seen), /We drop the two passes/, "the report rode into its turn");
  assert.equal(await wokenIn5(supervisor), false, "the Supervisor was woken for a report it had been given");
});

test("a report re-addressed to the Supervisor that took its rotated predecessor's place tells the successor its lines once delivered to it: no wake says them again (audit 2.1.9 R3)", async () => {
  const dir = parserRepo("report-rotated");
  const at = registerProject(dir, "report-rotated");
  const hq = await seat("hq-rotates", "claude-hq", null, "[HQ] room", roomProjectDir());
  const old = await seat("sup-rotated", "claude-supervisor", hq.agent.id, "[Supervisor] report-rotated", dir);
  const lead = await seat("lead-rotated", "claude-lead", old.agent.id, "[Lead] parser", dir);
  const known = new TimelineStore(join(at, "knowledge"), 1000);
  known.setCourse(lead.agent.id, "the parser in two passes", new Date().toISOString(), null);
  known.close();
  narratorStarts(at);
  let successor: TestSeat | null = null;
  Object.assign(context.paseo.agents, {
    create: async (options: { parent?: string; title?: string }) => {
      successor = await seat(
        `${old.agent.id}-2`,
        "claude-supervisor",
        options.parent ?? null,
        options.title ?? "",
        dir,
      );
      return { id: successor.agent.id };
    },
  });
  Object.assign(agents[old.agent.id], {
    current: () => ({ status: "idle", provider: "claude-supervisor", model: "claude-opus-5-5", cwd: dir }),
    archive: async () => {},
  });
  await closesWork(lead, "done");
  mock.timers.tick(1000);
  await hq.call("seatwork_rotate", { agent_id: old.agent.id });
  await startTurn(old, "h1");
  mock.timers.tick(1000);
  await progressTurn(lead, "t1", "We drop the two passes and stream the parser instead.");
  await narrated("a streaming parser", null);
  await endTurn(
    old,
    [{ type: "assistant_message", text: "HANDOFF\nCURRENT TASK: watch the parser\nPROGRESS: none\nBLOCKERS: none" }],
    "h1",
  );
  assert.ok(successor, "the room started no successor");
  const next: TestSeat = successor;
  await turnEnds(next, "Took over.");
  assert.match(await opensItsTurn(next), /We drop the two passes/, "the report rode into the successor's turn");
  assert.equal(await wokenIn5(next, at), false, "the successor was woken for a report it had been given");
});

test("a report its Supervisor, archived since, never read goes to the Supervisor that adopts the Lead and tells it its lines once delivered to it: no wake says them again", async () => {
  const dir = parserRepo("report-adopted");
  const at = registerProject(dir, "report-adopted");
  const old = await seat("sup-adopted-from", "claude-supervisor", null, "[Supervisor] report-adopted", dir);
  const lead = await seat("lead-adopted", "claude-lead", old.agent.id, "[Lead] parser", dir);
  const known = new TimelineStore(join(at, "knowledge"), 1000);
  known.setCourse(lead.agent.id, "the parser in two passes", new Date().toISOString(), null);
  known.close();
  narratorStarts(at);
  await closesWork(lead, "done");
  await caughtUp(old);
  mock.timers.tick(1000);
  await progressTurn(lead, "t1", "We drop the two passes and stream the parser instead.");
  await narrated("a streaming parser", null);
  const handle = agents[old.agent.id] as { current(): object };
  const now = handle.current.bind(handle);
  Object.assign(handle, { current: () => ({ ...now(), archivedAt: new Date().toISOString() }) });
  await call("agent.archive.after", { agent: old.agent, archivedAt: new Date().toISOString() }, context);
  const next = await seat("sup-adopted-to", "claude-supervisor", null, "[Supervisor] report-adopted again", dir);
  await next.adopt(lead.agent.id);
  assert.match(await opensItsTurn(next), /We drop the two passes/, "the report rode into the adopter's turn");
  assert.equal(await wokenIn5(next, at), false, "the adopter was woken for a report it had been given");
});

test("a course a Lead sets after its DONE on work the Supervisor gave just before HQ rotated it wakes no one: mail from the seat its successor replaced is mail from above", async () => {
  const dir = parserRepo("given-rotated");
  const at = registerProject(dir, "given-rotated");
  const hq = await seat("hq-gives", "claude-hq", null, "[HQ] room", roomProjectDir());
  const old = await seat("sup-gives", "claude-supervisor", hq.agent.id, "[Supervisor] given-rotated", dir);
  const lead = await seat("lead-given", "claude-lead", old.agent.id, "[Lead] parser", dir);
  const known = new TimelineStore(join(at, "knowledge"), 1000);
  known.setCourse(lead.agent.id, "the parser in two passes", new Date().toISOString(), null);
  known.close();
  narratorStarts(at);
  let successor: TestSeat | null = null;
  Object.assign(context.paseo.agents, {
    create: async (options: { parent?: string; title?: string }) => {
      successor = await seat(
        `${old.agent.id}-2`,
        "claude-supervisor",
        options.parent ?? null,
        options.title ?? "",
        dir,
      );
      return { id: successor.agent.id };
    },
  });
  Object.assign(agents[old.agent.id], {
    current: () => ({ status: "idle", provider: "claude-supervisor", model: "claude-opus-5-5", cwd: dir }),
    archive: async () => {},
  });
  mock.timers.tick(1000);
  await startTurn(lead, "d1");
  await lead.mail({ to: "owner", signal: "DONE", subject: "the parser", body: "Merged; 41 of 41 tests pass." });
  await turnEnds(lead, "The parser is done.");
  await narratedSame();
  mock.timers.tick(1000);
  await old.mail({ to: lead.agent.id, body: "Add a CSV export of the orders." });
  await hq.call("seatwork_rotate", { agent_id: old.agent.id });
  await startTurn(old, "h1");
  await endTurn(
    old,
    [{ type: "assistant_message", text: "HANDOFF\nCURRENT TASK: watch the parser\nPROGRESS: none\nBLOCKERS: none" }],
    "h1",
  );
  assert.ok(successor, "the room started no successor");
  const next: TestSeat = successor;
  await turnEnds(next, "Took over.");
  mock.timers.tick(1000);
  await startTurn(lead, "g1");
  await endsAsProgress(lead, "I build the CSV export on the streaming writer.");
  await narrated("the CSV export on the streaming writer", null);
  assert.equal(await wokenIn5(next, at), false, "the successor was woken by work its predecessor gave");
});
