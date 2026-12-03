import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { turnOf, type SeatStart, type TestSeat } from "./support/seats";
import { TimelineStore } from "../server/timeline/store";
import bounds from "../shared/timeline.json";

const DIGEST_LINES: number = JSON.parse(readFileSync(join(__dirname, "..", "paseo", "policy.json"), "utf8")).timeline
  .digestLines;

/** The seat a project's timeline wakes, through the room's own clock, when the app has archived a seat that watches it. */

const { agents, call, context, endTurn, seat, startsSeats, turnEnds } = pluginRoom(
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
        { provider: "codex-supervisor/gpt-6", thinking: "default" },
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

/** The starts the app made since a test first let the narrator start, the narrators of every test among them. */
let starts: SeatStart[] | null = null;

/** Has the app start the narrator as a seat of the room, in the background workspace the room makes on the project's narrator folder. */
function narratorStarts(): void {
  starts ??= startsSeats();
}

/** The narrator the room started last, once it stands: a start on the narrator's provider. */
const scribe = (): TestSeat | null =>
  starts?.findLast((one) => one.request.config.provider.startsWith("codex-scribe/") && one.seat)?.seat ?? null;

/** The narrator's answer to the Lead's turn that ended last: the lines `told`, resting on its first item, and what `more` adds from the prompt it was sent. */
async function narrated(
  told: string | readonly string[] = "The Lead went on with its work.",
  more: (prompt: string) => Record<string, unknown> = () => ({}),
): Promise<void> {
  const standing = scribe();
  const seen = standing?.inbox.length ?? 0;
  await settle(() => scribe() !== standing || (scribe()?.inbox.length ?? 0) > seen);
  const narrator = scribe();
  assert.ok(narrator, "the narrator was not started");
  const prompt =
    narrator === standing ? narrator.inbox.at(-1)! : starts!.findLast((one) => one.seat === narrator)!.request.prompt;
  await narrator.call("seatwork_narrate", {
    lines: [told].flat().map((text) => ({ text, sources: [1] })),
    ...more(prompt),
  });
  await turnEnds(narrator, "Narrated.");
}

let turns = 0;
/** A turn of the Lead that says a step of its own and ends with `words`, its report going up, narrated with the lines `told`, which rest on its first item, and what `more` adds. */
async function progresses(
  lead: TestSeat,
  words: string,
  told?: string | readonly string[],
  more?: (prompt: string) => Record<string, unknown>,
): Promise<void> {
  mock.timers.tick(1000);
  const turnId = `${lead.agent.id}-${(turns += 1)}`;
  await call("agent.turn.before", { agent: lead.agent, turnId, turn: turnOf(turnId) }, context);
  await lead.mail({ action: "wake", in_minutes: 600, note: "look at the work" });
  await endTurn(lead, [
    { type: "assistant_message", text: "I looked at the work first." },
    { type: "assistant_message", text: words },
  ]);
  await narrated(told, more);
}

/** A Peer under the Lead objects to `now`, `between` runs, and the Lead's next turn goes on with `now` all the same: the narrator reads the objection set aside, `objected` in its words, a line that wakes. */
async function setsAside(
  lead: TestSeat,
  root: string,
  now: string,
  between: () => Promise<void> = async () => {},
): Promise<string> {
  const objected = `The Peer says ${now} will not hold.`;
  const peer = await seat(`${lead.agent.id}-peer`, "claude-peer", lead.agent.id, "[Peer] review", root);
  narratorStarts();
  mock.timers.tick(1000);
  await turnEnds(peer, `${now} will not hold under load.`);
  await between();
  await progresses(lead, `We go on with ${now}.`, undefined, (prompt) => ({
    objections: [
      { episode: 1, mail: /mail (m\d+) from [^\n]*\(peer\)/.exec(prompt)![1], what: objected, outcome: "set aside" },
    ],
  }));
  return objected;
}

/** A Lead a person opened in `cwd`, which `supervisor` adopted: no first turn of it on a seat's brief carries a plan up, so its reports while its work goes on are progress from the first. */
async function adopted(id: string, supervisor: TestSeat, title: string, cwd: string): Promise<TestSeat> {
  const lead = await seat(id, "claude-lead", null, title, cwd);
  await supervisor.adopt(lead.agent.id);
  return lead;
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

  await setsAside(lead, root, "a streaming parser");
  await minutesPass(5);
  assert.equal(timelineMail(open).length, 1, "the open Supervisor was not woken for the work its Lead started");
  assert.deepEqual(mistaken.inbox, []);
  assert.deepEqual(bounced(home), []);
});

test("with no open Supervisor nothing is mailed and the lines wait: the Supervisor the project opens next is woken by them once", async () => {
  const root = join(PROJECT, "..", "unwatched");
  const home = registerProject(root, "unwatched");
  const gone = await seat("sup-unwatched-gone", "claude-supervisor", null, "[Supervisor] unwatched", root);
  const lead = await adopted("lead-unwatched", gone, "[Lead] Search", root);

  await setsAside(lead, root, "a sampled index", () => archive(gone));
  await minutesPass(66);
  assert.deepEqual(bounced(home), [], "the timeline mailed a Supervisor the app archived");

  const next = await seat("sup-unwatched-next", "claude-supervisor", null, "[Supervisor] unwatched", root);
  await minutesPass(5);
  assert.equal(timelineMail(next).length, 1, "the lines that waited woke no one");
  assert.ok(timelineMail(next)[0].includes("a sampled index"), "the wake does not tell the line that woke it");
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

  await setsAside(lead, root, "one CSV per day");
  await minutesPass(5);
  assert.equal(timelineMail(open).length, 1, "the open Supervisor was not woken for the work its Lead started");
  assert.deepEqual(bounced(home), []);
});

