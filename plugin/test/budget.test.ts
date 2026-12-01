import { ROOM_HOME, shipSql } from "./support/room";
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { Operations } from "../server/operations/index";
import { DOWN, operationsAt } from "./support/operations";
import { OperationsStore } from "../server/operations/store";
import { Budget } from "../server/operations/budget";
import operations from "../shared/operations.json";
import { Sqlite, storeStats } from "../server/sqlite";
import { SQL_DIR } from "../server/paths";
import { plansOf } from "./support/plans";

shipSql();
let homes = 0;

const A = "/work/alpha";
const B = "/work/beta";

/** An operations district over its own folder, with seats placed in projects, a clock, and a mailbox. */
function rig(
  options: { dir?: string; policy?: Record<string, unknown>; operators?: string[]; registered?: string[] } = {},
) {
  const state = {
    projects: { a1: A, a2: A, b1: B, hq: null } as Record<string, string | null>,
    tops: { [A]: "a1", [B]: "b1" } as Record<string, string>,
  };
  const lifted: string[] = [];
  const { ops, dir, policy, mailed, persisted, at } = operationsAt(`budget-${(homes += 1)}`, {
    start: "2026-10-15T10:00:00.000Z",
    policy: options.policy ?? { budget: {} },
    dir: options.dir,
    operators: options.operators,
    deps: {
      projectOf: (seat) => state.projects[seat] ?? null,
      topSeat: (project) => state.tops[project] ?? null,
      lifted: async (project) => void lifted.push(project),
      registered: (project) => options.registered?.includes(project) ?? false,
    },
  });
  const budget = () =>
    (
      ops.act("hq-1", { do: "budget" }) as {
        budget: {
          day: string;
          held: { project: string; reason: string }[];
          projects: { project: string; today: { turns: number }; cap: unknown; recent: string[] }[];
        };
      }
    ).budget;
  return { ops, dir, state, policy, mailed, lifted, persisted, at, budget };
}

const today = (view: ReturnType<ReturnType<typeof rig>["budget"]>, project: string) =>
  view.projects.find((one) => one.project === project)?.today;

/** Ends `n` turns of a seat, of `role` where one is given. */
const turns = (ops: Operations, seat: string, n: number, role?: string) => {
  for (let i = 0; i < n; i += 1) ops.spent(seat, role);
};

test("a project's turns are counted per UTC day, seats in no project under none of them, and survive a restart", () => {
  const { ops, dir, budget, policy } = rig();
  turns(ops, "a1", 2);
  ops.spent("a2");
  ops.spent("b1");
  assert.deepEqual(today(budget(), A), { turns: 3 });
  turns(ops, "old", 2);
  assert.deepEqual(today(budget(), "(no project)"), { turns: 2 });
  ops.close();

  const again = rig({ dir, policy });
  again.ops.spent("a1");
  assert.deepEqual(today(again.budget(), A), { turns: 4 });
  again.at("2026-10-16T00:00:05.000Z");
  again.ops.spent("a1");
  const view = again.budget();
  assert.equal(view.day, "2026-10-16");
  assert.deepEqual(
    view.projects.find((one) => one.project === A),
    { project: A, today: { turns: 1 }, cap: null, recent: ["2026-10-15 4 turns"] },
  );
  assert.deepEqual(view.projects.find((one) => one.project === B)?.recent, ["2026-10-15 1 turn"]);
  again.ops.close();
});

test("a project's turns are kept by role too, with the output tokens of its turns, whole and never below zero", () => {
  const { ops, budget } = rig();
  ops.spent("a1", "peer", 1199.6);
  ops.spent("a2", "lead", 400);
  ops.spent("a1", "peer", 800);
  ops.spent("a2");
  ops.spent("a2", "lead", -30);
  ops.spent("a2", "lead", Number.NaN);
  const row = budget().projects.find((one) => one.project === A) as { today: object; byRole?: object };
  assert.deepEqual(row.today, { turns: 6 }, "a turn with no role counts for the project only");
  assert.deepEqual(row.byRole, {
    peer: { turns: 2, outputTokens: 2000 },
    lead: { turns: 3, outputTokens: 400 },
  });
  ops.close();
});

