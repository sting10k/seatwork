import { ROOM_HOME, shipSql } from "./support/room";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Timeline, type SeatInfo, type TimelinePolicy } from "../server/timeline/index";
import { TimelineStore, type Line } from "../server/timeline/store";
import type { MailItem, RecordEntry } from "../server/timeline/episodes";
import type { FactEvent } from "../server/timeline/facts";
import linux from "./support/replay/linux-194.json";
import windows from "./support/replay/windows-194.json";

/** Two live runs of 1.9.4 replayed through the timeline: their mail, the Lead's turns, the room's facts and the narrator's lines, in their order and at their times, and the wakes the Supervisor gets. */

shipSql();

const POLICY: TimelinePolicy = {
  ...JSON.parse(readFileSync(join(__dirname, "..", "paseo", "policy.json"), "utf8")).timeline,
  mode: "on",
};
const ROOT = "/work/demo";
const TAIL_MS = 20 * 60_000;

/** A mail of a run: `delivered` when it reached each seat of `to`, null where it never did; `re` the mail it answers. */
interface RunMail {
  id: number;
  at: string;
  sender: string;
  to: string[];
  delivered: (string | null)[];
  signal: string;
  subject: string;
  needs: string;
  re: number | null;
  body: string;
}

/** A turn of the run's Lead: the steps a narration reads, its last say being its final message. */
interface RunTurn {
  ref: string;
  startedAt: string;
  endedAt: string;
  entries: RecordEntry[];
}

/** A fact the room noted of a seat's work, as it calls the timeline. */
interface RunNoted {
  line: number;
  at: string;
  seat: string;
  event: string;
  text: string;
  sources: string[];
  knownTo: string[];
}

/** A line the narrator wrote, by the live line id: what it rests on and, for a course, what it stated and the turn it was of. */
interface RunLine {
  line: number;
  kind: string;
  sources: string[];
  text: string;
  now?: string;
  turn?: string;
  mail?: string;
}

/** A live run as its fixture holds it; `live` the lines it kept and the line ids of each wake it sent. */
interface Run {
  watcher: string;
  lead: string;
  seats: { seat: string; name: string; role: string; parent: string | null }[];
  pace: { at: string; seat: string; pace: string; hours: number };
  mails: RunMail[];
  turns: RunTurn[];
  noted: RunNoted[];
  narration: RunLine[];
  live: { lines: number; wakes: number[][] };
}

/** What a replay left: the wakes the Supervisor was sent, each when and with its lines, every line kept, and the narrator's lines it never got to say. */
interface Replayed {
  wakes: { at: string; lines: Line[] }[];
  lines: Line[];
  unsaid: number[];
}

