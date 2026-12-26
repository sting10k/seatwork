import { ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, mock, test } from "node:test";
import bounds from "../shared/knowledge.json";
import { roomDecisionMessages, roomDecisions, roomDecisionStrike } from "../shared/room";
import vocabulary from "../shared/work.json";
import { DecisionStore } from "../server/knowledge/decisions-store";
import { dropSwitchesCache, projectRootOf, roomProjectDir } from "../server/orchestration/registry";
import { decisionsOn, pluginRoom } from "./support/plugin";
import { projectFolder, turnOf, type TestSeat } from "./support/seats";
import { until } from "./support/until";

/** The app's Decisions tab at the room's calls: whose word each decision is, the person's messages it was recorded on, the person's strike and what the open seats are told of it, and how an ended one ended. */

const { seat, endTurn, call, context, subscribe } = pluginRoom(["claude-hq", "claude-supervisor", "claude-lead"], {
  timers: "clock",
  policy: decisionsOn,
});

const { byOwner: OWNER, byRecorder: OWN, ruleKind: RULE } = bounds.decide;
let turns = 0;

const settle = async () => {
  for (let waited = 0; waited < 10; waited += 1) await new Promise((resolve) => setTimeout(resolve, 10));
};

/** A project's own settings, as its owner writes them. */
function projectSettings(name: string, content: object): void {
  mkdirSync(join(ROOM_HOME, "projects", name), { recursive: true });
  const file = join(ROOM_HOME, "projects", name, "project.json");
  writeFileSync(file, JSON.stringify(content));
  dropSwitchesCache(file);
}

/** The tab, its messages and its strike as the app calls them, each held to its contract. */
const tab = async (folder: string, earlier = false) =>
  roomDecisions.output.parse(await call("rpc room.decisions", { folder, earlier }, context));
const messages = async (folder: string, id: number) =>
  roomDecisionMessages.output.parse(await call("rpc room.decision-messages", { folder, id }, context));
const strike = async (folder: string, id: number, reason?: string) =>
  call("rpc room.decision-strike", roomDecisionStrike.input.parse({ folder, id, reason }), context);

/** A turn of `who` in which it makes each decisions call, opened by what a person `typed`, or by the room's words for null; left running where not `ended`. */
async function records(who: TestSeat, typed: string | null, calls: Record<string, unknown>[], ended = true) {
  const turnId = `tab-${(turns += 1)}`;
  await call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
  mock.timers.tick(1000);
  for (const args of calls)
    await who.call("seatwork_decisions", {
      do: "decide",
      kind: RULE,
      ...(args.do ? {} : { whose: OWNER, statement: `The ${args.topic} rule holds.` }),
      ...args,
    });
  mock.timers.tick(1000);
  if (!ended) return;
  const opened = typed === null ? [] : [{ type: "user_message", text: typed, clientMessageId: `typed-${turnId}` }];
  await endTurn(who, [...opened, { type: "assistant_message", text: "Recorded." }], turnId);
  await settle();
}

/** The text `from` mails `to`, as the turn it opens begins. */
async function mailed(from: TestSeat, to: TestSeat, body: string): Promise<string> {
  const before = to.inbox.length;
  await from.mail({ to: to.agent.id, subject: body, body, needs: "nothing" });
  await until(`the mail ${body}`, () => to.inbox.length > before);
  return to.inbox.at(-1)!;
}

const idOf = async (folder: string, topic: string) =>
  (await tab(folder)).inForce.find((one) => one.topic === topic)!.id;

/** The withdrawal the store keeps for a topic of a scope: who made it, and why. */
function kept(scope: string, topic: string): { by: string | null; why: string | null } | undefined {
  const store = new DecisionStore(join(ROOM_HOME, "decisions"), 1000);
  try {
    const row = store.endedIn([scope], 100).find((one) => one.topic === topic);
    return row && { by: row.withdrawnBy, why: row.withdrawnFor };
  } finally {
    store.close();
  }
}

before(() => mock.timers.tick(60_000));

test("the tab gives each decision of the project and of the room with whose word it is", async () => {
  const folder = projectFolder("tab-whose");
  const hq = await seat("hq-tab", "claude-hq", null, "[HQ] tab", roomProjectDir());
  const supervisor = await seat("sup-tab", "claude-supervisor", null, "[Supervisor] tab", folder);
  await records(supervisor, "Two reviews.", [{ topic: "review" }, { topic: "branch", whose: OWN }]);
  await records(hq, "No pushes.", [
    { topic: "push", scope: "room" },
    { topic: "mail", scope: "room", whose: OWN },
  ]);
  const shown = async (at: string) =>
    (await tab(at)).inForce.map((one) => `${one.scope} ${one.topic} ${one.whose} ${one.toldTo}`).sort();
  const rooms = [`room mail ${OWN} HQ`, `room push ${OWNER} HQ`];
  assert.deepEqual(await shown(folder), [
    `project branch ${OWN} Supervisor`,
    `project review ${OWNER} Supervisor`,
    ...rooms,
  ]);
  assert.deepEqual(await shown(roomProjectDir()), rooms);
  for (const topic of ["push", "mail"]) await strike(folder, await idOf(folder, topic));
});