test("the budget reading ranks projects by today's turns, then by their turns over the days it reads, then by name", () => {
  const { ops, budget, state, at } = rig();
  for (const name of ["x", "y", "z", "a", "b"]) state.projects[`r${name}`] = `/r/${name}`;
  at("2026-10-14T10:00:00.000Z");
  turns(ops, "rx", 3);
  ops.spent("ry");
  at("2026-10-15T10:00:00.000Z");
  for (const seat of ["rx", "ry", "ra", "rb"]) ops.spent(seat);
  turns(ops, "rz", 2);
  assert.deepEqual(
    budget().projects.map((one) => one.project),
    ["/r/z", "/r/x", "/r/y", "/r/a", "/r/b"],
  );
  ops.close();
});

test("the budget reading is bounded and says how many projects it left out", () => {
  const { ops, budget, state } = rig();
  state.projects = {
    ...state.projects,
    ...Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`s${i}`, `/p/${i}`])),
  };
  for (let i = 0; i < 25; i += 1) turns(ops, `s${i}`, i + 1);
  const view = budget() as ReturnType<typeof budget> & { projectsLeftOut?: string };
  assert.equal(view.projects.length, operations.spendProjectsShown, "the reading is bounded");
  assert.equal(view.projects[0].project, "/p/24");
  assert.equal(view.projects.at(-1)?.project, `/p/${25 - operations.spendProjectsShown}`);
  assert.match(
    view.projectsLeftOut ?? "",
    new RegExp(`^${25 - operations.spendProjectsShown} more projects ran turns`),
    "and says what it left out",
  );
  ops.close();
});

test("a reading over more days of turns than it holds keeps the newest days of every project and says how many rows it left out", () => {
  const { ops, budget, state, at } = rig();
  const days = ["09", "10", "11", "12", "13", "14", "15"].map((day) => `2026-10-${day}`);
  const projects = 360;
  days.forEach((day) => {
    at(`${day}T10:00:00.000Z`);
    for (let i = 0; i < projects; i += 1) {
      state.projects[`s${i}`] = `/many/${i}`;
      ops.spent(`s${i}`);
    }
  });
  const view = budget() as ReturnType<typeof budget> & { leftOut?: string };
  assert.equal(view.projects.length, 20);
  for (const one of view.projects)
    assert.match(one.recent[0], /^2026-10-14 /, `${one.project} lost its newest day before today`);
  assert.match(view.leftOut ?? "", /^520 rows of daily turns/);
  ops.close();
});

test("with no cap the room counts and shows, and never holds anything", async () => {
  const { ops, budget, mailed } = rig();
  turns(ops, "a1", 200);
  assert.equal(ops.holds("a1"), null);
  assert.equal(ops.holdsProject(A), null);
  assert.deepEqual(budget().held, []);
  await ops.tick();
  assert.deepEqual(
    mailed.filter((one) => /budget|held/i.test(one.subject)),
    [],
  );
  ops.close();
});

const GROUNDS = {
  reason: "Alpha runs most of the room's turns and its day ends with nothing to show.",
  evidence: "budget reading: alpha ended 480 of its 500 turns by noon on each of the last three days.",
};

/** The operator reads the budget and its log in this turn, as a change needs. */
const readBudget = (ops: Operations) => {
  ops.act("hq-1", { do: "budget" });
  ops.act("hq-1", { do: "log", district: "budget" });
};

test("a project past its cap is held and the others are not; the project's own cap wins over the default", () => {
  const { ops } = rig({ policy: { budget: { default: { dailyTurns: 20 }, projects: { [A]: { dailyTurns: 5 } } } } });
  turns(ops, "a1", 4);
  assert.equal(ops.holds("a1"), null, "just under");
  ops.spent("a1");
  assert.match(
    ops.holds("a1") ?? "",
    /^5 turns ended of its 5 a day; held until 2026-10-16 00:00 UTC or until the cap is raised$/,
  );
  assert.equal(ops.holds("a2"), ops.holds("a1"), "every seat of the project");
  turns(ops, "b1", 19);
  assert.equal(ops.holds("b1"), null, "the project has no cap of its own: the default holds, 20");
  ops.spent("b1");
  assert.match(ops.holds("b1") ?? "", /^20 turns ended of its 20 a day/);
  turns(ops, "hq", 30);
  assert.equal(ops.holds("hq"), null, "the room's own seats, and seats in no project, are never held");
  assert.equal(ops.holdsProject(A), ops.holds("a1"));
  assert.equal(ops.holdsProject(null), null);
  ops.close();
});

