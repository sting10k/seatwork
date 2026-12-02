import { PROJECT, registerProject } from "./support/room";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { turnOf, type SeatStart, type TestSeat } from "./support/seats";
import { TimelineStore } from "../server/timeline/store";
import { REGISTRY_LOG } from "../server/paths";
import { until } from "./support/until";

/** What the narrator is given of a Lead's work, through the room's turn end and its minute's pass, with episodes gathered for batchSeconds: a Lead's turns as it comes to rest, whatever their outcome, and a report from below as it comes. */

const LIMIT = "You've hit your session limit · resets 10:10pm (Asia/Ho_Chi_Minh)";

const {
  agents,
  call,
  context,
  endTurn,
  fails,
  inBackground,
  interrupted,
  restart,
  seat,
  startsSeats,
  turnEnds,
  typed,
} = pluginRoom(["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "codex-scribe"], {
  policy: (policy) => Object.assign(policy.timeline, { mode: "on", batchSeconds: 60 }),
  timers: "timeouts",
});

/** One test's project: the folder its narrators work in, and the room's record of the turns it gave them, read to know what a move of the clock set going there has happened. */
interface Desk {
  folder: string;
  kept: TimelineStore;
}

const desks: Desk[] = [];
after(() => desks.forEach((desk) => desk.kept.close()));

/** The turns the room keeps for the desk's narrator, each as queued for its batch or sent in a prompt. */
const keptFor = (desk: Desk): string =>
  JSON.stringify(desk.kept.waiting(100).map((row) => [row.id, row.sent?.job ?? null]));

/** Whether the room keeps a prompt to the desk's narrator as sent: the app has it or is taking it, on the app's time, which the room's clock moving on would cut. */
const sentFor = (desk: Desk): boolean => desk.kept.waiting(100).some((row) => row.sent !== null);

/** The starts the app made since a test first let the narrator start, every test's narrators among them. */
let starts: SeatStart[] | null = null;

/** Has the app start the narrator as a seat of the room when the timeline asks for one (`startsSeats`): a start is kept by its key, as the fork keeps it, so a start asked again under its key is the same start. */
function narratorStarts(): void {
  starts ??= startsSeats();
}

/** Each narrator the room started in the desk's folder, oldest first, once it stands. */
const narrators = (desk: Desk): TestSeat[] =>
  (starts ?? []).flatMap((one) => (one.cwd === desk.folder && one.seat ? [one.seat] : []));

/** Waits for every narrator start under way to end, its prompt given. */
const startsEnded = () => until("the end of a narrator's start", () => !starts?.some((one) => !one.seat && !one.error));

/** Every prompt the desk's narrators were given, oldest first. */
const given = (desk: Desk): string[] =>
  (starts ?? []).flatMap((one) => (one.cwd === desk.folder && one.seat ? [one.request.prompt, ...one.seat.inbox] : []));

/** The room's clock moves on `count` minutes while no narrator start is under way, as a start ends on the app's answer, not on the room's clock; what the minutes set going is waited on where a test claims it. */
async function minutesPass(count = 1): Promise<void> {
  await startsEnded();
  for (let minute = 0; minute < count; minute += 1) mock.timers.tick(60_000);
}

/** The room's clock moves on a minute, once what the last set going for the desk has happened: a turn its pass gave the narrator is kept, a batch that fell due is sent, or a prompt came. */
async function minuteFor(desk: Desk, seen: number): Promise<void> {
  const before = keptFor(desk);
  await minutesPass();
  await until("the minute's work for the narrator", () => given(desk).length > seen || keptFor(desk) !== before);
}

/** The prompts the desk was given since `seen` of them, once the first of them came, the room's clock moving on minute by minute until the room sent it, at most `minutes`. */
async function promptsAfter(desk: Desk, seen: number, minutes = 3): Promise<string[]> {
  for (let minute = 0; minute < minutes && given(desk).length <= seen && !sentFor(desk); minute += 1)
    await minuteFor(desk, seen);
  await until("a prompt to the narrator", () => given(desk).length > seen);
  return given(desk).slice(seen);
}