/** Lets the promises a step started run out. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** Plays a run through the timeline, the clock moved event by event, the room's minute tick between, and the narrator answering each prompt with the run's lines whose sources it shows, a reported turn's last words found as its report mail where they are not shown as a step. */
async function replay(run: Run, name: string): Promise<Replayed> {
  const home = join(ROOM_HOME, `replay-${name}`);
  rmSync(home, { recursive: true, force: true });
  mkdirSync(home, { recursive: true });
  const ms = (at: string) => Date.parse(at);
  const seats = new Map<string, SeatInfo>(run.seats.map((one) => [one.seat, { ...one, project: ROOT, open: true }]));
  const turns = new Map(run.turns.map((turn) => [turn.ref, turn]));
  const posted = new Map(run.mails.map((mail) => [mail.id, mail]));
  const reportOf = new Map<string, string>();
  const reportIds = new Map<string, number>();
  for (const turn of run.turns) {
    const last = turn.entries.findLast((entry) => entry.kind === "say");
    const report = run.mails.find((mail) => mail.sender === run.lead && last && mail.body === last.text);
    if (!last || !report) continue;
    reportOf.set(`turn:${turn.ref}#${last.ordinal}`, `mail:${report.id}#0`);
    reportIds.set(turn.ref, report.id);
  }
  let now = ms(run.pace.at);
  const timers: { due: number; run: () => void }[] = [];
  const wakeMails: { to: string; subject: string; id: number }[] = [];
  const prompts: string[] = [];
  let answered = 0;
  let nextId = 100_000;
  const visible = () => run.mails.filter((mail) => ms(mail.at) <= now);
  const item = (mail: RunMail): MailItem => ({
    id: mail.id,
    at: mail.at,
    sender: mail.sender,
    senderRole: seats.get(mail.sender)?.role ?? "system",
    signal: mail.signal,
    subject: mail.subject,
    body: mail.body,
    needs: mail.needs,
    to: mail.to,
  });
  const reachedAt = (mail: RunMail, seat: string) => {
    const at = mail.delivered[mail.to.indexOf(seat)];
    return at ? ms(at) : null;
  };
  const timeline = new Timeline({
    policy: () => POLICY,
    log: () => {},
    busyTimeoutMs: 1000,
    now: () => new Date(now),
    later: (wait, run) => {
      const timer = { due: now + wait, run };
      timers.push(timer);
      return () => void timers.splice(timers.indexOf(timer), 1);
    },
    homeOf: (root) => (root === ROOT ? home : null),
    projectName: () => "demo",
    projects: () => [ROOT],
    registered: () => [ROOT],
    projectsNamed: () => [ROOT],
    seat: (id) => seats.get(id) ?? null,
    seatsOf: () => [...seats.values()],
    running: () => false,
    record: (_root, ref) => turns.get(ref)?.entries ?? [],
    mail: {
      closedTo: () => null,
      heir: () => null,
      replaced: () => [],
      reached: (_root, id) => {
        const mail = posted.get(id);
        const at = (seat: string) => (mail ? reachedAt(mail, seat) : null);
        return {
          reached: (mail?.to ?? []).filter((seat) => (at(seat) ?? Infinity) <= now),
          waiting: (mail?.to ?? []).filter((seat) => (at(seat) ?? -Infinity) > now),
        };
      },
      received: (seat, afterMs, untilMs) =>
        visible()
          .filter((mail) => {
            const at = mail.to.includes(seat) ? reachedAt(mail, seat) : null;
            return at !== null && at > afterMs && at <= untilMs;
          })
          .map(item),
      waiting: (seat) =>
        visible()
          .filter((mail) => mail.to.includes(seat) && (reachedAt(mail, seat) ?? Infinity) > now)
          .map(item),
      sent: (seat, afterId) =>
        visible()
          .filter((mail) => mail.sender === seat && mail.id > afterId)
          .map(item),
      asks: () => [],
      after: (_root, afterId) =>
        visible()
          .filter((mail) => mail.id > afterId)
          .map(item),
      posted: (_root, afterId, before) =>
        visible()
          .filter((mail) => mail.id > afterId && mail.at <= before)
          .map((mail) => ({ ...item(mail), answered: visible().some((one) => one.re === mail.id) })),
      post: async (to, subject) => {
        wakeMails.push({ to, subject, id: (nextId += 1) });
        return nextId;
      },
      withdraw: () => false,
    },
    held: () => null,
    scribe: {
      model: () => ({ provider: "claude-scribe", model: "claude-haiku-5-5" }),
      refused: () => null,
      seatOf: () => "scribe-1",
      start: async (input) => {
        prompts.push(input.prompt);
        return "scribe-1";
      },
      send: async (_seat, text) => void prompts.push(text),
      archive: async () => {},
      alive: async () => true,
      narrators: () => [],
    },
  });
  const unsaid = new Set(run.narration.map((line) => line.line));
  /** The narrator's answer to a prompt: each run line whose sources it shows in one episode, the course of each episode's turn, and the asks. */
  const answerTo = (prompt: string): string => {
    const numbers = new Map<string, { episode: number; n: number }>();
    const episodeTurns: (string | null)[] = [];
    const shownCourses: (string | null)[] = [];
    for (const row of prompt.split("\n")) {
      if (row.startsWith("## Episode ")) episodeTurns.push(null);
      if (row.startsWith("Current course: ")) {
        const shown = row.slice("Current course: ".length);
        shownCourses.push(shown.startsWith("none recorded yet") ? null : shown);
      }
      const episode = episodeTurns.length - 1;
      const span = /from (\d\d:\d\d:\d\d) to (\d\d:\d\d:\d\d)/.exec(row);
      if (span && episodeTurns[episode] === null)
        episodeTurns[episode] =
          run.turns.find((turn) => turn.startedAt.slice(11, 19) === span[1] && turn.endedAt.slice(11, 19) === span[2])
            ?.ref ?? null;
      const shown = /^\[(\d+)\] (?:\d\d:\d\d:\d\d mail m(\d+)|step (\d+):)/.exec(row);
      if (!shown) continue;
      const address = shown[2] ? `mail:${shown[2]}#0` : `turn:${episodeTurns[episode]}#${shown[3]}`;
      numbers.set(address, { episode, n: Number(shown[1]) });
    }
    const lines = [];
    const asks = [];
    for (const line of run.narration) {
      if (!unsaid.has(line.line) || line.kind === "course") continue;
      const at = line.sources.map((source) => numbers.get(source) ?? numbers.get(reportOf.get(source) ?? source));
      if (at.some((one) => !one) || new Set(at.map((one) => one!.episode)).size !== 1) continue;
      unsaid.delete(line.line);
      if (line.kind === "ask") asks.push({ episode: at[0]!.episode + 1, mail: line.mail });
      else lines.push({ text: line.text, sources: at.map((one) => one!.n), reason_quote: null });
    }
    const courses = episodeTurns.map((ref, index) => {
      const course = run.narration.find((line) => line.kind === "course" && ref && line.turn === ref);
      if (!course) return { episode: index + 1, same: true };
      unsaid.delete(course.line);
      // the run's narrator changed the course whole: what it drops is all of the course shown
      const dropped = shownCourses[index];
      return { episode: index + 1, same: false, now: course.now, reason_quote: null, asked: null, dropped };
    });
    return JSON.stringify({ lines, courses, asks, objections: [] });
  };
  const events: { at: number; order: number; act: () => unknown }[] = [
    {
      at: ms(run.pace.at),
      order: 0,
      act: () =>
        timeline.act(run.watcher, { do: "pace", seat: run.pace.seat, pace: run.pace.pace, hours: run.pace.hours }),
    },
    ...run.mails.map((mail) => ({ at: ms(mail.at), order: 1, act: () => posted.get(mail.id) })),
    ...run.noted.map((fact) => ({
      at: ms(fact.at),
      order: 2,
      act: () => timeline.noted(fact.seat, fact.event as FactEvent, fact.text, fact.sources, fact.knownTo),
    })),
    ...run.turns.map((turn) => ({
      at: ms(turn.endedAt),
      order: 3,
      act: () =>
        timeline.leadTurnEnded({
          seat: run.lead,
          turns: [{ ref: turn.ref, startedAt: turn.startedAt, endedAt: turn.endedAt }],
          startedAt: turn.startedAt,
          endedAt: turn.endedAt,
          report: reportIds.get(turn.ref) ?? null,
        }),
    })),
  ].sort((a, b) => a.at - b.at || a.order - b.order);
  const end = events[events.length - 1].at + TAIL_MS;
  let tickAt = ms(run.pace.at) + 60_000;
  let next = 0;
  while (now <= end) {
    const due = timers.reduce((soonest, timer) => Math.min(soonest, timer.due), Infinity);
    const event = events[next]?.at ?? Infinity;
    now = Math.min(due, event, tickAt);
    if (now > end) break;
    if (now === event) await events[(next += 1) - 1].act();
    else if (now === due) {
      const ripe = timers.filter((timer) => timer.due <= now);
      for (const timer of ripe) timers.splice(timers.indexOf(timer), 1);
      for (const timer of ripe) timer.run();
    } else {
      await timeline.tick();
      tickAt += 60_000;
    }
    await settle();
    while (answered < prompts.length) {
      const prompt = prompts[answered];
      answered += 1;
      await timeline.narrate("scribe-1", JSON.parse(answerTo(prompt)));
      await timeline.scribeEnded("scribe-1", null, 1000, []);
      await settle();
    }
  }
  const store = new TimelineStore(join(home, "knowledge"), 1000, () => new Date(now));
  try {
    const mailed = wakeMails.filter((mail) => mail.to === run.watcher).map((mail) => store.wakesByMail(mail.id));
    assert.ok(
      mailed.every((rows) => rows.length > 0),
      "a mail went to the Supervisor that is no wake or digest",
    );
    const wakes = mailed.flat().filter((wake) => wake.tier === "now");
    return {
      wakes: wakes.map((wake) => ({ at: wake.at, lines: store.linesById(wake.lineIds) })),
      lines: store.lines({ limit: 1000 }),
      unsaid: [...unsaid],
    };
  } finally {
    timeline.close();
    store.close();
  }
}

