import { ROOM_HOME, shipSql } from "./support/room";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Timeline, type LeadTurn, type SeatInfo, type TimelinePolicy } from "../server/timeline/index";
import { TimelineStore } from "../server/timeline/store";
import type { Ask, MailItem, RecordEntry } from "../server/timeline/episodes";
import type { ScribeModel } from "../server/timeline/scribe";
import { TimelineRefused } from "../server/timeline/tool";
import { seatName } from "../server/room/timeline";
import tools from "../shared/tools.json";
import bounds from "../shared/timeline.json";
import signals from "../shared/signals.json";
import { plansOf } from "./support/plans";
import { CLOSES_WORK } from "../server/signals";

const WORDS = new Set([...signals.signals, ...signals.room, ...signals.notices].map((row) => row.name));

/** The timeline over stand-ins: seats, mail, a record, a narrator the test answers for, and a clock and timers it moves. */

shipSql();

const POLICY = JSON.parse(readFileSync(join(__dirname, "..", "paseo", "policy.json"), "utf8"))
  .timeline as TimelinePolicy;
const ROOT = "/work/shop";
const HQ: SeatInfo = { seat: "hq-1", name: "HQ", role: "hq", parent: null, project: ROOT, open: true };
const START = Date.parse("2026-10-24T10:00:00.000Z");
let homes = 0;

/** A delivered mail: what it is, and when it reached `seat`. */
interface Delivered {
  mail: MailItem;
  seat: string;
  at: number;
}

/** A room for the timeline: a Supervisor, a Lead under it and a Peer under that, and what the narrator was sent. */
function room(
  policy: Partial<TimelinePolicy> = {},
  options: { startFails?: string; noModel?: boolean; refused?: string } = {},
) {
  const home = join(ROOM_HOME, `timeline-${(homes += 1)}`);
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  let now = START;
  const seats = new Map<string, SeatInfo>();
  const add = (seat: string, name: string, role: string, parent: string | null) =>
    seats.set(seat, { seat, name, role, parent, project: ROOT, open: true });
  add("sup-1", "Overseer", "supervisor", null);
  add("lead-1", "Payments", "lead", "sup-1");
  add("peer-1", "Turing", "peer", "lead-1");
  add("peer-2", "Hopper", "peer", "lead-1");
  const mails: MailItem[] = [];
  const delivered: Delivered[] = [];
  const queued: { seat: string; mail: MailItem }[] = [];
  const records = new Map<string, RecordEntry[]>();
  const asks: Ask[] = [];
  const posted: { to: string; subject: string; body: string; id: number }[] = [];
  const withdrawn: number[] = [];
  const timers: (() => void)[] = [];
  const scribe = {
    starts: [] as { prompt: string; title: string }[],
    sends: [] as { seat: string; text: string; id: string }[],
    standing: [] as string[],
    archived: [] as string[],
    failing: options.startFails ?? null,
    count: 0,
    hang: null as "before" | "after" | null,
    archiveFails: false,
  };
  const keys = new Map<string, string>();
  const seatOf = (key: string) => keys.get(key) ?? keys.set(key, `scribe-${(scribe.count += 1)}`).get(key)!;
  const live = new Set<string>();
  const running = new Set<string>();
  let nextId = 1000;
  const policyNow: TimelinePolicy = { ...POLICY, ...policy };
  const deps: ConstructorParameters<typeof Timeline>[0] = {
    policy: () => policyNow,
    log: () => {},
    busyTimeoutMs: 1000,
    now: () => new Date(now),
    later: (_ms, run) => {
      timers.push(run);
      return () => void timers.splice(timers.indexOf(run), 1);
    },
    homeOf: (root) => (root === ROOT ? home : null),
    projectName: () => "shop",
    projects: () => [...new Set([...seats.values()].flatMap((seat) => seat.project ?? []))],
    registered: () => [ROOT],
    projectsNamed: () => [ROOT],
    seat: (id) => seats.get(id) ?? null,
    seatsOf: (root) => [...seats.values()].filter((seat) => seat.project === root),
    running: (seat) => running.has(seat),
    record: (_root, ref) => records.get(ref) ?? [],
    mail: {
      closedTo: (sender, reader) => {
        const one = delivered.findLast(
          (each) => each.seat === reader && each.mail.sender === sender && CLOSES_WORK.has(each.mail.signal),
        );
        return one ? { at: one.mail.at, reached: new Date(one.at).toISOString() } : null;
      },
      received: (seat, afterMs, untilMs) =>
        delivered.filter((one) => one.seat === seat && one.at > afterMs && one.at <= untilMs).map((one) => one.mail),
      heir: () => null,
      replaced: () => [],
      reached: (_root, id) => ({
        reached: delivered.filter((one) => one.mail.id === id).map((one) => one.seat),
        waiting: queued.filter((one) => one.mail.id === id).map((one) => one.seat),
      }),
      waiting: (seat) => queued.filter((one) => one.seat === seat).map((one) => one.mail),
      sent: (seat, afterId) => mails.filter((mail) => mail.sender === seat && mail.id > afterId),
      asks: () => asks,
      after: (_root, afterId) => mails.filter((mail) => mail.id > afterId),
      posted: (_root, afterId, before) =>
        mails.filter((mail) => mail.id > afterId && mail.at <= before).map((mail) => ({ ...mail, answered: false })),
      post: async (to, subject, body) => {
        posted.push({ to, subject, body, id: (nextId += 1) });
        return nextId;
      },
      withdraw: (_seat, id) => {
        if (withdrawn.includes(id)) return false;
        withdrawn.push(id);
        return true;
      },
    },
    held: () => null,
    scribe: {
      model: (): ScribeModel | null =>
        options.noModel ? null : { provider: "claude-scribe", model: "claude-haiku-5-5" },
      refused: () => options.refused ?? null,
      seatOf,
      // a start the app cut before or after it made the seat never answers
      start: async (input) => {
        if (scribe.failing) throw new Error(scribe.failing);
        const id = seatOf(input.key);
        if (scribe.hang === "before") return new Promise<string>(() => {});
        scribe.starts.push({ prompt: input.prompt, title: input.title });
        live.add(id);
        if (scribe.hang === "after") return new Promise<string>(() => {});
        return id;
      },
      send: async (seat, text, id) => void scribe.sends.push({ seat, text, id }),
      archive: async (seat) => {
        if (scribe.archiveFails) throw new Error("the app did not answer");
        scribe.archived.push(seat);
        live.delete(seat);
      },
      alive: async (seat) => live.has(seat),
      narrators: () => scribe.standing,
    },
  };
  let timeline = new Timeline(deps);
  /** A mail between seats, at the clock's time, delivered to each recipient at once. */
  const mail = (sender: string, to: string[], subject: string, body = "", more: Partial<MailItem> = {}): MailItem => {
    const one: MailItem = {
      id: (nextId += 1),
      at: new Date(now).toISOString(),
      sender,
      senderRole: seats.get(sender)?.role ?? "system",
      signal: WORDS.has(subject.split(":")[0]) ? subject.split(":")[0] : "",
      subject,
      body,
      needs: "nothing",
      to,
      ...more,
    };
    mails.push(one);
    for (const seat of to) delivered.push({ mail: one, seat, at: now });
    return one;
  };
  /** Takes a mail back out of its recipients' hands: it waits in their queues, delivered to none yet. */
  const hold = (one: MailItem) => {
    for (const seat of one.to) queued.push({ seat, mail: one });
    delivered.splice(0, delivered.length, ...delivered.filter((each) => each.mail !== one));
  };
  /** A Lead, `lead-1` unless named, ends a turn that said `said`, begun after the mail posted before it and ended a second after the clock; `report` the mail the room sent up from its last words, its report up going to `up` when given. */
  const leadTurn = (
    said: string[],
    ref = `lead-1:t${(nextId += 1)}`,
    report: MailItem | null = null,
    up?: LeadTurn["up"],
    seat = "lead-1",
  ) => {
    records.set(
      ref,
      said.map((text, ordinal) => ({ ordinal, kind: "say", text })),
    );
    const startedAt = new Date(now + 500).toISOString();
    now += 1000;
    timeline.leadTurnEnded({
      seat,
      turns: [{ ref, startedAt, endedAt: new Date(now).toISOString() }],
      startedAt,
      endedAt: new Date(now).toISOString(),
      report: report?.id ?? null,
      up,
    });
    return ref;
  };
  /** Fires the timers that are due, and lets what they started finish. */
  const fire = async () => {
    for (const run of timers.splice(0)) run();
    await settle();
  };
  /** The prompt the narrator was last sent. */
  const lastPrompt = () => scribe.sends.at(-1)?.text ?? scribe.starts.at(-1)?.prompt ?? "";
  /** The narrator standing now. */
  const narrator = () => `scribe-${scribe.count}`;
  /** The narrator calls its answer tool; a refusal rejects. */
  const narrate = (value: Record<string, unknown>) => timeline.narrate(narrator(), value);
  /** The narrator's turn ends, opened by the last prompt sent to it, if one was. */
  const end = async (contextTokens: number | null = 1000) => {
    const sent = scribe.sends.filter((one) => one.seat === narrator()).at(-1);
    await timeline.scribeEnded(narrator(), null, contextTokens, sent ? [sent.id] : []);
    await settle();
  };
  /** The narrator answers its prompt through its tool and ends its turn. */
  const answer = async (value: Record<string, unknown>, contextTokens: number | null = 1000) => {
    await narrate(value);
    await end(contextTokens);
  };
  const store = () => new TimelineStore(join(home, "knowledge"), 1000, () => new Date(now));
  /** The Lead's course as if an earlier narration had set it. */
  const course = (text: string) => {
    const kept = store();
    kept.setCourse("lead-1", text, new Date(now).toISOString(), null);
    kept.close();
  };
  /** The app archives a seat while no plugin runs: no event tells the room. */
  const archivedUnseen = (seat: string) => live.delete(seat);
  /** The room starts again on the same stores: what the timeline held only in memory is gone. */
  const restart = () => {
    timeline.close();
    timeline = new Timeline(deps);
  };
  return {
    get timeline() {
      return timeline;
    },
    restart,
    archivedUnseen,
    seats,
    mail,
    hold,
    queued,
    asks,
    leadTurn,
    fire,
    narrate,
    end,
    answer,
    lastPrompt,
    scribe,
    posted,
    withdrawn,
    running,
    store,
    course,
    home,
    get now() {
      return now;
    },
    set now(at: number) {
      now = at;
    },
  };
}

/** Lets the promises a step started run out. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** A first course, as the narrator states it for a Lead with none recorded. */
const SET = { episode: 1, same: false, now: "the parser in two passes", reason_quote: null, asked: null };

/** Which of `nows` a course line tells: the courses a test gave, never the room's words around them. */
const told = (line: { text: string }, nows: readonly string[]): string =>
  nows.find((now) => line.text.includes(now)) ?? line.text;

/** The lines kept, as a reader of the store sees them. */
/** An ask of Payments to HQ that has waited past its time unanswered, a line that wakes the Supervisor at the next tick; `n` tells one from another. */
const overdue = (r: ReturnType<typeof room>, n: number) =>
  r.mail("lead-1", ["hq-1"], `DECISION_NEEDED: which host ${n}`, "Fly or a VPS?", {
    needs: "decision",
    at: new Date(r.now - (bounds.overdueAskMinutes + 1) * 60_000).toISOString(),
  });

const linesOf = (r: ReturnType<typeof room>) => {
  const store = r.store();
  try {
    return store.lines({ limit: 100 });
  } finally {
    store.close();
  }
};