test("a cap that is no positive number is no cap", () => {
  const caps = { "/work/zero": 0, "/work/text": "5", "/work/negative": -1, "/work/none": null };
  const { ops, state } = rig({
    policy: {
      budget: {
        projects: Object.fromEntries(Object.entries(caps).map(([project, dailyTurns]) => [project, { dailyTurns }])),
      },
    },
  });
  for (const project of Object.keys(caps)) {
    state.projects[project] = project;
    turns(ops, project, 6);
    assert.equal(ops.holds(project), null, project);
  }
  ops.close();
});

test("the hold is kept by a restart, ends at the next UTC day, and ends at once when the cap is raised", async () => {
  const first = rig({ policy: { budget: { projects: { [A]: { dailyTurns: 5 } } } } });
  turns(first.ops, "a1", 5);
  first.ops.close();

  const { ops, at, lifted, dir } = rig({ dir: first.dir, policy: first.policy });
  assert.ok(ops.holds("a1"), "a restart keeps the hold");
  at("2026-10-15T23:59:00.000Z");
  assert.ok(ops.holds("a1"));
  at("2026-10-16T00:00:01.000Z");
  assert.equal(ops.holds("a1"), null, "the day ended");
  await ops.tick();
  assert.deepEqual(lifted, [A], "the held seats' mail is started again");
  await ops.tick();
  assert.deepEqual(lifted, [A], "once");
  ops.close();

  const raised = rig({ dir: `${dir}-raised`, policy: { budget: { projects: { [A]: { dailyTurns: 5 } } } } });
  turns(raised.ops, "a1", 5);
  assert.ok(raised.ops.holds("a1"));
  (raised.policy.budget as { projects: Record<string, { dailyTurns: number }> }).projects[A].dailyTurns = 8;
  assert.equal(raised.ops.holds("a1"), null, "at once");
  await raised.ops.tick();
  assert.deepEqual(raised.lifted, [A]);
  turns(raised.ops, "a1", 3);
  assert.ok(raised.ops.holds("a1"), "at the new cap it is held again");
  delete (raised.policy.budget as { projects?: unknown }).projects;
  assert.equal(raised.ops.holds("a1"), null);
  raised.ops.close();
});

test("a cap lowered under the turns a project ended today holds it at the next minute", async () => {
  const { ops, policy, lifted } = rig({ policy: { budget: { projects: { [A]: { dailyTurns: 50 } } } } });
  turns(ops, "a1", 6);
  assert.equal(ops.holds("a1"), null);
  (policy.budget as { projects: Record<string, { dailyTurns: number }> }).projects[A].dailyTurns = 5;
  assert.equal(ops.holds("a1"), null, "nothing is read until a turn ends or the minute passes");
  await ops.tick();
  assert.match(ops.holds("a1") ?? "", /^6 turns ended of its 5 a day/);
  assert.deepEqual(lifted, []);
  ops.close();
});

test("a hold is one INCIDENT for the operators and one quiet mail for the project's top seat, even across a restart", async () => {
  const first = rig({ policy: { budget: { projects: { [A]: { dailyTurns: 5 } } } } });
  turns(first.ops, "a1", 5);
  first.ops.close();
  // the process stopped before the minute that tells of the hold
  const { ops, mailed, at } = rig({ dir: first.dir, policy: first.policy });
  await ops.tick();
  const incident = mailed.filter((one) => one.to === "hq-1");
  assert.equal(incident.length, 1);
  assert.match(incident[0].subject, /^INCIDENT: 1 in budget$/);
  assert.match(incident[0].body, new RegExp(`\\[budget\\] budget: ${A} is over its daily cap`));
  const notice = mailed.filter((one) => one.to === "a1");
  assert.equal(notice.length, 1);
  assert.equal(notice[0].quiet, true, "it starts no turn of its own");
  assert.match(notice[0].key ?? "", /^budget:/);
  assert.match(notice[0].subject, /^BUDGET: this project is held/);
  assert.match(notice[0].body, /5 turns ended of its 5 a day/);
  at("2026-10-15T10:10:00.000Z");
  await ops.tick();
  await ops.tick();
  assert.equal(mailed.length, 2, "told once");
  ops.close();
  const restarted = rig({ dir: first.dir, policy: first.policy });
  await restarted.ops.tick();
  assert.equal(restarted.mailed.length, 0, "a hold already told is not told again by the next process");
  restarted.ops.close();
});

