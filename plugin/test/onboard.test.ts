import { deferred, installRoom, PROJECT, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { describeProjects, registerProject, unregisterProject } from "../server/orchestration/onboard";
import { loadRegistry, projectBlock } from "../server/orchestration/registry";
import { roleSkillNames } from "../server/orchestration/runtimes";

const ROOM_SEATS = ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "codex-peer", "codex-scribe"];
const seatsFile = join(ROOM_HOME, "seats.json");
const home = join(ROOM_HOME, "projects", "demo");
const marker = join(home, "project.json");
let asked: string[][] = [];
/** Stands in for setting seats up: keeps the providers asked for, and adds them to those in seats.json. */
const setUpSeats = async (providers: string[]) => {
  asked.push(providers);
  const seats = JSON.parse(readFileSync(seatsFile, "utf8"));
  writeFileSync(seatsFile, JSON.stringify({ ...seats, providers: [...new Set([...seats.providers, ...providers])] }));
};

const paseo = async () => [{ name: "demo", path: PROJECT }];
const noWords = async () => "";
mkdirSync(PROJECT, { recursive: true });
const repository = readdirSync(PROJECT, { recursive: true });

beforeEach(() => {
  installRoom(ROOM_SEATS);
  asked = [];
  rmSync(marker, { force: true });
});

test("a project's table may put a role on a harness the room has no seat for: the seat is set up, then the table is written", async () => {
  const models = { seats: { supervisor: { provider: "pi-supervisor/zai/glm-5" } } };

  const result = await registerProject(paseo, { path: PROJECT, models }, setUpSeats);

  assert.match(result, /registered: demo at /);
  assert.deepEqual(asked.flat(), ["pi-supervisor"]);
  assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")).models, models);
  assert.match(result, /Seats set up for this table: pi-supervisor\./);
  assert.match(result, /models: custom \| supervisor: pi-supervisor\/zai\/glm-5/);
});

test("a table the room refuses sets up no seat and is not written", async () => {
  await assert.rejects(
    registerProject(
      paseo,
      { path: PROJECT, models: { seats: { supervisor: { provider: "pi-peer/zai/glm-5" } } } },
      setUpSeats,
    ),
    /not a supervisor seat/,
  );

  assert.deepEqual(asked, []);
  assert.ok(!existsSync(marker));
});

test("a change made to project.json while a registration sets up its table's seats stays, beside the table", async () => {
  await registerProject(paseo, { path: PROJECT, timeline: "off" }, setUpSeats);
  const models = { seats: { supervisor: { provider: "pi-supervisor/zai/glm-5" } } };
  const edited = { timeline: { mode: "shadow" }, instructions: ["docs/rules.md"] };
  await registerProject(paseo, { path: PROJECT, models }, async (providers) => {
    await setUpSeats(providers);
    // the table is not written yet while its own seats are set up
    if (providers.length) writeFileSync(marker, JSON.stringify(edited));
  });
  assert.deepEqual(JSON.parse(readFileSync(marker, "utf8")), { ...edited, models });
});

test("registering writes the project's law in its home and nothing into its repository, and a project with it is ready", async () => {
  rmSync(join(home, "law.md"), { force: true });
  const first = await registerProject(paseo, { path: PROJECT }, setUpSeats);
  assert.match(first, /Still missing: law \(.*projects[\\/]demo[\\/]law\.md: give `law`\)\./);
  const second = await registerProject(paseo, { path: PROJECT, law: "## Policy\n- Commits: one per task" }, setUpSeats);
  assert.equal(readFileSync(join(home, "law.md"), "utf8"), "## Policy\n- Commits: one per task\n");
  assert.doesNotMatch(second, /Still missing/);
  assert.deepEqual(readdirSync(PROJECT, { recursive: true }), repository);
});

test("the first registration of a room turns its project guard on, and its answer says so; a later one, or one after every project left, says the guard was on already", async () => {
  const registry = join(ROOM_HOME, "projects.json");
  rmSync(registry, { force: true });
  const turnedOn = /this registration turned the room's project guard on/i;
  const wasOn = /the room's project guard was on already/i;
  const first = await registerProject(paseo, { path: PROJECT }, setUpSeats);
  assert.ok(loadRegistry(), "the registration left the room in open mode");
  assert.match(first, turnedOn);
  assert.doesNotMatch(first, wasOn);
  const again = await registerProject(paseo, { path: PROJECT }, setUpSeats);
  assert.match(again, wasOn);
  assert.doesNotMatch(again, turnedOn);
  await unregisterProject("demo", async () => [], noWords);
  assert.equal(loadRegistry()?.projects.length, 0);
  const after = await registerProject(paseo, { path: PROJECT }, setUpSeats);
  assert.match(after, wasOn);
  assert.doesNotMatch(after, turnedOn);
});

