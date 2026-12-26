import { PROJECT, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, mock, test } from "node:test";
import bounds from "../shared/knowledge.json";
import { roomDecisionMessages, roomDecisions } from "../shared/room";
import settings from "../shared/settings.json";
import { DecisionStore } from "../server/knowledge/decisions-store";
import { dropSwitchesCache, roomProjectDir } from "../server/orchestration/registry";
import { pluginRoom } from "./support/plugin";
import { turnOf, type TestSeat } from "./support/seats";

/** A project's registration that gives its purpose and what done looks like, in a room whose own decisions are off: recorded by that call as the person's words, or refused with nothing changed, or said not recorded. */

const { seat, agents, client, endTurn, turnEnds, call, context } = pluginRoom(["claude-hq", "claude-supervisor"], {
  timers: "clock",
  client: { providers: { waitForReady: async () => ({ entries: [] }) } },
});

const { purposeKind: PURPOSE, doneKind: DONE, ruleKind: RULE, byOwner: OWNER } = bounds.decide;
const WORDS = { purpose: "The tool converts units offline.", done: "Every unit pair converts both ways." };
const MOST = 100;

const settle = async () => {
  for (let waited = 0; waited < 10; waited += 1) await new Promise((resolve) => setTimeout(resolve, 10));
};

/** A folder the app lists as a project the room has not registered. */
function appFolder(name: string, listed = true): string {
  const folder = join(PROJECT, "..", name);
  mkdirSync(folder, { recursive: true });
  const projects = listed ? [{ projectDisplayName: name, projectRootPath: folder }] : [];
  client.projects.list = async () => ({ projects });
  return folder;
}

const homeOf = (name: string) => join(ROOM_HOME, "projects", name);

/** A project's own settings, as its owner writes them. */
function projectSettings(name: string, content: object): void {
  mkdirSync(homeOf(name), { recursive: true });
  const file = join(homeOf(name), "project.json");
  writeFileSync(file, JSON.stringify(content));
  dropSwitchesCache(file);
}

/** What the store holds in force and ended for a project, each as kept. */
function held(folder: string) {
  const store = new DecisionStore(join(ROOM_HOME, "decisions"), 1000);
  const row = (one: { topic: string; statement: string; whose: string; version: number; recordedBy: string }) => ({
    topic: one.topic,
    statement: one.statement,
    whose: one.whose,
    version: one.version,
    recordedBy: one.recordedBy,
  });
  try {
    const scope = `project:${folder}`;
    return { inForce: store.activeIn([scope], 200).map(row), ended: store.endedIn([scope], 200).map(row) };
  } finally {
    store.close();
  }
}

/** How many times the room has laid `who`'s prompt again since this was asked. */
function reloads(who: TestSeat): () => number {
  const handle = agents[who.agent.id] as { reload(options: object): Promise<unknown> };
  const reload = handle.reload;
  let done = 0;
  handle.reload = async (options) => {
    const answer = await reload(options);
    done += 1;
    return answer;
  };
  return () => done;
}

const register = (hq: TestSeat, args: Record<string, unknown>) => hq.call("seatwork_register_project", args);

/** Records `count` rules in force for the project of `who`. */
async function rules(who: TestSeat, count: number): Promise<void> {
  for (let n = 1; n <= count; n += 1)
    await who.call("seatwork_decisions", {
      do: "decide",
      kind: RULE,
      whose: OWNER,
      topic: `rule ${n}`,
      statement: `Rule number ${n} holds.`,
    });
}

let hq: TestSeat;
before(async () => {
  mock.timers.tick(60_000);
  hq = await seat("hq-register", "claude-hq", null, "[HQ] register", roomProjectDir());
});

