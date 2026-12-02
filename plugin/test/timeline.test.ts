import { ROOM_HOME, shipSql } from "./support/room";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Timeline, type LeadTurn, type SeatInfo, type TimelinePolicy } from "../server/timeline/index";
import { TimelineStore } from "../server/timeline/store";
import type { MailItem, RecordEntry } from "../server/timeline/episodes";
import type { ScribeModel } from "../server/timeline/scribe";
import { TimelineRefused } from "../server/timeline/tool";
import { seatName } from "../server/room/timeline";
import tools from "../shared/tools.json";
import bounds from "../shared/timeline.json";
import mailConfig from "../shared/mail.json";
import signals from "../shared/signals.json";
import { engineOver } from "./support/mail";
import { plansOf } from "./support/plans";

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
  options: {
    startFails?: string;
    noModel?: boolean;
    refused?: string;
    whole?: (body: string) => boolean;
  } = {},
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
  const posted: { to: string; subject: string; body: string; id: number }[] = [];
  const posts: { failing: number; held: Promise<void> | null; tried: number } = { failing: 0, held: null, tried: 0 };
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
    ownMode: () => null,
    projectsNamed: () => [ROOT],
    seat: (id) => seats.get(id) ?? null,
    seatsOf: (root) => [...seats.values()].filter((seat) => seat.project === root),
    running: (seat) => running.has(seat),
    record: (_root, ref) => records.get(ref) ?? [],
    mail: {
      received: (seat, afterMs, untilMs) =>
        delivered.filter((one) => one.seat === seat && one.at > afterMs && one.at <= untilMs).map((one) => one.mail),
      heir: () => null,
      whole: options.whole ?? (() => true),
      replaced: () => [],
      opened: () => false,
      reached: (_root, id) => ({
        reached: delivered.filter((one) => one.mail.id === id).map((one) => one.seat),
        waiting: queued.filter((one) => one.mail.id === id).map((one) => one.seat),
      }),
      waiting: (seat) => queued.filter((one) => one.seat === seat).map((one) => one.mail),
      sent: (seat, afterId) => mails.filter((mail) => mail.sender === seat && mail.id > afterId),
      after: (_root, afterId) => mails.filter((mail) => mail.id > afterId),
      posted: (_root, afterId, before) =>
        mails.filter((mail) => mail.id > afterId && mail.at <= before).map((mail) => ({ ...mail, answered: false })),
      post: async (to, subject, body) => {
        posts.tried += 1;
        if (posts.held) await posts.held;
        if (posts.failing > 0 && (posts.failing -= 1) >= 0) throw new Error("the mail store is busy");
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
      placed: async (_root, seat) => (live.has(seat) ? true : null),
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
  const store = () => new TimelineStore(join(home, "timeline"), 1000, () => new Date(now));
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
    leadTurn,
    fire,
    narrate,
    end,
    answer,
    lastPrompt,
    scribe,
    posted,
    posts,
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
const SET = { episode: 1, now: "the parser in two passes", reason_quote: null };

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
    lines: [{ text: "Turing handed in the parser fix with 41 of 41 tests passing.", sources: [1] }],
    courses: [SET],
  });
  const [line] = linesOf(r);
  assert.equal(line.name, "Payments");
  assert.equal(line.kind, "narrated");
  assert.match(line.sources[0], /^mail:\d+#0$/);
  assert.equal(line.model, "claude-scribe/claude-haiku-5-5");
  assert.ok(ref);
});

test("an answer with a line that cites an item the prompt never showed is refused at the call with what to fix, and nothing of it is kept", async () => {
  const r = room();
  r.leadTurn(["I split the work in two."]);
  await r.fire();
  const good = { text: "Payments split the work in two.", sources: [1] };
  await assert.rejects(
    r.narrate({
      lines: [good, { text: "Payments asked for a review.", sources: [7] }],
      courses: [SET],
    }),
    (error: Error) => {
      assert.ok(error instanceof TimelineRefused);
      assert.match(
        error.message,
        /lines\[1\] cites \[7\], which this prompt does not show; its items are \[1\] to \[1\]/,
      );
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
      assert.match(error.message, /courses\[0\]: `now` is the course in one line/);
      assert.match(error.message, /objections\[0\] has `episode`, `mail` .*`outcome` \(taken, set aside or open\)/);
      return true;
    },
  );
  await assert.rejects(r.narrate({ courses: [SET] }), /`lines` is an array/);
});

test("a line may name a seat of its episode that none of the items it cites names: it is taken as written", async () => {
  const r = room();
  r.mail("lead-1", ["peer-2"], "hold", "Hold the parser until I say.");
  r.leadTurn(["I put the parser on hold."]);
  await r.fire();
  const line = { text: "Payments put the parser on hold, and Hopper with it.", sources: [1] };
  await r.answer({ lines: [line], courses: [SET] });
  assert.deepEqual(
    linesOf(r)
      .filter((one) => one.kind === "narrated")
      .map((one) => one.text),
    [line.text],
  );
});

test("a changed course needs no words of the course it drops: it is taken, and its line holds the course before and the course now", async () => {
  const r = room();
  r.course("the parser in two passes");
  r.leadTurn(["We parse in one pass now."]);
  await r.fire();
  const now = "the parser in one pass";
  await r.answer({ lines: [], courses: [{ episode: 1, now, reason_quote: null }] });
  const [line] = linesOf(r).filter((one) => one.kind === "course");
  assert.ok(line.text.includes("the parser in two passes") && line.text.includes(now), line.text);
});

test("a line names a seat by the name it drew, not by the task in its title", () => {
  const lead = { agentId: "1a2b3c4d5e6f", role: "lead", title: "[Lead] fix the parser", name: "Feynman" };
  assert.equal(seatName(lead), "Feynman", "the name, never the task words of its title");
  assert.equal(seatName({ agentId: "9f8e7d6c5b4a", role: "supervisor" }), "supervisor 9f8e7d6c");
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
    linesOf(r).map((line) => line.kind),
    ["course"],
  );
});