test("a second project held the same day is an incident of its own, told when the operators are next told", async () => {
  const { ops, mailed, at } = rig({ policy: { budget: { default: { dailyTurns: 5 } } } });
  turns(ops, "a1", 5);
  await ops.tick();
  turns(ops, "b1", 5);
  await ops.tick();
  assert.deepEqual(
    mailed.map((one) => one.to),
    ["a1", "hq-1", "b1"],
  );
  at("2026-10-15T10:16:00.000Z");
  await ops.tick();
  const second = mailed.at(-1)!;
  assert.equal(second.to, "hq-1");
  assert.match(second.body, new RegExp(`${B} is over its daily cap`));
  assert.doesNotMatch(second.body, new RegExp(`${A} is over`));
  ops.close();
});

test("the operator may lower a cap and never raise one: not by a value, not by undoing its own change", () => {
  const { min, max } = operations.tunables["budget.projects[*].dailyTurns"];
  const { ops, policy, persisted } = rig({
    policy: {
      budget: {
        default: { dailyTurns: 2000 },
        projects: { [A]: { dailyTurns: 500 }, "/work/my.app": { dailyTurns: 900 }, "/work/beta/": { dailyTurns: 800 } },
      },
    },
  });
  ops.spent("a1");
  const tune = (path: string, value: unknown, more: object = {}) =>
    ops.act("hq-1", { do: "tune", path, value, ...GROUNDS, ...more });
  assert.throws(() => tune(`budget.projects[${A}].dailyTurns`, 300), /read budget in this turn first/);
  readBudget(ops);
  const key = `budget.projects[${A}].dailyTurns`;
  assert.throws(() => tune(key, 800), /you may only lower it/);
  assert.throws(() => tune(key, 500), /you may only lower it/);
  const bounds = new RegExp(`is a whole number from ${min} to ${max}$`);
  assert.throws(() => tune(key, min - 1), bounds);
  assert.throws(() => tune(key, min + 0.5), bounds);
  assert.throws(() => tune(key, max + 1), bounds);
  assert.throws(() => tune(`budget.projects[/work/unknown].dailyTurns`, 300), /no project \/work\/unknown/);
  assert.throws(() => tune("budget.projects.dailyTurns", 300), /not one the room tunes on its own/);
  const done = tune(key, 300);
  assert.deepEqual((policy.budget as { projects: Record<string, unknown> }).projects[A], { dailyTurns: 300 });
  assert.deepEqual(persisted, [[key, 300]]);
  assert.match(String(done.line), /budget\.projects\[\/work\/alpha\]\.dailyTurns: 500 -> 300/);
  assert.throws(() => tune(key, 400), /you may only lower it/);
  assert.throws(
    () => ops.act("hq-1", { do: "revert", id: done.id, ...GROUNDS }),
    /only the person raises .*undoing a change would raise it/,
  );
  // a project with a dot in its folder name is addressed whole
  tune("budget.projects[/work/my.app].dailyTurns", 400);
  assert.deepEqual((policy.budget as { projects: Record<string, unknown> }).projects["/work/my.app"], {
    dailyTurns: 400,
  });
  // a folder the owner spelled another way is changed under the owner's key, never beside it under a second one
  assert.throws(() => tune("budget.projects[/work/beta].dailyTurns", 900), /is 800: you may only lower it/);
  tune("budget.projects[/work/beta].dailyTurns", 600);
  assert.deepEqual(Object.keys((policy.budget as { projects: object }).projects), [A, "/work/my.app", "/work/beta/"]);
  assert.deepEqual(persisted.at(-1), ["budget.projects[/work/beta/].dailyTurns", 600]);
  tune("budget.default.dailyTurns", 1500);
  assert.throws(() => tune("budget.default.dailyTurns", 1800), /you may only lower it/);
  ops.close();
});