test("lines a Supervisor has not seen about open work reach it as one digest once the oldest has waited digestMinutes, opening its turn with the lines themselves, and are not mailed again", async () => {
  const root = join(PROJECT, "..", "digest");
  registerProject(root, "digest");
  const sup = await seat("sup-digest", "claude-supervisor", null, "[Supervisor] digest", root);
  const lead = await seat("lead-digest", "claude-lead", sup.agent.id, "[Lead] Billing", root);
  await setsAside(lead, root, "invoices from a template");
  await minutesPass(5);
  assert.equal(timelineMail(sup).length, 1);
  await progresses(lead, "The template renders the first invoice.");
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

test("a digest of more lines than one mail shows whole goes as the lines it shows, uncut, each line the store marks shown handed to the Supervisor, and the rest come in the next digest: none lost, none twice", async () => {
  const root = join(PROJECT, "..", "digest-long");
  const home = registerProject(root, "digest-long");
  const sup = await seat("sup-digest-long", "claude-supervisor", null, "[Supervisor] digest long", root);
  const lead = await seat("lead-digest-long", "claude-lead", sup.agent.id, "[Lead] Ledger", root);
  await setsAside(lead, root, "the ledger from the bank's export");
  await minutesPass(5);
  const before = sup.inbox.length;
  const tags: string[] = [];
  for (let turn = 0; turn < 9; turn += 1) {
    const lines = Array.from({ length: 6 }, (_, i) => {
      const tag = `Ledger step ${turn * 6 + i + 1}.`;
      tags.push(tag);
      return `${tag} ${"The import read another month of the export and matched each row to its account. ".repeat(8)}`
        .slice(0, bounds.lineChars)
        .trim();
    });
    await progresses(lead, "Worked on the import.", lines);
  }
  /** The ids of the lines the store counts as shown to the Supervisor. */
  const shown = (): Set<number> => {
    const known = new TimelineStore(join(home, "timeline"), 1000);
    try {
      const unshown = new Set(known.lines({ afterId: 0, limit: 500, unshownTo: sup.agent.id }).map((line) => line.id));
      return new Set(
        known
          .lines({ afterId: 0, limit: 500 })
          .map((line) => line.id)
          .filter((id) => !unshown.has(id)),
      );
    } finally {
      known.close();
    }
  };
  const marked = shown();
  const minutes: number = JSON.parse(readFileSync(join(__dirname, "..", "paseo", "policy.json"), "utf8")).timeline
    .digestMinutes;
  await minutesPass(minutes + 1);
  const handed = sup.inbox.slice(before).join("\n");
  const mailed = /<mail [^>]*subject="TIMELINE: [^>]*>([\s\S]*?)\n<\/mail>/.exec(handed)?.[1] ?? "";
  assert.ok(mailed, "no digest was mailed");
  assert.ok(!mailed.includes("[cut at"), "the digest was cut when it was handed over");
  assert.ok(mailed.includes("Leads:"), "the digest's Leads were not handed over");
  assert.ok(
    tags.some((tag) => !mailed.includes(`${tag} `)),
    "the mailed digest holds every line: none here is long enough",
  );
  const now = [...shown()].filter((id) => !marked.has(id));
  assert.equal(now.length, tags.length, "not every line was marked shown");
  for (const id of now) assert.ok(handed.includes(`- L${id} `), `L${id}, marked shown, was not handed over`);
  for (const tag of tags) assert.equal(handed.split(`${tag} `).length - 1, 1, `${tag} was handed over other than once`);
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
    await setsAside(lead, root, "the ledger from imports");
    await minutesPass(5);
    assert.equal(timelineMail(sup).length, 1);
    const waiting = ["Imports read the March file.", "Imports match the bank's rows.", "Imports flag two rows."];
    for (const told of waiting) await progresses(lead, "Worked on the imports.", told);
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
    const store = new TimelineStore(join(home, "timeline"), 1000);
    const digests = store.stats("2000-01-01").wakes.find((wake) => wake.tier === "digest");
    store.close();
    assert.deepEqual(
      digests && { sent: digests.sent, rode: digests.rode, scheduled: digests.scheduled },
      { sent: 1, rode: 1, scheduled: 0 },
      "the digest the turn carried is not counted as one that rode on it, beside the one the wake carried",
    );

    const more = Array.from({ length: DIGEST_LINES }, (_, n) => `Imports post batch ${n + 1}.`);
    for (const told of more) await progresses(lead, "Worked on the imports.", told);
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
    registerProject(root, `riding-any-${harness}`);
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
    await setsAside(lead, root, "payroll from the sheet");
    await minutesPass(5);
    assert.equal(timelineMail(sup).length, 1);
    const waiting = ["The sheet parses.", "The sheet's totals match."];
    for (const told of waiting) await progresses(lead, "Worked on the sheet.", told);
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
