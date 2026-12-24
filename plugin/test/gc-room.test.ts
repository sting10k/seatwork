import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mock, test } from "node:test";
import { readCards } from "./support/cards";
import { pluginRoom } from "./support/plugin";
import { DECISIONS_DIR, KNOWLEDGE_DIR, OPERATIONS_DIR, ACCEPTANCE_DIR } from "../server/paths";
import { KnowledgeStore } from "../server/knowledge/store";
import { DecisionStore } from "../server/knowledge/decisions-store";
import { storeStats } from "../server/sqlite";
import { OperationsStore } from "../server/operations/store";
import { Rounds } from "../server/orchestration/rounds";
import { TaskKeys } from "../server/orchestration/task-keys";
import { AcceptanceStore } from "../server/acceptance/store";
import { WorkStore } from "../server/work/store";
import { TimelineStore } from "../server/timeline/store";
import { turnOf } from "./support/seats";
import cardsTable from "../shared/cards.json";

/** The room's own GC pass over every district it hands the collector, each holding one record from long ago. */

const LONG_AGO = Date.now() - 400 * 86_400_000;
const WEEKS_AGO = Date.now() - 20 * 86_400_000;

/** A run card of a Lead long gone, as the room opens it. */
const goneCard = (lead: string) => ({
  lead,
  first: lead,
  seq: 1,
  openedBy: "create",
  owner: "seat",
  project: "demo",
  plugin: "2.1.8",
  seams: "[]",
  timeline: "off",
});

