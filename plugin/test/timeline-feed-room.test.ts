import { PROJECT, registerProject } from "./support/room";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { turnOf, type TestSeat } from "./support/seats";
import { TimelineStore } from "../server/timeline/store";

/** What the narrator is given of a Lead's work, through the room's turn end and its minute's pass, with episodes gathered for batchSeconds: a Lead's turns as it comes to rest, whatever their outcome, and a report from below as it comes. */

const LIMIT = "You've hit your session limit · resets 10:10pm (Asia/Ho_Chi_Minh)";

const { call, context, endTurn, fails, inBackground, interrupted, restart, seat, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "codex-scribe"],
  {
    policy: (policy) => Object.assign(policy.timeline, { mode: "on", batchSeconds: 60 }),
    timers: "timeouts",
  },
);

/** A bound on a wait that only says what was awaited never came: far past any machine's load. */
const NEVER_MS = 60_000;

/** Turns the event loop until `holds` does; past NEVER_MS the test fails, saying `what` never came. */
async function until(what: string, holds: () => boolean): Promise<void> {
  for (const end = performance.now() + NEVER_MS; !holds();) {
    if (performance.now() > end) assert.fail(`${what} never came`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Lets what a move of the room's clock set going run as far as it needs no answer from outside the process: the microtasks it queued, over a few turns of the event loop. */
async function turned(): Promise<void> {
  for (let turn = 0; turn < 10; turn += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** One test's project: the folder its narrators work in, and each narrator the room started there with the prompt it started on. */
interface Desk {
  folder: string;
  narrators: { seat: TestSeat; first: string }[];
}

const desks = new Map<string, Desk>();
const starts = new Map<string, Promise<{ id: string }>>();
let starting = 0;

/** Has the app open a workspace on a folder and start the narrator in it as a seat of the room when the timeline asks for one; a start is kept by its key, as the fork keeps it, so a start asked again under its key is the same start. */
function narratorStarts(): void {
  context.paseo.workspaces.open = async ({ cwd }: { cwd: string }) => ({
    id: cwd,
    setTitle: async () => ({ title: null }),
  });
  context.paseo.workspaces.ref = (folder: string) => ({
    agents: {
      create: (options: {
        idempotencyKey: string;
        agentId: string;
        config: { provider: string };
        title: string;
        prompt: string;
      }) => {
        const kept = starts.get(options.idempotencyKey);
        if (kept) return kept;
        const made = (async () => {
          starting += 1;
          try {
            const started = await seat(
              options.agentId,
              options.config.provider.split("/")[0],
              null,
              options.title,
              folder,
            );
            desks.get(folder)!.narrators.push({ seat: started, first: options.prompt });
            return { id: started.agent.id };
          } finally {
            starting -= 1;
          }
        })();
        starts.set(options.idempotencyKey, made);
        return made;
      },
    },
  });
}

/** Waits for every narrator start under way to end, its prompt given. */
const startsEnded = () => until("the end of a narrator's start", () => starting === 0);

/** Every prompt the desk's narrators were given, oldest first. */
const given = (desk: Desk): string[] => desk.narrators.flatMap((one) => [one.first, ...one.seat.inbox]);

/** The prompts the desk was given since `seen` of them, once the room's clock moved on minute by minute, at most `minutes`; the clock moves only while no narrator start is under way, as a start ends on the app's answer, not on the room's clock. */
async function promptsAfter(desk: Desk, seen: number, minutes = 3): Promise<string[]> {
  for (let minute = 0; minute < minutes && given(desk).length <= seen; minute += 1) {
    await startsEnded();
    mock.timers.tick(60_000);
    await turned();
    await startsEnded();
  }
  return given(desk).slice(seen);
}

/** The room's clock moves on a minute, and what that sets going runs. */
async function minutePasses(): Promise<void> {
  await startsEnded();
  mock.timers.tick(60_000);
  await turned();
  await startsEnded();
}

/** The desk's narrator answers the prompt it was given last with `lines` and ends its turn. */
async function answered(desk: Desk, lines: object[] = []): Promise<void> {
  const narrator = desk.narrators.at(-1)!.seat;
  await narrator.call("seatwork_narrate", { lines, courses: [] });
  await turnEnds(narrator, "Narrated.");
}

/** Every prompt the desk is given from now until the room's clock moves on with none, each answered as it comes. */
async function everyPrompt(desk: Desk): Promise<string[]> {
  const seen = given(desk).length;
  while ((await promptsAfter(desk, given(desk).length)).length) await answered(desk);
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
  const desk: Desk = { folder: join(home, "timeline"), narrators: [] };
  desks.set(desk.folder, desk);
  const supervisor = await seat(`sup-${name}`, "claude-supervisor", null, "[Supervisor] demo", root);
  const lead = await seat(`lead-${name}`, "claude-lead", supervisor.agent.id, "[Lead] Docs", root);
  const peer = await seat(`peer-${name}`, "claude-peer", lead.agent.id, "[Peer] pages", root);
  const known = new TimelineStore(join(home, "knowledge"), 1000);
  known.setCourse(lead.agent.id, "the docs site", new Date().toISOString(), null);
  known.close();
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
  const quiet = await promptsAfter(desk, 0);
  assert.equal(
    holding(quiet, "Build the search page next."),
    0,
    `a mail from above its Lead was given at the minute's pass as a report from below${shown(quiet)}`,
  );
  count(quiet, 0, "a turn with nothing of its own reached the narrator");
  await turnEnds(lead, "I built the search page.");
  const worked = await promptsAfter(desk, 0);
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
  count(await promptsAfter(desk, 1), 0, "the report was given again after a turn that held nothing");
  await turnEnds(lead, "The terms page reads well.");
  const worked = await promptsAfter(desk, 1);
  count(worked, 1, "the turn that works was not given once");
  holds(worked[0], ["The terms page reads well."], "the turn that works lacks");
  assert.equal(holding(given(desk), "forty entries"), 1, `the report was told twice${shown(given(desk))}`);
  await answered(desk);
});

test("a report and the Lead's turn that answers it inside one batch go to the narrator in one prompt, the report first", async () => {
  const { lead, peer, desk } = await team("batch");
  await turnEnds(peer, "The about page is written: three photos.");
  await startTurn(lead, "about");
  // the minute's pass falls inside this minute, and the batch it starts gathers for a minute after it
  await minutePasses();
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
  const { lead, peer, desk } = await team("restart");
  await turnEnds(peer, "The contact page is written: two forms.");
  await startTurn(lead, "contact");
  await minutePasses();
  await restart();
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
  const { lead, peer, desk } = await team("archived");
  await turnEnds(peer, "The license page is written: one table.");
  await turnEnds(lead, "The license page is fine.");
  count(await promptsAfter(desk, 0), 1, "the Lead's turn was not given once");
  await answered(desk);
  await call("agent.archive.after", { agent: lead.agent, archivedAt: new Date().toISOString() }, context);
  count(await promptsAfter(desk, 1), 0, "a report its turn told was told again once its Lead was archived");
  assert.equal(holding(given(desk), "one table"), 1);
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
  await minutePasses();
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
  const told = await everyPrompt(desk);
  for (let n = 1; n <= 22; n += 1)
    assert.equal(holding(told, stepOf(n)), 1, `turn ${n}'s step was not given once across the restart${shown(told)}`);
});