/** The desk's narrator answers the prompt it was given last with `lines` and ends its turn. */
async function answered(desk: Desk, lines: object[] = []): Promise<void> {
  const narrator = narrators(desk).at(-1)!;
  await narrator.call("seatwork_narrate", { lines, courses: [] });
  await turnEnds(narrator, "Narrated.");
}

/** Every prompt the desk is given from now until one holds `last`, each answered as it comes. */
async function everyPrompt(desk: Desk, last: string): Promise<string[]> {
  const seen = given(desk).length;
  while (!(await promptsAfter(desk, given(desk).length)).some((prompt) => prompt.includes(last))) await answered(desk);
  return given(desk).slice(seen);
}

/** How many of the prompts hold `word`. */
const holding = (prompts: readonly string[], word: string): number =>
  prompts.filter((prompt) => prompt.includes(word)).length;

/** The prompts as a failed assertion shows them. */
const shown = (prompts: readonly (string | undefined)[]): string =>
  `\n--- the prompts held:\n${prompts.join("\n--- next prompt:\n") || "(none)"}`;

/** Asserts how many prompts came, showing them when the count is wrong. */
function count(prompts: readonly string[], expected: number, why: string): void {
  assert.equal(prompts.length, expected, `${why}${shown(prompts)}`);
}

/** Asserts the prompt holds each word, showing it when one is missing. */
function holds(prompt: string | undefined, words: readonly string[], why: string): void {
  for (const word of words) assert.ok(prompt?.includes(word), `${why}: ${word}${shown([prompt])}`);
}

/** A turn of a seat begins. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** What a Lead said in a turn, as the turn's items. */
const saying = (...texts: string[]) => texts.map((text) => ({ type: "assistant_message", text }));

/** Where each turn's steps begin in a prompt, oldest first. */
const turnHeads = (prompt: string): number[] =>
  [...prompt.matchAll(/^.*step by step in the order taken:$/gm)].map((head) => head.index);

/** The number an item holding `text` is shown under in a prompt. */
const itemNumber = (prompt: string, text: string): number => {
  const line = prompt.split("\n").find((one) => /^\[\d+\] /.test(one) && one.includes(text));
  assert.ok(line, `no item holds: ${text}${shown([prompt])}`);
  return Number(line.slice(1, line.indexOf("]")));
};

/** A project of its own for one test, so no test reads another's prompts: a Supervisor in it, a Lead under it with a course the narrator knows, and a Peer under the Lead. */
async function team(name: string): Promise<{ supervisor: TestSeat; lead: TestSeat; peer: TestSeat; desk: Desk }> {
  const root = `${PROJECT}-${name}`;
  const home = registerProject(root, name);
  const desk: Desk = { folder: join(home, "narrator"), kept: new TimelineStore(join(home, "timeline"), 1000) };
  desks.push(desk);
  const supervisor = await seat(`sup-${name}`, "claude-supervisor", null, "[Supervisor] demo", root);
  const lead = await seat(`lead-${name}`, "claude-lead", supervisor.agent.id, "[Lead] Docs", root);
  const peer = await seat(`peer-${name}`, "claude-peer", lead.agent.id, "[Peer] pages", root);
  desk.kept.setCourse(lead.agent.id, "the docs site", new Date().toISOString(), null);
  narratorStarts();
  return { supervisor, lead, peer, desk };
}

test("a Lead's turn that failed and the room tries again is given to the narrator with what it did, and the mail that opened it is not given again with the turn that works after it", async () => {
  const { supervisor, lead, peer, desk } = await team("failed");
  await supervisor.mail({ to: lead.agent.id, body: "Check the glossary hand-in.", needs: "nothing" });
  await startTurn(lead, "glossary");
  await lead.mail({ to: peer.agent.id, body: "Redo the glossary order.", needs: "nothing" });
  await endTurn(lead, [{ type: "assistant_message", text: "I read the glossary and sent it back." }], null, {
    kind: "failed",
    error: { message: LIMIT },
  });
  const failed = await promptsAfter(desk, 0);
  count(failed, 1, "the failed turn reached no narrator");
  holds(
    failed[0],
    ["Check the glossary hand-in.", "Redo the glossary order.", "I read the glossary and sent it back."],
    "the failed turn's episode lacks",
  );
  await answered(desk);

  await turnEnds(lead, "The glossary went back to its Peer.");
  const next = await promptsAfter(desk, 1);
  count(next, 1, "the turn that works after the failed one was not given once");
  holds(next[0], ["The glossary went back to its Peer."], "the turn that works lacks");
  assert.equal(
    holding(given(desk), "Check the glossary hand-in."),
    1,
    "the mail that opened the failed turn was told twice",
  );
  await answered(desk);
});