test("a project the room registered can be capped by its operator before it runs a turn", () => {
  const fresh = "/work/fresh";
  const { ops, policy } = rig({ registered: [fresh] });
  readBudget(ops);
  ops.act("hq-1", { do: "tune", path: `budget.projects[${fresh}].dailyTurns`, value: 100, ...GROUNDS });
  assert.deepEqual((policy.budget as { projects: Record<string, unknown> }).projects[fresh], { dailyTurns: 100 });
  assert.throws(
    () => ops.act("hq-1", { do: "tune", path: "budget.projects[/work/unknown].dailyTurns", value: 30, ...GROUNDS }),
    /no project \/work\/unknown/,
  );
  ops.close();
});

test("a project held to the default's cap cannot be given a cap above it, and one with a cap of its own not above its own", () => {
  const { ops, policy } = rig({
    policy: { budget: { default: { dailyTurns: 2000 }, projects: { [B]: { dailyTurns: 90 } } } },
  });
  ops.spent("a1");
  readBudget(ops);
  const tune = (project: string, value: number) =>
    ops.act("hq-1", { do: "tune", path: `budget.projects[${project}].dailyTurns`, value, ...GROUNDS });
  assert.throws(() => tune(A, 5000), /is 2000: you may only lower it/);
  assert.throws(() => tune(A, 2000), /is 2000: you may only lower it/);
  tune(A, 1500);
  assert.deepEqual((policy.budget as { projects: Record<string, unknown> }).projects[A], { dailyTurns: 1500 });
  assert.throws(() => tune(B, 100), /is 90: you may only lower it/);
  ops.close();
});

test("the policy listing shows each project's cap under the key that tunes it, and a key the policy leaves unset as null", () => {
  const { ops } = rig({ policy: { budget: { projects: { [A]: { dailyTurns: 50 }, [B]: { dailyTurns: 90 } } } } });
  const tunable = ops.act("hq-1", { do: "policy" }).tunable as Record<string, { value: unknown; only?: string }>;
  assert.deepEqual(tunable["budget.projects[*].dailyTurns"].value, { [A]: 50, [B]: 90 });
  assert.equal(tunable["budget.projects[*].dailyTurns"].only, "lower");
  assert.equal(tunable["budget.default.dailyTurns"].value, null);
  ops.close();
});

test("the retention of the turn rows: days past the keep and a hold long past go", () => {
  const dir = join(ROOM_HOME, "budget-expire");
  rmSync(dir, { recursive: true, force: true });
  let now = new Date("2026-09-01T10:00:00.000Z");
  const store = new OperationsStore(dir, 1000, () => now);
  store.spend("/p/a", "2026-09-01", "peer", 10);
  store.spend("/p/a", "2026-09-30", "peer", 10);
  store.addHold({ project: "/p/a", day: "2026-09-01", since: now.toISOString(), reason: "r" });
  now = new Date("2026-09-30T10:00:00.000Z");
  store.spend("/p/a", "2026-09-30");
  store.expireSpend("2026-09-10");
  assert.deepEqual(
    store.spendFrom("2000-01-01").rows.map((row) => [row.day, row.turns]),
    [["2026-09-30", 2]],
  );
  assert.deepEqual(store.spendByRole("2026-09-01", ["/p/a"]), []);
  assert.equal(store.holdRows().length, 0);
  store.close();
});

test("the budget keeps its days of turns: a day past the keep goes when it expires, the days within it stay", () => {
  const dir = join(ROOM_HOME, "budget-keep");
  rmSync(dir, { recursive: true, force: true });
  const start = Date.parse("2026-09-01T10:00:00.000Z");
  let now = new Date(start);
  const store = new OperationsStore(dir, 1000, () => now);
  const budget = new Budget({
    store,
    policy: () => ({ budget: {} }),
    now: () => now,
    projectOf: () => A,
    topSeat: () => null,
    notice: async () => {},
    raise: () => {},
    log: () => {},
    lifted: async () => {},
    registered: () => false,
  });
  const day = (days: number) => new Date(start + days * 86_400_000).toISOString().slice(0, 10);
  budget.spent("a1");
  now = new Date(start + 2 * 86_400_000);
  budget.spent("a1");
  budget.spent("a1");
  now = new Date(start + (operations.spendKeepDays + 1) * 86_400_000);
  for (let i = 0; i < 3; i += 1) budget.spent("a1");
  budget.expire();
  assert.deepEqual(
    store
      .spendFrom("2000-01-01")
      .rows.map((row) => [row.day, row.turns])
      .sort(),
    [
      [day(2), 2],
      [day(operations.spendKeepDays + 1), 3],
    ],
  );
  store.close();
});