test("a registration that turns a project's decisions on records its purpose and what done looks like as the person's, by the caller, so a Supervisor opened in the same turn starts on both, and `read` and the app's tab find the person's message of that turn", async () => {
  const folder = appFolder("first-words");
  const turnId = "register-1";
  const typed = "Onboard it: it converts units offline, done when every pair converts both ways.";
  await call("agent.turn.before", { agent: hq.agent, turnId, turn: turnOf(turnId) }, context);
  mock.timers.tick(1000);
  const answer = await register(hq, { path: folder, decisions: "on", ...WORDS });
  assert.ok(answer.endsWith(" Its purpose (v1) and done (v1) are recorded as your Owner's word."), answer);
  const kept = { whose: OWNER, version: 1, recordedBy: hq.agent.id };
  assert.deepEqual(
    held(folder).inForce.sort((a, b) => b.topic.localeCompare(a.topic)),
    [
      { topic: bounds.decide.purposeTopic, statement: WORDS.purpose, ...kept },
      { topic: bounds.decide.doneTopic, statement: WORDS.done, ...kept },
    ],
  );
  const supervisor = await seat("sup-first", "claude-supervisor", hq.agent.id, "[Supervisor] first", folder);
  const day = new Date().toISOString().slice(0, 10);
  for (const [kind, words] of [
    [PURPOSE, WORDS.purpose],
    [DONE, WORDS.done],
  ])
    assert.ok(supervisor.prompt.includes(`- [project] ${kind}: ${words} (since ${day}; v1; ${OWNER}'s)`), kind);
  assert.doesNotMatch(supervisor.prompt, /is in force for your project/);
  mock.timers.tick(1000);
  await endTurn(
    hq,
    [
      { type: "user_message", text: typed, clientMessageId: "typed-register-1" },
      { type: "assistant_message", text: "Onboarded." },
    ],
    turnId,
  );
  await settle();
  const { inForce } = roomDecisions.output.parse(await call("rpc room.decisions", { folder, earlier: false }, context));
  assert.equal(inForce.length, 2);
  for (const { id } of inForce) {
    const shown = roomDecisionMessages.output.parse(
      await call("rpc room.decision-messages", { folder, id }, context),
    ) as { messages?: { text: string }[] };
    assert.deepEqual(
      shown.messages?.map((one) => one.text),
      [typed],
    );
  }
  for (const kind of [PURPOSE, DONE]) {
    const read = JSON.parse(await hq.call("seatwork_decisions", { do: "read", kind, project: folder }));
    assert.deepEqual(
      read.turn.messages?.map((one: { text: string }) => one.text),
      [typed],
      kind,
    );
  }
});

test("the words are recorded for the project at the folder registered, where another project is registered under that folder's name", async () => {
  const other = appFolder("other-folder");
  await register(hq, { path: other, name: "shared-name", decisions: "on" });
  const folder = appFolder("shared-name");
  await register(hq, { path: folder, name: "own-name", decisions: "on", ...WORDS });
  assert.deepEqual(
    held(folder)
      .inForce.map((one) => one.statement)
      .sort(),
    [WORDS.done, WORDS.purpose],
  );
  assert.deepEqual(held(other), { inForce: [], ended: [] });
});