test("a decision's messages are those a person typed in the turn that recorded it, with when it began, in force or ended; a turn with none, one still running, one never kept and a record switched off are each said; a decision another project's tab shows is refused", async () => {
  const folder = projectFolder("tab-said");
  const other = projectFolder("tab-said-other");
  const supervisor = await seat("sup-said", "claude-supervisor", null, "[Supervisor] said", folder);
  await supervisor.call("seatwork_decisions", {
    do: "decide",
    whose: OWNER,
    kind: RULE,
    topic: "unkept",
    statement: "The unkept rule holds.",
  });
  mock.timers.tick(1000);
  const long = `Mỗi thay đổi hai lượt xem.\n${"x".repeat(bounds.read.messagesChars)}`;
  const began = new Date().toISOString();
  await records(supervisor, "Hai lượt xem\ncho mỗi thay đổi.", [{ topic: "review" }]);
  await records(supervisor, long, [{ topic: "long" }]);
  await records(supervisor, null, [{ topic: "quiet" }]);
  await records(supervisor, "Now this.", [{ topic: "running" }], false);
  const said = async (topic: string) => messages(folder, await idOf(folder, topic));

  const review = await idOf(folder, "review");
  const typed = "Hai lượt xem\ncho mỗi thay đổi.";
  const whole = { began, messages: [{ text: typed, chars: typed.length, whole: true }], more: 0 };
  assert.deepEqual(await messages(folder, review), whole);
  const cut = await said("long");
  assert.deepEqual("messages" in cut && cut.messages, [
    { text: "Mỗi thay đổi hai lượt xem.", chars: long.length, whole: false },
  ]);
  assert.deepEqual(
    [await said("quiet"), await said("running"), await said("unkept")],
    [{ none: "silent" }, { none: "open" }, { none: "gone" }],
  );
  await assert.rejects(messages(other, review), /no longer shows/);
  await strike(folder, review);
  assert.deepEqual(await messages(folder, review), whole, "an ended one's messages");
  projectSettings("tab-said", { knowledge: { mode: "off" } });
  assert.deepEqual(await said("long"), { none: "off" });
  projectSettings("tab-said", {});
});

test("a decision that names a person's messages shows those in the tab, each with when its turn began, in place of the recording turn's; named after it, they mark the open tab", async () => {
  const folder = projectFolder("tab-named");
  const supervisor = await seat("sup-named", "claude-supervisor", null, "[Supervisor] named", folder);
  const began = new Date().toISOString();
  await records(supervisor, "Two reviews.", []);
  await records(supervisor, "Sort the decisions.", [{ topic: "review" }]);
  const { hits } = JSON.parse(String(await supervisor.call("seatwork_knowledge", { do: "search", q: "two reviews" })));
  const screen = subscribe("room.changes", { shows: ["decisions"], folder });
  try {
    await until("the tab's first mark", () => screen.events.length > 0);
    await records(supervisor, "Trace them.", [{ topic: "review", said: [hits[0].address] }]);
    await until("the mark of the messages named", () => screen.events.length > 1);
  } finally {
    screen.release();
  }
  assert.deepEqual(await messages(folder, await idOf(folder, "review")), {
    named: [{ began, text: "Two reviews.", chars: 12, whole: true }],
  });
});