/** A card a Lead opened, as the room opens it. */
const cardOf = (lead: string) => ({
  lead,
  first: lead,
  seq: 1,
  openedBy: "create",
  owner: "seat",
  project: "/p/a",
  plugin: "2.13.18",
  seams: "[]",
  timeline: "off",
});

/** A seat's stamp as it joins a card. */
const worker = (seat: string) => ({
  seat,
  role: "peer",
  spec: null,
  provider: "claude",
  promptMark: null,
  roomMark: null,
});

test("a card opened past its days closes stale unless its Lead has a seat in a turn or a seat of it ended a turn on it since", () => {
  const dir = join(ROOM_HOME, "budget-stale-cards");
  rmSync(dir, { recursive: true, force: true });
  let now = new Date("2026-09-01T10:00:00.000Z");
  const store = new OperationsStore(dir, 1000, () => now);
  const busy = store.openCard(cardOf("busy"));
  const worked = store.openCard(cardOf("worked"));
  const edge = store.openCard(cardOf("edge"));
  const idle = store.openCard(cardOf("idle"));
  store.cardSeat(worked, worker("w1"), 10, "other");
  store.cardSeat(edge, worker("e1"), 10, "other");
  store.cardSeat(idle, worker("i1"), 10, "other");
  store.spend("/p/a", "2026-09-01", "peer", 10, { card: idle, seat: "i1" });
  const before = "2026-09-10T00:00:00.000Z";
  now = new Date(before);
  store.spend("/p/a", "2026-09-10", "peer", 10, { card: edge, seat: "e1" });
  now = new Date("2026-09-20T10:00:00.000Z");
  store.spend("/p/a", "2026-09-20", "peer", 10, { card: worked, seat: "w1" });
  // a turn filed on no card dates none
  store.spend("/p/a", "2026-09-20", "peer", 10);
  assert.deepEqual(store.openCardsBefore(before, 10, ["busy"]), [idle], "a card with work under it since was stale");
  assert.deepEqual(store.openCardsBefore(before, 10, []), [busy, idle], "a card of a Lead in a turn was kept");
  store.close();
});

test("every statement of the turn ledger and the skill loads reads by an index", () => {
  const dir = join(ROOM_HOME, "budget-plans");
  rmSync(dir, { recursive: true, force: true });
  const store = new OperationsStore(dir, 1000);
  store.spend("/p/a", "2026-10-15", "peer", 900);
  store.spendOn("2026-10-15");
  store.spendByRole("2026-10-15", ["/p/a"]);
  store.spendFrom("2026-10-09");
  store.knowsProject("/p/a");
  store.addHold({ project: "/p/a", day: "2026-10-15", since: "2026-10-15T00:00:00.000Z", reason: "r" });
  store.holdRows();
  store.toldHold("/p/a");
  store.dropHold("/p/a");
  store.spend("/p/a", "2026-10-15");
  const card = store.openCard(cardOf("lead"));
  store.cardSeat(card, worker("s1"), 10, "other");
  store.spend("/p/a", "2026-10-15", "peer", 900, { card, seat: "s1" });
  store.openCardsBefore("2026-10-15T00:00:00.000Z", 10, ["lead9"]);
  store.skillsLoaded("2026-10-15", "peer", ["test-audit", "blast-radius"]);
  store.skillLoads("2026-10-09");
  store.expireSpend("2026-09-01");
  const whole = [
    "SELECT project, day, turns FROM spend WHERE day >=",
    "SELECT project, day, since, reason, told FROM holds",
  ];
  const scans = plansOf(store)
    .filter(({ plan }) =>
      /\bSCAN (spend|spend_roles|holds|skill_loads|run_cards|run_card_seats|rcs|rc)\b(?! USING)/.test(plan),
    )
    .filter(({ sql }) => !whole.some((known) => sql.includes(known)));
  assert.deepEqual(scans, []);
  store.close();
});