test("a narrator turn that ends with no answer taken is a degraded line that wakes the Supervisor once, and the next answer taken says what went unnarrated", async () => {
  const r = room({ mode: "on" });
  r.leadTurn(["I start the migration."]);
  await r.fire();
  await assert.rejects(
    r.narrate({ lines: [{ text: "Payments starts.", sources: [9] }], courses: [] }),
    /lines\[0\] cites \[9\]/,
  );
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
        now: "reject the candidate and request finite-number validation",
        reason_quote: null,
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

test("a change of course in an episode where its Lead mailed the Supervisor is the Supervisor's already: no digest brings its line, while the lines it was not told go", async () => {
  const r = room({ mode: "on" });
  r.course("the parser in two passes");
  r.mail("lead-1", ["sup-1"], "COURSE_CHANGED: stream the parser", "Two passes doubled the memory; I stream it.");
  r.leadTurn(["We stream the parser now.", "The bench is green."]);
  await r.fire();
  const stream = { episode: 1, now: "stream the parser" };
  await r.answer({
    lines: [{ text: "Payments kept the bench green.", sources: [2] }],
    courses: [{ ...stream, reason_quote: null }],
  });
  assert.deepEqual(courseLines(r, [stream.now]), [[stream.now, "store"]]);
  r.now += POLICY.digestMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(r.posted.length, 1);
  assert.ok(r.posted[0].body.includes("Payments kept the bench green."));
  assert.doesNotMatch(r.posted[0].body, /may have changed course/, "the course the Lead mailed came in a digest");
});

test("an objection set aside that no mail told the Supervisor gathers for coalesceMinutes into one wake, and a narrated line wakes no one; in shadow the wake is only recorded", async () => {
  for (const mode of ["on", "shadow"] as const) {
    const r = room({ mode });
    r.course("the parser in two passes");
    const doubt = r.mail("peer-1", ["lead-1"], "the TTL", "The TTL is wrong and must change before merge.");
    r.leadTurn(["The TTL stays; the parser goes on in two passes."]);
    await r.fire();
    await r.answer({
      lines: [{ text: "Payments kept the TTL and went on with the parser.", sources: [2] }],
      courses: [],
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

test("a course change and an objection the narrator read reach the Supervisor as its reading, apart from the room's facts: in the wake's subject, its lines and its reason, and in a read (the real project, L223)", async () => {
  const r = room({ mode: "on" });
  r.course("the parser in two passes");
  const doubt = r.mail("peer-1", ["lead-1"], "the TTL", "The TTL is wrong and must change before merge.");
  r.mail("peer-2", ["lead-1"], "DECISION_NEEDED: may I push?", "May I push the branch?");
  r.leadTurn(["We drop the two passes and stream the parser; the TTL stays."]);
  await r.fire();
  await r.answer({
    lines: [{ text: "Payments streamed the parser.", sources: [3] }],
    courses: [{ episode: 1, now: "a streaming parser", reason_quote: null }],
    objections: [{ episode: 1, mail: `m${doubt.id}`, what: "Turing says the TTL is wrong.", outcome: "set aside" }],
  });
  r.mail("lead-1", ["peer-1"], "REJECT: the TTL test drops a case");
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  await r.timeline.tick();
  const lines = linesOf(r);
  const read = lines.filter((line) => bounds.readings.includes(line.kind));
  assert.deepEqual(read.map((line) => line.kind).sort(), ["course", "narrated", "objection"]);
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
      courses: [],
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
          now: "streaming parser",
          reason_quote: "batch runs out of memory",
        },
      ],
    },
    6000,
  );
  assert.deepEqual(r.scribe.archived, ["scribe-1"]);
  const course = linesOf(r).find((line) => line.kind === "course")!;
  assert.deepEqual(
    [told(course, ["streaming parser"]), course.text.includes("batch runs out of memory")],
    ["streaming parser", true],
  );
  r.leadTurn(["Next step."]);
  await r.fire();
  assert.equal(r.scribe.starts.length, 2, "a fresh narrator");
  assert.match(r.scribe.starts[1].prompt, /Current course: streaming parser/);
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
    now: "the CSV export on the streaming writer",
    reason_quote: null,
  };
  await r.answer({ lines: [], courses: [csv] });
  assert.deepEqual(courseLines(r, [csv.now]), [[csv.now, "store"]]);

  const again = r.mail("lead-1", ["sup-1"], "DONE: the CSV export", "Exported 3 files.");
  r.leadTurn(["The export is done."], undefined, again, { to: ["sup-1"], closes: true });
  await r.fire();
  await r.answer({ lines: [], courses: [] });
  const shown = r.timeline.act("sup-1", { do: "course" }) as { courses: { course: string; closed?: string }[] };
  assert.equal(shown.courses[0].course, "the CSV export on the streaming writer");
  assert.ok(shown.courses[0].closed, "a course its Lead's DONE closed is shown closed");
  r.mail("sup-1", ["lead-1"], "Why the streaming writer?");
  r.leadTurn(["Rows are large, so the writer streams them."]);
  await r.fire();
  assert.doesNotMatch(r.lastPrompt(), /Current course: the CSV export/);
  await r.answer({ lines: [], courses: [] });
  r.mail("sup-1", ["lead-1"], "Add a JSON export");
  r.leadTurn(["I build the JSON export beside the CSV one."]);
  await r.fire();
  await r.answer({
    lines: [],
    courses: [{ episode: 1, now: "the JSON export beside the CSV one", reason_quote: null }],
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
  await r.answer({ lines: [], courses: [] });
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
      { ...SET, episode: 3, now: "the JSON export beside the CSV one" },
    ],
  });
  assert.deepEqual(courseLines(r, ["the CSV export on the streaming writer", "the JSON export beside the CSV one"]), [
    ["the CSV export on the streaming writer", "store"],
    ["the JSON export beside the CSV one", "store"],
  ]);
  assert.deepEqual(r.posted, []);
});

test("a change of course in the turn that sent the report closing its Lead's work gets its line, after a restart too, as in a turn that closes nothing, and so does new work no mail from above asked for", async () => {
  for (const closes of [true, false]) {
    const r = room({ mode: "on" });
    r.course("the parser in two passes");
    const done = r.mail("lead-1", ["sup-1"], "DONE: the parser", "Merged the streaming parser.");
    r.leadTurn(["We stream the parser and merged it."], undefined, done, { to: ["sup-1"], closes });
    r.restart();
    await r.timeline.tick();
    await r.fire();
    const stream = { episode: 1, now: "merge the streaming parser" };
    await r.answer({ lines: [], courses: [{ ...stream, reason_quote: null }] });
    assert.deepEqual(courseLines(r, [stream.now]), [[stream.now, "store"]], `closes ${closes}`);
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
  assert.deepEqual(courseLines(r, [SET.now, "a CSV export"]), [
    [SET.now, "store"],
    ["a CSV export", "now"],
  ]);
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
  r.mail("lead-1", ["peer-1"], "REJECT: the store drops a row");
  await r.timeline.tick();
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

/** The episodes a prompt carries, by the number each one's item opens with. */
const episodesIn = (prompt: string) => [...prompt.matchAll(/episode (\d+) e/g)].map((match) => Number(match[1]));

test("six waiting episodes each at the policy's bound go to the narrator as several prompts, each within one delivery, the first by the start of a fresh narrator, all narrated in their order", async () => {
  const r = room({ mode: "on" });
  for (let n = 1; n <= 6; n += 1) r.leadTurn([`episode ${n} ${"e".repeat(POLICY.episodeChars)}`]);
  await r.fire();
  assert.equal(r.scribe.starts.length, 1);
  const seen: number[] = [];
  const sizes: number[] = [];
  while (seen.length < 6) {
    const prompt = r.lastPrompt();
    const carried = episodesIn(prompt);
    assert.ok(carried.length > 0, `a prompt carried no episode after ${seen.join(", ")}`);
    seen.push(...carried);
    sizes.push(prompt.length);
    await r.answer({
      lines: carried.map((n, i) => ({ text: `The Lead did part ${n}.`, sources: [i + 1] })),
      courses: [],
    });
  }
  assert.deepEqual(seen, [1, 2, 3, 4, 5, 6]);
  assert.ok(sizes.length > 1, "the six went as one prompt");
  for (const size of sizes) assert.ok(size <= mailConfig.deliveryChars, `a prompt of ${size} characters`);
  assert.deepEqual(
    linesOf(r)
      .filter((line) => line.text.startsWith("The Lead did part"))
      .map((line) => line.text),
    [1, 2, 3, 4, 5, 6].map((n) => `The Lead did part ${n}.`),
  );
});

for (const [label, policy, said] of [
  [
    "one item longer than a delivery, under a bound past it",
    { episodeChars: 2 * mailConfig.deliveryChars },
    ["e".repeat(3 * mailConfig.deliveryChars)],
  ],
  [
    "many steps at the policy's bound, their heads with them",
    {},
    Array.from({ length: 200 }, (_, i) => `step ${i} ${"s".repeat(400)}`),
  ],
] as const)
  test(`an episode that alone would pass one delivery is fitted to it, its cut items marked, beside a course at its longest: ${label}`, async () => {
    const r = room({ mode: "on", ...policy });
    r.course("c".repeat(bounds.courseChars));
    r.leadTurn([...said]);
    await r.fire();
    const prompt = r.lastPrompt();
    assert.ok(prompt.length <= mailConfig.deliveryChars, `a prompt of ${prompt.length} characters`);
    assert.match(prompt, /\[truncated: \d+ chars, see turn:lead-1:t\d+#\d+\]/);
  });

/** The owner's bound on the items of one episode the narrator reads whole. */
const EPISODE_CHARS = 24_000;

for (const total of [EPISODE_CHARS, EPISODE_CHARS + 1])
  test(`an episode whose items hold ${total} characters is read ${total > EPISODE_CHARS ? "cut, its cut item marked" : "whole"}`, async () => {
    const r = room({ mode: "on" });
    const last = total - 3 * 6000;
    r.leadTurn([..."abc"].map((tag) => tag.repeat(6000)).concat("d".repeat(last)));
    await r.fire();
    const prompt = r.lastPrompt();
    for (const tag of "abc") assert.ok(prompt.includes(tag.repeat(6000)), `the item of ${tag} was cut`);
    if (total > EPISODE_CHARS)
      assert.match(prompt, new RegExp(`d{100} \\[truncated: ${last} chars, see turn:lead-1:t\\d+#3\\]`));
    else assert.ok(prompt.includes("d".repeat(last)) && !prompt.includes("[truncated:"), "the last item was cut");
  });

test("an episode fitted to one delivery goes within it beside the flags shown at their longest: the oldest flags give way, the newest stays", async () => {
  const r = room({ mode: "on", episodeChars: mailConfig.deliveryChars - 2000 });
  for (let n = 1; n <= POLICY.flagsShown; n += 1)
    r.timeline.act("sup-1", {
      do: "flag",
      kind: "missing",
      source: `turn:x#${n}`,
      why: `flag ${n} ${"w".repeat(bounds.flagChars - 10)}`,
    });
  r.leadTurn(["e".repeat(3 * mailConfig.deliveryChars)]);
  await r.fire();
  const prompt = r.lastPrompt();
  assert.ok(prompt.length <= mailConfig.deliveryChars, `a prompt of ${prompt.length} characters`);
  assert.ok(prompt.includes(`flag ${POLICY.flagsShown} w`), "the newest flag gave way");
  assert.ok(!prompt.includes("flag 1 w"), "no flag gave way");
});

test("two episodes that fit one delivery together only without the flags go as two prompts, each with the flags", async () => {
  const r = room({ mode: "on", episodeChars: mailConfig.deliveryChars });
  for (let n = 1; n <= POLICY.flagsShown; n += 1)
    r.timeline.act("sup-1", {
      do: "flag",
      kind: "missing",
      source: `turn:x#${n}`,
      why: `flag ${n} ${"w".repeat(bounds.flagChars - 10)}`,
    });
  for (let n = 1; n <= 2; n += 1) r.leadTurn([`episode ${n} ${"e".repeat(mailConfig.deliveryChars / 2 - 1000)}`]);
  await r.fire();
  const first = r.lastPrompt();
  assert.deepEqual(episodesIn(first), [1]);
  assert.ok(first.includes("flag 1 w"), "the first prompt left out a flag");
  await r.answer({ lines: [{ text: "The Lead did part 1.", sources: [1] }], courses: [] });
  assert.deepEqual(episodesIn(r.lastPrompt()), [2]);
  assert.ok(r.lastPrompt().includes("flag 1 w"), "the second prompt left out a flag");
});

/** The prompt two waiting episodes make, each read whole, the first's items `first` characters long, the second's half a delivery. */
async function twoEpisodes(first: number) {
  const r = room({ mode: "on", episodeChars: mailConfig.deliveryChars });
  r.leadTurn([`episode 1 ${"e".repeat(first)}`]);
  r.leadTurn([`episode 2 ${"e".repeat(mailConfig.deliveryChars / 2)}`]);
  await r.fire();
  return r.lastPrompt();
}

for (const over of [0, 1])
  test(`two waiting episodes whose prompt together is ${over ? "one past" : "exactly"} one delivery go as ${over ? "two prompts" : "one"}`, async () => {
    // the length a prompt of both has at a short first episode, grown by as many characters as it is short of the bound
    const short = (await twoEpisodes(100)).length;
    const prompt = await twoEpisodes(100 + mailConfig.deliveryChars - short + over);
    assert.deepEqual(episodesIn(prompt), over ? [1] : [1, 2]);
    if (!over) assert.equal(prompt.length, mailConfig.deliveryChars);
  });

test("waiting episodes that fit one delivery together go as one prompt, as many as a batch holds", async () => {
  const r = room({ mode: "on" });
  for (let n = 1; n <= 3; n += 1) r.leadTurn([`episode ${n} ${"e".repeat(100)}`]);
  await r.fire();
  assert.deepEqual(episodesIn(r.lastPrompt()), [1, 2, 3]);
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
  await r.answer({ lines: [{ text: "Payments did one.", sources: [1] }], courses: [SET] });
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
    lines: [{ text: "Payments pushes.", sources: [1] }],
    courses: [{ episode: 1, now: "push", reason_quote: null }],
  });
  r.leadTurn(["I push again."]);
  await r.fire();
  await r.end();
  r.leadTurn(["Pushed."]);
  await r.fire();
  await r.answer({ lines: [], courses: [] });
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

test("a turn queued while the narrator states a Lead's first course is shown that course: restating it is no change and wakes no one (livewin217 F2)", async () => {
  const r = room({ mode: "on" });
  const first = "fix negative CLI values and add mi/km in parallel, then a codex review";
  r.leadTurn(["Fix negative CLI values and add mi/km in parallel; then a codex review."]);
  await r.fire();
  r.leadTurn(["Kepler handed in mi/km; I wait for the CLI fix, then the codex review."]);
  await r.answer({ lines: [], courses: [{ episode: 1, now: first, reason_quote: null }] });
  assert.ok(r.lastPrompt().includes(`Current course: ${first}`), "the queued turn is shown the course stored since");
  await r.answer({ lines: [], courses: [] });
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
    await r.answer({
      lines: [{ text: "Payments streams the parser.", sources: [1] }],
      courses: [{ episode: 1, now: "a streaming parser", reason_quote: null }],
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
    { text: "Payments starts the migration.", sources: [1] },
    { text: "Billing drafts the invoice export.", sources: [2] },
  ],
  courses: [
    { episode: 1, now: "the migration", reason_quote: null },
    { episode: 2, now: "the invoice export", reason_quote: null },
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
    lines: [{ text: "Payments starts the migration.", sources: [1] }],
    courses: [SET],
  });
  await r.end();
  assert.equal(r.scribe.sends.length, 1, "the queued turn goes to the same narrator");
  assert.equal(r.scribe.sends[0].seat, "scribe-1");
  assert.match(r.lastPrompt(), /## Episode 1: Billing/);
  await r.answer({
    lines: [{ text: "Billing drafts the invoice export.", sources: [1] }],
    courses: [{ episode: 1, now: "the invoice export", reason_quote: null }],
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
      lines: [{ text: "Payments starts the migration.", sources: [1] }],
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
    lines: [{ text: "Payments streams the parser.", sources: [1] }],
    courses: [{ episode: 1, now: "a streaming parser", reason_quote: null }],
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
    lines: [{ text: "Payments starts the migration.", sources: [1] }],
    courses: [SET],
  };
  await assert.rejects(r.timeline.narrate("scribe-1", late), (error) => error instanceof TimelineRefused);
  await r.narrate({
    lines: [{ text: "Payments runs the migration.", sources: [1] }],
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
    lines: [{ text: "Payments starts the migration.", sources: [1] }],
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
    lines: [{ text: "Payments runs the migration.", sources: [1] }],
    courses: [],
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
    lines: [{ text: "Payments starts the migration.", sources: [1] }],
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
    lines: [{ text: "Payments runs the migration.", sources: [1] }],
    courses: [],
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

test("a field the narrator's tool does not name is ignored, at any level of its answer: the answer is taken as it would be without it", async () => {
  const schema = tools.tools.seatwork_narrate.inputSchema;
  const items = (key: "lines" | "courses") => schema.properties[key].items.properties;
  /** A field name none of these is, made from them. */
  const unnamed = (names: object) => `${Object.keys(names).join("_")}_x`;
  for (const names of [schema.properties, items("lines"), items("courses")])
    assert.ok(!Object.hasOwn(names, unnamed(names)));
  const r = room();
  r.leadTurn(["I dropped the cache; it was too slow."]);
  await r.fire();
  const line = { text: "Payments dropped the cache.", sources: [1] };
  await r.answer({
    lines: [{ ...line, [unnamed(items("lines"))]: "it was too slow" }],
    courses: [{ ...SET, [unnamed(items("courses"))]: true }],
    [unnamed(schema.properties)]: [{ episode: 1 }],
  });
  assert.deepEqual(
    linesOf(r).map((one) => (one.kind === "course" ? told(one, [SET.now]) : one.text)),
    [line.text, SET.now],
  );
});

test("a reason_quote left empty is no reason: the answer is taken", async () => {
  const r = room();
  r.leadTurn(["I split the importer in two."]);
  await r.fire();
  await r.answer({
    lines: [{ text: "Payments split the importer in two.", sources: [1] }],
    courses: [{ episode: 1, now: "two importers", reason_quote: "" }],
  });
  assert.deepEqual(
    linesOf(r).map((line) => (line.kind === "course" ? told(line, ["two importers"]) : line.text)),
    ["Payments split the importer in two.", "two importers"],
  );
});

test("a course entry is its episode and the course it sets or changes; an episode that changes none gives none", async () => {
  const r = room();
  r.course("the parser in two passes");
  r.leadTurn(["We stream the parser now."]);
  r.leadTurn(["The streaming parser reads the first file."]);
  await r.fire();
  await r.answer({ lines: [], courses: [{ episode: 1, now: "a streaming parser", reason_quote: "" }] });
  assert.deepEqual(courseLines(r, ["a streaming parser"]), [["a streaming parser", "store"]]);
});

test("an objection holds only on a mail of its episode: one elsewhere or the Lead's own is refused, and one the Lead never answered is open", async () => {
  const r = room();
  r.course("the cache in front of the store");
  const doubt = r.mail(
    "peer-1",
    ["lead-1"],
    "DECISION_NEEDED: the cache",
    "I doubt the cache holds under load; measure first?",
  );
  const own = r.mail("lead-1", ["peer-1"], "the cache stays", "We keep it.");
  r.leadTurn(["We keep the cache; the load test can wait."]);
  await r.fire();
  const objections = [
    { episode: 1, mail: `m${doubt.id}`, what: "Turing doubts the cache holds under load.", outcome: "set aside" },
  ];
  await assert.rejects(
    r.narrate({
      lines: [],
      courses: [],
      objections: [
        ...objections,
        { episode: 1, mail: "m1", what: "Hopper objects to the cache.", outcome: "open" },
        { episode: 1, mail: `m${own.id}`, what: "Payments doubts itself.", outcome: "taken" },
      ],
    }),
    (error: Error) => {
      assert.match(error.message, /objections\[1\]: m1 is no mail of episode 1/);
      assert.match(error.message, new RegExp(`objections\\[2\\]: m${own.id} is the Lead's own mail`));
      assert.doesNotMatch(error.message, /objections\[0\]/);
      return true;
    },
  );
  await r.answer({ lines: [], courses: [], objections });
  assert.deepEqual(
    linesOf(r).map((line) => [line.kind, line.tier, line.sources]),
    [["objection", "now", [`mail:${doubt.id}#0`]]],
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
    lines: [{ text: "Payments finished the first pass.", sources: [1] }],
    courses: [],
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
    courses: [],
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

test("a review may be an objection: the narrator's objection on a review mail is kept as an objection line, with its outcome", async () => {
  const r = room({ mode: "on" });
  r.course("the parser in two passes");
  const review = (title: string, body: string) =>
    r.mail("peer-2", ["lead-1"], `REVIEW from peer [Peer:review] ${title}`, body, { signal: "REVIEW" });
  const mustChange = review("the -40 fix", "Must change first: valid negatives are still dropped.");
  const notYet = review("the guard", "NOT YET: the test leans on internals.");
  r.now += 1000;
  r.mail("lead-1", ["peer-1"], "REJECT: the -40 fix", "Valid negatives are still dropped.");
  r.leadTurn(["I sent the -40 fix back and accept the guard."]);
  await r.fire();
  await r.answer({
    lines: [],
    courses: [],
    objections: [
      {
        episode: 1,
        mail: `m${mustChange.id}`,
        what: "Hopper said valid negatives are still dropped.",
        outcome: "taken",
      },
      { episode: 1, mail: `m${notYet.id}`, what: "Hopper said the test leans on internals.", outcome: "set aside" },
    ],
  });
  assert.deepEqual(
    linesOf(r)
      .filter((line) => line.kind === "objection")
      .map((line) => [line.sources, line.tier]),
    [
      [[`mail:${mustChange.id}#0`], "store"],
      [[`mail:${notYet.id}#0`], "now"],
    ],
  );
});

test("an episode gives each step of the Lead's turn its place and each mail its time", async () => {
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
});

/** A Lead's work closes: a turn whose line the Supervisor never saw, then a DONE delivered to it from a turn whose line it never saw either. */
async function closesWork(r: ReturnType<typeof room>, seat: string, name: string, delivered = true): Promise<void> {
  r.leadTurn([`${name} finished step 1.`], undefined, null, undefined, seat);
  await r.fire();
  await r.answer({
    lines: [{ text: `${name} finished step 1.`, sources: [1] }],
    courses: [],
  });
  const done = r.mail(seat, ["sup-1"], `DONE: the ${name} work`, "Merged; the tests pass.");
  if (!delivered) r.hold(done);
  r.leadTurn([`${name} merged its work.`], undefined, done, { to: ["sup-1"], closes: true }, seat);
  await r.fire();
  await r.answer({
    lines: [{ text: `${name} merged its work.`, sources: [1] }],
    courses: [],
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
      lines: steps.map((text, i) => ({ text, sources: [i + 1] })),
      courses: [],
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

test("a digest of digestLines lines each as long as a line may be goes to the Supervisor as one mail, whole, as the room's mail engine hands a body", async () => {
  const engine = engineOver({});
  const r = room({ mode: "on" }, { whole: (body) => engine.showsWhole(body) });
  r.running.add("lead-1");
  const texts: string[] = [];
  while (texts.length < POLICY.digestLines) {
    const steps = Array.from({ length: bounds.linesMost }, () => {
      const head = `Payments did step ${(stepsDone += 1)} `;
      return head + "x".repeat(bounds.lineChars - head.length);
    });
    r.leadTurn(steps);
    await r.fire();
    await r.answer({ lines: steps.map((text, i) => ({ text, sources: [i + 1] })), courses: [] });
    texts.push(...steps);
  }
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  await r.timeline.tick();
  engine.close();
  assert.equal(r.posted.length, 1);
  for (const text of texts) assert.ok(r.posted[0].body.includes(text), `the digest lacks a line of ${text.length}`);
});

test("a Lead's first course after new work came to it from above is mailed at once, below digestLines; a change of course it reads later is not", async () => {
  const r = room({ mode: "on" });
  r.leadTurn(["We parse in two passes."]);
  await r.fire();
  await r.answer({
    lines: [{ text: "Payments planned the parser.", sources: [1] }],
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
    courses: [{ episode: 1, now: "a streaming parser", reason_quote: null }],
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
    courses: [{ episode: 1, now: "the exporter", reason_quote: null }],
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

test("no digest goes with nothing waiting, nor while its turn runs; in shadow one is only recorded (the real project, m235)", async () => {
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

test("a digest holds the lines of every open Lead, a step whose DONE reached the Supervisor among them: no closing report is taken to have told what came before it", async () => {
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
    lines: [{ text: "Payments started the exporter.", sources: [1] }],
    courses: [],
  });
  r.leadTurn(["Search indexes the first shard."], undefined, null, undefined, "lead-2");
  await r.fire();
  await r.answer({
    lines: [{ text: "Search indexed the first shard.", sources: [1] }],
    courses: [],
  });
  await closesWork(r, "lead-3", "Export", false);
  r.now += POLICY.digestMinutes * 60_000;
  await r.timeline.tick();
  assert.equal(r.posted.length, 1);
  const { body } = r.posted[0];
  for (const text of [
    "Payments finished step 1.",
    "Payments started the exporter.",
    "Search indexed the first shard.",
    "Export finished step 1.",
  ])
    assert.ok(body.includes(text), `the digest lacks: ${text}`);
});

test("lines a digest showed wake no one and are in no later digest, nor shown again by a read; a wake that goes carries the lines waiting with it, so no digest follows it", async () => {
  const r = room({ mode: "on" });
  r.course("the parser in two passes");
  r.timeline.act("sup-1", { do: "pace", seat: "lead-1", pace: "quiet", hours: 2 });
  const doubt = r.mail("peer-1", ["lead-1"], "the TTL", "The TTL is wrong and must change before merge.");
  r.leadTurn(["The TTL stays; the parser goes on in two passes."]);
  await r.fire();
  await r.answer({
    lines: [{ text: "Payments kept the TTL.", sources: [2] }],
    courses: [],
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
    courses: [],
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

test("the second live run's shape, 21 waiting lines with a reviewer's objection among the oldest, goes as one digest of all 21", async () => {
  const r = room({ mode: "on" });
  r.course("the parser in two passes");
  const review = r.mail(
    "peer-2",
    ["lead-1"],
    "REVIEW from peer [Peer:review] the -40 fix",
    "Must change first: valid negatives are still dropped.",
    { signal: "REVIEW" },
  );
  r.leadTurn(["I take Hopper's point and send the fix back."]);
  await r.fire();
  const what = "Hopper said valid negatives are still dropped.";
  await r.answer({
    lines: [],
    courses: [],
    objections: [{ episode: 1, mail: `m${review.id}`, what, outcome: "taken" }],
  });
  const texts = await worked(r, 20);
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  await r.timeline.tick();
  assert.equal(r.posted.length, 1);
  const { body } = r.posted[0];
  assert.equal(body.split("\n").filter((line) => line.startsWith("- L")).length, 21);
  assert.ok(body.includes(what) && texts.every((text) => body.includes(text)), "a waiting line was left out");
});

/** A turn of the Lead whose quiet report up still waits in the Supervisor's queue, narrated with `lines`, each resting on that report alone; the report. */
async function waitingReport(r: ReturnType<typeof room>, lines: readonly string[]): Promise<MailItem> {
  const words = `Payments reports its progress, part ${(stepsDone += 1)}.`;
  const report = r.mail("lead-1", ["sup-1"], "TURN ENDED: Payments", words);
  r.hold(report);
  r.leadTurn([words], undefined, report, { to: ["sup-1"], quiet: true });
  await r.fire();
  const item = Number(r.lastPrompt().match(/^\[(\d+)\] [^\n]*sent as its report/m)?.[1]);
  assert.ok(item, `the narrator was shown no report:\n${r.lastPrompt()}`);
  await r.answer({ lines: lines.map((text) => ({ text, sources: [item] })), courses: [] });
  return report;
}

test("a line its quiet report still waits to tell the Supervisor is in no digest: the digest beside it passes it and none points to it after; once the report expires unread, the line is the Supervisor's news, in one digest", async () => {
  const r = room({ mode: "on" });
  r.course("the parser in two passes");
  const told = await worked(r, POLICY.digestLines);
  const waiting = "Payments has a third of its parser cases passing.";
  const report = await waitingReport(r, [waiting]);
  r.now += POLICY.coalesceMinutes * 60_000;
  await r.timeline.tick();
  await r.timeline.tick();
  assert.equal(r.posted.length, 1, "no digest went");
  assert.ok(
    told.every((text) => r.posted[0].body.includes(text)),
    "a line the report does not tell was left out",
  );
  assert.ok(!r.posted[0].body.includes(waiting), "a line its waiting report tells was mailed");
  r.now += POLICY.digestMinutes * 60_000;
  await r.timeline.tick();
  await r.timeline.tick();
  assert.equal(r.posted.length, 1, "a line left waiting was mailed or pointed to again");
  // the report leaves the queue unread, as one expired: it will never tell the line
  r.queued.splice(
    r.queued.findIndex((one) => one.mail === report),
    1,
  );
  await r.timeline.tick();
  await r.timeline.tick();
  assert.equal(r.posted.length, 2, "the line its expired report would have told was not mailed");
  assert.ok(r.posted[1].body.includes(waiting), "the digest after the expiry lacks the line");
  assert.ok(!told.some((text) => r.posted[1].body.includes(text)), "a line the first digest showed was mailed again");
});

test("lines that wait for quiet reports hold back no line written after them: where a whole read of lines waits, the digest due goes as a pointer naming the reports by id with no line, and the lines past them reach the Supervisor in the next", async () => {
  const r = room({ mode: "on" });
  r.course("the parser in two passes");
  const waiting: string[] = [];
  const reports: MailItem[] = [];
  for (let n = 0; n < 34; n += 1) {
    const lines = Array.from({ length: bounds.linesMost }, (_, i) => `Payments waits on its report, ${n}.${i}.`);
    reports.push(await waitingReport(r, lines));
    waiting.push(...lines);
  }
  const told = await worked(r, POLICY.digestLines);
  r.now += POLICY.coalesceMinutes * 60_000;
  for (let pass = 0; pass < 4; pass += 1) await r.timeline.tick();
  // a pointer is the digest the timeline kept with no line
  const store = r.store();
  const pointer = r.posted.find((one) =>
    store.wakesByMail(one.id).some((wake) => wake.tier === "digest" && wake.lineIds.length === 0),
  );
  store.close();
  assert.ok(pointer, "no pointer went for the lines that all wait");
  for (const report of reports.slice(0, 2))
    assert.match(pointer.body, new RegExp(`\\bm${report.id}\\b`), `the pointer does not name m${report.id}`);
  const bodies = r.posted.map((one) => one.body).join("\n");
  assert.ok(
    told.every((text) => bodies.includes(text)),
    "a line written after the waiting ones never reached the Supervisor",
  );
  assert.ok(!waiting.some((text) => bodies.includes(text)), "a line its waiting report tells was mailed");
});

test("a turn of the Supervisor that opens while every line it has not seen waits for a quiet report carries no digest; one that opens with a line beside them carries that line alone", async () => {
  const r = room({ mode: "on" });
  r.course("the parser in two passes");
  const waiting = "Payments has a third of its parser cases passing.";
  await waitingReport(r, [waiting]);
  assert.equal(r.timeline.ridingAt("sup-1", true), null, "a digest of no line rode the opening");
  const [step] = await worked(r, 1);
  const rides = r.timeline.ridingAt("sup-1", true);
  assert.ok(rides?.line.includes(step), "the line the report does not tell did not ride the opening");
  assert.ok(!rides?.line.includes(waiting), "a line its waiting report tells rode the opening");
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

const MORE = "much to tell takes more lines, each resting on its own items, not a longer one";

test("the narrator's prompt states the bounds of a line and a course as the call checks them: a line past its bound is refused with its length, the bound and that more lines carry more, a course with its length and the bound; one at its bound is kept whole", async () => {
  const r = room();
  const line = (text: string) => ({ text, sources: [1] });
  const course = (now: string) => ({ episode: 1, now, reason_quote: null });
  const sized = (length: number) => `Payments ${"x".repeat(length - "Payments ".length)}`;
  r.leadTurn(["We go step by step."]);
  await r.fire();
  assert.ok(
    r
      .lastPrompt()
      .includes(
        `\nAt most ${bounds.linesMost} lines an episode, each at most ${bounds.lineChars} characters: ${MORE}; a course at most ${bounds.courseChars}.\n`,
      ),
    r.lastPrompt(),
  );
  await assert.rejects(
    r.narrate({ lines: [line(sized(bounds.lineChars + 1))], courses: [course(sized(bounds.courseChars + 1))] }),
    (error: Error) => {
      assert.match(
        error.message,
        new RegExp(`lines\\[0\\] is ${bounds.lineChars + 1} characters; at most ${bounds.lineChars}: ${MORE}`),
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

test("a Lead's DECISION_NEEDED sent up as its turn's report is a mail of its episode, its words shown once", async () => {
  const r = room();
  r.course("the parser in two passes");
  const final = "DECISION_NEEDED: keep sample beside ddof, or drop it? I recommend dropping it.";
  // the room posts the report before it tells the timeline of the turn
  const report = r.mail("lead-1", ["sup-1"], "DECISION_NEEDED from lead [Lead] parser", final, { needs: "decision" });
  r.leadTurn(["Step 2 waits on the owner.", final], undefined, report);
  await r.fire();
  assert.match(r.lastPrompt(), new RegExp(`mail m${report.id} from Payments`));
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
  const verdicts = async (count: number) => {
    for (let i = 0; i < count; i += 1) {
      r.mail("lead-1", ["peer-1"], `REJECT: sw-${i}`);
      r.mail("lead-2", ["peer-1"], `REJECT: sw-${i + 100}`);
    }
    await r.timeline.tick();
  };
  await verdicts(2);
  assert.equal(read({}).length, 4);
  await verdicts(30);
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
    lines: told.map((text, n) => ({ text: `Payments: ${text}`, sources: [n + 2] })),
    courses: [{ episode: 1, now: "a streaming parser", reason_quote: null }],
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
    courses: [],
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

/** A Lead's turn the record did not keep ends, carrying the steps a narration reads, a second after the clock, and who wrote its opening where it is the Lead's first. */
const unkeptTurn = (r: ReturnType<typeof room>, ref: string, entries: RecordEntry[], opener?: string) => {
  const startedAt = new Date(r.now).toISOString();
  r.now += 1000;
  const endedAt = new Date(r.now).toISOString();
  r.timeline.leadTurnEnded({
    seat: "lead-1",
    turns: [{ ref, startedAt, endedAt, entries, ...(opener ? { opener } : {}) }],
    startedAt,
    endedAt,
    report: null,
  });
};

test("a Lead's turn the record did not keep reaches the narrator from its own steps: its brief as its writer's to it, a long step cut with its length and no address, and a line on it neither marked cut nor sourced to the record", async () => {
  const r = room({ episodeChars: 1000 });
  unkeptTurn(
    r,
    "lead-1:u1",
    [
      { ordinal: 0, kind: "prompt", text: "Split the parser work in two." },
      { ordinal: 1, kind: "say", text: "x".repeat(5000) },
    ],
    "sup-1",
  );
  await r.fire();
  const prompt = r.lastPrompt();
  assert.match(prompt, /\[1\] step 0: Overseer's brief to Payments: Split the parser work in two\./);
  assert.match(prompt, /\[2\] step 1: Payments said: x{100,} \[truncated: 5000 chars\]$/m);
  assert.doesNotMatch(prompt, /see turn:/, "an unkept step has no address to open");
  await r.answer({ lines: [{ text: "Payments split the parser work.", sources: [1, 2] }], courses: [SET] });
  const line = linesOf(r).find((one) => one.kind === "narrated")!;
  assert.equal(line.truncated, false, "nothing kept was cut");
  assert.deepEqual(
    line.sources.filter((source) => source.startsWith("turn:")),
    [],
    "no source points into a record that holds nothing",
  );
});

test("a turn the record did not keep, left unnarrated by an outage, is counted in the line that says the timeline is back, which names only what the record keeps", async () => {
  const r = room({ mode: "on" }, { startFails: "the provider is down" });
  unkeptTurn(r, "lead-1:u1", [{ ordinal: 0, kind: "say", text: "I split the work in two." }]);
  await r.fire();
  r.scribe.failing = null;
  r.leadTurn(["The migration runs."]);
  await r.fire();
  await r.answer({ lines: [], courses: [SET] });
  const back = linesOf(r).find((line) => line.kind === "back")!;
  assert.match(back.text, /timeline back at \d\d:\d\d; 1 turn was not narrated/);
  assert.deepEqual(back.sources, [], "an unkept step's address opens nothing");
});

test("a line is known to the seats that know every item it rests on: one on the Supervisor's mail alone is its, one that also rests on a step of a turn the record did not keep is not", async () => {
  const r = room({ mode: "on" });
  r.mail("sup-1", ["lead-1"], "Check the parser before the release.");
  unkeptTurn(r, "lead-1:u1", [
    { ordinal: 0, kind: "say", text: "I found the parser bug." },
    { ordinal: 1, kind: "say", text: "I fixed it." },
  ]);
  await r.fire();
  assert.match(r.lastPrompt(), /\[1\] step 0: Payments said: I found the parser bug\.\n/);
  assert.match(r.lastPrompt(), /\[3\] [^\n]* mail m\d+ from Overseer \(supervisor\) to Payments: Check the parser/);
  await r.answer({
    lines: [
      { text: "The Supervisor asked for a parser check.", sources: [3] },
      { text: "Payments found the parser bug it was asked to check.", sources: [1, 3] },
    ],
    courses: [SET],
  });
  const lines = linesOf(r).filter((line) => line.kind === "narrated");
  const known = (text: string) => lines.find((line) => line.text.startsWith(text))!.knownTo;
  assert.ok(known("The Supervisor asked").includes("sup-1"), "the Supervisor's own mail is known to it");
  assert.ok(!known("Payments found").includes("sup-1"), "the Supervisor was told nothing of the unkept step");
});

test("a digest whose mail could not be posted leaves its lines owed: the next pass sends them", async () => {
  const r = room({ mode: "on" });
  r.course("the parser in two passes");
  const [text] = await worked(r, 1);
  r.now = Date.parse(linesOf(r)[0].at) + POLICY.digestMinutes * 60_000;
  r.posts.failing = 1;
  await r.timeline.tick();
  assert.equal(r.posts.failing, 0, "no post was tried");
  assert.equal(r.posted.length, 0);
  await r.timeline.tick();
  assert.equal(r.posted.length, 1, "the lines of a digest not posted were not sent again");
  assert.ok(r.posted[0].body.includes(text));
});

test("a wake whose mail could not be posted leaves its lines owed: the next pass wakes with them", async () => {
  const r = room({ mode: "on" });
  r.seats.set("hq-1", HQ);
  overdue(r, 1);
  await r.timeline.tick();
  r.now += POLICY.coalesceMinutes * 60_000;
  r.posts.failing = 1;
  await r.timeline.tick();
  assert.equal(r.posts.failing, 0, "no wake was tried");
  assert.equal(r.posted.length, 0);
  await r.timeline.tick();
  assert.equal(r.posted.length, 1, "the lines of a wake not posted woke no one again");
  assert.match(r.posted[0].body, /to HQ has waited/);
});

/** How many of the mails the timeline posted tell `text`. */
const postedWith = (r: ReturnType<typeof room>, text: string) =>
  r.posted.filter((one) => one.body.includes(text)).length;

/** A room whose reader is handed one narrated line whole per mail, two such lines due in a digest. */
async function twoDigestLines() {
  const r = room({ mode: "on" }, { whole: (body) => (body.match(/did step/g) ?? []).length <= 1 });
  r.course("the parser in two passes");
  const texts = await worked(r, 2);
  r.now = Date.parse(linesOf(r)[0].at) + POLICY.digestMinutes * 60_000;
  return { r, texts };
}

/** The minute's pass, `n` times, a digest's wait apart. */
async function laterPasses(r: ReturnType<typeof room>, n = 3): Promise<void> {
  for (let pass = 0; pass < n; pass += 1) {
    r.now += POLICY.digestMinutes * 60_000;
    await r.timeline.tick();
  }
}

test("two passes asked at once mail each digest line once: where the first one's mail could not be posted, its line reaches the Supervisor by a later pass", async () => {
  const sent = await twoDigestLines();
  await Promise.all([sent.r.timeline.evaluate(ROOT), sent.r.timeline.evaluate(ROOT)]);
  await laterPasses(sent.r);
  for (const text of sent.texts) assert.equal(postedWith(sent.r, text), 1, `"${text}" was not mailed once`);

  const failed = await twoDigestLines();
  failed.r.posts.failing = 1;
  await Promise.all([failed.r.timeline.evaluate(ROOT), failed.r.timeline.evaluate(ROOT)]);
  assert.equal(failed.r.posts.failing, 0, "no post was tried");
  await laterPasses(failed.r);
  for (const text of failed.texts) assert.equal(postedWith(failed.r, text), 1, `"${text}" was not mailed once`);
});

test("a pass asked while a wake waits on its post runs after it: where that wake could not be posted, its line and the next wake the Supervisor once, by a later pass", async () => {
  const r = room({ mode: "on" });
  r.seats.set("hq-1", HQ);
  r.timeline.act("sup-1", { do: "pace", seat: "Payments", pace: "close", hours: 2 });
  let posted!: () => void;
  r.posts.held = new Promise((done) => (posted = done));
  r.posts.failing = 1;
  overdue(r, 1);
  const first = r.timeline.tick();
  while (r.posts.tried === 0) await new Promise((done) => setImmediate(done));
  overdue(r, 2);
  const second = r.timeline.tick();
  for (let turn = 0; turn < 5; turn += 1) await new Promise((done) => setImmediate(done));
  posted();
  await Promise.all([first, second]);
  r.posts.held = null;
  await laterPasses(r);
  for (const n of [1, 2]) assert.equal(postedWith(r, `which host ${n}`), 1, `the line of ask ${n} did not wake once`);
});

test("a digest that rides on a turn of the Supervisor while a mailed digest waits on its post, which then fails, leaves the mailed digest's line owed and its own not mailed again", async () => {
  const { r, texts } = await twoDigestLines();
  const [first, second] = texts;
  let posted!: () => void;
  r.posts.held = new Promise((done) => (posted = done));
  r.posts.failing = 1;
  const mailing = r.timeline.evaluate(ROOT);
  const riding = r.timeline.ridingAt("sup-1", true);
  assert.ok(riding && riding.line.includes(second) && !riding.line.includes(first), riding?.line);
  riding.told();
  posted();
  await mailing;
  r.posts.held = null;
  await laterPasses(r);
  assert.equal(postedWith(r, first), 1, "the line of the digest not posted was not mailed once");
  assert.equal(postedWith(r, second), 0, "the line that rode was mailed again");
});