test("a Lead's turn that did nothing of its own, failed however often, is given to no narrator: the mail that opened it is told once, with the turn that works after it", async () => {
  const { supervisor, lead, desk } = await team("idle-failed");
  await supervisor.mail({ to: lead.agent.id, body: "Build the search page next.", needs: "nothing" });
  await fails(lead, LIMIT);
  await fails(lead, LIMIT);
  await minutesPass(3);
  await turnEnds(lead, "I built the search page.");
  // what is claimed not to come is read once the turn that works has come, which a prompt of the quiet minutes would go before
  const worked = await promptsAfter(desk, 0);
  holds(
    worked[0],
    ["I built the search page."],
    "a turn with nothing of its own, or a mail from above its Lead taken as a report from below, reached the narrator",
  );
  count(worked, 1, "the turn that works was not given once");
  holds(worked[0], ["Build the search page next.", "I built the search page."], "the turn that works lacks");
  assert.equal(holding(given(desk), "Build the search page next."), 1);
  await answered(desk);
});

test("a report from below reaches the narrator at the minute's pass while its Lead is in a turn, whether it opened that turn or waits for its end, and the Lead's turn after holds neither again", async () => {
  const { lead, peer, desk } = await team("in-turn");
  await turnEnds(peer, "The index page is written: twelve sections.");
  await startTurn(lead, "index");
  const opened = await promptsAfter(desk, 0);
  count(opened, 1, "the report that opened the Lead's turn waited for that turn's end");
  holds(opened[0], ["twelve sections"], "the report's episode lacks");
  await answered(desk);

  await turnEnds(peer, "The search page is written: four filters.");
  const waits = await promptsAfter(desk, 1);
  count(waits, 1, "the report waiting for the Lead's turn to end waited with it");
  holds(waits[0], ["four filters"], "the report's episode lacks");
  await answered(desk);

  await turnEnds(lead, "Both pages read well.");
  const turn = await promptsAfter(desk, 2);
  count(turn, 1, "the Lead's turn was not given once");
  holds(turn[0], ["Both pages read well."], "the Lead's turn lacks");
  assert.ok(
    !turn[0].includes("twelve sections") && !turn[0].includes("four filters"),
    `a report was told again${shown(turn)}`,
  );
  await answered(desk);
});

test("a report from below reaches the narrator at the minute's pass while its Lead is out of quota", async () => {
  const { lead, peer, desk } = await team("quota");
  await fails(lead, LIMIT);
  await turnEnds(peer, "The changelog page is written: nine releases.");
  const out = await promptsAfter(desk, 0);
  count(out, 1, "the report waited for a Lead out of quota");
  holds(out[0], ["nine releases"], "the report's episode lacks");
  await answered(desk);
});

test("a report the minute's pass gave while it opened its Lead's turn is not given again when that turn fails holding nothing, at the passes after or with the turn that works", async () => {
  const { lead, peer, desk } = await team("taken-failed");
  await turnEnds(peer, "The terms page is written: forty entries.");
  await startTurn(lead, "terms");
  count(await promptsAfter(desk, 0), 1, "the report was not given at the minute's pass");
  await answered(desk);
  await endTurn(lead, [], null, { kind: "failed", error: { message: LIMIT } });
  await minutesPass(3);
  await turnEnds(lead, "The terms page reads well.");
  // what is claimed not to come is read once the turn that works has come, which a prompt of the minutes before would go before
  const worked = await promptsAfter(desk, 1);
  assert.equal(
    holding(given(desk), "forty entries"),
    1,
    `the report was given again after a turn that held nothing${shown(given(desk))}`,
  );
  count(worked, 1, "the turn that works was not given once");
  holds(worked[0], ["The terms page reads well."], "the turn that works lacks");
  await answered(desk);
});

