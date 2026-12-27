import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { before, mock, test } from "node:test";
import { projectHomeOf } from "../server/orchestration/registry";
import { incidentOf } from "../server/operations/lines";
import { OPERATIONS_DIR, PROJECT_FILES } from "../server/paths";
import { pluginRoom } from "./support/plugin";
import { deferred, keptRetries, PROJECT, ROOM_HOME } from "./support/room";
import { projectFolder, turnOf, type TestSeat } from "./support/seats";
import { until } from "./support/until";

/** The turns that ended while no instance of the plugin ran, as after a reload: at the room's next start each is on record, and its seat's finish told, once, as if it had been heard. One gap holds every case, a seat each, and the room's first minute after it is gone by before the tests look. */

const {
  agents,
  call,
  context,
  cutTurn,
  dies,
  endTurn,
  fails,
  history,
  inBackground,
  restart,
  seat,
  stops,
  turnEnds,
  typed,
  writes,
} = pluginRoom(["claude-supervisor", "claude-lead", "claude-peer"], { timers: "minute" });

const said = (text: string) => ({ type: "assistant_message", text });
const typedRow = (text: string, id: string) => ({ type: "user_message", text, clientMessageId: id });

/** A turn of the seat begins, told to whatever instance runs. */
const begins = (who: TestSeat, name: string) =>
  call("agent.turn.before", { agent: who.agent, turnId: name, turn: turnOf(name) }, context);

/** The lines the room logs while `work` runs. */
async function logged(work: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const quiet = console.log;
  console.log = (line: unknown) => void lines.push(String(line));
  try {
    await work();
  } finally {
    console.log = quiet;
  }
  return lines;
}

const CASES = [
  "held",
  "several",
  "begun",
  "minute",
  "ended",
  "work",
  "woken",
  "stopped",
  "failed",
  "died",
  "daemon",
  "archived",
  "late",
  "noticed",
  "quiet",
  "refused",
  "compacted",
  "carded",
  "halted",
  "halting",
  "cut",
  "paused",
  "joined",
  "plain",
  "unkept",
  "watch",
] as const;
type Case = (typeof CASES)[number];

let supervisor: TestSeat;
let lead: TestSeat;
let alone: TestSeat;
const peers = {} as Record<Case, TestSeat>;
let lines: string[] = [];
let answers = () => {};
let gapOver = "";
let refused = 0;
const root = join(PROJECT, "..", "gap");