/** How many lines of each kind. */
const kinds = (lines: readonly { kind: string }[]): Record<string, number> =>
  lines.reduce<Record<string, number>>((count, line) => ({ ...count, [line.kind]: (count[line.kind] ?? 0) + 1 }), {});

test("the Linux run of 1.9.4 replayed: every line the room still makes is kept again, and none of them wakes the Supervisor, where the run sent six wakes", async () => {
  const run = linux as Run;
  const replayed = await replay(run, "linux");
  assert.deepEqual(replayed.unsaid, [], "the narrator said every line of the run");
  assert.deepEqual(kinds(replayed.lines), { ask: 1, course: 4, fact: 14, narrated: 42 });
  assert.equal(run.live.wakes.length, 6);
  assert.deepEqual(
    replayed.wakes.map((wake) => wake.lines.map((line) => line.text)),
    [],
    "each line that shows the work going other than Ohm said was told to the Supervisor by mail, or settled",
  );
});

test("the Windows run of 1.9.4 replayed: none of its six wakes is left", async () => {
  const run = windows as Run;
  const replayed = await replay(run, "windows");
  assert.deepEqual(replayed.unsaid, [], "the narrator said every line of the run");
  assert.deepEqual(kinds(replayed.lines), { fact: 13, course: 3, narrated: 31 });
  assert.equal(run.live.wakes.length, 6);
  assert.deepEqual(
    replayed.wakes.map((wake) => wake.lines.map((line) => line.text)),
    [],
  );
});