test("a report and the Lead's turn that answers it inside one batch go to the narrator in one prompt, the report first", async () => {
  const { lead, peer, desk } = await team("batch");
  await turnEnds(peer, "The about page is written: three photos.");
  await startTurn(lead, "about");
  // the minute's pass falls inside this minute, and the batch it starts gathers for a minute after it
  await minuteFor(desk, 0);
  await turnEnds(lead, "I sent the about page to review.");
  const one = await promptsAfter(desk, 0);
  count(one, 1, "the report and the turn went in two prompts");
  const report = one[0].indexOf("three photos");
  const answer = one[0].indexOf("I sent the about page to review.");
  assert.ok(report >= 0 && answer > report, `the report did not come before the turn that answered it${shown(one)}`);
  assert.match(one[0], /## Episode 2: /, "the report was told inside the Lead's turn");
  await answered(desk);
});

test("a restart between the minute's pass that gave a report and the Lead's turn that takes it tells the report once and loses nothing", async () => {
  const { supervisor, lead, peer, desk } = await team("restart");
  await turnEnds(peer, "The contact page is written: two forms.");
  await startTurn(lead, "contact");
  await minuteFor(desk, 0);
  await restart();
  // the Supervisor reads its timeline: opening the project there takes up what the last run left for the narrator, as the next minute's pass would
  await supervisor.call("seatwork_timeline", { do: "read" });
  const before = await promptsAfter(desk, 0);
  count(before, 1, "the report given before the restart was lost");
  holds(before[0], ["two forms"], "the report's episode lacks");
  await answered(desk);
  await turnEnds(lead, "The contact page checks out.");
  const after = await promptsAfter(desk, 1);
  count(after, 1, "the Lead's turn was not given once");
  holds(after[0], ["The contact page checks out."], "the Lead's turn lacks");
  assert.equal(
    holding(given(desk), "two forms"),
    1,
    `the report was told twice across the restart${shown(given(desk))}`,
  );
  await answered(desk);
});

test("a Lead archived after its turn took a report is given nothing of it again at the minute's passes that follow", async () => {
  const { supervisor, lead, peer, desk } = await team("archived");
  await turnEnds(peer, "The license page is written: one table.");
  await turnEnds(lead, "The license page is fine.");
  count(await promptsAfter(desk, 0), 1, "the Lead's turn was not given once");
  await answered(desk);
  await call("agent.archive.after", { agent: lead.agent, archivedAt: new Date().toISOString() }, context);
  await minutesPass(3);
  const next = await seat(
    "lead-archived-next",
    "claude-lead",
    supervisor.agent.id,
    "[Lead] Next",
    `${PROJECT}-archived`,
  );
  await turnEnds(next, "The credits page is fine.");
  // what is claimed not to come is read once the next Lead's turn has come, which a prompt of the passes before would go before
  const later = await promptsAfter(desk, 1);
  assert.equal(
    holding(given(desk), "one table"),
    1,
    `a report its turn told was told again once its Lead was archived${shown(given(desk))}`,
  );
  holds(later[0], ["The credits page is fine."], "the next Lead's turn lacks");
});

test("mail that comes to a Lead while its turn runs stands after that turn's steps", async () => {
  const { supervisor, lead, desk } = await team("during");
  await startTurn(lead, "intro");
  mock.timers.tick(1000);
  await supervisor.mail({ to: lead.agent.id, body: "Keep the intro short.", needs: "nothing" });
  await endTurn(lead, saying("I wrote the intro."), "intro");
  const told = await promptsAfter(desk, 0);
  count(told, 1, "the Lead's turn was not given once");
  const step = told[0].indexOf("I wrote the intro.");
  const mail = told[0].indexOf("Keep the intro short.");
  assert.ok(step >= 0 && mail > step, `the mail that came while the turn ran stood before its steps${shown(told)}`);
  await answered(desk);
});

test("a Lead's turn a STOP cut, and the turn the STOP opened a minute later, are given to the narrator once it comes to rest: the steps and sent mail of each under its own turn, a line from the later turn's step at that turn's time", async () => {
  const { supervisor, lead, peer, desk } = await team("stopped");
  await startTurn(lead, "sort");
  await minutesPass();
  await supervisor.mail({
    to: lead.agent.id,
    signal: "STOP",
    subject: "Stop the glossary",
    body: "Leave it as it is.",
  });
  await interrupted(lead, saying("I sorted the glossary terms."));
  const later = new Date().toISOString();
  await startTurn(lead, "after-stop");
  await lead.mail({ to: peer.agent.id, body: "Leave the glossary index alone.", needs: "nothing" });
  mock.timers.tick(60_000);
  await endTurn(lead, saying("I left the index as it was.", "Stopped: the glossary is sorted."), "after-stop");
  const told = await promptsAfter(desk, 0);
  count(told, 1, "the two turns were not given in one prompt");
  assert.equal(told[0].match(/^## Episode /gm)?.length, 1, `the two turns went as two episodes${shown(told)}`);
  const heads = turnHeads(told[0]);
  const sorted = told[0].indexOf("I sorted the glossary terms.");
  const left = told[0].indexOf("I left the index as it was.");
  const sent = told[0].indexOf("Leave the glossary index alone.");
  assert.equal(heads.length, 2, `the two turns were not each given under its own head${shown(told)}`);
  assert.ok(sorted > heads[0] && sorted < heads[1], `the cut turn's steps are not under the first turn${shown(told)}`);
  assert.ok(left > heads[1], `the steps of the turn the STOP opened are not under the second turn${shown(told)}`);
  assert.ok(sent > left, `the mail sent in the second turn does not stand after that turn's steps${shown(told)}`);
  await answered(desk, [
    {
      text: "The index was left as it was.",
      sources: [itemNumber(told[0], "I left the index as it was.")],
      reason_quote: null,
    },
  ]);
  const read = JSON.parse((await supervisor.call("seatwork_timeline", { do: "read" })) as string) as {
    lines: { text: string; at: string }[];
  };
  const line = read.lines.find((one) => one.text === "The index was left as it was.");
  assert.equal(line?.at, later, "the line from the later turn's step does not stand at that turn's time");
});

test("a Lead whose last turn before it came to rest failed holding nothing, but whose turn before it did work and sent no mail, is given to the narrator with that work", async () => {
  const { supervisor, lead, desk } = await team("empty-last");
  await supervisor.mail({ to: lead.agent.id, body: "Tidy the footer links.", needs: "nothing" });
  inBackground(lead);
  await endTurn(lead, saying("I checked the footer links: two were dead."), "check");
  inBackground(lead, false);
  await endTurn(lead, [], "rest", { kind: "failed", error: { message: LIMIT } });
  const told = await promptsAfter(desk, 0);
  count(told, 1, "the work of the turn before the empty one reached no narrator");
  holds(told[0], ["Tidy the footer links.", "two were dead"], "the episode lacks");
  await answered(desk);
});

test("a restart between two turns of a Lead before it comes to rest loses neither turn's steps", async () => {
  const { lead, desk } = await team("restart-between");
  inBackground(lead);
  await endTurn(lead, saying("I drafted the FAQ."), "draft");
  await restart();
  inBackground(lead, false);
  await endTurn(lead, saying("I added six answers.", "The FAQ is ready."), "answers");
  const told = await promptsAfter(desk, 0);
  count(told, 1, "the two turns were not given once");
  for (const step of ["I drafted the FAQ.", "I added six answers."])
    assert.equal(holding(told, step), 1, `a turn's step was lost across the restart: ${step}${shown(told)}`);
  await answered(desk);
});

/** The step a Lead says in its `n`th turn of a long run. */
const stepOf = (n: number) => `Page ${n} of the guide is written.`;

/** A Lead takes turns `from` to `to` of a long run, a second apart, each with its own step, its background work holding it at work; the turn `mailAt` sends its Peer a mail. */
async function longRun(lead: TestSeat, peer: TestSeat, from: number, to: number, mailAt?: number): Promise<void> {
  inBackground(lead);
  for (let n = from; n <= to; n += 1) {
    mock.timers.tick(1000);
    await startTurn(lead, `page-${n}`);
    if (n === mailAt) await lead.mail({ to: peer.agent.id, body: "Read the guide's pages so far.", needs: "nothing" });
    await endTurn(lead, saying(stepOf(n)), `page-${n}`);
  }
}

/** A Lead's long run comes to rest with a last turn of its own. */
async function comesToRest(lead: TestSeat, n: number): Promise<void> {
  inBackground(lead, false);
  mock.timers.tick(1000);
  await endTurn(lead, saying(stepOf(n)), `page-${n}`);
}

test("a Lead that takes more turns than the room keeps toward its finish has every turn given to the narrator once: the turns so far as the next turn begins past the bound, the rest as it comes to rest", async () => {
  const { supervisor, lead, peer, desk } = await team("long");
  await supervisor.mail({ to: lead.agent.id, body: "Write the guide page by page.", needs: "nothing" });
  await longRun(lead, peer, 1, 21, 20);
  const first = await promptsAfter(desk, 0);
  count(first, 1, "the turns so far were not given as the turn past the bound began");
  holds(
    first[0],
    ["Write the guide page by page.", "Read the guide's pages so far.", stepOf(1), stepOf(20)],
    "the turns so far lack",
  );
  assert.ok(!first[0].includes(stepOf(21)), `the turn past the bound was given before it ended${shown(first)}`);
  await answered(desk);
  await longRun(lead, peer, 22, 23);
  await comesToRest(lead, 24);
  const rest = await promptsAfter(desk, 1);
  count(rest, 1, "the turns after the bound were not given once the Lead came to rest");
  holds(rest[0], [stepOf(21), stepOf(24), "the docs site"], "the turns after the bound lack");
  for (let n = 1; n <= 24; n += 1)
    assert.equal(holding(given(desk), stepOf(n)), 1, `turn ${n}'s step was not given once${shown(given(desk))}`);
  for (const mail of ["Write the guide page by page.", "Read the guide's pages so far."])
    assert.equal(holding(given(desk), mail), 1, `a mail was not given once: ${mail}${shown(given(desk))}`);
  await answered(desk);
});

test("a restart between the turns a Lead's long run gave so far and its rest tells every turn once", async () => {
  const { lead, peer, desk } = await team("long-restart");
  await longRun(lead, peer, 1, 21);
  await restart();
  await comesToRest(lead, 22);
  await turnEnds(lead, "The guide is done.");
  // what is claimed not to come is read once the Lead's turn after its rest has come, which a prompt the restart left owing would go before
  const told = await everyPrompt(desk, "The guide is done.");
  for (let n = 1; n <= 22; n += 1)
    assert.equal(holding(told, stepOf(n)), 1, `turn ${n}'s step was not given once across the restart${shown(told)}`);
});

/** The name a narration gives a seat: the one it drew, as the room's log of seats keeps it last, else its role and the head of its id. */
function nameOf(who: TestSeat): string {
  const named = readFileSync(REGISTRY_LOG, "utf8")
    .split("\n")
    .flatMap((line) => (line.trim() ? [JSON.parse(line) as { agentId: string; role: string; name?: string }] : []))
    .filter((record) => record.agentId === who.agent.id);
  assert.ok(named.length, `the room holds no seat ${who.agent.id}`);
  const last = named.at(-1)!;
  return named.findLast((record) => record.name)?.name ?? `${last.role} ${who.agent.id.slice(0, 8)}`;
}

/** A project of its own for one test, its record `off` where asked, with a Supervisor in it and the narrator ready. */
async function supervised(
  name: string,
  recordOff = false,
): Promise<{ supervisor: TestSeat; desk: Desk; root: string }> {
  const root = `${PROJECT}-${name}`;
  const files: Record<string, string> = recordOff
    ? { "project.json": JSON.stringify({ knowledge: { mode: "off" } }) }
    : {};
  const home = registerProject(root, name, files);
  const desk: Desk = { folder: join(home, "narrator"), kept: new TimelineStore(join(home, "timeline"), 1000) };
  desks.push(desk);
  narratorStarts();
  const supervisor = await seat(`sup-${name}`, "claude-supervisor", null, "[Supervisor] demo", root);
  return { supervisor, desk, root };
}

/** The Lead `opener` opens with seatwork_open on `brief`, as the app starts it: the seat, and the prompt its start carried. */
async function opens(opener: TestSeat, brief: string): Promise<{ lead: TestSeat; prompt: string }> {
  const before = starts!.length;
  await opener.call("seatwork_open", { role: "lead", title: "Docs", brief });
  const start = starts!.slice(before).find((one) => one.request.title.endsWith("Docs"));
  assert.ok(start?.seat, start?.error?.message ?? "the Lead did not start");
  return { lead: start.seat, prompt: start.request.prompt };
}

/** The prompt a seat's first turn opens with, as the app shows the prompt a seat was created with: under no id of the room's or a person's. */
const opening = (prompt: string) => ({ type: "user_message", text: prompt });

let own = 0;
/** What the first tool call of a turn the Supervisor's Owner opens is told: the digest that rides on it, none where nothing waits for it. */
async function riderTo(supervisor: TestSeat, root: string): Promise<string> {
  await startTurn(supervisor, `${supervisor.agent.id}-own-${(own += 1)}`);
  const told = await supervisor.hook("Bash", { command: "git status" }, root);
  await turnEnds(supervisor, "Looked.");
  return told;
}

test("a Lead a Supervisor opened reaches the narrator with the prompt its create carried as that Supervisor's brief to it, after a restart before its first turn ends too; a line resting on the brief alone is no news to the Supervisor, one on the Lead's own words is", async () => {
  const { supervisor, desk, root } = await supervised("opened");
  const { lead, prompt } = await opens(supervisor, "Write the install page of the docs site.");
  await restart();
  const seen = given(desk).length;
  await endTurn(lead, [opening(prompt), ...saying("I read the old install page.", "The install page is written.")]);
  const prompts = await promptsAfter(desk, seen);
  count(prompts, 1, "the Lead's first turn reached no narrator");
  holds(
    prompts[0],
    [`step 0: ${nameOf(supervisor)}'s brief to ${nameOf(lead)}: Write the install page`],
    "the brief was not told as its writer's to the Lead",
  );
  await answered(desk, [
    { text: "The Lead was asked for the install page.", sources: [itemNumber(prompts[0], "Write the install page")] },
    {
      text: "The Lead read the old install page first.",
      sources: [itemNumber(prompts[0], "I read the old install page")],
    },
  ]);
  const digest = await riderTo(supervisor, root);
  assert.match(
    digest,
    /read the old install page first/,
    "a line on the Lead's own words was not news to the Supervisor",
  );
  assert.doesNotMatch(digest, /was asked for the install page/, "the Supervisor was told its own brief");
});

test("with the record off in its project and the timeline on, a Lead's turn reaches the narrator from the turn itself: the prompt its create carried as its opener's brief, after a restart before that turn ends too, and what it said, none of it kept in the record; a later turn's first prompt is no brief, after a restart between them too", async () => {
  const { supervisor, desk, root } = await supervised("unkept", true);
  const { lead, prompt } = await opens(supervisor, "Write the install page of the docs site.");
  await restart();
  let seen = given(desk).length;
  await endTurn(lead, [opening(prompt), ...saying("I read the old install page.", "The install page is written.")]);
  let prompts = await promptsAfter(desk, seen);
  count(prompts, 1, "the unkept turn reached no narrator");
  holds(
    prompts[0],
    [`${nameOf(supervisor)}'s brief to ${nameOf(lead)}: Write the install page`, " said: I read the old install page."],
    "the unkept turn's episode lacks",
  );
  assert.doesNotMatch(prompts[0], /the owner typed/, `the brief read as a person's words${shown(prompts)}`);
  assert.doesNotMatch(prompts[0], /see turn:/, `an unkept step has no address${shown(prompts)}`);
  assert.equal(
    existsSync(join(registerProject(root, "unkept"), "knowledge", "knowledge.db")),
    false,
    "a record that is off was made a store",
  );
  await answered(desk);
  // the brief was taken as the first turn ended: a restart brings back no brief for the turn after
  await restart();
  seen = given(desk).length;
  await endTurn(lead, [opening("Add the upgrade page too."), ...saying("I added the upgrade page.", "Done.")]);
  prompts = await promptsAfter(desk, seen);
  holds(prompts[0], [`the owner typed to ${nameOf(lead)}: Add the upgrade page too.`], "a later prompt was taken for");
  assert.doesNotMatch(prompts[0], /brief/, `a later turn's prompt was told as a brief${shown(prompts)}`);
  await answered(desk);
});

test("a person's words that open the first turn of a seat another opened are the owner's to it, and stay so after a restart where the room could not write that the opening was taken", async () => {
  const { supervisor, desk, root } = await supervised("typed");
  const lead = await seat("lead-typed", "claude-lead", supervisor.agent.id, "[Lead] Docs", root);
  chmodSync(REGISTRY_LOG, 0o444);
  let seen = given(desk).length;
  try {
    await typed(lead, "Write the changelog.");
    await endTurn(lead, saying("I wrote the changelog.", "Done."));
  } finally {
    chmodSync(REGISTRY_LOG, 0o644);
  }
  let prompts = await promptsAfter(desk, seen);
  holds(prompts[0], [`the owner typed to ${nameOf(lead)}: Write the changelog.`], "a person's first words were not");
  await answered(desk);
  await restart();
  seen = given(desk).length;
  await typed(lead, "Add the dates.");
  await endTurn(lead, saying("I added the dates.", "Done."));
  prompts = await promptsAfter(desk, seen);
  holds(
    prompts[0],
    [`the owner typed to ${nameOf(lead)}: Add the dates.`],
    "a person's words after the restart were not",
  );
  assert.doesNotMatch(prompts[0], /brief/, `a person's words were told as a brief${shown(prompts)}`);
  await answered(desk);
});

test("a Lead another Supervisor adopts, its opener archived, before its first turn ends still has its brief told as the one that opened it wrote it, and a line on that brief alone is news to the adopter", async () => {
  const { supervisor, desk, root } = await supervised("adopted");
  const { lead, prompt } = await opens(supervisor, "Write the install page of the docs site.");
  // its first turn runs on the prompt its create carried, as the app starts a seat on it
  await startTurn(lead, "adopted-1");
  const handle = agents[supervisor.agent.id] as { current(): object };
  const now = handle.current.bind(handle);
  Object.assign(handle, { current: () => ({ ...now(), archivedAt: new Date().toISOString() }) });
  await call("agent.archive.after", { agent: supervisor.agent, archivedAt: new Date().toISOString() }, context);
  const adopter = await seat("sup-adopter", "claude-supervisor", null, "[Supervisor] demo two", root);
  await adopter.adopt(lead.agent.id);
  const seen = given(desk).length;
  await endTurn(lead, [opening(prompt), ...saying("I read the old install page.", "The install page is written.")]);
  const prompts = await promptsAfter(desk, seen);
  holds(
    prompts[0],
    [`step 0: ${nameOf(supervisor)}'s brief to ${nameOf(lead)}: Write the install page`],
    "the brief was not told as the opener's",
  );
  await answered(desk, [
    { text: "The Lead was asked for the install page.", sources: [itemNumber(prompts[0], "Write the install page")] },
  ]);
  const digest = await riderTo(adopter, root);
  assert.match(digest, /was asked for the install page/, "the adopter was taken to know a brief it never had");
});

test("a Lead's successor reaches the narrator with the prompt its start carried as the room's handoff to it, not as a brief of the seat above", async () => {
  const { supervisor, desk, root } = await supervised("rotated");
  const { lead, prompt } = await opens(supervisor, "Write the install page of the docs site.");
  let seen = given(desk).length;
  await endTurn(lead, [opening(prompt), ...saying("I read the old install page.", "Started the page.")]);
  await promptsAfter(desk, seen);
  await answered(desk);
  Object.assign(agents[lead.agent.id], {
    current: () => ({ status: "idle", provider: "claude-lead", model: "claude-opus-5-5", cwd: root }),
    archive: async () => {},
  });
  const before = starts!.length;
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the install page\nPROGRESS: started\nBLOCKERS: none");
  const start = starts!.slice(before).find((one) => one.request.title.includes("Docs"));
  assert.ok(start?.seat, start?.error?.message ?? "no successor started");
  seen = given(desk).length;
  await endTurn(start.seat, [opening(start.request.prompt), ...saying("I took the page over.", "Going on.")]);
  const prompts = await promptsAfter(desk, seen);
  holds(
    prompts.join("\n"),
    [`step 0: the room's handoff to ${nameOf(start.seat)}:`],
    "the successor's opening was not",
  );
  assert.doesNotMatch(
    prompts.join("\n"),
    new RegExp(`${nameOf(supervisor)}'s brief`),
    "the handoff was told as the Supervisor's brief",
  );
  await answered(desk);
});