test("a Lead's turn reaches the narrator as one numbered episode with the mail around it, and its lines keep their sources", async () => {
  const r = room();
  r.mail("peer-1", ["lead-1"], "CANDIDATE: parser fix", "Tests pass: 41 of 41.");
  const ref = r.leadTurn(["I accept the parser fix: 41 tests pass."]);
  assert.equal(r.scribe.starts.length, 0, "episodes wait for their batch");
  await r.fire();
  assert.equal(r.scribe.starts.length, 1);
  assert.equal(r.scribe.starts[0].title, "Scribe - shop");
  const prompt = r.lastPrompt();
  assert.match(prompt, /## Episode 1: Payments \(lead\)/);
  assert.match(prompt, /\[1\] \d\d:\d\d:\d\d mail m\d+ from Turing \(peer\) to Payments: CANDIDATE: parser fix/);
  assert.match(prompt, /\[2\] step 0: Payments said: I accept the parser fix/);
  await r.answer({
    lines: [{ text: "Turing handed in the parser fix with 41 of 41 tests passing.", sources: [1], reason_quote: null }],
    courses: [SET],
  });
  const [line] = linesOf(r);
  assert.equal(line.name, "Payments");
  assert.equal(line.kind, "narrated");
  assert.equal(line.reasonVerified, null);
  assert.match(line.sources[0], /^mail:\d+#0$/);
  assert.equal(line.model, "claude-scribe/claude-haiku-5-5");
  assert.ok(ref);
});

test("an answer with a line that cites an item the prompt never showed, or names a seat in none of its sources, is refused at the call with what to fix, and nothing of it is kept", async () => {
  const r = room();
  r.leadTurn(["I split the work in two."]);
  await r.fire();
  const good = { text: "Payments split the work in two.", sources: [1], reason_quote: null };
  await assert.rejects(
    r.narrate({
      lines: [
        good,
        { text: "Payments asked for a review.", sources: [7], reason_quote: null },
        { text: "Later hopper objected to the split.", sources: [1], reason_quote: null },
      ],
      courses: [SET],
    }),
    (error: Error) => {
      assert.ok(error instanceof TimelineRefused);
      assert.match(
        error.message,
        /lines\[1\] cites \[7\], which this prompt does not show; its items are \[1\] to \[1\]/,
      );
      assert.match(error.message, /lines\[2\] names Hopper, who is in none of the items it cites/);
      assert.doesNotMatch(error.message, /lines\[0\]/);
      return true;
    },
  );
  assert.deepEqual(linesOf(r), [], "a refused call keeps nothing");
  await r.answer({ lines: [good], courses: [SET] });
  assert.deepEqual(
    linesOf(r).map((line) => [line.kind, line.kind === "course" ? told(line, [SET.now]) : line.text]),
    [
      ["narrated", "Payments split the work in two."],
      ["course", SET.now],
    ],
  );
});

test("a line or an objection may name a seat the words of the items it cites name, as each of the four lines the second live run refused did; a seat in none of them is still refused", async () => {
  const r = room();
  const doubt = r.mail(
    "peer-1",
    ["lead-1"],
    "NOTE: the cache key",
    "Hopper's point stands: the key misses the locale.",
  );
  const report = r.mail(
    "lead-1",
    ["sup-1"],
    "turn ended: lead",
    "The review of the -40 fix turned up a real gap, so I sent it back.\n\nWhat the reviewer found (Hopper, GPT-based): two negative values are still dropped.",
  );
  r.leadTurn(
    [
      "Both fixes are on main. Review: Turing found a spacing issue in the mi/km change, fixed before landing; Hopper found gaps in the first negative fix, leading to rework.",
      "I report up now.",
    ],
    undefined,
    report,
  );
  await r.fire();
  const prompt = r.lastPrompt();
  assert.match(prompt, /\[1\] [^\n]*mail m\d+ from Turing \(peer\) to Payments: NOTE: the cache key/);
  assert.match(prompt, /\[2\] step 0: Payments said: Both fixes are on main/);
  assert.match(prompt, /\[3\] [^\n]*mail m\d+ from Payments \(lead\) to Overseer/);
  const objection = {
    episode: 1,
    mail: `m${doubt.id}`,
    what: "Turing, as Hopper did, objects to the cache key.",
    outcome: "open",
  };
  await assert.rejects(
    r.narrate({
      lines: [{ text: "Payments told Overseer both fixes are on main.", sources: [2], reason_quote: null }],
      courses: [SET],
    }),
    (error: Error) => {
      assert.ok(error instanceof TimelineRefused);
      assert.match(error.message, /lines\[0\] names Overseer, who is in none of the items it cites/);
      return true;
    },
  );
  await r.answer({
    lines: [
      {
        text: "Payments reported the negative fix was sent back for rework after Hopper found those cases.",
        sources: [3],
        reason_quote: null,
      },
      {
        text: "Payments reported the mi/km change landed on main; Turing completed the independent review.",
        sources: [2],
        reason_quote: null,
      },
      {
        text: "Payments reported two reviews: Turing found a spacing issue in the mi/km change; Hopper found gaps in the first negative fix.",
        sources: [2, 3],
        reason_quote: null,
      },
      {
        text: "Payments reported Turing's mi/km review found a spacing issue, fixed before landing.",
        sources: [2],
        reason_quote: null,
      },
    ],
    courses: [SET],
    objections: [objection],
  });
  assert.equal(linesOf(r).filter((line) => line.kind === "narrated").length, 4);
});

test("an answer whose shape is not the tool's is refused with each field to fix", async () => {
  const r = room();
  r.leadTurn(["I split the work in two."]);
  await r.fire();
  await assert.rejects(
    r.narrate({
      lines: [{ text: "Payments split the work in two.", sources: "1" }, "Payments split it."],
      courses: [{ episode: 1 }],
      objections: [{ episode: 1, mail: "m1", what: "Hopper objects.", outcome: "ignored" }],
    }),
    (error: Error) => {
      assert.match(error.message, /lines\[0\]: `sources` lists the numbers of the items it rests on/);
      assert.match(error.message, /lines\[1\] is an object/);
      assert.match(error.message, /courses\[0\] has `episode` and `same` \(true or false\)/);
      assert.match(error.message, /objections\[0\] has `episode`, `mail` .*`outcome` \(taken, set aside or open\)/);
      return true;
    },
  );
  await assert.rejects(r.narrate({ courses: [SET] }), /`lines` is an array/);
});

test("a line names a seat by the name it drew, not by the task in its title", () => {
  const lead = { agentId: "1a2b3c4d5e6f", role: "lead", title: "[Lead] fix the parser", name: "Feynman" };
  assert.equal(seatName(lead), "Feynman", "the name, never the task words of its title");
  assert.equal(seatName({ agentId: "9f8e7d6c5b4a", role: "supervisor" }), "supervisor 9f8e7d6c");
});

test("a reason the narrator quotes that its sources do not hold word for word is refused; one they hold, case and spacing aside, is kept verified", async () => {
  const r = room();
  r.leadTurn(["Switching to the  streaming parser because the BATCH one runs out of memory."]);
  await r.fire();
  const kept = {
    text: 'Payments switched to the streaming parser: "the batch one runs out of memory".',
    sources: [1],
    reason_quote: "the batch one runs out of memory",
  };
  const invented = { text: "Payments dropped the cache.", sources: [1], reason_quote: "it was too slow" };
  await assert.rejects(
    r.narrate({ lines: [kept, invented], courses: [SET] }),
    /lines\[1\]: its reason_quote is not in the items it cites word for word/,
  );
  await r.answer({ lines: [kept, { ...invented, reason_quote: "" }], courses: [SET] });
  const [quoted, plain] = linesOf(r);
  assert.equal(quoted.reasonVerified, true);
  assert.equal(plain.reasonVerified, null);
});

test("a course's reason is quoted from its Lead's own words: words only another seat's mail holds are refused as its reason", async () => {
  const r = room();
  r.mail("peer-1", ["lead-1"], "the parser", "Batch runs out of memory on the big files.");
  r.leadTurn(["We move to the streaming parser."]);
  await r.fire();
  const course = { ...SET, now: "a streaming parser", reason_quote: "batch runs out of memory" };
  await assert.rejects(r.narrate({ lines: [], courses: [course] }), /courses\[0\]: its reason_quote/);
  await r.answer({ lines: [], courses: [{ ...course, reason_quote: "we move to the streaming parser" }] });
  assert.deepEqual(
    linesOf(r).map((line) => line.reasonVerified),
    [true],
  );
});

test("a narrator turn that ends with no answer taken is a degraded line that wakes the Supervisor once, and the next answer taken says what went unnarrated", async () => {
  const r = room({ mode: "on" });
  r.leadTurn(["I start the migration."]);
  await r.fire();
  await assert.rejects(r.narrate({ lines: [], courses: [] }), /no course is recorded for Payments/);
  await r.end();
  const [degraded] = linesOf(r);
  assert.equal(degraded.kind, "degraded");
  assert.match(degraded.text, /: the narrator ended its turn with no answer the room took\./);
  assert.deepEqual(r.scribe.archived, ["scribe-1"], "a fresh narrator takes the next prompt");
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(r.posted.filter((mail) => /degraded/.test(mail.body)).length, 1);
  r.leadTurn(["The migration runs."]);
  await r.fire();
  assert.equal(r.scribe.starts.length, 2);
  await r.answer({ lines: [], courses: [SET] });
  const back = linesOf(r).find((line) => line.kind === "back")!;
  assert.match(back.text, /timeline back at \d\d:\d\d; 1 turn was not narrated/);
  assert.match(back.sources[0], /^turn:lead-1:t\d+#0$/);
  await assert.rejects(r.narrate({ lines: [], courses: [SET] }), /no episodes wait for your answer/);
});

test("a narrator that cannot start is one degraded line and one wake per outage, and its first answer after says what went unnarrated", async () => {
  const r = room({ mode: "on" }, { startFails: "the provider is down" });
  r.leadTurn(["first"]);
  await r.fire();
  r.leadTurn(["second"]);
  await r.fire();
  const degraded = linesOf(r).filter((line) => line.kind === "degraded");
  assert.equal(degraded.length, 1);
  assert.match(
    degraded[0].text,
    /timeline degraded since 10:00: the narrator on claude-scribe\/claude-haiku-5-5 could not be reached: the provider is down/,
  );
  assert.equal(degraded[0].seat, "sup-1");
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  await r.timeline.tick();
  assert.equal(r.posted.filter((mail) => /degraded/.test(mail.body)).length, 1, "the outage wakes once");
  assert.equal(r.posted[0].to, "sup-1");
  assert.match(r.posted[0].subject, /^TIMELINE: timeline degraded/);
  r.scribe.failing = null;
  r.leadTurn(["third"]);
  await r.fire();
  await r.answer({ lines: [], courses: [SET] });
  const back = linesOf(r).find((line) => line.kind === "back")!;
  assert.match(back.text, /timeline back at \d\d:\d\d; 2 turns were not narrated/);
  assert.equal(back.sources.length, 2);
  assert.equal(linesOf(r).filter((line) => line.kind === "degraded").length, 1);
});

test("a narrator whose harness cannot be held to no tool is never started, and the outage says why", async () => {
  const r = room({}, { refused: "a scribe seat starts with no tool, and codex cannot be held to that" });
  r.leadTurn(["first"]);
  await r.fire();
  assert.equal(r.scribe.starts.length, 0);
  const degraded = linesOf(r).filter((line) => line.kind === "degraded");
  assert.equal(degraded.length, 1);
  assert.match(
    degraded[0].text,
    /: the narrator is not started on claude-scribe: a scribe seat starts with no tool, and codex cannot be held to that\./,
  );
});

test("a course change the narrator read in a turn that closes nothing wakes no one: the Supervisor meets it as the narrator's reading in the digest that follows (live240 F1)", async () => {
  const r = room({ mode: "on" });
  r.course("verify the candidate and get independent review before acceptance");
  r.leadTurn(["Rejected: the candidate prints Infinity; a repair with a finite-number check comes next."]);
  await r.fire();
  await r.answer({
    lines: [],
    courses: [
      {
        episode: 1,
        same: false,
        now: "reject the candidate and request finite-number validation",
        dropped: "get independent review before acceptance",
        reason_quote: null,
        asked: null,
      },
    ],
  });
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  await r.timeline.tick();
  assert.equal(r.posted.length, 0, "the narrator's reading of a course woke the Supervisor");
  r.now += POLICY.digestMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(r.posted.length, 1);
  assert.match(
    lineOf(r.posted[0].body, `may have changed course, ${bounds.reading}`),
    /narrator/,
    "the course line is not in the digest as the narrator's reading",
  );
});

test("an objection set aside that no mail told the Supervisor gathers for coalesceMinutes into one wake, and a narrated line wakes no one; in shadow the wake is only recorded", async () => {
  for (const mode of ["on", "shadow"] as const) {
    const r = room({ mode });
    r.course("the parser in two passes");
    const doubt = r.mail("peer-1", ["lead-1"], "the TTL", "The TTL is wrong and must change before merge.");
    r.leadTurn(["The TTL stays; the parser goes on in two passes."]);
    await r.fire();
    await r.answer({
      lines: [{ text: "Payments kept the TTL and went on with the parser.", sources: [2], reason_quote: null }],
      courses: [{ episode: 1, same: true }],
      objections: [{ episode: 1, mail: `m${doubt.id}`, what: "Turing says the TTL is wrong.", outcome: "set aside" }],
    });
    assert.deepEqual(
      linesOf(r).map((line) => [line.kind, line.tier]),
      [
        ["narrated", "store"],
        ["objection", "now"],
      ],
    );
    await r.timeline.tick();
    assert.equal(r.posted.length, 0, `${mode}: not before coalesceMinutes`);
    r.now += POLICY.coalesceMinutes * 60_000;
    await r.timeline.tick();
    await r.timeline.tick();
    const store = r.store();
    const wakes = store.stats("2000-01-01").wakes.map((wake) => ({ ...wake }));
    store.close();
    if (mode === "on") {
      assert.equal(r.posted.length, 1);
      const objection = linesOf(r).find((line) => line.kind === "objection")!;
      assert.ok(r.posted[0].body.includes(objection.text));
      const store = r.store();
      const carried = store.wakesByMail(r.posted[0].id).map((wake) => [wake.tier, wake.lineIds]);
      store.close();
      const narrated = linesOf(r).find((line) => line.kind === "narrated")!;
      assert.deepEqual(
        carried,
        [
          ["now", [objection.id]],
          ["digest", [narrated.id]],
        ],
        "the narrated line woke the Supervisor rather than going with the wake",
      );
      // the narrator orders a turn's items by the second: the lines that woke the seat give theirs too
      assert.ok(
        r.posted[0].body.includes(`- L${objection.id} ${objection.at.slice(11, 19)} `),
        "a line without its second",
      );
      assert.deepEqual(wakes, [
        { tier: "digest", sent: 1, rode: 0, scheduled: 0, shadow: 0, acted: 0, read: 0 },
        { tier: "now", sent: 1, rode: 0, scheduled: 0, shadow: 0, acted: 0, read: 0 },
      ]);
    } else {
      assert.equal(r.posted.length, 0, "shadow sends nothing");
      assert.deepEqual(wakes, [
        { tier: "digest", sent: 0, rode: 0, scheduled: 0, shadow: 1, acted: 0, read: 0 },
        { tier: "now", sent: 0, rode: 0, scheduled: 0, shadow: 1, acted: 0, read: 0 },
      ]);
    }
  }
});

test("a course change, an ask and an objection the narrator read reach the Supervisor as its reading, apart from the room's facts: in the wake's subject, its lines and its reason, and in a read (the real project, L223)", async () => {
  const r = room({ mode: "on" });
  r.course("the parser in two passes");
  const doubt = r.mail("peer-1", ["lead-1"], "the TTL", "The TTL is wrong and must change before merge.");
  const ask = r.mail("peer-2", ["lead-1"], "DECISION_NEEDED: may I push?", "May I push the branch?");
  r.timeline.noted("lead-1", "worktree", "made the worktree parser on branch stream");
  r.leadTurn(["We drop the two passes and stream the parser; the TTL stays."]);
  await r.fire();
  await r.answer({
    lines: [{ text: "Payments streamed the parser.", sources: [3], reason_quote: null }],
    courses: [
      { episode: 1, same: false, now: "a streaming parser", dropped: "two passes", reason_quote: null, asked: null },
    ],
    asks: [{ episode: 1, mail: `m${ask.id}` }],
    objections: [{ episode: 1, mail: `m${doubt.id}`, what: "Turing says the TTL is wrong.", outcome: "set aside" }],
  });
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  await r.timeline.tick();
  const lines = linesOf(r);
  const read = lines.filter((line) => bounds.readings.includes(line.kind));
  assert.deepEqual(read.map((line) => line.kind).sort(), ["ask", "course", "narrated", "objection"]);
  const facts = lines.filter((line) => !bounds.readings.includes(line.kind));
  assert.deepEqual(
    facts.map((line) => line.kind),
    ["fact"],
  );
  for (const line of read.filter((one) => one.kind !== "narrated"))
    assert.ok(line.text.includes(bounds.reading), `the ${line.kind} line is told as a fact: ${line.text}`);
  assert.ok(!facts[0].text.includes(bounds.reading), "a fact the room holds is told as a reading");
  const [wake] = r.posted;
  assert.equal(r.posted.length, 1);
  assert.ok(wake.subject.includes(bounds.reading), `the wake's subject asserts: ${wake.subject}`);
  const reason = wake.body.split("\n").at(-1)!;
  assert.ok(
    reason.includes(`objection (${bounds.reading})`),
    `the wake's reason tells the objection as a fact: ${reason}`,
  );
  assert.ok(!reason.includes(`fact (${bounds.reading})`), `the wake's reason tells a fact as a reading: ${reason}`);
  const shown = (
    r.timeline.act("sup-1", { do: "read", since: new Date(START - 3_600_000).toISOString() }) as {
      lines: { id: number; by: string }[];
    }
  ).lines;
  assert.deepEqual(
    new Map(shown.map((line) => [line.id, line.by])),
    new Map(lines.map((line) => [line.id, bounds.readings.includes(line.kind) ? "narrator" : "room"])),
  );
});

test("new work a Lead set after its DONE, with no mail from above, in a turn whose report went up quiet wakes the Supervisor: a quiet report still waiting for it tells it nothing", async () => {
  for (const progress of [true, false]) {
    const r = room({ mode: "on" });
    const wakes = () => r.posted.filter((one) => one.subject.startsWith("TIMELINE"));
    const done = r.mail("lead-1", ["sup-1"], "DONE: the parser", "Merged.");
    r.leadTurn(["The parser is done."], undefined, done, { to: ["sup-1"], closes: true });
    await r.fire();
    await r.answer({ lines: [], courses: [SET] });
    const said = "I add a CSV export of the orders.";
    const report = r.mail("lead-1", ["sup-1"], "TURN ENDED: Payments", said);
    if (progress) r.hold(report);
    r.leadTurn([said], undefined, report, { to: ["sup-1"], quiet: progress });
    await r.fire();
    await r.answer({ lines: [], courses: [{ ...SET, now: "a CSV export of the orders" }] });
    r.now += POLICY.coalesceMinutes * 60_000;
    await r.timeline.tick();
    await r.timeline.tick();
    assert.equal(
      wakes().length,
      progress ? 1 : 0,
      progress ? "a report still waiting told the Supervisor nothing" : "a report it reads tells it",
    );
  }
});

test("a wake the Supervisor answers by asking its Owner with seatwork_owner is acted on, as one it answers in words only is not", async () => {
  for (const askedOwner of [true, false]) {
    const r = room({ mode: "on" });
    r.course("the parser in two passes");
    const doubt = r.mail("peer-1", ["lead-1"], "the TTL", "The TTL is wrong and must change before merge.");
    r.leadTurn(["The TTL stays."]);
    await r.fire();
    await r.answer({
      lines: [],
      courses: [{ episode: 1, same: true }],
      objections: [{ episode: 1, mail: `m${doubt.id}`, what: "Turing says the TTL is wrong.", outcome: "set aside" }],
    });
    r.now += POLICY.coalesceMinutes * 60_000;
    await r.timeline.tick();
    const [wake] = r.posted;
    r.timeline.watcherEnded("sup-1", [{ id: wake.id, signal: "TIMELINE", subject: wake.subject }], askedOwner);
    const store = r.store();
    const acted = store.stats("2000-01-01").wakes.find((one) => one.tier === "now")?.acted;
    store.close();
    assert.equal(acted, askedOwner ? 1 : 0, `asked the Owner: ${askedOwner}`);
    r.timeline.close();
  }
});

test("a narrator past scribeRotateTokens is let go, and the next prompt starts a fresh one that is sent the course it needs", async () => {
  const r = room({ scribeRotateTokens: 5000 });
  r.leadTurn(["We move to the streaming parser, because batch runs out of memory."]);
  await r.fire();
  await r.answer(
    {
      lines: [],
      courses: [
        {
          episode: 1,
          same: false,
          now: "streaming parser",
          reason_quote: "batch runs out of memory",
          asked: null,
        },
      ],
    },
    6000,
  );
  assert.deepEqual(r.scribe.archived, ["scribe-1"]);
  const course = linesOf(r).find((line) => line.kind === "course")!;
  assert.deepEqual(
    [told(course, ["streaming parser"]), course.text.includes("batch runs out of memory"), course.reasonVerified],
    ["streaming parser", true, true],
  );
  r.leadTurn(["Next step."]);
  await r.fire();
  assert.equal(r.scribe.starts.length, 2, "a fresh narrator");
  assert.match(r.scribe.starts[1].prompt, /Current course: streaming parser/);
});

test("a course change names the ask the Lead sent first only when the narrator names one it was shown", async () => {
  const r = room();
  r.asks.push({
    id: 412,
    at: new Date(START).toISOString(),
    signal: "DECISION_NEEDED",
    subject: "DECISION_NEEDED: switch?",
    to: ["sup-1"],
    answer: null,
  });
  r.leadTurn(["Switching to Postgres."]);
  await r.fire();
  assert.match(
    r.lastPrompt(),
    /Recent asks it sent up:\n- m412 \(10:00\) to Overseer: "DECISION_NEEDED: switch\?"; unanswered/,
  );
  const postgres = { episode: 1, same: false, now: "Postgres store", reason_quote: null, asked: "m999" };
  assert.match(
    await r.narrate({ lines: [], courses: [postgres] }),
    /left out: courses\[0\]: asked m999 is none of the recent asks episode 1 lists \(m412\)/,
  );
  await r.end();
  r.leadTurn(["Back to SQLite."]);
  await r.fire();
  await r.answer({
    lines: [],
    courses: [{ episode: 1, same: false, now: "SQLite store", dropped: "Postgres", reason_quote: null, asked: "m412" }],
  });
  const changed = linesOf(r).filter((line) => line.kind === "course");
  assert.equal(changed.length, 2);
  assert.ok(changed[1].text.includes("m412") && changed[1].text.includes("10:00"), "the ask it named is not given");
  assert.ok(!changed[0].text.includes("m412"), "an ask it was not shown is not taken");
});

test("a Lead whose DONE closed its work and is given new work by the seat above sets a new course, which wakes no one, rather than changing the one it closed, in the same prompt or a later one; a turn after the DONE that starts no work states none", async () => {
  const r = room();
  r.course("the parser in two passes");
  const done = r.mail("lead-1", ["sup-1"], "DONE: the parser", "Merged; 41 of 41 tests pass.");
  r.leadTurn(["The parser is done."], undefined, done, { to: ["sup-1"], closes: true });
  r.mail("sup-1", ["lead-1"], "Add a CSV export", "Export the orders as CSV.");
  r.leadTurn(["I build the CSV export on the streaming writer."]);
  await r.fire();
  const prompt = r.lastPrompt();
  assert.match(prompt, /## Episode 1: Payments \(lead\)\nCurrent course: the parser in two passes\n/);
  assert.doesNotMatch(prompt.slice(prompt.indexOf("## Episode 2")), /the parser in two passes/);
  const csv = {
    episode: 2,
    same: false,
    now: "the CSV export on the streaming writer",
    reason_quote: null,
    asked: null,
  };
  await r.answer({ lines: [], courses: [{ episode: 1, same: true }, csv] });
  assert.deepEqual(courseLines(r, [csv.now]), [[csv.now, "store"]]);

  const again = r.mail("lead-1", ["sup-1"], "DONE: the CSV export", "Exported 3 files.");
  r.leadTurn(["The export is done."], undefined, again, { to: ["sup-1"], closes: true });
  await r.fire();
  await r.answer({ lines: [], courses: [{ episode: 1, same: true }] });
  const shown = r.timeline.act("sup-1", { do: "course" }) as { courses: { course: string; closed?: string }[] };
  assert.equal(shown.courses[0].course, "the CSV export on the streaming writer");
  assert.ok(shown.courses[0].closed, "a course its Lead's DONE closed is shown closed");
  r.mail("sup-1", ["lead-1"], "Why the streaming writer?");
  r.leadTurn(["Rows are large, so the writer streams them."]);
  await r.fire();
  assert.doesNotMatch(r.lastPrompt(), /Current course: the CSV export/);
  await r.answer({ lines: [], courses: [{ episode: 1, same: true }] });
  r.mail("sup-1", ["lead-1"], "Add a JSON export");
  r.leadTurn(["I build the JSON export beside the CSV one."]);
  await r.fire();
  await r.answer({
    lines: [],
    courses: [{ episode: 1, same: false, now: "the JSON export beside the CSV one", reason_quote: null, asked: null }],
  });
  assert.deepEqual(courseLines(r, [csv.now, "the JSON export beside the CSV one"]), [
    [csv.now, "store"],
    ["the JSON export beside the CSV one", "store"],
  ]);
  assert.deepEqual(r.posted, [], "a new course after a DONE wakes no one");
});

/** The course lines kept, each by the one of `nows` it tells, with its tier. */
const courseLines = (r: ReturnType<typeof room>, nows: readonly string[]) =>
  linesOf(r)
    .filter((line) => line.kind === "course")
    .map((line) => [told(line, nows), line.tier]);

test("a DONE closes the course its narrator states only after it went up, from the turn that sent it: new work after it sets a course and wakes no one", async () => {
  const r = room();
  const done = r.mail("lead-1", ["sup-1"], "DONE: the parser", "Merged; 41 of 41 tests pass.");
  r.leadTurn(["I split the parser in two passes and merged it."], undefined, done, { to: ["sup-1"], closes: true });
  await r.fire();
  await r.answer({ lines: [], courses: [SET] });
  r.mail("sup-1", ["lead-1"], "Add a CSV export", "Export the orders as CSV.");
  r.leadTurn(["I build the CSV export on the streaming writer."]);
  await r.fire();
  await r.answer({ lines: [], courses: [{ ...SET, now: "the CSV export on the streaming writer" }] });
  assert.deepEqual(courseLines(r, [SET.now, "the CSV export on the streaming writer"]), [
    [SET.now, "store"],
    ["the CSV export on the streaming writer", "store"],
  ]);
  assert.deepEqual(r.posted, []);
});

test("each DONE among turns narrated together closes the course before it, however many went up before the narrator answered", async () => {
  const r = room();
  r.course("the parser in two passes");
  const first = r.mail("lead-1", ["sup-1"], "DONE: the parser", "Merged.");
  r.leadTurn(["The parser is done."], undefined, first, { to: ["sup-1"], closes: true });
  await r.fire();
  await r.answer({ lines: [], courses: [{ episode: 1, same: true }] });
  r.mail("sup-1", ["lead-1"], "Add a CSV export");
  r.leadTurn(["I build the CSV export on the streaming writer."]);
  const second = r.mail("lead-1", ["sup-1"], "DONE: the CSV export", "Exported 3 files.");
  r.leadTurn(["The export is done."], undefined, second, { to: ["sup-1"], closes: true });
  r.mail("sup-1", ["lead-1"], "Add a JSON export");
  r.leadTurn(["I build the JSON export beside the CSV one."]);
  await r.fire();
  await r.answer({
    lines: [],
    courses: [
      { ...SET, now: "the CSV export on the streaming writer" },
      { episode: 2, same: true },
      { ...SET, episode: 3, now: "the JSON export beside the CSV one" },
    ],
  });
  assert.deepEqual(courseLines(r, ["the CSV export on the streaming writer", "the JSON export beside the CSV one"]), [
    ["the CSV export on the streaming writer", "store"],
    ["the JSON export beside the CSV one", "store"],
  ]);
  assert.deepEqual(r.posted, []);
});

test("a turn that sent the report closing its Lead's work keeps no course change, nor new work no mail from above asked for, after a restart too: that report tells the Supervisor; a report that closed nothing keeps it (the real project, L223)", async () => {
  for (const closes of [true, false]) {
    const r = room({ mode: "on" });
    r.course("the parser in two passes");
    const done = r.mail("lead-1", ["sup-1"], "DONE: the parser", "Merged the streaming parser.");
    r.leadTurn(["We stream the parser and merged it."], undefined, done, { to: ["sup-1"], closes });
    r.restart();
    await r.timeline.tick();
    await r.fire();
    const stream = { episode: 1, same: false, now: "merge the streaming parser", dropped: "two passes" };
    await r.answer({ lines: [], courses: [{ ...stream, reason_quote: null, asked: null }] });
    assert.equal(linesOf(r).filter((line) => line.kind === "course").length, closes ? 0 : 1, `closes ${closes}`);
  }
  const r = room({ mode: "on" });
  const first = r.mail("lead-1", ["sup-1"], "DONE: the parser", "Merged.");
  r.leadTurn(["The parser is done."], undefined, first, { to: ["sup-1"], closes: true });
  await r.fire();
  await r.answer({ lines: [], courses: [SET] });
  const again = r.mail("lead-1", ["sup-1"], "DONE: the CSV export", "Exported 3 files.");
  r.leadTurn(["I added a CSV export and it is done."], undefined, again, { to: ["sup-1"], closes: true });
  await r.fire();
  await r.answer({ lines: [], courses: [{ ...SET, now: "a CSV export" }] });
  assert.deepEqual(courseLines(r, [SET.now, "a CSV export"]), [[SET.now, "store"]]);
});

test("the room writes fact lines from a Lead's verdicts and merges a repeat; a Lead's REJECT wakes no one", async () => {
  const r = room();
  r.mail("lead-1", ["peer-1"], "REJECT: the parser drops the last line");
  r.mail("lead-1", ["peer-1"], "REJECT: the parser drops the last line");
  r.mail("lead-1", ["peer-2"], "read this");
  await r.timeline.tick();
  const lines = linesOf(r);
  assert.deepEqual(
    lines.map((line) => [line.text, line.tier, line.mergedCount]),
    [["Payments sent REJECT to Turing: REJECT: the parser drops the last line", "store", 2]],
  );
});

test("a registered project with no seat open has its old lines swept too, and no narrator is started for the turns its last run left waiting", async () => {
  const r = room();
  r.timeline.noted("lead-1", "worktree", "placed issue shop-3 in a worktree on branch seatwork/shop-3");
  r.leadTurn(["Moved the store to SQLite."]);
  r.seats.clear();
  r.restart();
  r.now += (POLICY.keepDays + 1) * 86_400_000;
  assert.ok(r.timeline.expire() > 0);
  await r.fire();
  const kept = r.store();
  assert.equal(kept.lines({ limit: 10 }).length, 0);
  kept.close();
  assert.deepEqual(r.scribe.starts, []);
});

test("a worktree placed is a line about its Lead that wakes no one", async () => {
  const r = room({ mode: "on" });
  r.timeline.noted("lead-1", "worktree", "placed issue shop-3 in a worktree on branch seatwork/shop-3");
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  assert.deepEqual(
    linesOf(r).map((line) => [line.seat, line.text]),
    [["lead-1", "Payments placed issue shop-3 in a worktree on branch seatwork/shop-3"]],
  );
  assert.equal(r.posted.length, 0);
});

test("a Lead's work past spendWakeUsd writes a line that wakes no one", async () => {
  const r = room({ mode: "on" });
  r.timeline.opened("peer-1");
  r.timeline.spent("peer-1", POLICY.spendWakeUsd + 1);
  await r.timeline.tick();
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  const lines = linesOf(r);
  assert.equal(lines.length, 1);
  assert.match(lines[0].text, /^Payments's work spent/);
  assert.equal(r.posted.length, 0);
});

test("an ask a Lead sent up and nobody answered is a line once it is overdue, which wakes the Supervisor only when the ask did not go to it", async () => {
  const r = room({ mode: "on" });
  r.seats.set("hq-1", { seat: "hq-1", name: "HQ", role: "hq", parent: null, project: ROOT, open: true });
  r.mail("lead-1", ["sup-1"], "DECISION_NEEDED: which store", "Postgres or SQLite?", { needs: "decision" });
  r.mail("lead-1", ["hq-1"], "DECISION_NEEDED: which host", "Fly or a VPS?", { needs: "decision" });
  r.mail("lead-1", ["peer-1"], "done yet?", "", { needs: "reply" });
  await r.timeline.tick();
  assert.equal(linesOf(r).length, 0);
  r.now += 61 * 60_000;
  await r.timeline.tick();
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  const lines = linesOf(r);
  assert.equal(lines.length, 2);
  assert.match(lines[0].text, /^Payments's DECISION_NEEDED m\d+ to Overseer has waited 61 min unanswered/);
  assert.match(lines[1].text, /^Payments's DECISION_NEEDED m\d+ to HQ has waited 61 min unanswered/);
  assert.equal(r.posted.length, 1);
  assert.match(r.posted[0].body, /to HQ has waited/);
  assert.doesNotMatch(r.posted[0].body, /to Overseer has waited/);
});

test("a turn with nothing in it reaches no narrator, and past queueMost the oldest episodes are said not narrated", async () => {
  const r = room({ queueMost: 2 });
  r.leadTurn([]);
  await r.fire();
  assert.equal(r.scribe.starts.length, 0);
  r.leadTurn(["one"]);
  r.leadTurn(["two"]);
  r.leadTurn(["three"]);
  const missed = linesOf(r).filter((line) => line.kind === "missed");
  assert.equal(missed.length, 1);
  assert.match(missed[0].text, /^1 turn of Payments not narrated: the narrator's queue was full/);
});

test("a long episode is cut to episodeChars, each cut item saying how long it was and where the rest is", async () => {
  const r = room({ episodeChars: 1000 });
  r.leadTurn(["short", "x".repeat(5000)]);
  await r.fire();
  assert.match(r.lastPrompt(), /x{100} \[truncated: 5000 chars, see turn:lead-1:t\d+#1\]/);
  assert.ok(r.lastPrompt().length < 4000);
});

test("the timeline is the Supervisor's to flag and pace, the room's own seat only reads it, and a read moves the reader's place", async () => {
  const r = room();
  r.seats.set("hq-1", { seat: "hq-1", name: "HQ", role: "hq", parent: null, project: null, open: true });
  const act = (me: string, args: Record<string, unknown>) => r.timeline.act(me, args) as Record<string, any>;
  const verbs: readonly string[] = tools.tools.seatwork_timeline.inputSchema.properties.do.enum;
  assert.throws(
    () => act("sup-1", { do: verbs.join("-") }),
    (error) => error instanceof TimelineRefused && verbs.every((verb) => error.message.includes(verb)),
  );
  assert.throws(
    () => act("hq-1", { do: "flag", kind: "missing", source: "x", why: "y", project: "shop" }),
    /you read it only/,
  );
  assert.throws(() => act("lead-1", { do: "read" }), /a lead seat is none/);
  r.leadTurn(["one"]);
  await r.fire();
  await r.answer({ lines: [{ text: "Payments did one.", sources: [1], reason_quote: null }], courses: [SET] });
  assert.equal(act("sup-1", { do: "read" }).lines.length, 2);
  assert.equal(act("sup-1", { do: "read" }).lines.length, 0, "a plain read goes on from the last");
  assert.equal(act("hq-1", { do: "read", project: "shop" }).lines.length, 2, "each reader has its own place");
  const line = act("sup-1", { do: "read", since: "2000-01-01T00:00:00Z" }).lines[0];
  assert.deepEqual(Object.keys(act("sup-1", { do: "flag", kind: "wrong", line: line.id, why: "it did two" })), [
    "flag",
    "shown",
  ]);
  r.leadTurn(["two"]);
  await r.fire();
  assert.match(r.lastPrompt(), /do not narrate like this\n- wrong: "Payments did one."; why: it did two/);
  assert.ok(Array.isArray(act("hq-1", { do: "stats", project: "shop" }).wakes));
});

test("the timeline's every statement uses an index, and what is past keepDays goes", async () => {
  const r = room({ mode: "on" });
  r.mail("lead-1", ["peer-1"], "REJECT: one");
  r.leadTurn(["I push now."]);
  await r.fire();
  await r.answer({
    lines: [{ text: "Payments pushes.", sources: [1], reason_quote: null }],
    courses: [{ episode: 1, same: false, now: "push", reason_quote: null, asked: null }],
  });
  r.leadTurn(["I push again."]);
  await r.fire();
  await r.end();
  r.leadTurn(["Pushed."]);
  await r.fire();
  await r.answer({ lines: [], courses: [{ episode: 1, same: true }] });
  r.timeline.forget("peer-2");
  r.now += 10 * 60_000;
  await r.timeline.tick();
  r.timeline.act("sup-1", { do: "pace", seat: "Payments", pace: "close", hours: 1 });
  r.timeline.act("sup-1", { do: "read", seat: "lead-1", q: "push" });
  r.timeline.act("sup-1", { do: "read" });
  r.timeline.act("sup-1", { do: "flag", kind: "missing", source: "turn:x#0", why: "missed" });
  r.timeline.act("sup-1", { do: "course" });
  r.timeline.act("sup-1", { do: "stats" });
  r.timeline.watcherEnded("sup-1", [{ id: r.posted[0].id, signal: "TIMELINE", subject: r.posted[0].subject }], false);
  r.now += (POLICY.keepDays + 1) * 86_400_000;
  assert.ok(r.timeline.expire() > 0);
  const store = (r.timeline as unknown as { projects: Map<string, { store: TimelineStore }> }).projects.get(
    ROOT,
  )!.store;
  assert.equal(store.lines({ limit: 10 }).length, 0);
  assert.deepEqual(store.paces("2000-01-01T00:00:00.000Z"), [], "a lapsed pace goes");
  const plans = plansOf(store);
  // the courses and the paces are bounded by the Leads
  const scans = plans.filter(({ plan }) => /\bSCAN (timeline_(?!paces|courses)\w+|cursors)\b(?! USING)/.test(plan));
  assert.deepEqual(scans, []);
  const planned = plans.map(({ plan }) => plan).join(" | ");
  const db = (store as unknown as { db: import("node:sqlite").DatabaseSync }).db;
  const indexes = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'timeline_%'")
    .all()
    .map((row) => String(row.name));
  assert.deepEqual(
    indexes.filter((name) => !planned.includes(name)),
    [],
    "every index serves a statement",
  );
  r.timeline.close();
});

test("a Lead with no course recorded is given one: a same, or no course, is refused at the call, and once one is set a same holds", async () => {
  const r = room();
  r.leadTurn(["We build the importer on the streaming parser, tests first."]);
  await r.fire();
  assert.match(r.lastPrompt(), /Current course: none recorded yet: state the Lead's course/);
  const line = { text: "Payments builds the importer.", sources: [1], reason_quote: null };
  for (const courses of [[{ episode: 1, same: true }], []])
    await assert.rejects(
      r.narrate({ lines: [line], courses }),
      /episode 1: no course is recorded for Payments, so same is no answer: give same false and the course its items show in `now`/,
    );
  await r.answer({
    lines: [],
    courses: [
      { episode: 1, same: false, now: "the importer on the streaming parser", reason_quote: null, asked: null },
    ],
  });
  r.leadTurn(["The first test passes."]);
  await r.fire();
  assert.match(r.lastPrompt(), /Current course: the importer on the streaming parser\n/);
  await r.answer({ lines: [], courses: [{ episode: 1, same: true }] });
  assert.deepEqual(courseLines(r, ["the importer on the streaming parser"]), [
    ["the importer on the streaming parser", "store"],
  ]);
  assert.equal(linesOf(r).length, 1);
});

test("a turn queued while the narrator states a Lead's first course is shown that course: restating it is no change and wakes no one (livewin217 F2)", async () => {
  const r = room({ mode: "on" });
  const first = "fix negative CLI values and add mi/km in parallel, then a codex review";
  r.leadTurn(["Fix negative CLI values and add mi/km in parallel; then a codex review."]);
  await r.fire();
  r.leadTurn(["Kepler handed in mi/km; I wait for the CLI fix, then the codex review."]);
  await r.answer({ lines: [], courses: [{ episode: 1, same: false, now: first, reason_quote: null, asked: null }] });
  assert.ok(r.lastPrompt().includes(`Current course: ${first}`), "the queued turn is shown the course stored since");
  const restated = { episode: 1, same: false, now: "add mi/km, fix negative CLI values, then a codex review" };
  await assert.rejects(
    r.narrate({ lines: [], courses: [{ ...restated, reason_quote: null, asked: null }] }),
    (error) => {
      assert.ok(error instanceof TimelineRefused);
      return true;
    },
  );
  await r.answer({ lines: [], courses: [{ episode: 1, same: true }] });
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  await r.timeline.tick();
  assert.deepEqual(
    linesOf(r).map((line) => [line.kind, line.tier]),
    [["course", "store"]],
  );
  assert.equal(kept(r, "now").sent, 0);
});

test("a Lead archived while its turn waits for the narrator gets no course back: the answer's course keeps no line and no course", async () => {
  for (const had of [null, "the parser in two passes"]) {
    const r = room({ mode: "on" });
    if (had) r.course(had);
    r.leadTurn(["We stream the parser instead; this is my last turn."]);
    await r.fire();
    r.timeline.forget("lead-1");
    const change = had ? { dropped: "two passes" } : {};
    await r.answer({
      lines: [{ text: "Payments streams the parser.", sources: [1], reason_quote: null }],
      courses: [{ episode: 1, same: false, now: "a streaming parser", reason_quote: null, asked: null, ...change }],
    });
    r.now += POLICY.coalesceMinutes * 60_000;
    await r.timeline.tick();
    assert.deepEqual(
      linesOf(r).map((line) => line.kind),
      ["narrated"],
      `had a course: ${had !== null}`,
    );
    const store = r.store();
    assert.equal(store.course("lead-1"), null);
    store.close();
    assert.equal(r.posted.filter((one) => one.subject.startsWith("TIMELINE")).length, 0);
    r.timeline.close();
  }
});

/** A second Lead under the Supervisor, Billing. */
const withBilling = (r: ReturnType<typeof room>) =>
  r.seats.set("lead-2", { seat: "lead-2", name: "Billing", role: "lead", parent: "sup-1", project: ROOT, open: true });

/** A narrator seat the room knows in the project, as the app's create registers it. */
const scribeSeat = (r: ReturnType<typeof room>, seat: string) =>
  r.seats.set(seat, { seat, name: "Scribe - shop", role: "scribe", parent: null, project: ROOT, open: true });

/** Billing ends a turn that said `said`. */
const billingTurn = (r: ReturnType<typeof room>, said: string[]) =>
  r.leadTurn(said, `lead-2:t${r.now}`, null, undefined, "lead-2");

/** An answer with a line on each of two episodes, one item each, and the first course of each Lead. */
const BOTH = {
  lines: [
    { text: "Payments starts the migration.", sources: [1], reason_quote: null },
    { text: "Billing drafts the invoice export.", sources: [2], reason_quote: null },
  ],
  courses: [
    { episode: 1, same: false, now: "the migration", reason_quote: null, asked: null },
    { episode: 2, same: false, now: "the invoice export", reason_quote: null, asked: null },
  ],
};

test("turns of two Leads still queued for the narrator when the room starts again are narrated after it, once (N7)", async () => {
  const r = room({ mode: "on" });
  withBilling(r);
  r.leadTurn(["I start the migration."]);
  billingTurn(r, ["I draft the invoice export."]);
  r.restart();
  r.now += 60_000;
  await r.timeline.tick();
  await r.fire();
  assert.equal(r.scribe.starts.length, 1, "the turns queued before the restart go out in one prompt");
  assert.match(r.lastPrompt(), /## Episode 1: Payments[\s\S]*## Episode 2: Billing/);
  await r.answer(BOTH);
  assert.deepEqual(
    linesOf(r).map((line) => [line.kind, line.seat]),
    [
      ["narrated", "lead-1"],
      ["narrated", "lead-2"],
      ["course", "lead-1"],
      ["course", "lead-2"],
    ],
  );
  r.restart();
  r.now += 60_000;
  await r.timeline.tick();
  await r.fire();
  assert.equal(r.scribe.starts.length + r.scribe.sends.length, 1, "a turn told is not sent again");
  assert.equal(kept(r, "now").sent, 0, "nothing of it wakes the Supervisor");
});

test("a narrator's answer to the prompt in flight when the room started again is taken, its time counted from the restart, and the turn queued behind it goes next (N7)", async () => {
  const r = room({ mode: "on" });
  withBilling(r);
  r.leadTurn(["I start the migration."]);
  await r.fire();
  billingTurn(r, ["I draft the invoice export."]);
  r.now += (bounds.answerMinutes - 1) * 60_000;
  r.restart();
  r.now += 2 * 60_000;
  await r.timeline.tick();
  assert.deepEqual(linesOf(r), [], "the narrator still has its time");
  await r.narrate({
    lines: [{ text: "Payments starts the migration.", sources: [1], reason_quote: null }],
    courses: [SET],
  });
  await r.end();
  assert.equal(r.scribe.sends.length, 1, "the queued turn goes to the same narrator");
  assert.equal(r.scribe.sends[0].seat, "scribe-1");
  assert.match(r.lastPrompt(), /## Episode 1: Billing/);
  await r.answer({
    lines: [{ text: "Billing drafts the invoice export.", sources: [1], reason_quote: null }],
    courses: [{ episode: 1, same: false, now: "the invoice export", reason_quote: null, asked: null }],
  });
  assert.deepEqual(
    linesOf(r)
      .filter((line) => line.kind === "narrated")
      .map((line) => line.seat),
    ["lead-1", "lead-2"],
  );
  r.restart();
  r.now += 60_000;
  await r.timeline.tick();
  await r.fire();
  assert.equal(r.scribe.starts.length + r.scribe.sends.length, 2, "nothing told is sent again");
});

test("a turn whose narrator start the room's restart cut is narrated after it, by the seat that start made or, when the app never made it, by one started under the same key (N7)", async () => {
  for (const cut of ["after", "before"] as const) {
    const r = room();
    r.scribe.hang = cut;
    r.leadTurn(["I start the migration."]);
    await r.fire();
    r.scribe.hang = null;
    r.restart();
    r.now += 60_000;
    await r.timeline.tick();
    await r.fire();
    assert.equal(r.scribe.starts.length, 1, `cut ${cut} the start: one prompt`);
    assert.equal(r.scribe.count, 1, `cut ${cut} the start: one narrator seat`);
    await r.answer({
      lines: [{ text: "Payments starts the migration.", sources: [1], reason_quote: null }],
      courses: [SET],
    });
    assert.deepEqual(
      linesOf(r).map((line) => line.kind),
      ["narrated", "course"],
      `cut ${cut} the start`,
    );
    r.timeline.close();
  }
});

test("a narrator that ends its turn with no answer, or is archived, just after a restart, before anything of the run opened its project, fails its prompt at once (N7)", async () => {
  for (const how of ["ends", "archived"] as const) {
    const r = room({ mode: "on" });
    scribeSeat(r, "scribe-1");
    r.leadTurn(["I start the migration."]);
    await r.fire();
    r.restart();
    if (how === "ends") await r.end();
    else r.timeline.forget("scribe-1");
    const lines = linesOf(r);
    assert.deepEqual(
      lines.map((line) => line.kind),
      ["degraded"],
      how,
    );
    assert.match(lines[0].text, how === "ends" ? /no answer the room took/ : /archived before it answered/);
    r.timeline.close();
  }
});

test("a narrator start the restart cut that fails again is the timeline's outage, and the next turn starts a fresh narrator, not a seat that was never made (N7)", async () => {
  const r = room();
  r.scribe.hang = "before";
  r.leadTurn(["I start the migration."]);
  await r.fire();
  r.scribe.hang = null;
  r.restart();
  r.scribe.failing = "the provider is down";
  r.now += 60_000;
  await r.timeline.tick();
  assert.equal(linesOf(r).filter((line) => line.kind === "degraded").length, 1);
  r.scribe.failing = null;
  r.leadTurn(["I run the migration."]);
  await r.fire();
  assert.deepEqual(r.scribe.sends, [], "no prompt goes to the seat the cut start never made");
  assert.equal(r.scribe.starts.length, 1);
  await r.answer({ lines: [], courses: [SET] });
  assert.match(linesOf(r).find((line) => line.kind === "back")!.text, /1 turn was not narrated/);
});

test("turns that failed to be narrated before a restart are counted by the line that says the timeline is back after it (N7)", async () => {
  const r = room({ mode: "on" }, { startFails: "the provider is down" });
  r.leadTurn(["first"]);
  await r.fire();
  r.leadTurn(["second"]);
  await r.fire();
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  const wakes = kept(r, "now").sent;
  r.restart();
  r.scribe.failing = null;
  r.leadTurn(["third"]);
  await r.fire();
  await r.answer({ lines: [], courses: [SET] });
  const back = linesOf(r).find((line) => line.kind === "back")!;
  assert.match(back.text, /timeline back at \d\d:\d\d; 2 turns were not narrated/);
  assert.equal(back.sources.length, 2);
  assert.equal(back.tier, "store");
  assert.equal(linesOf(r).filter((line) => line.kind === "degraded").length, 1);
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(kept(r, "now").sent, wakes, "the restart wakes no one again");
});

test("a Lead archived while its turn waits for the narrator gets no course back after a restart either (N7)", async () => {
  const r = room({ mode: "on" });
  scribeSeat(r, "scribe-1");
  r.leadTurn(["We stream the parser instead; this is my last turn."]);
  await r.fire();
  r.timeline.forget("lead-1");
  r.restart();
  await r.answer({
    lines: [{ text: "Payments streams the parser.", sources: [1], reason_quote: null }],
    courses: [{ episode: 1, same: false, now: "a streaming parser", reason_quote: null, asked: null }],
  });
  assert.deepEqual(
    linesOf(r).map((line) => line.kind),
    ["narrated"],
  );
  const store = r.store();
  assert.equal(store.course("lead-1"), null);
  store.close();
});

test("a narrator the room let go but could not archive answers into nothing while its successor starts: the successor's answer is the one taken (N7)", async () => {
  const r = room();
  scribeSeat(r, "scribe-1");
  r.leadTurn(["I start the migration."]);
  await r.fire();
  r.leadTurn(["I run the migration."]);
  r.scribe.archiveFails = true;
  r.scribe.hang = "after";
  void r.timeline.scribeEnded("scribe-1", null, 1000, []);
  await settle();
  assert.equal(r.scribe.count, 2, "a fresh narrator starts for the queued turn");
  const late = {
    lines: [{ text: "Payments starts the migration.", sources: [1], reason_quote: null }],
    courses: [SET],
  };
  await assert.rejects(r.timeline.narrate("scribe-1", late), (error) => error instanceof TimelineRefused);
  await r.narrate({
    lines: [{ text: "Payments runs the migration.", sources: [1], reason_quote: null }],
    courses: [SET],
  });
  assert.deepEqual(
    linesOf(r)
      .filter((line) => line.kind === "narrated")
      .map((line) => line.text),
    ["Payments runs the migration."],
  );
});

test("a narrator's turn a restart cut after its answer was taken ends, resumed, as no answer of the prompt sent to it after the restart: that prompt is answered, and nothing is degraded (N7)", async () => {
  const r = room({ mode: "on" });
  scribeSeat(r, "scribe-1");
  r.leadTurn(["I start the migration."]);
  await r.fire();
  await r.narrate({
    lines: [{ text: "Payments starts the migration.", sources: [1], reason_quote: null }],
    courses: [SET],
  });
  r.restart();
  r.scribe.standing.push("scribe-1");
  r.leadTurn(["I run the migration."]);
  await r.fire();
  assert.equal(r.scribe.sends.at(-1)?.seat, "scribe-1", "the prompt goes to the narrator that stands");
  // the room's RESUME mail opened the turn that ends: its id is the mail's
  await r.timeline.scribeEnded("scribe-1", null, 1000, ["4711"]);
  await settle();
  assert.deepEqual(r.scribe.archived, [], "the narrator is not let go");
  await r.answer({
    lines: [{ text: "Payments runs the migration.", sources: [1], reason_quote: null }],
    courses: [{ episode: 1, same: true }],
  });
  assert.deepEqual(
    linesOf(r)
      .filter((line) => line.kind !== "course")
      .map((line) => [line.kind, line.text]),
    [
      ["narrated", "Payments starts the migration."],
      ["narrated", "Payments runs the migration."],
    ],
  );
  assert.equal(r.posted.length, 0, "no one is woken");
});

test("a prompt in flight to a standing narrator the app archived while no plugin ran goes to a fresh narrator at the room's first look after the restart, and nothing is degraded (N7)", async () => {
  const r = room({ mode: "on" });
  scribeSeat(r, "scribe-1");
  r.leadTurn(["I start the migration."]);
  await r.fire();
  await r.answer({
    lines: [{ text: "Payments starts the migration.", sources: [1], reason_quote: null }],
    courses: [SET],
  });
  r.leadTurn(["I run the migration."]);
  await r.fire();
  assert.equal(r.scribe.sends.at(-1)?.seat, "scribe-1");
  r.restart();
  r.archivedUnseen("scribe-1");
  r.now += 60_000;
  await r.timeline.tick();
  await r.fire();
  assert.equal(r.scribe.starts.length, 2, "a fresh narrator is started at the first look");
  assert.match(r.lastPrompt(), /I run the migration/);
  await r.answer({
    lines: [{ text: "Payments runs the migration.", sources: [1], reason_quote: null }],
    courses: [{ episode: 1, same: true }],
  });
  assert.deepEqual(
    linesOf(r)
      .filter((line) => line.kind !== "course")
      .map((line) => [line.kind, line.text]),
    [
      ["narrated", "Payments starts the migration."],
      ["narrated", "Payments runs the migration."],
    ],
  );
  assert.equal(r.posted.length, 0, "no one is woken");
});

test("a reason_quote left empty is no reason, and its line carries no verification mark", async () => {
  const r = room();
  r.leadTurn(["I split the importer in two."]);
  await r.fire();
  await r.answer({
    lines: [{ text: "Payments split the importer in two.", sources: [1], reason_quote: "" }],
    courses: [{ episode: 1, same: false, now: "two importers", reason_quote: "", asked: null }],
  });
  assert.deepEqual(
    linesOf(r).map((line) => [line.kind === "course" ? told(line, ["two importers"]) : line.text, line.reasonVerified]),
    [
      ["Payments split the importer in two.", null],
      ["two importers", null],
    ],
  );
});

test("an ask and an objection hold only on a mail of their episode: one elsewhere, the Lead's own, or one naming a seat not in its mail is refused, and one the Lead never answered is open", async () => {
  const r = room();
  r.course("the cache in front of the store");
  const doubt = r.mail(
    "peer-1",
    ["lead-1"],
    "DECISION_NEEDED: the cache",
    "I doubt the cache holds under load; measure first?",
  );
  const ask = r.mail("peer-2", ["lead-1"], "DECISION_NEEDED: may I push?", "May I push the branch?");
  const own = r.mail("lead-1", ["peer-1"], "the cache stays", "We keep it.");
  r.leadTurn(["We keep the cache; the load test can wait."]);
  await r.fire();
  const asks = [{ episode: 1, mail: `m${ask.id}` }];
  const objections = [
    { episode: 1, mail: `m${doubt.id}`, what: "Turing doubts the cache holds under load.", outcome: "set aside" },
  ];
  await assert.rejects(
    r.narrate({
      lines: [],
      courses: [{ episode: 1, same: true }],
      asks: [...asks, { episode: 1, mail: "m1" }],
      objections: [
        ...objections,
        { episode: 1, mail: "m1", what: "Hopper objects to the cache.", outcome: "open" },
        { episode: 1, mail: `m${own.id}`, what: "Payments doubts itself.", outcome: "taken" },
        { episode: 1, mail: `m${ask.id}`, what: "Overseer objects to the push.", outcome: "taken" },
      ],
    }),
    (error: Error) => {
      assert.match(error.message, /asks\[1\]: m1 is no mail of episode 1/);
      assert.match(error.message, /objections\[1\]: m1 is no mail of episode 1/);
      assert.match(error.message, new RegExp(`objections\\[2\\]: m${own.id} is the Lead's own mail`));
      assert.match(error.message, new RegExp(`objections\\[3\\] names Overseer, who is not in m${ask.id}`));
      assert.doesNotMatch(error.message, /asks\[0\]|objections\[0\]/);
      return true;
    },
  );
  await r.answer({ lines: [], courses: [{ episode: 1, same: true }], asks, objections });
  assert.deepEqual(
    linesOf(r).map((line) => [line.kind, line.tier, line.sources]),
    [
      ["ask", "store", [`mail:${ask.id}#0`]],
      ["objection", "now", [`mail:${doubt.id}#0`]],
    ],
  );

  const late = r.mail("peer-2", ["lead-1"], "CANDIDATE: cache", "Done, but I doubt the TTL is right.");
  r.queued.push({ seat: "lead-1", mail: late });
  await r.timeline.tick();
  await r.fire();
  const lateObjection = { episode: 1, mail: `m${late.id}`, what: "Hopper doubts the TTL.", outcome: "set aside" };
  await assert.rejects(
    r.narrate({ lines: [], courses: [], objections: [lateObjection] }),
    new RegExp(`objections\\[0\\]: Payments says nothing after m${late.id} in this episode, so its outcome is open`),
  );
  await r.answer({ lines: [], courses: [], objections: [{ ...lateObjection, outcome: "open" }] });
  const open = linesOf(r).at(-1)!;
  assert.deepEqual([open.kind, open.tier, open.sources], ["objection", "store", [`mail:${late.id}#0`]]);
});

test("the Supervisor paces a Lead: close wakes it at once for a line that wakes, quiet lets such lines gather for quietMinutes, a narrated line wakes it at no pace, and a pace lapses, goes with its seat and is the watching seat's alone", async () => {
  const r = room({ mode: "on" });
  r.seats.set("hq-1", { seat: "hq-1", name: "HQ", role: "hq", parent: null, project: null, open: true });
  r.course("the parser in two passes");
  const act = (me: string, args: Record<string, unknown>) => r.timeline.act(me, args) as Record<string, any>;
  const wakes = () => r.posted.filter((one) => one.subject.startsWith("TIMELINE"));
  r.seats.set("hq-1", HQ);
  const ask = async (count: number) => {
    overdue(r, count);
    await r.timeline.tick();
  };
  assert.throws(() => act("sup-1", { do: "pace", seat: "Payments", pace: "close" }), /`hours`/);
  assert.throws(
    () => act("sup-1", { do: "pace", seat: "Payments", pace: "close", hours: POLICY.paceHoursMost + 1 }),
    new RegExp(`at most ${POLICY.paceHoursMost}`),
  );
  assert.throws(() => act("sup-1", { do: "pace", seat: "Turing", pace: "close", hours: 1 }), /Turing is no Lead/);
  assert.throws(
    () => act("hq-1", { do: "pace", project: "shop", seat: "Payments", pace: "close", hours: 1 }),
    /you read it only/,
  );
  const until = new Date(r.now + 2 * 3_600_000).toISOString();
  assert.deepEqual(act("sup-1", { do: "pace", seat: "Payments", pace: "close", hours: 2 }), {
    lead: "Payments",
    seat: "lead-1",
    pace: "close",
    until,
  });
  assert.deepEqual(act("sup-1", { do: "read" }).paces, [{ lead: "Payments", seat: "lead-1", pace: "close", until }]);

  r.leadTurn(["The first pass is done."]);
  await r.fire();
  await r.answer({
    lines: [{ text: "Payments finished the first pass.", sources: [1], reason_quote: null }],
    courses: [{ episode: 1, same: true }],
  });
  await r.timeline.tick();
  assert.equal(wakes().length, 0, "close: a narrated line wakes no one");
  await ask(1);
  assert.equal(wakes().length, 1, "close: a line that wakes does so at once");

  act("sup-1", { do: "pace", seat: "lead-1", pace: "quiet", hours: 2 });
  await ask(2);
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(wakes().length, 1, "quiet: not after coalesceMinutes");
  r.now += (POLICY.quietMinutes - POLICY.coalesceMinutes) * 60_000;
  await r.timeline.tick();
  assert.equal(wakes().length, 2, "quiet: after quietMinutes");

  r.now += 2 * 3_600_000;
  assert.equal(act("sup-1", { do: "read" }).paces, undefined, "the pace lapsed");
  await ask(3);
  assert.equal(wakes().length, 2, "no pace: not at once");
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(wakes().length, 3, "no pace: after coalesceMinutes");

  act("sup-1", { do: "pace", seat: "Payments", pace: "close", hours: 1 });
  act("sup-1", { do: "pace", seat: "Payments", pace: "normal" });
  assert.equal(act("sup-1", { do: "stats" }).paces.length, 0, "normal clears it");
  act("sup-1", { do: "pace", seat: "Payments", pace: "quiet", hours: 1 });
  r.timeline.forget("lead-1");
  assert.deepEqual(act("sup-1", { do: "stats" }).paces, [], "an archived Lead's pace goes with it");
});

test("an objection set aside wakes the Supervisor, unless it raised it itself", async () => {
  const r = room({ mode: "on" });
  r.course("the cache in front of the store");
  const wakes = () => r.posted.filter((one) => one.subject.startsWith("TIMELINE"));
  const own = r.mail("sup-1", ["lead-1"], "measure the cache first", "I doubt it holds under load; measure first.");
  const doubt = r.mail(
    "peer-1",
    ["lead-1"],
    "DECISION_NEEDED: the TTL",
    "The TTL is wrong and must change before merge.",
  );
  r.leadTurn(["We keep the cache and the TTL as they are."]);
  await r.fire();
  await r.answer({
    lines: [],
    courses: [{ episode: 1, same: true }],
    objections: [
      { episode: 1, mail: `m${own.id}`, what: "Overseer doubts the cache holds.", outcome: "set aside" },
      { episode: 1, mail: `m${doubt.id}`, what: "Turing says the TTL is wrong.", outcome: "set aside" },
    ],
  });
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(wakes().length, 1);
  assert.ok(wakes()[0].body.includes(`m${doubt.id}`), "Turing's objection set aside woke no one");
  assert.ok(!wakes()[0].body.includes(`m${own.id}`), "the Supervisor's own objection woke it");
});

test("a line that wakes waits while its Lead is in a turn, at most heldMinutes", async () => {
  const r = room({ mode: "on" });
  const wakes = () => r.posted.filter((one) => one.subject.startsWith("TIMELINE"));
  r.seats.set("hq-1", HQ);
  r.running.add("lead-1");
  overdue(r, 1);
  await r.timeline.tick();
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(wakes().length, 0, "the Lead reads the Supervisor's mail only once its turn ends");
  r.now += bounds.heldMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(wakes().length, 1, "a turn that runs on holds the line no longer than heldMinutes");
});

test("a review is no objection: the narrator's claim of one is left out, and another seat's objection holds", async () => {
  const r = room({ mode: "on" });
  r.course("the parser in two passes");
  const review = (title: string, body: string) =>
    r.mail("peer-2", ["lead-1"], `REVIEW from peer [Peer:review] ${title}`, body, { signal: "REVIEW" });
  const approve = review("the parser", "No blocker. Note: a null option throws TypeError.");
  const notYet = review("the guard", "NOT YET: the test leans on internals.");
  const doubt = r.mail("peer-1", ["lead-1"], "the cache", "The TTL is never checked; this must change before merge.");
  r.now += 1000;
  r.mail("lead-1", ["peer-1"], "ACCEPT: the parser, the guard and the cache", "Accepted.");
  r.leadTurn(["I accept the parser, the guard and the cache."]);
  await r.fire();
  const objection = (mail: { id: number }, what: string) => ({
    episode: 1,
    mail: `m${mail.id}`,
    what,
    outcome: "set aside",
  });
  const holds = objection(doubt, "Turing said the TTL is never checked.");
  await r.answer({
    lines: [],
    courses: [{ episode: 1, same: true }],
    objections: [
      objection(approve, "Hopper noted that a null option throws TypeError."),
      objection(notYet, "Hopper said the test leans on internals."),
      holds,
    ],
  });
  assert.deepEqual(
    linesOf(r)
      .filter((line) => line.kind === "objection")
      .map((line) => line.sources),
    [[`mail:${doubt.id}#0`]],
  );
});

test("an episode gives each step of the Lead's turn its place and each mail its time, and a line that orders a step against a mail sent in that turn is marked", async () => {
  const r = room();
  r.course("the parser in two passes");
  r.mail("peer-1", ["lead-1"], "CANDIDATE: parser fix", "Tests pass: 36 of 36.");
  r.now += 7_000;
  const accept = r.mail("lead-1", ["peer-1"], "ACCEPT: 819a518 merged", "Merged to main.");
  r.leadTurn(["I rerun each check on its own, on main.", "Main is at 819a518."]);
  await r.fire();
  const prompt = r.lastPrompt();
  assert.match(prompt, /\[2\] step 0: Payments said: I rerun each check/, "a step by its place in the turn");
  assert.match(prompt, new RegExp(`\\[4\\] ${accept.at.slice(11, 19)} mail m${accept.id} `), "a mail by its second");
  await r.answer({
    lines: [
      { text: "Payments reran each check on its own, then accepted 819a518.", sources: [2, 4], reason_quote: null },
      { text: "Payments accepted 819a518; main is at 819a518.", sources: [4, 3], reason_quote: null },
      { text: "Payments reran the checks, then said main is at 819a518.", sources: [2, 3], reason_quote: null },
    ],
    courses: [{ episode: 1, same: true }],
  });
  assert.deepEqual(
    linesOf(r).map((line) => line.text),
    [
      "Payments reran each check on its own, then accepted 819a518. (order not verified)",
      "Payments accepted 819a518; main is at 819a518.",
      "Payments reran the checks, then said main is at 819a518.",
    ],
  );
});

/** A Lead's work closes: a turn whose line the Supervisor never saw, then a DONE delivered to it from a turn whose line it never saw either. */
async function closesWork(r: ReturnType<typeof room>, seat: string, name: string, delivered = true): Promise<void> {
  r.leadTurn([`${name} finished step 1.`], undefined, null, undefined, seat);
  await r.fire();
  await r.answer({
    lines: [{ text: `${name} finished step 1.`, sources: [1], reason_quote: null }],
    courses: [{ episode: 1, same: true }],
  });
  const done = r.mail(seat, ["sup-1"], `DONE: the ${name} work`, "Merged; the tests pass.");
  if (!delivered) r.hold(done);
  r.leadTurn([`${name} merged its work.`], undefined, done, { to: ["sup-1"], closes: true }, seat);
  await r.fire();
  await r.answer({
    lines: [{ text: `${name} merged its work.`, sources: [1], reason_quote: null }],
    courses: [{ episode: 1, same: true }],
  });
}

let stepsDone = 0;

/** Turns of a Lead, each narrated with up to linesMost lines of its own on the course it holds; the lines' texts, in order. */
async function worked(r: ReturnType<typeof room>, n: number, seat = "lead-1", name = "Payments"): Promise<string[]> {
  const texts: string[] = [];
  while (texts.length < n) {
    const steps = Array.from(
      { length: Math.min(bounds.linesMost, n - texts.length) },
      () => `${name} did step ${(stepsDone += 1)}.`,
    );
    r.leadTurn(steps, undefined, null, undefined, seat);
    await r.fire();
    await r.answer({
      lines: steps.map((text, i) => ({ text, sources: [i + 1], reason_quote: null })),
      courses: [{ episode: 1, same: true }],
    });
    texts.push(...steps);
  }
  return texts;
}

/** The wakes (tier now) or digests the timeline recorded, as its stats count them: sent, and only recorded. */
function kept(r: ReturnType<typeof room>, tier: "now" | "digest"): { sent: number; shadow: number } {
  const store = r.store();
  try {
    const row = store.stats("2000-01-01").wakes.find((wake) => wake.tier === tier);
    return { sent: row?.sent ?? 0, shadow: row?.shadow ?? 0 };
  } finally {
    store.close();
  }
}

/** The line of a mail's body that tells `text`. */
const lineOf = (body: string, text: string): string => body.split("\n").find((line) => line.includes(text)) ?? "";

test("once digestLines lines wait about open work and have gathered for coalesceMinutes, the Supervisor is mailed them: each with its time, Lead and source, a narrator's line marked as its reading, and each Lead's course as read beside what the room holds of it", async () => {
  const r = room({ mode: "on" });
  r.course("the parser in two passes");
  r.running.add("lead-1");
  const texts = await worked(r, POLICY.digestLines);
  await r.timeline.tick();
  assert.equal(r.posted.length, 0, "a digest went before its lines gathered");
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  await r.timeline.tick();
  assert.equal(r.posted.length, 1);
  const [digest] = r.posted;
  assert.equal(digest.to, "sup-1");
  assert.match(digest.subject, /^TIMELINE: /);
  for (const line of linesOf(r)) {
    const told = lineOf(digest.body, line.text);
    assert.ok(texts.includes(line.text) && told, `the digest lacks: ${line.text}`);
    assert.ok(told.includes(`L${line.id} ${line.at.slice(11, 16)}`), `no time: ${told}`);
    assert.ok(told.includes("Payments") && told.includes(line.sources[0]), `no Lead or source: ${told}`);
    assert.match(told, /narrator/, `a narrator's line is not marked as its reading: ${told}`);
  }
  const lead = lineOf(digest.body, "the parser in two passes");
  assert.ok(lead.includes(bounds.reading), `the course is told as a fact: ${lead}`);
  assert.match(lead, /at work/);
  assert.match(lead, /2 seats/);
  assert.deepEqual(kept(r, "digest"), { sent: 1, shadow: 0 });
});

test("a Lead's first course after new work came to it from above is mailed at once, below digestLines; a change of course it reads later is not", async () => {
  const r = room({ mode: "on" });
  r.leadTurn(["We parse in two passes."]);
  await r.fire();
  await r.answer({
    lines: [{ text: "Payments planned the parser.", sources: [1], reason_quote: null }],
    courses: [SET],
  });
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(r.posted.length, 1, "the plan of a new Lead was not mailed");
  assert.ok(r.posted[0].body.includes(SET.now));

  r.leadTurn(["We stream the parser instead."]);
  await r.fire();
  await r.answer({
    lines: [],
    courses: [
      { episode: 1, same: false, now: "a streaming parser", dropped: "two passes", reason_quote: null, asked: null },
    ],
  });
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(r.posted.length, 1, "a change of course was mailed as a plan");

  await closesWork(r, "lead-1", "Payments");
  r.now += 60_000;
  r.mail("sup-1", ["lead-1"], "New request: the exporter", "Write the exporter next.");
  r.leadTurn(["Payments starts the exporter."]);
  await r.fire();
  await r.answer({
    lines: [],
    courses: [{ episode: 1, same: false, now: "the exporter", reason_quote: null, asked: null }],
  });
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(r.posted.length, 2, "the plan for new work from above was not mailed");
  assert.ok(r.posted[1].body.includes("the exporter"));
});

test("lines below digestLines go once the oldest has waited digestMinutes, so the Supervisor's cache is still warm", async () => {
  const r = room({ mode: "on" });
  r.course("the parser in two passes");
  const [text] = await worked(r, 1);
  r.now = Date.parse(linesOf(r)[0].at) + (POLICY.digestMinutes - 1) * 60_000;
  await r.timeline.tick();
  assert.equal(r.posted.length, 0, "a digest went before digestMinutes");
  r.now += 60_000;
  await r.timeline.tick();
  assert.equal(r.posted.length, 1);
  assert.ok(r.posted[0].body.includes(text));
});

test("no digest goes for work whose closing report reached the Supervisor, nor with nothing waiting, nor while its turn runs; in shadow one is only recorded (the real project, m235)", async () => {
  const closed = room({ mode: "on" });
  closed.course("the parser in two passes");
  await closesWork(closed, "lead-1", "Payments");
  closed.now += 8 * 3_600_000;
  await closed.timeline.tick();
  assert.deepEqual(closed.posted, [], "the Supervisor was mailed work its Lead reported done to it");
  const read = (closed.timeline.act("sup-1", { do: "read" }) as { lines: { text: string }[] }).lines;
  assert.ok(
    read.some((line) => line.text === "Payments finished step 1."),
    "the closed work's lines left the read",
  );

  const idle = room({ mode: "on" });
  idle.course("the parser in two passes");
  idle.now += 8 * 3_600_000;
  await idle.timeline.tick();
  assert.deepEqual(idle.posted, [], "an idle project mailed the Supervisor");

  const busy = room({ mode: "on" });
  busy.course("the parser in two passes");
  busy.running.add("sup-1");
  await worked(busy, POLICY.digestLines);
  busy.now += POLICY.digestMinutes * 60_000;
  await busy.timeline.tick();
  assert.deepEqual(busy.posted, [], "a digest went while the Supervisor's turn ran");
  busy.running.delete("sup-1");
  busy.timeline.watcherEnded("sup-1", [], false);
  await settle();
  assert.equal(busy.posted.length, 1, "the digest did not go when the Supervisor's turn ended");

  const shadow = room({ mode: "shadow" });
  shadow.course("the parser in two passes");
  await worked(shadow, POLICY.digestLines);
  shadow.now += POLICY.coalesceMinutes * 60_000;
  await shadow.timeline.tick();
  await shadow.timeline.tick();
  assert.deepEqual(shadow.posted, []);
  assert.deepEqual(kept(shadow, "digest"), { sent: 0, shadow: 1 });
});

test("the lines of open work alone go: new work after a close, a Lead at work, and a step whose DONE still waits for the Supervisor, not a step whose DONE reached it", async () => {
  const r = room({ mode: "on" });
  for (const [seat, name] of [
    ["lead-2", "Search"],
    ["lead-3", "Export"],
  ])
    r.seats.set(seat, { seat, name, role: "lead", parent: "sup-1", project: ROOT, open: true });
  const courses = r.store();
  for (const seat of ["lead-1", "lead-2", "lead-3"])
    courses.setCourse(seat, "the first part", new Date(r.now).toISOString(), null);
  courses.close();
  await closesWork(r, "lead-1", "Payments");
  r.now += 60_000;
  r.leadTurn(["Payments starts the exporter."]);
  await r.fire();
  await r.answer({
    lines: [{ text: "Payments started the exporter.", sources: [1], reason_quote: null }],
    courses: [{ episode: 1, same: true }],
  });
  r.leadTurn(["Search indexes the first shard."], undefined, null, undefined, "lead-2");
  await r.fire();
  await r.answer({
    lines: [{ text: "Search indexed the first shard.", sources: [1], reason_quote: null }],
    courses: [{ episode: 1, same: true }],
  });
  await closesWork(r, "lead-3", "Export", false);
  r.now += POLICY.digestMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(r.posted.length, 1);
  const { body } = r.posted[0];
  for (const text of ["Payments started the exporter.", "Search indexed the first shard.", "Export finished step 1."])
    assert.ok(body.includes(text), `the digest lacks: ${text}`);
  assert.ok(!body.includes("Payments finished step 1."), "the digest tells work whose DONE reached the Supervisor");
});

test("lines a digest showed wake no one and are in no later digest, nor shown again by a read; a wake that goes carries the lines waiting with it, so no digest follows it", async () => {
  const r = room({ mode: "on" });
  r.course("the parser in two passes");
  r.timeline.act("sup-1", { do: "pace", seat: "lead-1", pace: "quiet", hours: 2 });
  const doubt = r.mail("peer-1", ["lead-1"], "the TTL", "The TTL is wrong and must change before merge.");
  r.leadTurn(["The TTL stays; the parser goes on in two passes."]);
  await r.fire();
  await r.answer({
    lines: [{ text: "Payments kept the TTL.", sources: [2], reason_quote: null }],
    courses: [{ episode: 1, same: true }],
    objections: [{ episode: 1, mail: `m${doubt.id}`, what: "Turing says the TTL is wrong.", outcome: "set aside" }],
  });
  const first = await worked(r, POLICY.digestLines);
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(r.posted.length, 1);
  assert.ok(r.posted[0].body.includes("Turing says the TTL is wrong."), "the digest left out the waking line");
  r.now += POLICY.quietMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(r.posted.length, 1, "a line the digest showed woke the Supervisor");
  const read = (r.timeline.act("sup-1", { do: "read" }) as { lines: unknown[] }).lines;
  assert.equal(read.length, 0, "a read showed again what the digest showed");

  const [next] = await worked(r, 1);
  r.timeline.act("sup-1", { do: "pace", seat: "lead-1", pace: "normal" });
  r.now += 1000;
  const again = r.mail("peer-1", ["lead-1"], "the cache", "The cache must go before merge.");
  r.leadTurn(["The cache stays."]);
  await r.fire();
  await r.answer({
    lines: [],
    courses: [{ episode: 1, same: true }],
    objections: [{ episode: 1, mail: `m${again.id}`, what: "Turing says the cache must go.", outcome: "set aside" }],
  });
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  r.now += POLICY.digestMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(r.posted.length, 2, "a digest followed the wake");
  const wake = r.posted[1].body;
  assert.ok(
    wake.includes("Turing says the cache must go.") && wake.includes(next),
    "the wake left the waiting line out",
  );
  for (const text of ["Payments kept the TTL.", ...first])
    assert.ok(!wake.includes(text), `a line a digest showed came again: ${text}`);
});

test("a backlog past digestMost is told by its newest digestMost, with how many earlier ones wait and the call that reads them, and sends no digest after it until new lines come", async () => {
  const r = room({ mode: "on" });
  r.course("the parser in two passes");
  const texts = await worked(r, bounds.digestMost + 5);
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  await r.timeline.tick();
  assert.equal(r.posted.length, 1);
  const { body } = r.posted[0];
  assert.deepEqual(
    texts.filter((text) => body.includes(text)),
    texts.slice(-bounds.digestMost),
  );
  assert.ok(lineOf(body, "seatwork_timeline do=read").includes("5 "), "the digest does not say what is left");
  r.now += POLICY.digestMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(r.posted.length, 1, "the lines left for a read were mailed again");
  const read = (r.timeline.act("sup-1", { do: "read" }) as { lines: { text: string }[] }).lines;
  assert.deepEqual(
    read.map((line) => line.text),
    texts.slice(0, -bounds.digestMost),
  );
});

test("lines the Supervisor read with do=read wake it for nothing, and a wake still waiting for it when it reads all its lines is withdrawn", async () => {
  const r = room({ mode: "on" });
  r.seats.set("hq-1", HQ);
  const ask = async (count: number) => {
    overdue(r, count);
    await r.timeline.tick();
  };
  const wakes = () => r.posted.filter((one) => one.subject.startsWith("TIMELINE"));

  await ask(1);
  r.timeline.act("sup-1", { do: "read" });
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(wakes().length, 0, "a line already read woke the Supervisor");

  await ask(2);
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(wakes().length, 1);
  await ask(3);
  r.timeline.act("sup-1", { do: "read" });
  assert.deepEqual(r.withdrawn, [wakes()[0].id], "the wake whose lines were all read is withdrawn");
  r.timeline.act("sup-1", { do: "read" });
  assert.deepEqual(r.withdrawn, [wakes()[0].id], "a wake is withdrawn once");
});

test("an ask holds only on a mail that asks a decision or goes up from its sender: a Lead's request for review or challenge sent down to its own Peer is left out as one", async () => {
  const r = room();
  r.course("the parser in two passes");
  const review = r.mail("lead-1", ["peer-2"], "re-review the parser fix", "APPROVE or CHANGES?", {
    needs: "reply",
  });
  const challenge = r.mail("lead-1", ["peer-1"], "try to break the other algorithm", "Break it.", {
    needs: "reply",
  });
  const up = r.mail("lead-1", ["sup-1"], "DECISION_NEEDED: may I push?", "May I push the branch?", {
    needs: "decision",
  });
  const permission = r.mail("peer-1", ["lead-1"], "reply: peer [Peer] parser", "May I run the mutation check?", {
    needs: "reply",
  });
  r.leadTurn(["I sent the fix for review and asked about the push."]);
  await r.fire();
  const asks = (mails: { id: number }[]) => mails.map((mail) => ({ episode: 1, mail: `m${mail.id}` }));
  await r.answer({ lines: [], courses: [{ episode: 1, same: true }], asks: asks([review, challenge, up, permission]) });
  assert.deepEqual(
    linesOf(r)
      .filter((line) => line.kind === "ask")
      .map((line) => line.sources[0]),
    [up, permission].map((mail) => `mail:${mail.id}#0`),
  );
});

test("an entry the room's own facts leave out, an ask on a mail that goes down, an objection on a review, a course's asked none of the episode's asks, is left out and named in the answer, and the rest of the call is taken", async () => {
  const r = room({ mode: "on" });
  r.course("the parser in two passes");
  const down = r.mail("lead-1", ["peer-2"], "re-review the parser fix", "APPROVE or CHANGES?", { needs: "reply" });
  const review = r.mail("peer-2", ["lead-1"], "REVIEW from peer [Peer:review] the parser", "No blocker.", {
    signal: "REVIEW",
  });
  r.leadTurn(["I sent the fix for review; the review found no blocker."]);
  await r.fire();
  const taken = await r.narrate({
    lines: [{ text: "Payments sent the parser fix to Hopper for review.", sources: [1], reason_quote: null }],
    courses: [
      {
        episode: 1,
        same: false,
        now: "the parser in one pass",
        dropped: "two passes",
        reason_quote: null,
        asked: "m999",
      },
    ],
    asks: [{ episode: 1, mail: `m${down.id}` }],
    objections: [{ episode: 1, mail: `m${review.id}`, what: "Hopper found no blocker.", outcome: "open" }],
  });
  assert.match(taken, /^taken: 1 line, 1 course, 0 asks, 0 objections; left out: /);
  assert.match(taken, new RegExp(`asks\\[0\\]: m${down.id} goes down from its sender and asks no decision`));
  assert.match(taken, new RegExp(`objections\\[0\\]: m${review.id} is a review the room holds as no objection`));
  assert.match(taken, /courses\[0\]: asked m999 is none of the recent asks episode 1 lists/);
  const kept = linesOf(r);
  assert.deepEqual(kept.map((line) => line.kind).sort(), ["course", "narrated"]);
  assert.ok(!kept.some((line) => line.text.includes("m999")), "the course kept the ask it named");
});

test("a course change names the words of the course shown it drops: a progress restatement after a review round, which drops none, is refused and keeps no line", async () => {
  const r = room();
  const was =
    "Repair, review and merge variance/stddev; build CLI and bench in parallel, rebase both onto updated main, then review and merge.";
  r.course(was);
  r.mail("peer-2", ["lead-1"], "REVIEW: Review CLI and bench", "**NOT YET — Change A: quadratic input rejection.**");
  r.mail("lead-1", ["peer-1"], "ACCEPT: bench accepted at 27a9053", "Accepted.");
  r.mail("lead-1", ["peer-2"], "REJECT: CLI: repair four review findings on c7d869a", "Four findings.");
  r.leadTurn(["Bench passed review; I'm landing it, then sending the CLI back for repair."]);
  await r.fire();
  const restated = {
    episode: 1,
    same: false,
    now: "Complete and merge variance/stddev and bench; repair, review and merge the CLI, then verify main.",
    reason_quote: "",
    asked: "",
  };
  await assert.rejects(
    r.narrate({ lines: [], courses: [restated] }),
    /courses\[0\]: same is false, so `dropped` is the words of the course episode 1 shows that Payments dropped or replaced, copied from it; a part done, a review round, a send-back or a retry drops nothing, so give same true/,
  );
  await assert.rejects(
    r.narrate({ lines: [], courses: [{ ...restated, dropped: "build the CLI first" }] }),
    /courses\[0\]: its dropped is not in the course episode 1 shows word for word/,
  );
  await r.answer({ lines: [], courses: [{ episode: 1, same: true }] });
  assert.deepEqual(
    linesOf(r).filter((line) => line.kind === "course"),
    [],
  );
  const store = r.store();
  assert.equal(store.course("lead-1")?.now, was);
  store.close();
});

test("a course or line past its bound is refused with its length and the bound; one at its bound is kept whole", async () => {
  const r = room();
  const line = (text: string) => ({ text, sources: [1], reason_quote: null });
  const course = (now: string) => ({ episode: 1, same: false, now, reason_quote: null, asked: null });
  const sized = (length: number) => `Payments ${"x".repeat(length - "Payments ".length)}`;
  r.leadTurn(["We go step by step."]);
  await r.fire();
  await assert.rejects(
    r.narrate({ lines: [line(sized(bounds.lineChars + 1))], courses: [course(sized(bounds.courseChars + 1))] }),
    (error: Error) => {
      assert.match(
        error.message,
        new RegExp(`lines\\[0\\] is ${bounds.lineChars + 1} characters; at most ${bounds.lineChars}`),
      );
      assert.match(
        error.message,
        new RegExp(`courses\\[0\\]: \`now\` is ${bounds.courseChars + 1} characters; at most ${bounds.courseChars}`),
      );
      return true;
    },
  );
  await r.answer({ lines: [line(sized(bounds.lineChars))], courses: [course(sized(bounds.courseChars))] });
  const store = r.store();
  assert.equal(store.course("lead-1")!.now, sized(bounds.courseChars));
  store.close();
  assert.equal(linesOf(r).find((one) => one.kind === "narrated")!.text, sized(bounds.lineChars));
});

test("a Lead's DECISION_NEEDED sent up as its turn's report is a mail of its episode: the narrator names it as an ask", async () => {
  const r = room();
  r.course("the parser in two passes");
  const final = "DECISION_NEEDED: keep sample beside ddof, or drop it? I recommend dropping it.";
  // the room posts the report before it tells the timeline of the turn
  const report = r.mail("lead-1", ["sup-1"], "DECISION_NEEDED from lead [Lead] parser", final, { needs: "decision" });
  r.leadTurn(["Step 2 waits on the owner.", final], undefined, report);
  await r.fire();
  assert.match(r.lastPrompt(), new RegExp(`mail m${report.id} from Payments`));
  await r.answer({ lines: [], courses: [{ episode: 1, same: true }], asks: [{ episode: 1, mail: `m${report.id}` }] });
  const asks = linesOf(r).filter((line) => line.kind === "ask");
  assert.deepEqual(
    asks.map((line) => line.sources),
    [[`mail:${report.id}#0`]],
  );
  assert.equal(r.lastPrompt().split(final).length - 1, 1, "its words are shown once");
});

test("a mail a Lead sent a Peer in the words it ended its turn with is no report of that turn: the narrator is told of none", async () => {
  const r = room();
  const final = "Rebase your commit onto main d725854.";
  r.mail("lead-1", ["peer-1"], "rebase", final);
  r.leadTurn(["The bench is accepted.", final]);
  await r.fire();
  assert.doesNotMatch(r.lastPrompt(), /sent as its report/);
  assert.equal(r.lastPrompt().split(final).length - 1, 2, "its words are shown as the mail and as what it said");
});

test("lines a narrowed read showed count as read: they wake no one, and a wake waiting for the seat whose lines it showed is withdrawn", async () => {
  const r = room({ mode: "on" });
  r.seats.set("hq-1", HQ);
  const ask = (count: number) => overdue(r, count);
  const wakes = () => r.posted.filter((one) => one.subject.startsWith("TIMELINE"));
  ask(1);
  await r.timeline.tick();
  r.timeline.act("sup-1", { do: "read", seat: "Payments" });
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(wakes().length, 0, "a line read by seat woke the Supervisor");

  ask(2);
  await r.timeline.tick();
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(wakes().length, 1);
  r.timeline.act("sup-1", { do: "read", since: new Date(r.now - 3_600_000).toISOString() });
  assert.deepEqual(r.withdrawn, [wakes()[0].id], "the wake whose lines a read by time showed is withdrawn");
});

test("a plain read passes the lines a narrowed read showed and goes on after them, so it never serves a line twice", async () => {
  const r = room({ mode: "on" });
  r.seats.set("lead-2", { seat: "lead-2", name: "Ledger", role: "lead", parent: "sup-1", project: ROOT, open: true });
  const read = (args: Record<string, unknown>) =>
    (r.timeline.act("sup-1", { do: "read", ...args }) as { lines: { id: number; lead: string }[] }).lines;
  const worktrees = (count: number) => {
    for (let i = 0; i < count; i += 1) {
      r.timeline.noted("lead-1", "worktree", `placed issue sw-${i} in a worktree`);
      r.timeline.noted("lead-2", "worktree", `placed issue sw-${i + 100} in a worktree`);
    }
  };
  worktrees(2);
  assert.equal(read({}).length, 4);
  worktrees(30);
  assert.equal(read({ seat: "Payments" }).length, 30);
  const plain = read({});
  assert.deepEqual(
    [...new Set(plain.map((line) => line.lead))],
    ["Ledger"],
    "a plain read served again what the read by seat showed",
  );
  assert.equal(plain.length, 30);
  assert.deepEqual(read({}), [], "the plain read goes on past all it was shown");
});

/** Lead turns a minute apart narrated in one prompt: a course change on the first, and a line on each sentence of the later ones (`turns`), which the room keeps before the course, so the course has a later id and an earlier time. */
async function courseAfterLines(r: ReturnType<typeof room>, turns: string[][]) {
  r.course("the parser in two passes");
  r.leadTurn(["The parser moves to one streaming pass."]);
  for (const said of turns) {
    r.now += 60_000;
    r.leadTurn(said);
  }
  await r.fire();
  const told = turns.flat();
  await r.answer({
    lines: told.map((text, n) => ({ text: `Payments: ${text}`, sources: [n + 2], reason_quote: null })),
    courses: [
      { episode: 1, same: false, now: "a streaming parser", dropped: "two passes", reason_quote: null, asked: null },
      ...turns.map((_, n) => ({ episode: n + 2, same: true })),
    ],
  });
  const lines = linesOf(r);
  const course = lines.find((line) => line.kind === "course")!;
  assert.ok(
    lines.every((line) => line === course || (line.id < course.id && line.at > course.at)),
    "the case: the course has a later id and an earlier time than each line",
  );
  return { course, narrated: lines.filter((line) => line !== course) };
}

test("a course line the room writes after the narrator's lines stands among them by its time, in the digest and in a read", async () => {
  const r = room({ mode: "on" });
  const { course, narrated } = await courseAfterLines(r, [["The streaming pass reads the March file."]]);
  // a pass before any digest is due leaves every line waiting
  await r.timeline.tick();
  assert.equal(r.posted.length, 0);
  r.now += POLICY.digestMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(r.posted.length, 1);
  const body = r.posted[0].body;
  assert.ok(body.includes(`L${course.id} `) && body.includes(`L${narrated[0].id} `));
  assert.ok(
    body.indexOf(`L${course.id} `) < body.indexOf(`L${narrated[0].id} `),
    "the digest lists a course after a later line",
  );
  // a read from a time lists by time already; a plain read, which goes on from where its reader stopped, lists its page so too
  const fresh = room({ mode: "on" });
  await courseAfterLines(fresh, [["The streaming pass reads the March file."]]);
  const reads = [
    (r.timeline.act("sup-1", { do: "read", since: "2000-01-01T00:00:00Z" }) as { lines: { text: string }[] }).lines,
    (fresh.timeline.act("sup-1", { do: "read" }) as { lines: { text: string }[] }).lines,
  ];
  for (const listed of reads) {
    const at = (text: string) => listed.findIndex((line) => line.text === text);
    assert.ok(
      at(course.text) >= 0 && at(course.text) < at(narrated[0].text),
      "a read lists a course after a later line",
    );
  }
});

test("a digest past its bound keeps the newest lines by their time: an older course line written last waits for a read", async () => {
  const r = room({ mode: "on" });
  // as many lines as a digest holds, a few to a turn as the narrator tells them
  const said = Array.from({ length: bounds.digestMost }, (_, n) => `The streaming pass reads file ${n + 1}.`);
  const turns = Array.from({ length: Math.ceil(said.length / 4) }, (_, n) => said.slice(n * 4, n * 4 + 4));
  const { course, narrated } = await courseAfterLines(r, turns);
  r.now += POLICY.digestMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(r.posted.length, 1);
  const body = r.posted[0].body;
  assert.ok(
    narrated.every((line) => body.includes(`L${line.id} `)),
    "a newer line was left out of the digest",
  );
  assert.ok(!body.includes(`L${course.id} `), "the oldest line by its time was kept past the bound");
});

test("a wake lists the lines that woke it by their time, whatever order the narrator gave them in", async () => {
  const r = room({ mode: "on" });
  r.course("the parser in two passes");
  const first = r.mail("peer-1", ["lead-1"], "the TTL", "The TTL is wrong and must change before merge.");
  r.leadTurn(["The TTL stays."]);
  r.now += 60_000;
  const second = r.mail("peer-1", ["lead-1"], "the retries", "Three retries hide the outage.");
  r.leadTurn(["The retries stay."]);
  await r.fire();
  await r.answer({
    lines: [],
    courses: [
      { episode: 1, same: true },
      { episode: 2, same: true },
    ],
    objections: [
      { episode: 2, mail: `m${second.id}`, what: "Turing says the retries hide the outage.", outcome: "set aside" },
      { episode: 1, mail: `m${first.id}`, what: "Turing says the TTL is wrong.", outcome: "set aside" },
    ],
  });
  const [later, earlier] = linesOf(r).filter((line) => line.kind === "objection");
  assert.ok(later.id < earlier.id && later.at > earlier.at, "the case: the earlier objection has the later id");
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  await r.timeline.tick();
  assert.equal(r.posted.length, 1);
  const body = r.posted[0].body;
  assert.ok(
    body.indexOf(`L${earlier.id} `) >= 0 && body.indexOf(`L${earlier.id} `) < body.indexOf(`L${later.id} `),
    "the wake lists an earlier line after a later one",
  );
  assert.ok(r.posted[0].subject.includes("TTL"), "the wake's subject is not its earliest line");
});