/** One record past its keep in each district's store, written by the store itself on a clock set back. */
function seedLongAgo(home: string): void {
  mock.timers.enable({ apis: ["Date"], now: LONG_AGO });
  try {
    const acceptance = new AcceptanceStore(ACCEPTANCE_DIR, 5000);
    acceptance.noteStart("gone-seat", PROJECT, null);
    acceptance.handedUp({ task: "gone-seat", report: 1, writer: "gone-seat", owner: "gone-lead" }, 10);
    acceptance.close();
    const knowledge = new KnowledgeStore(KNOWLEDGE_DIR, 5000);
    knowledge.logSearch({ seat: "gone-seat", task: "gone-seat", phrases: ["x"], matched: [], hits: [], shown: 0 });
    knowledge.close();
    // a room rule replaced long ago: the one it replaced is closed, the one in force stays
    const decisions = new DecisionStore(DECISIONS_DIR, 5000);
    const rule = {
      scopeKey: "room",
      topic: "push",
      recordedBy: "gone-hq",
      whose: "owner",
      detail: "",
      detailSize: 0,
      said: [],
      words: null,
    };
    decisions.decide({ ...rule, statement: "Push through a pull request only." });
    decisions.decide({ ...rule, statement: "Push through a pull request, reviewed." });
    decisions.close();
    // the first turn of the seat the test opens in the project, which holds its brief while it is open
    const record = new KnowledgeStore(join(home, "knowledge"), 5000);
    record.add(
      {
        kind: "turn",
        ref: "sup-gc-first",
        agent: "sup-gc",
        role: "supervisor",
        task: "sup-gc",
        startedAt: new Date().toISOString(),
        endedAt: new Date().toISOString(),
        outcome: "completed",
        audience: ["sup-gc"],
      },
      [{ ordinal: 0, kind: "prompt", text: "Run the demo project.", exitCode: null }],
    );
    record.close();
    new Rounds(join(ROOM_HOME, "rounds.json")).handedIn("gone-task");
    new TaskKeys(join(ROOM_HOME, "task-keys.json")).succeed("gone-before", "gone-seat");
    const work = new WorkStore(join(home, "work"), { busyTimeoutMs: 5000 });
    const followup = work.create({
      title: "an old fix",
      text: "the parser drops a trailing comma",
      kind: "finding",
      fromTask: "gone-seat",
      fromName: null,
      fromLabel: "Lead",
      card: null,
      by: "gone-seat",
    });
    work.closeFollowup(
      followup.id,
      { reason: "done in 4f2a91c, npm test passed", by: "lead", card: null },
      { minReasonChars: 1 },
    );
    work.close();
    const operations = new OperationsStore(OPERATIONS_DIR, 5000);
    operations.record("room", "an old line", null);
    operations.closeCard(operations.openCard(goneCard("gone-lead")), "done");
    operations.close();
    const timeline = new TimelineStore(join(home, "timeline"), 5000);
    timeline.addLine({
      at: new Date().toISOString(),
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
    timeline.close();
  } finally {
    mock.timers.reset();
  }
  // a run that stopped three weeks ago with its card open
  mock.timers.enable({ apis: ["Date"], now: WEEKS_AGO });
  try {
    const operations = new OperationsStore(OPERATIONS_DIR, 5000);
    operations.openCard(goneCard("stalled-lead"));
    operations.close();
  } finally {
    mock.timers.reset();
  }
}

let home = "";
const { call, context, seat, turnEnds } = pluginRoom(["claude-supervisor", "claude-lead", "claude-peer"], {
  before: () => {
    home = registerProject(PROJECT, "demo");
    seedLongAgo(home);
  },
});

const clean = async () =>
  ((await call("rpc room.clean", {}, context)) as { lines: string[] }).lines.filter((line) =>
    line.endsWith("past their keep left the room"),
  );

test("the room's clean-up empties every district of what is past its keep, and says so district by district", async () => {
  // a seat in the project: the project's stores are among those the pass reads
  await seat("sup-gc", "claude-supervisor", null, "[Supervisor] demo");
  assert.deepEqual((await clean()).sort(), [
    "1 closed decisions past their keep left the room",
    "1 closed follow-ups past their keep left the room",
    "1 knowledge record past their keep left the room",
    "1 operations rows (log, spend, holds) past their keep left the room",
    "1 run cards (with their seats and counts) past their keep left the room",
    "1 seat starts past their keep left the room",
    "1 task keys past their keep left the room",
    "1 task rounds past their keep left the room",
    "1 timeline (lines, wakes, turns waiting, lines waiting for unread reports) past their keep left the room",
    "1 verdict records (accepts, hand-ins) past their keep left the room",
  ]);
  assert.deepEqual(await clean(), [], "nothing past its keep is left for the next pass");
  const record = new KnowledgeStore(join(home, "knowledge"), 5000);
  try {
    assert.equal(record.briefOf("sup-gc") !== null, true, "the brief of an open seat went with the record's days");
  } finally {
    record.close();
  }
});

test("a project whose own settings turn its record off has what its record kept past its keep go at the clean-up, and holds no store open after it", async () => {
  const quiet = registerProject(join(PROJECT, "..", "quiet-gc"), "quiet-gc", {
    "project.json": JSON.stringify({ knowledge: { mode: "off" } }),
  });
  mock.timers.enable({ apis: ["Date"], now: LONG_AGO });
  try {
    const record = new KnowledgeStore(join(quiet, "knowledge"), 5000);
    const at = new Date().toISOString();
    const source = { kind: "turn", ref: "quiet-old", agent: "gone-quiet", role: "lead", task: "gone-quiet" } as const;
    record.add({ ...source, startedAt: at, endedAt: at, outcome: "completed", audience: ["gone-quiet"] }, [
      { ordinal: 0, kind: "say", text: "an old turn of a quiet project", exitCode: null },
    ]);
    record.close();
  } finally {
    mock.timers.reset();
  }
  assert.deepEqual(await clean(), ["1 knowledge record past their keep left the room"]);
  assert.deepEqual(
    storeStats().filter((store) => store.file.startsWith(quiet)),
    [],
    "the store of a record that is off is closed again",
  );
});

test("a run card left open past its days is closed stale by the clean-up, and kept", async () => {
  await clean();
  assert.deepEqual(
    readCards().map((card) => [card.lead, card.closed_by]),
    [["stalled-lead", "stale"]],
  );
});

test("a Lead and its Peer idle past the cards' days, the Peer now in a turn, keep the Lead's card open", async () => {
  const opened = Date.now() - (cardsTable.bounds.openDaysMost + 9) * 86_400_000;
  mock.timers.enable({ apis: ["Date"], now: opened });
  let lead, peer;
  try {
    lead = await seat("lead-idle", "claude-lead", null, "[Lead] idle");
    peer = await seat("peer-idle", "claude-peer", lead.agent.id, "[Peer] idle");
  } finally {
    mock.timers.reset();
  }
  const turn = turnOf("after-idle");
  await call("agent.turn.before", { agent: peer.agent, turnId: turn.id, turn }, context);
  await clean();
  assert.deepEqual(
    readCards()
      .filter((card) => card.lead === lead.agent.id)
      .map((card) => card.closed_by),
    [null],
    "the card of a Lead whose Peer is in a turn was closed stale",
  );
});

test("of two Leads' cards open past their days, the one whose Peer ended a turn on it since stays open at the clean-up, and the other closes stale", async () => {
  const opened = Date.now() - (cardsTable.bounds.openDaysMost + 9) * 86_400_000;
  mock.timers.enable({ apis: ["Date"], now: opened });
  let worked, quiet, peer;
  try {
    worked = await seat("lead-worked", "claude-lead", null, "[Lead] worked");
    peer = await seat("peer-worked", "claude-peer", worked.agent.id, "[Peer] worked");
    quiet = await seat("lead-quiet", "claude-lead", null, "[Lead] quiet");
    await seat("peer-quiet", "claude-peer", quiet.agent.id, "[Peer] quiet");
  } finally {
    mock.timers.reset();
  }
  await turnEnds(peer, "DONE: the parser takes hours too.");
  await clean();
  const closedBy = (lead: string) =>
    readCards()
      .filter((card) => card.lead === lead)
      .map((card) => card.closed_by);
  assert.deepEqual(closedBy(worked.agent.id), [null], "a card its Peer ended a turn on since was closed stale");
  assert.deepEqual(closedBy(quiet.agent.id), ["stale"]);
});