/** The rows a store of the room keeps, read beside it. */
function rowsOf(file: string, sql: string, ...values: string[]): Record<string, unknown>[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all(...values) as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

/** How each turn of a seat on record ended, oldest first. */
const outcomes = (who: TestSeat) =>
  rowsOf(
    join(projectHomeOf(root)!, PROJECT_FILES.knowledge, "knowledge.db"),
    "SELECT outcome FROM sources WHERE agent = ? AND kind = 'turn' ORDER BY rowid",
    who.agent.id,
  ).map((row) => row.outcome);

/** How often the Lead was told `text`. */
const told = (text: string): number => lead.inbox.join("\n").split(text).length - 1;

/** How many reports of a seat the Lead was sent, by the title each names its sender with. */
const reports = (title: string): number => lead.inbox.join("\n").split(` ${title}" subject=`).length - 1;

/** The lines among `given` on what a seat did with no room running. */
const caughtUp = (given: readonly string[], who: TestSeat) =>
  given.filter((line) => line.includes(who.agent.id) && line.includes("with no room running"));

/** What the record keeps of a seat's turns, oldest first: each entry's kind and words, a turn a list; every text a case gives holds the word "hours", and the room's copies of mail the seat sent, on record beside its turns, are left out. */
async function record(who: TestSeat): Promise<string[][]> {
  const { hits } = JSON.parse(
    await supervisor.call("seatwork_knowledge", { do: "search", q: "hours", agent: who.agent.id }),
  ) as { hits: { kind: string; at: string; address: string; text: string }[] };
  const turns = new Map<string, { at: string; entries: [number, string][] }>();
  for (const hit of hits.filter(({ address }) => address.startsWith("turn:"))) {
    const [ref, ordinal] = hit.address.split("#");
    const turn = turns.get(ref) ?? { at: hit.at, entries: [] };
    turn.entries.push([Number(ordinal), `${hit.kind}: ${hit.text.replace(/[[\]]/g, "")}`]);
    turns.set(ref, turn);
  }
  return [...turns.values()]
    .sort((a, b) => a.at.localeCompare(b.at))
    .map(({ entries }) => entries.sort((a, b) => a[0] - b[0]).map(([, text]) => text));
}

/** The room's minute goes by, up to the word of the seat made last, which the room looks at last. */
async function minute(watched: string): Promise<void> {
  mock.timers.tick(60_000);
  await until("the report of the seat looked at last", () => told(watched) > 0);
}

/** What each seat does while no instance of the plugin runs: the tool of a turn of `quiet` heard before its last ends late there, and `unkept` is made a seat whose place the room never kept, its history refused to every read. */
async function gap(): Promise<void> {
  const { held, several, begun, minute, ended, work, woken, stopped, failed, died, archived, late, watch } = peers;
  await typed(supervisor, "Commit no hours by hand.");
  await endTurn(supervisor, [said("Noted.")]);
  await endTurn(held, [typedRow("Round the held hours.", "app-1"), said("The held hours are parsed.")]);
  for (const part of ["first", "second", "third"]) {
    await typed(several, `The ${part} hours.`);
    await endTurn(several, [said(`Did the ${part} hours.`)]);
  }
  await typed(begun, "Sum the hours.");
  writes(begun, [said("Reading the hours.")]);
  for (const next of [minute, ended]) {
    await typed(next, "Sort the hours.");
    await endTurn(next, [said(`Sorted the ${next.agent.id} hours.`)]);
    await typed(next, "Now print the hours.");
  }
  await endTurn(work, [said("The hours run in the background.")]);
  inBackground(woken, false);
  await turnEnds(woken, "The hours build passed.");
  await stops(stopped);
  await fails(failed, "Invalid API key");
  await endTurn(died, [said("The hours were left running.")]);
  await dies(died);
  await typed(archived, "Close the hours.");
  await endTurn(archived, [said("The hours are closed.")]);
  const gone = agents[archived.agent.id] as { current(): object };
  const { current } = gone;
  gone.current = () => ({ ...current(), status: "closed", archivedAt: new Date().toISOString() });
  await endTurn(late, [said("The late hours are in.")]);
  await turnEnds(peers.noticed, "The noticed hours are in.");
  for (const one of [peers.noticed, peers.quiet, peers.refused]) history(one.agent.id).notice("No hours feature.");
  for (const one of [peers.quiet, peers.compacted]) history(one.agent.id).compaction();
  await turnEnds(peers.carded, "The carded hours are in.");
  history(peers.carded.agent.id).card("The hours build ended.");
  await typed(alone, "Check the lone hours.");
  await fails(alone, "Invalid API key");
  await typed(alone, "Check them again.");
  await stops(alone);
  for (const name of ["halted", "halting", "cut", "paused", "joined"] as const) {
    await turnEnds(peers[name], `The ${name} hours are in.`);
    await typed(peers[name], `More ${name} hours.`);
  }
  await stops(peers.halted);
  history(peers.quiet.agent.id).append(
    [{ type: "tool_call", callId: "p-1", name: "plan", status: "completed" }],
    "quiet-1",
  );
  const places = join(ROOM_HOME, "heard-turns.json");
  const { [peers.unkept.agent.id]: _, ...others } = JSON.parse(readFileSync(places, "utf8"));
  writeFileSync(places, JSON.stringify(others));
  await turnEnds(watch, "Watched once.");
  gapOver = new Date().toISOString();
}

before(async () => {
  projectFolder("gap");
  supervisor = await seat("sup-gap", "claude-supervisor", null, "[Supervisor] demo", root);
  lead = await seat("lead-gap", "claude-lead", supervisor.agent.id, "[Lead] demo", root);
  alone = await seat("lead-alone", "claude-lead", null, "[Lead] alone", root);
  for (const name of CASES)
    peers[name] = await seat(`peer-${name}`, "claude-peer", lead.agent.id, `[Peer] ${name}`, root);
  await endTurn(peers.quiet, [said("Ready.")], "quiet-1");
  for (const one of [peers.held, peers.archived, peers.quiet]) await turnEnds(one, "Ready.");
  await lead.mail({ to: peers.held.agent.id, subject: "hours", body: "Parse the hours." });
  for (const name of ["held", "work", "died", "late"] as const) await begins(peers[name], `${name}-1`);
  for (const one of [peers.work, peers.woken, peers.died]) inBackground(one);
  await turnEnds(peers.woken, "The hours build runs.");
  await typed(peers.failed, "Check the hours.");
  for (const name of ["stopped", "daemon"] as const) {
    await begins(peers[name], `${name}-1`);
    writes(peers[name], [said(`Half the ${name} hours.`)]);
  }
  for (const one of [supervisor, peers.refused, peers.compacted]) await fails(one, "Invalid API key");
  const counted = agents[peers.several.agent.id] as { current(): object };
  const { current } = counted;
  counted.current = () => ({ ...current(), lastUsage: { outputTokens: 1000 } });
  const { timeline } = agents[peers.late.agent.id] as { timeline: { refetch(options?: object): Promise<unknown> } };
  const { refetch } = timeline;
  timeline.refetch = async () => {
    refused += 1;
    throw new Error("the daemon is busy");
  };
  answers = () => void (timeline.refetch = refetch);
  Object.assign((agents[peers.unkept.agent.id] as { timeline: object }).timeline, {
    refetch: () => Promise.reject(new Error("the daemon is busy")),
  });
  lead.inbox.length = 0;
  lines = await logged(async () => {
    await restart(gap);
    await cutTurn(peers.daemon, "daemon_restarted");
    await endTurn(peers.ended, [said("Printed the peer-ended hours.")]);
    await minute("Watched once.");
  });
});

test("a turn running as the plugin stopped that ended in the gap is on record with who gave each prompt, and told once to the seat above", async () => {
  const kept = await record(peers.held);
  assert.equal(kept.length, 1);
  assert.deepEqual(
    kept[0].map((entry) => entry.split(":")[0]),
    ["mail", "owner", "say"],
  );
  assert.deepEqual(kept[0].slice(1), ["owner: Round the held hours.", "say: The held hours are parsed."]);
  assert.equal(told("The held hours are parsed."), 1);
});

test("a turn caught up is on record as ended when it did, not when the room took it", () => {
  const file = join(projectHomeOf(root)!, PROJECT_FILES.knowledge, "knowledge.db");
  const turns = rowsOf(
    file,
    "SELECT started_at, ended_at FROM sources WHERE agent = ? AND kind = 'turn'",
    "peer-several",
  );
  assert.equal(turns.length, 3);
  for (const turn of turns)
    assert.ok(
      String(turn.started_at) <= String(turn.ended_at) && String(turn.ended_at) <= gapOver,
      JSON.stringify(turn),
    );
});

test("of several turns caught up each is counted, and the usage the app shows once, as the last one's", () => {
  const card = rowsOf(
    join(OPERATIONS_DIR, "operations.db"),
    "SELECT turns, out_tokens FROM run_card_seats WHERE seat = ?",
    "peer-several",
  );
  assert.deepEqual(
    card.map((row) => ({ ...row })),
    [{ turns: 3, out_tokens: 1000 }],
  );
});

test("a seat's failure on the Owner's list, heard or not, goes with a turn it ran in the gap, one a person stopped too, as with one the room saw begin", async () => {
  const { waiting } = (await call("rpc room.waiting", {}, context)) as { waiting: { agentId?: string }[] };
  assert.deepEqual(
    waiting.filter((one) => one.agentId === supervisor.agent.id || one.agentId === alone.agent.id),
    [],
  );
  assert.deepEqual(outcomes(alone), ["failed", "canceled"]);
});

test("a turn caught up is one line in the room's log, with its seat, its id and when it ended, that reads as no trouble", () => {
  const caught = caughtUp(lines, peers.held);
  assert.equal(caught.length, 1);
  assert.match(caught[0], /turn held-1@\S+ of peer-held ended at \d{4}-\S+Z/);
  assert.equal(incidentOf(caught[0].replace(/^seatwork: /, "")), null);
});

test("a person's words to a Supervisor whose whole turn fell in the gap are found on record as the person's", async () => {
  assert.deepEqual(await record(supervisor), [["owner: Commit no hours by hand."]]);
});

test("each of several turns that began and ended in the gap is kept, in order, and the seat above is told once with the words of all", async () => {
  const parts = ["first", "second", "third"];
  assert.deepEqual(
    await record(peers.several),
    parts.map((part) => [`owner: The ${part} hours.`, `say: Did the ${part} hours.`]),
  );
  assert.equal(told(parts.map((part) => `Did the ${part} hours.`).join("\n\n")), 1);
  assert.equal(told("Did the first hours."), 1);
  assert.equal(caughtUp(lines, peers.several).length, 3);
});

test("a turn that began in the gap and still runs is left to its own end, which keeps it whole and tells it once", async () => {
  const { begun } = peers;
  assert.deepEqual([caughtUp(lines, begun), await record(begun)], [[], []]);
  await endTurn(begun, [said("The hours are summed.")]);
  assert.deepEqual(await record(begun), [
    ["owner: Sum the hours.", "say: Reading the hours.", "say: The hours are summed."],
  ]);
  assert.equal(told("The hours are summed."), 1);
});

test("a turn that ended in the gap on a seat already in its next is kept before that one, whether the room's first minute or the next one's end comes first, and the seat above is told once, at rest", async () => {
  assert.equal(told("Sorted the peer-minute hours."), 0, "a seat in a turn was told as finished");
  await endTurn(peers.minute, [said("Printed the peer-minute hours.")]);
  for (const { agent } of [peers.minute, peers.ended]) {
    assert.deepEqual(
      await record({ agent } as TestSeat),
      [
        ["owner: Sort the hours.", `say: Sorted the ${agent.id} hours.`],
        ["owner: Now print the hours.", `say: Printed the ${agent.id} hours.`],
      ],
      agent.id,
    );
    assert.equal(told(`Sorted the ${agent.id} hours.\n\nPrinted the ${agent.id} hours.`), 1, agent.id);
    assert.equal(told(`Sorted the ${agent.id} hours.`), 1, agent.id);
  }
});

test("a seat whose background work outlives a turn that ended in the gap is told at its finish, not before", async () => {
  assert.equal((await record(peers.work)).length, 1);
  assert.equal(told("The hours run in the background."), 0, "a held seat was reported before its finish");
  inBackground(peers.work, false);
  await turnEnds(peers.work, "The background hours passed.");
  assert.equal(told("The hours run in the background.\n\nThe background hours passed."), 1);
});

test("a turn its seat's background work woke, both over in the gap, is told in one finish with the turn heard before it", async () => {
  assert.equal(told("The hours build runs.\n\nThe hours build passed."), 1);
  assert.equal(told("The hours build runs."), 1);
});

test("a notice or a compaction the app writes while a seat rests, or a late row of a turn heard before the last, is no turn: nothing is kept, logged or told of it, a failure told before it is told no more, and the turn before it is told", async () => {
  const { noticed, quiet, refused, compacted } = peers;
  assert.deepEqual(
    [quiet, refused, compacted, noticed].map((one) => caughtUp(lines, one).length),
    [0, 0, 0, 1],
  );
  assert.deepEqual(
    [quiet, refused, compacted, noticed].map((one) => outcomes(one)),
    [["completed", "completed"], ["failed"], ["failed"], ["completed"]],
  );
  assert.equal(told("The noticed hours are in."), 1);
  assert.deepEqual(["quiet", "refused", "compacted", "noticed"].map(reports), [0, 0, 0, 1]);
});

test("the card of background work whose turn never began is no turn: nothing is kept or logged of it, and the turn before it is told", async () => {
  assert.equal(told("The carded hours are in."), 1);
  assert.deepEqual(outcomes(peers.carded), ["completed"]);
  assert.equal(caughtUp(lines, peers.carded).length, 1);
});

test("a turn that completed in the gap is told once though the seat's next was stopped, there or after the room's start, or cut by the daemon's restart, and the stopped one tells nothing", async () => {
  const { halted, halting, cut, joined } = peers;
  assert.equal(told("The halted hours are in."), 1);
  assert.equal(told("The halting hours are in."), 0, "a seat in a turn was told as finished");
  await stops(halting);
  await cutTurn(cut, "daemon_restarted");
  inBackground(joined);
  await turnEnds(joined, "More joined hours are in.");
  await typed(joined, "The last joined hours.");
  await stops(joined);
  for (const { agent } of [halted, halting, cut, joined]) {
    const name = agent.id.slice("peer-".length);
    assert.equal(told(`The ${name} hours are in.`), 1, name);
    assert.equal(reports(name), 1, name);
  }
  assert.deepEqual(await record(halting), [["say: The halting hours are in."], ["owner: More halting hours."]]);
});

test("a turn heard to end while its background work holds the seat is told no more than before where the seat's next is stopped", async () => {
  inBackground(peers.plain);
  await turnEnds(peers.plain, "The plain hours run on.");
  await typed(peers.plain, "More plain hours.");
  await stops(peers.plain);
  assert.equal(reports("plain"), 0);
});

test("a turn a person stopped in the gap is kept and tells the seat above nothing, as a Stop that is heard; one that failed there is told as failed, with its error", async () => {
  assert.deepEqual(await record(peers.stopped), [["say: Half the stopped hours."]]);
  assert.equal(told("Half the stopped hours."), 0);
  assert.equal(told('subject="FAILED: Invalid API key"'), 1);
});

test("a seat whose process died in the gap with the work that held it is the room's to resume, as one it heard die: nobody is told, though its turn completed", async () => {
  assert.deepEqual(await record(peers.died), [["say: The hours were left running."]]);
  assert.equal(told("The hours were left running."), 0);
  assert.ok(keptRetries().includes(peers.died.agent.id), "no resume is planned");
});

test("a seat archived in the gap keeps its last turn on record, tells nothing and is let go", async () => {
  assert.deepEqual(await record(peers.archived), [["owner: Close the hours.", "say: The hours are closed."]]);
  assert.equal(told("The hours are closed."), 0);
  const kept = JSON.parse(readFileSync(join(ROOM_HOME, "heard-turns.json"), "utf8"));
  assert.deepEqual([Object.hasOwn(kept, peers.archived.agent.id), Object.hasOwn(kept, lead.agent.id)], [false, true]);
});

test("a seat whose history the app does not give is said once and read at a later minute, its turn then kept and told once", async () => {
  const caught = caughtUp(lines, peers.late);
  assert.equal(caught.length, 1);
  assert.match(caught[0], /could not be read: the daemon is busy/);
  assert.equal(told("The late hours are in."), 0);
  const before = refused;
  const next = await logged(async () => {
    mock.timers.tick(60_000);
    await until("the seat read again", () => refused > before);
    await new Promise((resolve) => setImmediate(resolve));
  });
  assert.deepEqual(caughtUp(next, peers.late), [], "said again at the next minute");
  answers();
  await minute("The late hours are in.");
  assert.equal((await record(peers.late)).length, 1);
});

test("a seat still being caught up as the room stops, its history or the seat itself not yet answered, is left to the next start, which takes the turn once, with one line", async () => {
  const { late } = peers;
  const app = agents[late.agent.id] as {
    refresh(): Promise<unknown>;
    timeline: { refetch(options?: object): Promise<unknown> };
  };
  const { refresh, timeline } = app;
  const { refetch } = timeline;
  for (const [kept, asks] of ["history", "seat"].entries()) {
    const words = `The ${asks} hours are in.`;
    const [asked, answer] = [deferred(), deferred()];
    const waits = async () => {
      asked.resolve();
      await answer.promise;
    };
    timeline.refetch = async (options) => {
      if (asks === "history") await waits();
      const page = await refetch(options);
      if (asks === "seat") app.refresh = () => waits().then(refresh);
      return page;
    };
    const all = await logged(async () => {
      await restart(() => turnEnds(late, words));
      mock.timers.tick(60_000);
      await asked.promise;
      Object.assign(app, { refresh });
      timeline.refetch = refetch;
      await restart(() => answer.resolve());
      await minute(words);
    });
    assert.equal(caughtUp(all, late).length, 1, asks);
    assert.equal(told(words), 1, asks);
    assert.equal((await record(late)).length, 2 + kept, asks);
  }
});

test("nothing is taken again: not at the end of a turn or a finish the app sends late, nor at the next start, a turn the daemon's restart cut least of all, which the app told", async () => {
  const kept = () =>
    Promise.all([supervisor, ...CASES.filter((name) => name !== "watch").map((name) => peers[name])].map(record));
  const [recorded, inbox] = [await kept(), [...lead.inbox]];
  const page = history(peers.held.agent.id).read();
  const items = page.entries.filter((entry) => entry.turnId === "held-1");
  await call(
    "agent.turn.after",
    {
      agent: peers.held.agent,
      turnId: "held-1",
      outcome: { kind: "completed" },
      turn: { ...turnOf("held-1"), endedAt: new Date().toISOString() },
      result: {
        finalText: "The held hours are parsed.",
        prompts: [],
        items,
        omittedItems: 0,
        rows: { epoch: page.epoch, startSeq: items[0].seqStart, endSeq: items.at(-1)!.seqEnd },
      },
    },
    context,
  );
  await call("agent.finish.after", { agent: peers.held.agent, outcome: { kind: "idle" } }, context);
  assert.deepEqual([caughtUp(lines, peers.daemon), await record(peers.daemon)], [[], []]);
  const again = await logged(async () => {
    await restart(() => turnEnds(peers.watch, "Watched twice."));
    await minute("Watched twice.");
  });
  assert.deepEqual(
    again.filter((line) => line.includes("with no room running") && !line.includes(peers.watch.agent.id)),
    [],
  );
  assert.deepEqual(await kept(), recorded);
  assert.deepEqual(
    lead.inbox.filter((text) => !text.includes("Watched twice.")),
    inbox,
  );
});

/** The app archives a seat, and tells the room. */
async function archives(who: TestSeat): Promise<void> {
  const one = agents[who.agent.id] as { current(): object };
  const { current } = one;
  const archivedAt = new Date().toISOString();
  one.current = () => ({ ...current(), status: "closed", archivedAt });
  await call("agent.archive.after", { agent: who.agent, archivedAt }, context);
}

test("a seat archived before the room's first minute has its missed turn on record", async () => {
  const leaving = await seat("peer-leaving", "claude-peer", lead.agent.id, "[Peer] leaving", root);
  await turnEnds(leaving, "Ready.");
  await restart(async () => {
    await typed(leaving, "Keep the last hours.");
    await endTurn(leaving, [said("The last hours are kept.")]);
  });
  await archives(leaving);
  assert.deepEqual(await record(leaving), [["owner: Keep the last hours.", "say: The last hours are kept."]]);
});

test("the place kept of a seat goes as the seat is archived", async () => {
  const kept = () => Object.keys(JSON.parse(readFileSync(join(ROOM_HOME, "heard-turns.json"), "utf8")));
  const brief = await seat("peer-brief", "claude-peer", lead.agent.id, "[Peer] brief", root);
  await turnEnds(brief, "Ready.");
  assert.ok(kept().includes(brief.agent.id));
  await archives(brief);
  assert.ok(!kept().includes(brief.agent.id));
});

test("a turn heard in a history the app replaced, whose rows are numbered from one again, is kept and told as any", async () => {
  const renewed = await seat("peer-renewed", "claude-peer", lead.agent.id, "[Peer] renewed", root);
  await endTurn(renewed, [said("One."), said("Two."), said("Three.")]);
  history(renewed.agent.id).reset([]);
  await turnEnds(renewed, "The renewed hours are in.");
  assert.deepEqual(await record(renewed), [["say: The renewed hours are in."]]);
  assert.equal(told("The renewed hours are in."), 1);
});

test("a turn that ends as the room stops, the app asked for its seat and answering late or not at all, is on record once and told once by the next start, with one that ended unheard before it, whether that start finds it in the seat's history or not", async () => {
  const { paused, unkept } = peers;
  const opened = async (name: string) => {
    const who = await seat(`peer-${name}`, "claude-peer", lead.agent.id, `[Peer] ${name}`, root);
    await turnEnds(who, "Ready.");
    return who;
  };
  const [killed, slow, wordless] = [await opened("killed"), await opened("slow"), await opened("wordless")];
  await begins(wordless, "wordless-1");
  for (const one of [killed, slow, unkept]) await typed(one, "Keep the last hours.");
  const ending = async (who: TestSeat, end: () => Promise<unknown>) => {
    const app = agents[who.agent.id] as { refresh(): Promise<unknown> };
    const { refresh } = app;
    const [asked, answer] = [deferred(), deferred()];
    app.refresh = async () => {
      asked.resolve();
      await answer.promise;
      return refresh();
    };
    const ended = end();
    await asked.promise;
    return { ended, answers: answer.resolve, again: () => void (app.refresh = refresh) };
  };
  lead.inbox.length = 0;
  const dies = await ending(killed, () => turnEnds(killed, "The killed hours are kept."));
  const late = [
    await ending(slow, () => turnEnds(slow, "The slow hours are kept.")),
    await ending(unkept, () => turnEnds(unkept, "The unkept hours are kept.")),
    await ending(wordless, () => fails(wordless, "Invalid API key")),
    await ending(paused, () => stops(paused)),
  ];
  await restart(async () => {
    for (const one of [dies, ...late]) one.again();
    for (const one of late) {
      one.answers();
      await one.ended;
    }
  });
  await minute("The unkept hours are kept.");
  await until("the last report", () => reports("wordless") > 0);
  for (const [name, who] of Object.entries({ killed, slow })) {
    assert.deepEqual(await record(who), [["owner: Keep the last hours.", `say: The ${name} hours are kept.`]]);
    assert.equal(told(`The ${name} hours are kept.`), 1, name);
  }
  assert.deepEqual(
    ["killed", "slow", "unkept", "wordless", "paused"].map((name) => reports(name)),
    [1, 1, 1, 1, 1],
  );
  assert.equal(told("The paused hours are in."), 1);
  assert.deepEqual(await record(paused), [["say: The paused hours are in."], ["owner: More paused hours."]]);
});

test("what the room keeps of a seat's heard turns stays small however many it runs, and a late row of one heard several turns before the last is still no turn", async () => {
  const many = await seat("peer-many", "claude-peer", lead.agent.id, "[Peer] many", root);
  const runs = async (from: number, to: number) => {
    for (let turn = from; turn < to; turn += 1) await endTurn(many, [said("Counted.")], `many-${turn}`);
    const places = JSON.parse(readFileSync(join(ROOM_HOME, "heard-turns.json"), "utf8"));
    return JSON.stringify(places[many.agent.id]).length;
  };
  assert.equal(await runs(130, 140), await runs(110, 130));
  const all = await logged(async () => {
    await restart(() => {
      history(many.agent.id).append(
        [{ type: "tool_call", callId: "p-1", name: "plan", status: "completed" }],
        "many-125",
      );
      return turnEnds(peers.watch, "Watched the many.");
    });
    await minute("Watched the many.");
  });
  assert.deepEqual(caughtUp(all, many), []);
  assert.equal(outcomes(many).length, 30);
});