test("a project is not registered under a name another holds with other case, which would share its home", async () => {
  const registry = join(ROOM_HOME, "projects.json");
  const other = join(PROJECT, "..", "other-demo");
  writeFileSync(registry, JSON.stringify({ projects: [{ name: "Demo", cwd: other }] }));
  try {
    await assert.rejects(
      registerProject(paseo, { path: PROJECT }, setUpSeats),
      /the name demo already belongs to .*other-demo/,
    );
    assert.deepEqual(JSON.parse(readFileSync(registry, "utf8")).projects, [{ name: "Demo", cwd: other }]);
  } finally {
    rmSync(registry);
  }
});

test("an unregistered project is shown the home it left, but not while another project holds its name in other case", async () => {
  await registerProject(paseo, { path: PROJECT, law: "- Commits: one per task" }, setUpSeats);
  await unregisterProject("demo", async () => [], noWords);
  assert.match(await describeProjects(paseo), /^NOT registered \| demo \| .* \| law: yes \| /);
  const other = join(PROJECT, "..", "other-demo");
  const registry = join(ROOM_HOME, "projects.json");
  writeFileSync(registry, JSON.stringify({ projects: [{ name: "Demo", cwd: other }] }));
  try {
    assert.match(await describeProjects(paseo), /^NOT registered \| demo \| .* \| law: no \| /);
    await unregisterProject("Demo", async () => [], noWords);
    assert.match(await describeProjects(paseo), /^NOT registered \| demo \| .* \| law: yes \| /);
  } finally {
    rmSync(registry);
  }
});

test("a project leaves the registry only when none of its seats is open, and keeps its files", async () => {
  await registerProject(paseo, { path: PROJECT, law: "- Commits: one per task" }, setUpSeats);
  const open = async () => [{ title: "[Supervisor] demo", cwd: PROJECT }];
  await assert.rejects(
    unregisterProject("demo", open, noWords),
    /1 seat of demo is still open \(\[Supervisor\] demo\); archive/,
  );
  await assert.rejects(
    unregisterProject("shop", async () => [], noWords),
    /shop is not a registered project/,
  );
  const result = await unregisterProject(
    "demo",
    async () => [{ title: "[Lead] elsewhere", cwd: "/work/other" }],
    noWords,
  );
  assert.match(result, /^unregistered: demo at .*no project, so no project seat can start/);
  assert.deepEqual(loadRegistry()?.projects, []);
  assert.ok(existsSync(join(home, "law.md")));
});

test("a project leaves the registry named by the name it is registered under in any case, as every other tool names it", async () => {
  await registerProject(paseo, { path: PROJECT }, setUpSeats);
  assert.match(await unregisterProject("DEMO", async () => [], noWords), /^unregistered: demo at /);
  assert.deepEqual(loadRegistry()?.projects, []);
});

/** An app that knows two projects, the test's and another, and a registry that holds neither. */
function twoProjects() {
  const other = join(PROJECT, "..", "other-project");
  mkdirSync(other, { recursive: true });
  rmSync(join(ROOM_HOME, "projects.json"), { force: true });
  const both = async () => [
    { name: "demo", path: PROJECT },
    { name: "other", path: other },
  ];
  return { other, both };
}

test("projects registered at the same moment all stay in the registry, however long one of them takes", async () => {
  const { other, both } = twoProjects();
  const release = deferred();
  const slow = async (providers: string[]) => {
    await release.promise;
    await setUpSeats(providers);
  };
  // the first has a table that needs a seat set up, which takes a while
  const models = { seats: { supervisor: { provider: "pi-supervisor/zai/glm-5" } } };
  const first = registerProject(both, { path: PROJECT, models }, slow);
  const second = registerProject(both, { path: other }, setUpSeats);
  await new Promise((done) => setTimeout(done, 50));
  release.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(
    loadRegistry()
      ?.projects.map((entry) => entry.name)
      .sort(),
    ["demo", "other"],
  );
});

test("a project leaves the registry without taking one registered at the same moment with it", async () => {
  const { other, both } = twoProjects();
  await registerProject(both, { path: PROJECT }, setUpSeats);
  const release = deferred();
  const slowList = async () => {
    await release.promise;
    return [];
  };
  const leaving = unregisterProject("demo", slowList, noWords);
  const arriving = registerProject(both, { path: other }, setUpSeats);
  await new Promise((done) => setTimeout(done, 50));
  release.resolve();
  await Promise.all([leaving, arriving]);
  assert.deepEqual(
    loadRegistry()?.projects.map((entry) => entry.name),
    ["other"],
  );
});

test("a project seat is told which of its own skills the project law names", () => {
  const law = "## Policy\n- Tests: proof a regression would break (`test-audit` applies)";
  const block = (role: string) => projectBlock("demo", PROJECT, home, law, roleSkillNames(role));
  assert.match(block("peer"), /Skills of your seat this law names: `test-audit`\. Load each before your first edit\.$/);
  // the law names a Peer's skill: a Lead has none of that name
  assert.doesNotMatch(block("lead"), /Skills of your seat/);
  assert.doesNotMatch(
    projectBlock("demo", PROJECT, home, "- Review lane: two lenses", ["lenses"]),
    /Skills of your seat/,
  );
});
