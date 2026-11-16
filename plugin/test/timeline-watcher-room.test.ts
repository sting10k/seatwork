import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { turnOf, type TestSeat } from "./support/seats";
import { TimelineStore } from "../server/timeline/store";

/** The seat a project's timeline wakes, through the room's own clock, when the app has archived a seat that watches it. */

const { agents, call, context, seat, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "codex-supervisor", "claude-lead", "claude-peer", "codex-scribe"],
  {
    policy: (policy) => Object.assign(policy.timeline, { mode: "on", batchSeconds: 0 }),
    timers: "clock",
    // a Supervisor may sit on Codex too
    before: () => {
      const table = join(ROOM_HOME, "room", "models.json");
      const models = JSON.parse(readFileSync(table, "utf8"));
      models.seats.supervisor.alternatives = [
        ...(models.seats.supervisor.alternatives ?? []),
        "codex-supervisor/gpt-6",
      ];
      writeFileSync(table, JSON.stringify(models));
    },
  },
);

/** Turns the event loop until `until` holds or `ms` pass on a clock the mocked Date does not stop. */
const settle = async (until: () => boolean, ms = 5_000) => {
  for (const end = performance.now() + ms; !until() && performance.now() < end;)
    await new Promise((resolve) => setImmediate(resolve));
};

/** The narrator, once the room started it in a project's timeline folder. */
let scribe: TestSeat | null = null;

/** Has the app start the narrator as a seat of the room in the timeline folder of the project whose home is `home`. */
function narratorStarts(home: string): void {
  context.paseo.workspaces.ref = () => ({
    agents: {
      create: async (options: { agentId: string; config: { provider: string }; title: string }) => {
        scribe = await seat(
          options.agentId,
          options.config.provider.split("/")[0],
          null,
          options.title,
          join(home, "timeline"),
        );
        return { id: scribe.agent.id };
      },
    },
  });
}

/** The narrator's answer to the Lead's turn that ended last: its course set to `now`, or the same with the line `told`. */
async function narrated(course: { now: string } | null, told = "The Lead went on with its work."): Promise<void> {
  const standing = scribe;
  const seen = standing?.inbox.length ?? 0;
  await settle(() => scribe !== standing || (scribe?.inbox.length ?? 0) > seen);
  assert.ok(scribe, "the narrator was not started");
  const narrator: TestSeat = scribe;
  await narrator.call("seatwork_narrate", {
    lines: course ? [] : [{ text: told, sources: [1], reason_quote: null }],
    courses: [
      course ? { episode: 1, same: false, ...course, reason_quote: null, asked: null } : { episode: 1, same: true },
    ],
  });
  await turnEnds(narrator, "Narrated.");
}

let turns = 0;
/** A turn of the Lead whose report goes up, narrated with its course set to `now`, or the same with the line `told`. */
async function progresses(lead: TestSeat, words: string, course: { now: string } | null, told?: string): Promise<void> {
  mock.timers.tick(1000);
  const turnId = `${lead.agent.id}-${(turns += 1)}`;
  await call("agent.turn.before", { agent: lead.agent, turnId, turn: turnOf(turnId) }, context);
  await lead.mail({ action: "wake", in_minutes: 600, note: "look at the work" });
  await turnEnds(lead, words);
  await narrated(course, told);
}

/** A Lead on `course` closes its work with a DONE, `between` runs, and its next turn starts `now` with no mail from above: a line that wakes. */
async function startsOwnWork(
  lead: TestSeat,
  home: string,
  course: string,
  now: string,
  between: () => Promise<void> = async () => {},
): Promise<void> {
  const known = new TimelineStore(join(home, "knowledge"), 1000);
  known.setCourse(lead.agent.id, course, new Date().toISOString(), null);
  known.close();
  narratorStarts(home);
  mock.timers.tick(1000);
  const turnId = `${lead.agent.id}-${(turns += 1)}`;
  await call("agent.turn.before", { agent: lead.agent, turnId, turn: turnOf(turnId) }, context);
  await lead.mail({ to: "owner", signal: "DONE", subject: course, body: `Merged ${course}; the tests pass.` });
  await turnEnds(lead, `${course} is done.`);
  await narrated(null);
  await between();
  await progresses(lead, `We go on with ${now}.`, { now });
}

/** The app archives a seat and refuses it any text from then on; it tells the room unless the room was not running. */
async function archive(who: TestSeat, told = true): Promise<void> {
  const archivedAt = new Date().toISOString();
  Object.assign(agents[who.agent.id], {
    current: () => ({ status: "idle", archivedAt }),
    deliver: async () => {
      throw Object.assign(new Error(`${who.agent.id} is archived`), { code: "agent_archived" });
    },
  });
  if (told) await call("agent.archive.after", { agent: who.agent, archivedAt }, context);
}

/** The room's minute passes for `minutes`. */
async function minutesPass(minutes: number): Promise<void> {
  for (let minute = 0; minute < minutes; minute += 1) {
    mock.timers.tick(60_000);
    await settle(() => false, 20);
  }
}