test("a store of the layout that counted dollars keeps its turns and output tokens, drops the holds its dollars made, and dates a seat's last turn only on an open card it worked since that card opened", () => {
  const dir = join(ROOM_HOME, "budget-before-turns-only");
  const layout = join(ROOM_HOME, "budget-layout-10");
  for (const one of [dir, layout]) {
    rmSync(one, { recursive: true, force: true });
    mkdirSync(one, { recursive: true });
  }
  const version = (name: string) => Number(/^V(\d+)__/.exec(name)?.[1]);
  const scripts = readdirSync(join(SQL_DIR, "operations"));
  for (const name of scripts.filter((one) => version(one) <= 10))
    cpSync(join(SQL_DIR, "operations", name), join(layout, name));
  new Sqlite(join(dir, "operations.db"), { busyTimeoutMs: 1000, scripts: layout, name: "the old store" }).close();
  const old = new DatabaseSync(join(dir, "operations.db"));
  old.exec(`
    INSERT INTO spend (project, day, usd, turns) VALUES ('/p/a', '2026-10-14', 3.5, 7), ('/p/b', '2026-10-15', 1.25, 2);
    INSERT INTO spend_roles (project, day, role, usd, turns, out_tokens) VALUES ('/p/a', '2026-10-14', 'peer', 3.5, 7, 7000);
    INSERT INTO holds (project, day, since, reason, told) VALUES
      ('/p/a', '2026-10-15', '2026-10-15T09:00:00.000Z', '$5.01 spent of its $5.00 a day', 1),
      ('/p/b', '2026-10-15', '2026-10-15T09:00:00.000Z', '2 turns ended of its 2 a day', 0);
    INSERT INTO run_cards (id, lead, first, seq, opened_by, owner, project, opened_at, closed_at, closed_by, plugin, seams, timeline) VALUES
      (1, 'lead-1', 'lead-1', 1, 'create', 'seat', '/p/a', '2026-09-01T00:00:00.000Z', '2026-09-02T00:00:00.000Z', 'done', '2.14.1', '[]', 'off'),
      (2, 'lead-1', 'lead-1', 2, 'own', 'seat', '/p/a', '2026-10-01T00:00:00.000Z', NULL, NULL, '2.14.1', '[]', 'off');
    INSERT INTO spend_seats (seat, total, at) VALUES
      ('lead-1', 9, '2026-10-10T00:00:00.000Z'),
      ('peer-zero', 0, '2026-10-02T00:00:00.000Z'),
      ('peer-old', 4, '2026-09-15T00:00:00.000Z');
    INSERT INTO run_card_seats (card, seat, role, provider, turns, usd, out_tokens) VALUES
      (1, 'lead-1', 'lead', 'claude', 5, 2, 500),
      (2, 'lead-1', 'lead', 'claude', 2, 1, 300),
      (2, 'peer-zero', 'peer', 'claude', 0, 0, 0),
      (2, 'peer-old', 'peer', 'claude', 1, 0.5, 90);
  `);
  old.close();

  const store = new OperationsStore(dir, 1000, () => new Date("2026-10-15T10:00:00.000Z"));
  const db = new DatabaseSync(join(dir, "operations.db"), { readOnly: true });
  const all = (sql: string) =>
    db
      .prepare(sql)
      .all()
      .map((row) => ({ ...row }));
  const newest = Math.max(...scripts.map(version));
  assert.deepEqual(all("PRAGMA user_version"), [{ user_version: newest }]);
  const columns = (table: string) => all(`PRAGMA table_info(${table})`).map((one) => one.name);
  assert.deepEqual(columns("spend"), ["project", "day", "turns"]);
  assert.deepEqual(columns("spend_roles"), ["project", "day", "role", "turns", "out_tokens"]);
  assert.deepEqual(columns("run_card_seats"), [
    "card",
    "seat",
    "role",
    "spec",
    "provider",
    "model",
    "thinking",
    "prompt_mark",
    "room_mark",
    "turns",
    "out_tokens",
    "rounds",
    "rejects",
    "last_turn_at",
  ]);
  assert.deepEqual(all("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'spend%' ORDER BY name"), [
    { name: "spend" },
    { name: "spend_roles" },
  ]);
  assert.deepEqual(all("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'run_card_seats'"), []);
  assert.deepEqual(all("SELECT project, day, turns FROM spend ORDER BY project"), [
    { project: "/p/a", day: "2026-10-14", turns: 7 },
    { project: "/p/b", day: "2026-10-15", turns: 2 },
  ]);
  assert.deepEqual(all("SELECT project, day, role, turns, out_tokens FROM spend_roles"), [
    { project: "/p/a", day: "2026-10-14", role: "peer", turns: 7, out_tokens: 7000 },
  ]);
  assert.deepEqual(
    store.holdRows().map((one) => one.project),
    ["/p/b"],
  );
  assert.deepEqual(all("SELECT card, seat, turns, out_tokens, last_turn_at FROM run_card_seats ORDER BY card, seat"), [
    { card: 1, seat: "lead-1", turns: 5, out_tokens: 500, last_turn_at: null },
    { card: 2, seat: "lead-1", turns: 2, out_tokens: 300, last_turn_at: "2026-10-10T00:00:00.000Z" },
    { card: 2, seat: "peer-old", turns: 1, out_tokens: 90, last_turn_at: null },
    { card: 2, seat: "peer-zero", turns: 0, out_tokens: 0, last_turn_at: null },
  ]);
  db.close();
  assert.deepEqual(store.openCardsBefore("2026-10-05T00:00:00.000Z", 10, []), [], "its Lead's turn since dates it");
  assert.deepEqual(store.openCardsBefore("2026-10-12T00:00:00.000Z", 10, []), [2]);
  store.close();
});