test("a registration again with another purpose makes its next version, leaves the done not given as it is, and its open Supervisor is told as at any change", async () => {
  const folder = appFolder("next-words");
  await register(hq, { path: folder, decisions: "on", ...WORDS });
  const supervisor = await seat("sup-next", "claude-supervisor", hq.agent.id, "[Supervisor] next", folder);
  const answer = await register(hq, { path: folder, purpose: "The tool converts units and currencies." });
  assert.ok(answer.endsWith(" Its purpose (v2) is recorded as your Owner's word."), answer);
  const { inForce, ended } = held(folder);
  assert.deepEqual(inForce.map((one) => `${one.topic} v${one.version}: ${one.statement}`).sort(), [
    `${bounds.decide.doneTopic} v1: ${WORDS.done}`,
    `${bounds.decide.purposeTopic} v2: The tool converts units and currencies.`,
  ]);
  assert.deepEqual(
    ended.map((one) => one.statement),
    [WORDS.purpose],
  );
  await hq.mail({ to: supervisor.agent.id, subject: "Go on", body: "Go on.", needs: "nothing" });
  await settle();
  assert.match(supervisor.inbox.at(-1)!, /purpose: The tool converts units and currencies\. \(since [\d-]+; v2; /);
});

test("a registration again with the words in force records neither, says so, and neither tells nor lays again its open Supervisor long at rest; with one of them changed it records that one alone", async () => {
  const folder = appFolder("same-words");
  await register(hq, { path: folder, decisions: "on", ...WORDS });
  const supervisor = await seat("sup-same", "claude-supervisor", hq.agent.id, "[Supervisor] same", folder);
  // the app dates its rest from the end of its turn
  await turnEnds(supervisor, "Ready.");
  mock.timers.tick((settings.cacheColdMinutes + 1) * 60_000);
  await settle();
  const done = reloads(supervisor);
  const before = held(folder);
  const answer = await register(hq, { path: folder, ...WORDS });
  assert.ok(
    answer.endsWith(" Its purpose (v1) and done (v1) are in force already in the same words: nothing recorded."),
    answer,
  );
  assert.deepEqual(held(folder), before);
  await settle();
  assert.equal(done(), 0);
  await hq.mail({ to: supervisor.agent.id, subject: "Go on", body: "Go on.", needs: "nothing" });
  await settle();
  assert.doesNotMatch(supervisor.inbox.at(-1)!, /decisions in force/);
  const mixed = await register(hq, { path: folder, ...WORDS, done: "Every unit pair converts, and says so." });
  assert.ok(
    mixed.endsWith(
      " Its done (v2) is recorded as your Owner's word. Its purpose (v1) is in force already in the same words: nothing recorded.",
    ),
    mixed,
  );
});

test("a registration again leaves a purpose of the same words the detail it carries, where a `decide` with none drops it; one of other words drops it and says so", async () => {
  const folder = appFolder("detail-words");
  await register(hq, { path: folder, decisions: "on", ...WORDS });
  const decided = async (more: Record<string, unknown>) =>
    JSON.parse(
      await hq.call("seatwork_decisions", {
        do: "decide",
        kind: PURPOSE,
        whose: OWNER,
        project: folder,
        statement: WORDS.purpose,
        ...more,
      }),
    );
  const detail = "Length and mass first.";
  const inForce = async () =>
    JSON.parse(await hq.call("seatwork_decisions", { do: "read", kind: PURPOSE, project: folder }));
  assert.equal((await decided({ detail })).version, 2);
  const again = await register(hq, { path: folder, decisions: "on", ...WORDS });
  assert.ok(
    again.endsWith(" Its purpose (v2) and done (v1) are in force already in the same words: nothing recorded."),
    again,
  );
  assert.equal((await inForce()).detail, detail);
  // a seat's null is an argument left out
  const { version, dropped } = await decided({ detail: null });
  assert.deepEqual([version, typeof dropped], [3, "string"]);
  const { detail: laid } = await decided({ detail });
  const size = parseInt(laid, 10);
  const other = await register(hq, { path: folder, purpose: "The tool converts units and currencies." });
  assert.ok(
    other.endsWith(
      ` Its purpose (v5) is recorded as your Owner's word. Its purpose: v4 carried a detail of ${size} characters; v5 has none.`,
    ),
    other,
  );
  assert.equal((await inForce()).detail, undefined);
});

test("words given with the switch reach an open Supervisor long at rest in the one prompt that lays it the switched tools, with no note after it", async () => {
  const folder = appFolder("open-words");
  await register(hq, { path: folder });
  const supervisor = await seat("sup-open", "claude-supervisor", hq.agent.id, "[Supervisor] open", folder);
  // the app dates its rest from the end of its turn
  await turnEnds(supervisor, "Ready.");
  mock.timers.tick((settings.cacheColdMinutes + 1) * 60_000);
  await settle();
  const done = reloads(supervisor);
  await register(hq, { path: folder, decisions: "on", ...WORDS });
  await settle();
  assert.equal(done(), 1);
  assert.ok(supervisor.prompt.includes(WORDS.purpose) && supervisor.prompt.includes(WORDS.done));
  await hq.mail({ to: supervisor.agent.id, subject: "Go on", body: "Go on.", needs: "nothing" });
  await settle();
  assert.doesNotMatch(supervisor.inbox.at(-1)!, /decisions in force/);
});

test("a purpose or a done `decide` would refuse refuses the whole registration with its reason: no workspace opened, nothing registered, set or recorded", async () => {
  const folder = appFolder("bad-words", false);
  const open = client.workspaces.open;
  let opened = 0;
  client.workspaces.open = async (...args: unknown[]) => {
    opened += 1;
    return open(...args);
  };
  const registry = readFileSync(join(ROOM_HOME, "projects.json"), "utf8");
  const most = bounds.decide.statementChars;
  try {
    for (const [words, why] of [
      [{ ...WORDS, purpose: "Units." }, "purpose: it is too short to say anything"],
      [
        { ...WORDS, done: "x".repeat(most + 1) },
        `done: it is ${most + 1} characters, past ${most}: say it in one shorter sentence`,
      ],
    ] as const)
      await assert.rejects(register(hq, { path: folder, law: "Test it.", decisions: "on", ...words }), {
        message: why,
      });
  } finally {
    client.workspaces.open = open;
  }
  assert.equal(opened, 0);
  assert.equal(readFileSync(join(ROOM_HOME, "projects.json"), "utf8"), registry);
  assert.ok(!existsSync(homeOf("bad-words")));
  assert.deepEqual(held(folder), { inForce: [], ended: [] });
});

test("a project with no place left for the words given refuses the registration while its decisions are on, but for words that replace ones in force", async () => {
  const folder = appFolder("full-words");
  await register(hq, { path: folder, decisions: "on" });
  const supervisor = await seat("sup-full", "claude-supervisor", hq.agent.id, "[Supervisor] full", folder);
  await rules(supervisor, MOST - 1);
  const full = (count: number, most: string) =>
    `${count} decisions are in force for the project, ${most}: replace or withdraw one first`;
  // by the project's name in the app too, and with a law the refusal must leave unwritten
  for (const path of [folder, "full-words"])
    await assert.rejects(register(hq, { path, law: "Test it.", ...WORDS }), {
      message: full(MOST - 1, `of the ${MOST} one scope holds`),
    });
  // and with its folder no longer listed by the app
  appFolder("full-words", false);
  await assert.rejects(register(hq, { path: folder, law: "Test it.", ...WORDS }), / one scope holds: /);
  appFolder("full-words");
  assert.ok(!existsSync(join(homeOf("full-words"), "law.md")));
  assert.equal(held(folder).inForce.length, MOST - 1);
  await register(hq, { path: folder, purpose: WORDS.purpose });
  const again = await register(hq, { path: folder, purpose: "The tool converts units and currencies." });
  assert.match(again, / Its purpose \(v2\) is recorded /);
  // back to the room's off by the call, or turned off, the project takes no word, so its bound refuses nothing
  for (const decisions of ["room", "off"])
    assert.match(await register(hq, { path: folder, decisions, done: WORDS.done }), / Its done is not recorded: /);
  await assert.rejects(register(hq, { path: folder, decisions: "on", done: WORDS.done }), {
    message: full(MOST, "the most one scope holds"),
  });
});

test("where the project's decisions are off after the call nothing is recorded, and the answer says so", async () => {
  const folder = appFolder("off-words");
  const plain = await register(hq, { path: folder, ...WORDS });
  assert.ok(plain.endsWith(" Its purpose and done are not recorded: decisions are off in this room."), plain);
  const own = await register(hq, { path: folder, decisions: "off", purpose: WORDS.purpose });
  assert.match(
    own,
    / Its purpose is not recorded: decisions are off in off-words's own settings \(.*project\.json\)\.$/,
  );
  assert.deepEqual(held(folder), { inForce: [], ended: [] });
});

test("a registration without the two words records nothing and says nothing of them, with decisions on and off", async () => {
  const folder = appFolder("no-words");
  let plain = "";
  for (const decisions of ["off", "on"]) {
    await register(hq, { path: folder, decisions });
    plain = await register(hq, { path: folder, decisions });
    assert.match(plain, /The room's project guard was on already\.$/);
    assert.deepEqual(held(folder), { inForce: [], ended: [] });
  }
  assert.equal(
    await register(hq, { path: folder, purpose: WORDS.purpose }),
    `${plain} Its purpose (v1) is recorded as your Owner's word.`,
  );
});