test("a person's strike ends the decision as theirs with the reason they typed, its secrets hidden, marks the open tab, opens no turn, and is told at their next turn to the Lead it bound and to the Supervisor that recorded it", async () => {
  const folder = projectFolder("tab-strike");
  const supervisor = await seat("sup-strike", "claude-supervisor", null, "[Supervisor] strike", folder);
  const lead = await seat("lead-strike", "claude-lead", supervisor.agent.id, "[Lead] strike", folder);
  await records(supervisor, "Two reviews.", [{ topic: "review" }, { topic: "branch", whose: OWN }]);
  await records(supervisor, "Keep it.", [{ topic: "stays" }]);
  assert.match(await mailed(supervisor, lead, "Take the parser."), /review: The review rule holds/);
  await endTurn(lead, [{ type: "assistant_message", text: "On it." }]);
  await settle();
  const inboxes = [supervisor.inbox.length, lead.inbox.length];
  const [review, branch] = [await idOf(folder, "review"), await idOf(folder, "branch")];

  const screen = subscribe("room.changes", { shows: ["decisions"], folder });
  try {
    await until("the tab's first mark", () => screen.events.length > 0);
    const secret = ["ghp", "a1".repeat(18)].join("_");
    await strike(folder, review, `  Không cần nữa:\nđã bỏ ${secret}  `.normalize("NFD"));
    await until("the mark of the strike", () => screen.events.length > 1);
  } finally {
    screen.release();
  }
  await strike(folder, branch);
  await settle();
  assert.deepEqual(
    (await tab(folder)).inForce.map((one) => one.topic),
    ["stays"],
  );
  const scope = `project:${projectRootOf(folder)}`;
  assert.deepEqual(kept(scope, "review"), { by: vocabulary.person, why: "Không cần nữa:\nđã bỏ ***".normalize("NFC") });
  assert.deepEqual(kept(scope, "branch"), { by: vocabulary.person, why: "" });
  assert.deepEqual([supervisor.inbox.length, lead.inbox.length], inboxes, "a strike opened a seat's turn");

  const block = (text: string) => text.split("## Decisions in force")[1] ?? "";
  const leads = block(await mailed(supervisor, lead, "Take the printer."));
  const sups = block(await mailed(lead, supervisor, "The parser is in."));
  for (const told of [leads, sups]) {
    assert.match(told, /stays: The stays rule holds/);
    assert.doesNotMatch(told, /review rule|branch rule/);
  }
});

test("a strike is refused for a decision replaced since the tab read it, one ended, and one another project's tab shows, and ends nothing", async () => {
  const folder = projectFolder("tab-refused");
  const other = projectFolder("tab-refused-other");
  const supervisor = await seat("sup-refused", "claude-supervisor", null, "[Supervisor] refused", folder);
  await records(supervisor, "One review.", [{ topic: "review" }]);
  const first = await idOf(folder, "review");
  await records(supervisor, "Two reviews.", [{ topic: "review", statement: "Two reviews for every change." }]);
  const second = await idOf(folder, "review");
  await assert.rejects(strike(folder, first), /no longer in force here/);
  await assert.rejects(strike(other, second), /no longer in force here/);
  assert.deepEqual(
    (await tab(folder)).inForce.map((one) => one.id),
    [second],
  );
  await strike(folder, second);
  await assert.rejects(strike(folder, second), /no longer in force here/);
});

test("while a project's decisions are off its tab gives none, and none is read or struck there; on again, it is in force as it was", async () => {
  const folder = projectFolder("tab-off");
  const supervisor = await seat("sup-off", "claude-supervisor", null, "[Supervisor] off", folder);
  await records(supervisor, "Two reviews.", [{ topic: "review" }]);
  const review = await idOf(folder, "review");
  projectSettings("tab-off", { decisions: { mode: "off" } });
  const off = await tab(folder, true);
  assert.deepEqual([off.off, off.inForce, off.closed], [true, [], []]);
  await assert.rejects(messages(folder, review), /no longer shows/);
  await assert.rejects(strike(folder, review), /no longer in force here/);
  projectSettings("tab-off", {});
  assert.equal(await idOf(folder, "review"), review);
});

test("the ended decisions, given when asked, say whose word each was and how it ended: struck by the person with their reason or none, withdrawn by a seat, or replaced", async () => {
  const folder = projectFolder("tab-ended");
  const supervisor = await seat("sup-ended", "claude-supervisor", null, "[Supervisor] ended", folder);
  await records(supervisor, "The rules.", [
    { topic: "struck", whose: OWN },
    { topic: "plain" },
    { topic: "dropped" },
    { topic: "replaced" },
  ]);
  await strike(folder, await idOf(folder, "struck"), "No need.");
  await strike(folder, await idOf(folder, "plain"));
  await records(supervisor, "Drop it.", [{ do: "withdraw", topic: "dropped", reason: "The owner dropped it." }]);
  await records(supervisor, "Again.", [{ topic: "replaced", whose: OWN }]);
  assert.deepEqual((await tab(folder)).closed, [], "listed only when asked");
  const shown = await tab(folder, true);

  const ends = Object.fromEntries(
    shown.closed
      .filter((one) => one.scope === "project")
      .map((one) => [
        one.topic,
        [one.whose, one.state, one.withdrawn && [one.withdrawn.byPerson, one.withdrawn.by, one.withdrawn.reason]],
      ]),
  );
  assert.deepEqual(ends, {
    struck: [OWN, "withdrawn", [true, null, "No need."]],
    plain: [OWNER, "withdrawn", [true, null, null]],
    dropped: [OWNER, "withdrawn", [false, "the Supervisor", "The owner dropped it."]],
    replaced: [OWNER, "superseded", null],
  });
});