test("the digest lists the day's incidents, the budget hold among them", async () => {
  const { ops, mailed, at } = rig({ policy: { budget: { projects: { [A]: { dailyTurns: 5 } } } } });
  at("2026-10-15T12:00:00.000Z");
  turns(ops, "a1", 5);
  ops.log(DOWN);
  await ops.tick();
  at("2026-10-16T10:00:01.000Z");
  await ops.tick();
  const digest = mailed.find((one) => one.subject.startsWith("DIGEST"))!;
  assert.match(digest.body, /Incidents:\n#2 \[budget\] [^\n]*\n#1 \[mail\] /);
  assert.match(digest.body, /\nbudget: \{"day":"2026-10-16"/);
  ops.close();
});

test("a cap never reaches a seat whose project cannot be read", () => {
  const { ops, state } = rig({ policy: { budget: { default: { dailyTurns: 1 } } } });
  ops.spent("a1");
  assert.ok(ops.holds("a1"), "at the default cap");
  state.projects = new Proxy(state.projects, {
    get() {
      throw new Error("the registry is unreadable");
    },
  });
  assert.equal(ops.holds("a1"), null, "a project that cannot be read holds nothing");
  ops.close();
});

test("a key that would reach the prototype of the policy is no key", () => {
  const policy = JSON.parse('{"budget":{"projects":{"__proto__":{"dailyTurns":90}}}}') as Record<string, unknown>;
  const { ops } = rig({ policy });
  readBudget(ops);
  assert.throws(
    () => ops.act("hq-1", { do: "tune", path: "budget.projects[__proto__].dailyTurns", value: 30, ...GROUNDS }),
    /is no key/,
  );
  assert.equal(({} as Record<string, unknown>).dailyTurns, undefined);
  ops.close();
});

test("what a turn end, a delivery check, the reading and the minute cost in statements does not grow with the turns kept", async () => {
  const calls = (dir: string) => storeStats().find((one) => one.file === join(dir, "operations.db"))!.calls;
  const measure = async (projects: number) => {
    const { ops, state, dir, at } = rig({ policy: { budget: { default: { dailyTurns: 100000 } } } });
    for (const day of ["2026-10-13", "2026-10-14", "2026-10-15"]) {
      at(`${day}T10:00:00.000Z`);
      for (let i = 0; i < projects; i += 1) {
        state.projects[`s${i}`] = `/p/${i}`;
        ops.spent(`s${i}`, "peer", 100);
      }
    }
    state.projects.x = A;
    const used: number[] = [];
    const count = async (work: () => unknown) => {
      const before = calls(dir);
      await work();
      used.push(calls(dir) - before);
    };
    await count(() => ops.spent("x", "peer", 100));
    await count(() => ops.holds("x"));
    await count(() => ops.act("hq-1", { do: "budget" }));
    await count(() => ops.tick());
    ops.close();
    return used;
  };
  const small = await measure(3);
  const large = await measure(300);
  assert.deepEqual(large, small);
  assert.equal(small[1], 0, "a delivery check reads no store");
});