const timelineMail = (who: TestSeat) => who.inbox.filter((text) => /subject="TIMELINE: /.test(text));

/** The deliveries of a project's mail store that bounced. */
function bounced(home: string): { seat: string; subject: string }[] {
  const db = new DatabaseSync(join(home, "mail", "mail.db"), { readOnly: true });
  try {
    return db
      .prepare(
        "SELECT d.seat, m.subject FROM deliveries d JOIN messages m ON m.id = d.message_id WHERE d.state = 'bounced'",
      )
      .all()
      .map((row) => ({ ...row }) as never);
  } finally {
    db.close();
  }
}

test("a project's timeline wakes its open Supervisor, not a newer one the app archived: a line's wake reaches the open one, and nothing bounces", async () => {
  // The real project #138 and #201: a wake went to an archived Supervisor made a day later by mistake, and bounced
  const root = join(PROJECT, "..", "watched");
  const home = registerProject(root, "watched");
  const open = await seat("sup-watched-open", "claude-supervisor", null, "[Supervisor] watched", root);
  const lead = await seat("lead-watched", "claude-lead", open.agent.id, "[Lead] Payments", root);
  const mistaken = await seat("sup-watched-mistaken", "claude-supervisor", null, "[Supervisor] watched", root);
  await archive(mistaken);

  await startsOwnWork(lead, home, "the parser in two passes", "a streaming parser");
  await minutesPass(5);
  assert.equal(timelineMail(open).length, 1, "the open Supervisor was not woken for the work its Lead started");
  assert.deepEqual(mistaken.inbox, []);
  assert.deepEqual(bounced(home), []);
});

test("with no open Supervisor nothing is mailed and the lines wait: the Supervisor the project opens next is woken by them once", async () => {
  const root = join(PROJECT, "..", "unwatched");
  const home = registerProject(root, "unwatched");
  const gone = await seat("sup-unwatched-gone", "claude-supervisor", null, "[Supervisor] unwatched", root);
  const lead = await seat("lead-unwatched", "claude-lead", gone.agent.id, "[Lead] Search", root);

  await startsOwnWork(lead, home, "a full index", "a sampled index", () => archive(gone));
  await minutesPass(66);
  assert.deepEqual(bounced(home), [], "the timeline mailed a Supervisor the app archived");

  const next = await seat("sup-unwatched-next", "claude-supervisor", null, "[Supervisor] unwatched", root);
  await minutesPass(5);
  assert.equal(timelineMail(next).length, 1, "the lines that waited woke no one");
  assert.ok(timelineMail(next)[0].includes("a sampled index"), "the wake does not tell the course");
});

test("a Supervisor the app archived while the room was not told is known archived from the app's list, and the timeline wakes the open one, nothing bouncing", async () => {
  // The real project: its Supervisor was archived a day before the room could mark it
  const root = join(PROJECT, "..", "relisted");
  const home = registerProject(root, "relisted");
  const open = await seat("sup-relisted-open", "claude-supervisor", null, "[Supervisor] relisted", root);
  const lead = await seat("lead-relisted", "claude-lead", open.agent.id, "[Lead] Export", root);
  const mistaken = await seat("sup-relisted-mistaken", "claude-supervisor", null, "[Supervisor] relisted", root);
  await minutesPass(11);
  await archive(mistaken, false);
  await minutesPass(10);

  await startsOwnWork(lead, home, "one CSV per order", "one CSV per day");
  await minutesPass(5);
  assert.equal(timelineMail(open).length, 1, "the open Supervisor was not woken for the work its Lead started");
  assert.deepEqual(bounced(home), []);
});

test("lines a Supervisor has not seen about open work reach it as one digest once the oldest has waited digestMinutes, opening its turn with the lines themselves, and are not mailed again", async () => {
  const root = join(PROJECT, "..", "digest");
  const home = registerProject(root, "digest");
  const sup = await seat("sup-digest", "claude-supervisor", null, "[Supervisor] digest", root);
  const lead = await seat("lead-digest", "claude-lead", sup.agent.id, "[Lead] Billing", root);
  await startsOwnWork(lead, home, "invoices by hand", "invoices from a template");
  await minutesPass(5);
  assert.equal(timelineMail(sup).length, 1);
  await progresses(lead, "The template renders the first invoice.", null);
  const minutes: number = JSON.parse(readFileSync(join(__dirname, "..", "paseo", "policy.json"), "utf8")).timeline
    .digestMinutes;
  await minutesPass(minutes - 2);
  assert.equal(timelineMail(sup).length, 1, "a digest went before its lines waited digestMinutes");
  await minutesPass(3);
  assert.equal(timelineMail(sup).length, 2, "the line that waited reached the Supervisor in no digest");
  assert.ok(timelineMail(sup)[1].includes("The Lead went on with its work."), "the digest does not hold the line");
  await minutesPass(2 * minutes);
  assert.equal(timelineMail(sup).length, 2, "a line a digest showed was mailed again");
});

for (const harness of ["claude", "codex"])
  test(`a ${harness} Supervisor's turn its Owner opens while three lines wait carries them as a digest at its first shell call, once; the digest mailed later for the threshold leaves them out, and the next turn repeats none of its own`, async () => {
    const root = join(PROJECT, "..", `riding-${harness}`);
    const home = registerProject(root, `riding-${harness}`);
    const sup = await seat(
      `sup-riding-${harness}`,
      `${harness}-supervisor`,
      null,
      `[Supervisor] riding ${harness}`,
      root,
    );
    const lead = await seat(`lead-riding-${harness}`, "claude-lead", sup.agent.id, `[Lead] Ledger ${harness}`, root);
    await startsOwnWork(lead, home, "the ledger by hand", "the ledger from imports");
    await minutesPass(5);
    assert.equal(timelineMail(sup).length, 1);
    const waiting = ["Imports read the March file.", "Imports match the bank's rows.", "Imports flag two rows."];
    for (const told of waiting) await progresses(lead, "Worked on the imports.", null, told);
    await minutesPass(5);
    assert.equal(timelineMail(sup).length, 1, "three lines went as a mail of their own");

    let opened = 0;
    /** A turn of the Supervisor its Owner opens: what its shell calls and a knowledge answer in it are told. */
    const ownerOpens = async (): Promise<string[]> => {
      const turnId = `sup-riding-${harness}-owner-${(opened += 1)}`;
      await call("agent.turn.before", { agent: sup.agent, turnId, turn: turnOf(turnId) }, context);
      const told = [
        await sup.hook("Bash", { command: "git log --oneline -3" }, root, harness),
        await sup.hook("Bash", { command: "git status" }, root, harness),
        await sup.call("seatwork_knowledge", { do: "search", q: "ledger" }),
      ];
      await turnEnds(sup, "Where things stand.");
      return told;
    };
    const [first, ...rest] = await ownerOpens();
    for (const told of waiting) {
      assert.ok(first.includes(told), `the turn's first shell call does not carry: ${told}`);
      assert.ok(!rest.some((one) => one.includes(told)), `the turn was told twice: ${told}`);
    }
    assert.match(first, /with this turn/, "the digest does not say it came with this turn");
    const store = new TimelineStore(join(home, "knowledge"), 1000);
    const digests = store.stats("2000-01-01").wakes.find((wake) => wake.tier === "digest");
    store.close();
    assert.deepEqual(
      digests && { sent: digests.sent, rode: digests.rode, scheduled: digests.scheduled },
      { sent: 0, rode: 1, scheduled: 0 },
      "the digest the turn carried is not counted as one that rode on it",
    );

    const more = Array.from({ length: 8 }, (_, n) => `Imports post batch ${n + 1}.`);
    for (const told of more) await progresses(lead, "Worked on the imports.", null, told);
    await minutesPass(5);
    assert.equal(timelineMail(sup).length, 2, "no digest went for the threshold");
    const digest = timelineMail(sup)[1];
    assert.ok(
      more.every((told) => digest.includes(told)),
      "the threshold digest lacks the new lines",
    );
    assert.ok(!waiting.some((told) => digest.includes(told)), "the threshold digest repeats what the turn was told");
    assert.ok(
      !(await ownerOpens()).some((one) => more.some((told) => one.includes(told))),
      "the next turn repeats what the digest mailed",
    );
  });

for (const harness of ["claude", "codex"])
  test(`a ${harness} Supervisor's turn that makes no shell call carries the lines that wait as a digest at its first call, a room tool's, once`, async () => {
    const root = join(PROJECT, "..", `riding-any-${harness}`);
    const home = registerProject(root, `riding-any-${harness}`);
    const sup = await seat(
      `sup-riding-any-${harness}`,
      `${harness}-supervisor`,
      null,
      `[Supervisor] riding any ${harness}`,
      root,
    );
    const lead = await seat(
      `lead-riding-any-${harness}`,
      "claude-lead",
      sup.agent.id,
      `[Lead] Payroll ${harness}`,
      root,
    );
    await startsOwnWork(lead, home, "payroll by hand", "payroll from the sheet");
    await minutesPass(5);
    assert.equal(timelineMail(sup).length, 1);
    const waiting = ["The sheet parses.", "The sheet's totals match."];
    for (const told of waiting) await progresses(lead, "Worked on the sheet.", null, told);
    await minutesPass(5);
    assert.equal(timelineMail(sup).length, 1, "two lines went as a mail of their own");
    const turnId = `sup-riding-any-${harness}-owner`;
    await call("agent.turn.before", { agent: sup.agent, turnId, turn: turnOf(turnId) }, context);
    const first = await sup.hook("mcp__paseo__seatwork_inbox", {}, root, harness);
    const second = await sup.hook("mcp__paseo__list_agents", {}, root, harness);
    await turnEnds(sup, "Where things stand.");
    for (const told of waiting) assert.ok(first.includes(told), `the turn's first call does not carry: ${told}`);
    assert.equal(second, "", "the turn's second call, with nothing waiting, was told something");
  });
