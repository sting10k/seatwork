import { PLUGIN_DIR, registerProject, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { before, mock, test } from "node:test";
import bounds from "../shared/knowledge.json";
import settings from "../shared/settings.json";
import { databaseIn } from "../server/acceptance/store";
import { ACCEPTANCE_DIR } from "../server/paths";
import { roomProjectDir } from "../server/orchestration/registry";
import contribute from "../index.server";
import { editPolicy, pluginRoom } from "./support/plugin";
import { FORK_SEAMS, fakeServer } from "./support/server";
import { git } from "./support/git";
import { parserRepo, projectFolder, turnOf, type SeatStart, type StartRequest, type TestSeat } from "./support/seats";
import { startsNoted, turnHeadNoted } from "./support/start";
import { until } from "./support/until";

/** A project's own Timeline, Acceptance, Knowledge and Decisions switches, set and given back to the room's on the Seatwork screen: the screen reads them and the room's, the file holds what was saved, and the running room follows each at once, with no restart and nothing told or laid again that did not change. */

const SETTINGS = (name: string) => join(ROOM_HOME, "projects", name, "project.json");
const { agents, call, client, context, endTurn, restart, seat, startsSeats, subscribe, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "codex-peer", "codex-scribe"],
  {
    policy: (policy) => Object.assign(policy.timeline, { mode: "shadow", batchSeconds: 0, digestMinutes: 3 }),
    timers: "clock",
    // the app answers a read of its providers' catalogs, as a setup of a seat asks it
    client: { providers: { waitForReady: async () => ({ entries: [] }) } },
  },
);

/** The screen's state, as the app reads it with the plugin's folder in its config. */
type Screen = {
  switches: Record<string, string>;
  projects: { name: string; own: boolean; models: object; switches: Record<string, string>; error: string | null }[];
  checks: { id: string }[];
};

/** What the Seatwork screen reads. */
async function screen(): Promise<Screen> {
  const config = client.config;
  client.config = {
    ...config,
    get: async () => ({ config: { ...(await config.get()).config, plugins: { seatwork: { path: PLUGIN_DIR } } } }),
  };
  try {
    return (await call("rpc setup.state", {}, context)) as Screen;
  } finally {
    client.config = config;
  }
}

/** The screen's line for the project `name`. */
const listed = async (name: string) => (await screen()).projects.find((project) => project.name === name)!;

/** The screen saves a project's own table and, where given, its switches. */
const saved = (name: string, models: object | null, switches?: object) =>
  call("rpc setup.project", { name, models, ...(switches ? { switches } : {}) }, context) as Promise<{
    own: boolean;
    seats: string[];
  }>;

/** A project's project.json as written. */
const file = (name: string) => JSON.parse(readFileSync(SETTINGS(name), "utf8"));

/** Every switch back to the room's. */
const ROOM = { timeline: "room", acceptance: "room", knowledge: "room", decisions: "room" };

/** A project's own Lead row: one seat, no other. */
const LEAD_ROW = { seats: { lead: { provider: "claude-lead/claude-fable-5-2", thinking: "high" } } };

/** Turns the event loop until `holds` or `ms` pass on a clock the mocked Date does not stop. */
const settle = async (holds: () => boolean, ms = 5_000) => {
  for (const end = performance.now() + ms; !holds() && performance.now() < end;)
    await new Promise((resolve) => setImmediate(resolve));
};

/** Minutes pass on the room's clock, its minute's pass running each. */
async function passes(minutes: number): Promise<void> {
  for (let minute = 0; minute < minutes; minute += 1) {
    mock.timers.tick(60_000);
    for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  }
  for (let waited = 0; waited < 10; waited += 1) await new Promise((resolve) => setTimeout(resolve, 10));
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

/** The seats the room archives from now on, each gone from the app as the daemon archives it. */
function archives(): Set<string> {
  const archived = new Set<string>();
  const ref = client.agents.ref as (id: string) => Record<string, any> | undefined;
  client.agents.ref = (id: string) => {
    const handle = ref(id);
    return (
      handle && {
        ...handle,
        archive: async () => {
          archived.add(id);
          const now = handle.current;
          Object.assign(agents[id], { current: () => ({ ...now(), archivedAt: new Date().toISOString() }) });
        },
      }
    );
  };
  return archived;
}

let turns = 0;
/** A turn of `who` its Owner opens, in which `work` runs; its id. */
async function opened(who: TestSeat, work: () => Promise<unknown> = async () => {}): Promise<string> {
  const turnId = `sw${(turns += 1)}`;
  mock.timers.tick(1000);
  await call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
  await work();
  return turnId;
}

/** The room started again, past its first minute, which holds its start's look, a reload of its own. */
async function restarted(): Promise<void> {
  await restart();
  await passes(1);
}

before(async () => {
  // the app takes a change of its config, as a setup of a seat makes one
  client.config = { ...client.config, patch: async () => ({ ok: true }) };
  await passes(1);
});

test("the screen reads the room's four switches from the policy the room runs on, a district the policy leaves out as that district has it, and before the room is set up from the plugin's own policy", async () => {
  const policyFile = join(ROOM_HOME, "policy.json");
  const [seats, aside] = [join(ROOM_HOME, "seats.json"), join(ROOM_HOME, "seats.json.aside")];
  const kept = readFileSync(policyFile, "utf8");
  const own = (policy: Record<string, any>) => {
    policy.timeline.mode = "on";
    policy.acceptance.mode = "off";
    policy.decisions.mode = "on";
  };
  try {
    editPolicy(own);
    await restarted();
    assert.deepEqual((await screen()).switches, {
      timeline: "on",
      acceptance: "off",
      knowledge: "on",
      decisions: "on",
    });
    editPolicy((policy) => (policy.acceptance.mode = "on"));
    assert.equal((await screen()).switches.acceptance, "off", "the screen read a policy the room has not started on");

    editPolicy((policy) => {
      delete policy.timeline;
      delete policy.acceptance;
      delete policy.knowledge;
      delete policy.decisions;
    });
    await restarted();
    assert.deepEqual((await screen()).switches, {
      timeline: "off",
      acceptance: "on",
      knowledge: "off",
      decisions: "off",
    });

    writeFileSync(policyFile, kept);
    editPolicy(own);
    renameSync(seats, aside);
    await restarted();
    const shipped = JSON.parse(readFileSync(join(PLUGIN_DIR, "paseo", "policy.json"), "utf8"));
    assert.deepEqual((await screen()).switches, {
      timeline: shipped.timeline.mode,
      acceptance: shipped.acceptance.mode,
      knowledge: shipped.knowledge.mode,
      decisions: shipped.decisions.mode,
    });
  } finally {
    if (existsSync(aside)) renameSync(aside, seats);
    writeFileSync(policyFile, kept);
    await restarted();
  }
});

test("on a daemon where the room is set up but does not run, the screen reads the room's four switches from the policy it will start on", async () => {
  const policyFile = join(ROOM_HOME, "policy.json");
  const kept = readFileSync(policyFile, "utf8");
  const lacking = fakeServer(FORK_SEAMS.filter((id) => id !== "S3"));
  const output = { log: console.log, error: console.error };
  console.log = console.error = () => {};
  const dispose = contribute(lacking.server);
  try {
    editPolicy((policy) => {
      policy.timeline.mode = "on";
      policy.acceptance.mode = "off";
      policy.decisions.mode = "on";
    });
    const { switches } = (await lacking.call("rpc setup.state", {}, context)) as Screen;
    assert.deepEqual(switches, { timeline: "on", acceptance: "off", knowledge: "on", decisions: "on" });
  } finally {
    await dispose();
    Object.assign(console, output);
    writeFileSync(policyFile, kept);
  }
});

test("the screen lists each project's own switches flat, none where it gives none, and says what to fix where its file gives one in a shape the room does not read, gives the machine's hook, or its name is another project's, case aside", async () => {
  projectFolder("plain");
  registerProject(projectFolder("given"), "given", {
    "project.json": JSON.stringify({
      timeline: { mode: "off" },
      acceptance: { mode: "on" },
      knowledge: { mode: "off" },
      decisions: { mode: "on" },
    }),
  });
  assert.deepEqual((await listed("plain")).switches, {});
  assert.deepEqual(
    [(await listed("given")).switches, (await listed("given")).error],
    [{ timeline: "off", acceptance: "on", knowledge: "off", decisions: "on" }, null],
  );
  for (const [given, key] of [
    [{ timeline: "bad" }, "timeline"],
    [{ hook: { mode: "off" } }, "hook"],
  ] as const) {
    writeFileSync(SETTINGS("given"), JSON.stringify(given));
    const { error } = await listed("given");
    assert.ok(error?.includes(`\`${key}\``) && error.includes(SETTINGS("given")), error ?? "no error");
  }
  writeFileSync(SETTINGS("given"), "{}");

  const registry = JSON.parse(readFileSync(join(ROOM_HOME, "projects.json"), "utf8"));
  writeFileSync(
    join(ROOM_HOME, "projects.json"),
    JSON.stringify({ ...registry, projects: [...registry.projects, { name: "Given", cwd: projectFolder("twin") }] }),
  );
  try {
    for (const name of ["given", "Given"]) {
      const twin = await listed(name);
      assert.deepEqual([twin.own, twin.models, twin.switches], [false, {}, {}], name);
      assert.match(twin.error ?? "", /case aside/, name);
    }
    await assert.rejects(saved("given", null, { timeline: "off" }), /case aside/);
    assert.deepEqual(file("given"), {}, "a project whose name is another's had its settings written");
  } finally {
    writeFileSync(join(ROOM_HOME, "projects.json"), JSON.stringify(registry));
  }
});

test("the screen writes a project's four switches beside its own table and gives each back to the room's, keeps them when it saves the table alone, mends a key of a section it saves that the room does not read, and writes nothing for a word a switch does not take", async () => {
  projectFolder("writes");
  assert.deepEqual(
    await saved("writes", LEAD_ROW, { timeline: "on", acceptance: "off", knowledge: "on", decisions: "on" }),
    {
      own: true,
      seats: [],
    },
  );
  const all = {
    models: LEAD_ROW,
    timeline: { mode: "on" },
    acceptance: { mode: "off" },
    knowledge: { mode: "on" },
    decisions: { mode: "on" },
  };
  assert.deepEqual(file("writes"), all);
  assert.deepEqual((await listed("writes")).switches, {
    timeline: "on",
    acceptance: "off",
    knowledge: "on",
    decisions: "on",
  });

  assert.deepEqual(await saved("writes", {}), { own: false, seats: [] });
  const { models: _, ...switched } = all;
  assert.deepEqual(file("writes"), switched, "a save of the table alone changed a switch");
  await saved("writes", LEAD_ROW, ROOM);
  assert.deepEqual(file("writes"), { models: LEAD_ROW });
  assert.deepEqual((await listed("writes")).switches, {});

  writeFileSync(
    SETTINGS("writes"),
    JSON.stringify({ timeline: { mode: "on", extra: 1 }, knowledge: { mode: "on", decisions: "maybe" } }),
  );
  assert.match((await listed("writes")).error ?? "", /`timeline`/);
  await saved("writes", null, { timeline: "shadow", knowledge: "off" });
  assert.deepEqual(file("writes"), { timeline: { mode: "shadow" }, knowledge: { mode: "off" } });
  assert.equal((await listed("writes")).error, null);

  const before = readFileSync(SETTINGS("writes"), "utf8");
  for (const switches of [{ timeline: "maybe" }, { decisions: "shadow" }, { acceptance: 1 }])
    await assert.rejects(saved("writes", LEAD_ROW, switches), new RegExp(`${Object.keys(switches)[0]} takes`));
  assert.equal(readFileSync(SETTINGS("writes"), "utf8"), before, "a word not taken wrote something");
  writeFileSync(SETTINGS("writes"), "{}");
});

test("the screen refuses a project whose file gives the machine's hook, and a table the room cannot run on, before any seat is set up for it; a write of the project's file made while its seat is set up stays", async () => {
  projectFolder("guarded");
  const room = () =>
    ["setup.json", "seats.json"].map((name) =>
      existsSync(join(ROOM_HOME, name)) ? readFileSync(join(ROOM_HOME, name), "utf8") : null,
    );
  const config = client.config;
  let patches = 0;
  let meanwhile = () => {};
  client.config = {
    ...config,
    patch: async () => {
      patches += 1;
      meanwhile();
      return { ok: true };
    },
  };
  try {
    const elsewhere = { seats: { supervisor: { provider: "opencode-supervisor/m", thinking: "default" } } };
    const kept = room();
    writeFileSync(SETTINGS("guarded"), JSON.stringify({ hook: { mode: "off" } }));
    await assert.rejects(saved("guarded", elsewhere, ROOM), /`hook`/);
    const shipped = JSON.parse(readFileSync(join(ROOM_HOME, "room", "models.json"), "utf8"));
    writeFileSync(SETTINGS("guarded"), "{}");
    await assert.rejects(
      saved("guarded", {
        ...elsewhere,
        peer: { tiers: Object.fromEntries(Object.keys(shipped.peer.tiers).map((tier) => [tier, null])) },
      }),
      /leaves the peer role without a model/,
    );
    assert.deepEqual([patches, room()], [0, kept], "a seat was set up for a save the room refused");

    meanwhile = () => {
      meanwhile = () => {};
      writeFileSync(SETTINGS("guarded"), JSON.stringify({ acceptance: { mode: "off" } }));
    };
    assert.deepEqual(await saved("guarded", elsewhere, { timeline: "off" }), {
      own: true,
      seats: ["opencode-supervisor"],
    });
    assert.ok(patches > 0, "no seat was set up");
    assert.deepEqual(file("guarded"), { acceptance: { mode: "off" }, timeline: { mode: "off" }, models: elsewhere });

    // given the machine's hook while a seat is set up for the table, the file is refused and left as written
    meanwhile = () => {
      meanwhile = () => {};
      writeFileSync(SETTINGS("guarded"), JSON.stringify({ hook: { mode: "off" } }));
    };
    const lead = { seats: { lead: { provider: "opencode-lead/m", thinking: "default" } } };
    await assert.rejects(saved("guarded", lead, { timeline: "on" }), /`hook`/);
    assert.deepEqual(file("guarded"), { hook: { mode: "off" } });
  } finally {
    client.config = config;
    writeFileSync(SETTINGS("guarded"), "{}");
  }
});

test("a project's table saved again on the screen to set up the seat it lacks is told to its open Supervisor where the Lead's next mail opens its turn", async () => {
  const folder = projectFolder("resaved");
  const supervisor = await seat("sup-resaved", "claude-supervisor", null, "[Supervisor] resaved", folder);
  const lead = await seat("lead-resaved", "claude-lead", supervisor.agent.id, "[Lead] resaved", folder);
  await opened(supervisor);
  await turnEnds(supervisor, "Where things stand.");
  // a table written by hand that names a seat the room has not set up, then saved unchanged from the screen
  const table = { seats: { lead: { provider: "pi-lead/m", thinking: "default" } } };
  writeFileSync(SETTINGS("resaved"), JSON.stringify({ models: table }));
  assert.deepEqual((await saved("resaved", table)).seats, ["pi-lead"]);
  const mails = supervisor.inbox.length;
  await lead.mail({ to: supervisor.agent.id, subject: "Parser", body: "The parser is half done.", needs: "nothing" });
  await until("the Lead's mail opening its Supervisor's turn", () => supervisor.inbox.length > mails);
  const text = supervisor.inbox.at(-1)!;
  await turnEnds(supervisor, "On it.");
  assert.match(text, /The model table of your project changed\./, "the Supervisor was not told the table now in force");
  assert.match(text, /pi-lead\/m/);
});

/** The narrators the app started in the project at `root`, once each stands. */
const narratorsIn = (starts: SeatStart[], root: string): TestSeat[] =>
  starts
    .filter((one) => one.request.config.provider.startsWith("codex-scribe/") && dirname(one.cwd) === root && one.seat)
    .map((one) => one.seat!);

/** The narrator answers the turn it was given. */
async function narrates(narrator: TestSeat): Promise<void> {
  await narrator.call("seatwork_narrate", {
    lines: [],
    courses: [{ episode: 1, now: "a streaming parser", reason_quote: null }],
  });
  await turnEnds(narrator, "Narrated.");
}

/** A Lead's turn its brief opened, which ends with its plan: a turn the timeline gives its narrator. */
async function planTurn(lead: TestSeat): Promise<void> {
  await opened(lead, () => lead.mail({ action: "wake", in_minutes: 60, note: "look at the parser" }));
  await turnEnds(lead, "Plan: stream the parser.");
}

test("a project's timeline the screen turns off lets its narrator go at once, one still being started included, and turned on again narrates its Lead's next turn; given back to a room that is off, it is let go at once too", async () => {
  const folder = projectFolder("tl");
  const home = join(ROOM_HOME, "projects", "tl");
  let hold: Promise<unknown> | null = null;
  let heard: Promise<unknown> | null = null;
  const starts = startsSeats({
    before: (request: StartRequest) => (request.config.provider.startsWith("codex-scribe/") ? hold : null),
    heard: (request: StartRequest) =>
      (request.config.provider.startsWith("codex-scribe/") && heard) || Promise.resolve(),
  });
  const archived = archives();
  const supervisor = await seat("sup-tl", "claude-supervisor", null, "[Supervisor] tl", folder);
  const lead = await seat("lead-tl", "claude-lead", supervisor.agent.id, "[Lead] tl", folder);

  await planTurn(lead);
  await until("a narrator of the project", () => narratorsIn(starts, home).length === 1);
  const first = narratorsIn(starts, home)[0];
  await narrates(first);
  await saved("tl", null, { timeline: "off" });
  assert.ok(archived.has(first.agent.id), "the narrator of a project turned off was not let go at once");

  await saved("tl", null, { timeline: "shadow" });
  await planTurn(lead);
  await until("a narrator given the Lead's next turn", () => narratorsIn(starts, home).length === 2);
  await narrates(narratorsIn(starts, home)[1]);

  // a narrator the app is still starting as the timeline is turned off, whose start the app answers before it says the seat was made
  await saved("tl", null, { timeline: "off" });
  await saved("tl", null, { timeline: "on" });
  let release = () => {};
  let made = () => {};
  hold = new Promise<void>((resolve) => (release = resolve));
  heard = new Promise<void>((resolve) => (made = resolve));
  const asked = starts.length;
  await planTurn(lead);
  await until("the narrator's start", () => starts.length > asked);
  const starting = starts.at(-1)!.request.agentId;
  const turnedOff = saved("tl", null, { timeline: "off" });
  await until("the switch written", () => file("tl").timeline?.mode === "off");
  release();
  await turnedOff;
  assert.ok(archived.has(starting), "a narrator started as its timeline was turned off was left standing");
  made();
  hold = heard = null;

  const room = projectFolder("tl-room");
  const roomHome = join(ROOM_HOME, "projects", "tl-room");
  editPolicy((policy) => (policy.timeline.mode = "off"));
  await restarted();
  try {
    const roomLead = await seat("lead-tl-room", "claude-lead", null, "[Lead] tl-room", room);
    await saved("tl-room", null, { timeline: "on" });
    await planTurn(roomLead);
    await until("a narrator of a project on in a room that is off", () => narratorsIn(starts, roomHome).length === 1);
    const own = narratorsIn(starts, roomHome)[0];
    await narrates(own);
    await saved("tl-room", null, ROOM);
    assert.ok(archived.has(own.agent.id), "the narrator of a project given back to a room that is off was not let go");
  } finally {
    editPolicy((policy) => (policy.timeline.mode = "shadow"));
    await restarted();
  }
});

test("a project HQ removes while the screen's turning its timeline off waits on its narrator's start is removed", async () => {
  const folder = projectFolder("tl-gone");
  let release = () => {};
  const hold = new Promise<void>((resolve) => (release = resolve));
  const starts = startsSeats({
    before: (request: StartRequest) => (request.config.provider.startsWith("codex-scribe/") ? hold : null),
  });
  const hq = await seat("hq-tl-gone", "claude-hq", null, "[HQ] room", roomProjectDir());
  const lead = await seat("lead-tl-gone", "claude-lead", null, "[Lead] tl-gone", folder);
  const asked = starts.length;
  await planTurn(lead);
  await until("the narrator's start", () => starts.length > asked);
  // the app archives the Lead, so that no seat of the project stands in the way of its removal
  const handle = agents[lead.agent.id] as { current(): object };
  const now = handle.current.bind(handle);
  const at = new Date().toISOString();
  handle.current = () => ({ ...now(), archivedAt: at });
  await call("agent.archive.after", { agent: lead.agent, archivedAt: at }, context);

  try {
    const turnedOff = saved("tl-gone", null, { timeline: "off" });
    await until(
      "the switch written",
      () => existsSync(SETTINGS("tl-gone")) && file("tl-gone").timeline?.mode === "off",
    );
    const removed = hq.call("seatwork_unregister_project", { project: "tl-gone" });
    const registered = () => JSON.parse(readFileSync(join(ROOM_HOME, "projects.json"), "utf8")).projects;
    await until("the project taken out of the registry", () =>
      registered().every((entry: { name: string }) => entry.name !== "tl-gone"),
    );
    release();
    await turnedOff;
    assert.match(await removed, /^unregistered: tl-gone at /);
  } finally {
    release();
  }
});

/** The rows the acceptance store gives for `sql`; none before the store is made. */
function rows(sql: string, ...params: string[]): Record<string, unknown>[] {
  const store = databaseIn(ACCEPTANCE_DIR);
  if (!existsSync(store)) return [];
  const db = new DatabaseSync(store, { readOnly: true });
  try {
    return db
      .prepare(sql)
      .all(...params)
      .map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

/** A Peer's turn in `tree` that commits a change it made with Edit, as a real turn's items show it. */
async function changedTurn(peer: TestSeat, tree: string, kept: boolean): Promise<void> {
  const turnId = await opened(peer);
  if (kept) await turnHeadNoted(peer.agent.id);
  appendFileSync(join(tree, "src", "parse.js"), `const n${turns + 10} = 1;\n`);
  git(tree, "commit", "-qam", "one more constant");
  const edit = { type: "edit", filePath: join(tree, "src", "parse.js") };
  await endTurn(
    peer,
    [
      { type: "tool_call", callId: `${turnId}-edit`, name: "Edit", status: "completed", error: null, detail: edit },
      { type: "assistant_message", text: "The parser reads one more constant." },
    ],
    turnId,
  );
}

test("a project's acceptance the screen turns off, on or back to the room's holds from its Peer's next committing turn, also where the file system keeps the time and size its file had", async () => {
  const folder = parserRepo("acc");
  registerProject(folder, "acc");
  const tree = `${folder}-peer`;
  git(folder, "worktree", "add", "-q", "-b", "acc-peer", tree);
  const supervisor = await seat("sup-acc", "claude-supervisor", null, "[Supervisor] acc", folder);
  const lead = await seat("lead-acc", "claude-lead", supervisor.agent.id, "[Lead] acc", folder);
  const peer = await seat("peer-acc", "claude-peer", lead.agent.id, "[Peer] acc", tree);
  await startsNoted(lead.agent.id, peer.agent.id);
  const handIns = () => rows("SELECT report FROM handins WHERE writer = ?", peer.agent.id).length;
  let count = 0;
  for (const [word, kept] of [
    ["off", false],
    ["room", true],
    ["off", false],
    ["on", true],
  ] as const) {
    await saved("acc", null, { acceptance: word });
    await changedTurn(peer, tree, kept);
    count += kept ? 1 : 0;
    assert.equal(handIns(), count, word);
  }

  // the two saves write files of one size, each given the same time, as a file system of a coarse clock gives them
  const coarse = Math.floor(Date.now() / 1000) - 3600;
  await saved("acc", null, { acceptance: "off", knowledge: "on" });
  utimesSync(SETTINGS("acc"), coarse, coarse);
  const size = statSync(SETTINGS("acc")).size;
  await changedTurn(peer, tree, false);
  assert.equal(handIns(), count, "off");
  await saved("acc", null, { acceptance: "on", knowledge: "off" });
  assert.equal(statSync(SETTINGS("acc")).size, size);
  utimesSync(SETTINGS("acc"), coarse, coarse);
  await changedTurn(peer, tree, true);
  assert.equal(handIns(), count + 1, "a switch saved over a file of the same time and size was not read");
  await saved("acc", null, ROOM);
});

/** How many hits a search's answer gives; none for an answer that is not one. */
const hits = (answer: string): number => {
  try {
    return JSON.parse(answer).hits?.length ?? 0;
  } catch {
    return 0;
  }
};

/** Asks the knowledge tool until `holds` of its answer or a few tries pass; the last answer. */
async function searched(who: TestSeat, q: string, holds: (answer: string) => boolean): Promise<string> {
  let answer = "";
  for (let tries = 0; tries < 50 && !holds(answer); tries += 1) {
    answer = await who.call("seatwork_knowledge", { do: "search", q });
    if (!holds(answer)) await new Promise((resolve) => setImmediate(resolve));
  }
  return answer;
}

/** Whether a refusal names `file`: as written, or as the JSON of the error that carries it writes a path, each backslash doubled. */
const names = (error: Error, file: string): boolean =>
  error.message.includes(file) || error.message.includes(JSON.stringify(file).slice(1, -1));

/** A turn of `who` its Owner opens that ends saying `text`. */
async function said(who: TestSeat, text: string): Promise<void> {
  const turnId = await opened(who);
  await endTurn(who, [{ type: "assistant_message", text }], turnId);
}

test("a project's knowledge the screen turns off, on or back to the room's holds from its next turn, takes seatwork_knowledge from its open seat at rest and gives it back at once, and while its decisions stay off tells its Decisions screen nothing", async () => {
  const folder = projectFolder("kn");
  const other = projectFolder("kn-other");
  const lead = await seat("lead-kn", "claude-lead", null, "[Lead] kn", folder);
  const screenOf = subscribe("room.changes", { shows: ["decisions"], folder });
  const otherScreen = subscribe("room.changes", { shows: ["decisions"], folder: other });
  await until("each screen's first mark", () => screenOf.events.length > 0 && otherScreen.events.length > 0);
  const [marks, otherMarks] = [screenOf.events.length, otherScreen.events.length];
  try {
    await saved("kn", null, { knowledge: "off" });
    assert.ok(!(await lead.listed()).includes("seatwork_knowledge"), "off: the seat at rest kept the tool");
    assert.doesNotMatch(lead.prompt, /seatwork_knowledge/);
    await said(lead, "The lexer keeps its tokens in a ring.");
    await saved("kn", null, { knowledge: "on" });
    assert.ok((await lead.listed()).includes("seatwork_knowledge"), "on: the seat at rest was not given the tool");
    await said(lead, "The printer pads each column.");
    assert.ok(hits(await searched(lead, "printer pads", (answer) => hits(answer) > 0)) > 0, "on: not found");
    assert.equal(hits(await lead.call("seatwork_knowledge", { do: "search", q: "lexer ring" })), 0);
    await saved("kn", null, { knowledge: "off" });
    await saved("kn", null, ROOM);
    await said(lead, "The checker reads the schema once.");
    assert.ok(hits(await searched(lead, "checker schema", (answer) => hits(answer) > 0)) > 0, "room: not found");

    // a change of the decisions beside it, known to mark its own screen after any mark of this one's
    await saved("kn-other", null, { knowledge: "on", decisions: "on" });
    await until("the other project's mark", () => otherScreen.events.length > otherMarks);
    assert.equal(
      screenOf.events.length,
      marks,
      "a knowledge switch that left decisions off marked the Decisions screen",
    );
  } finally {
    screenOf.release();
    otherScreen.release();
    await saved("kn-other", null, ROOM);
  }
});

const rule = (statement: string) => ({ do: "decide", kind: bounds.decide.ruleKind, topic: "merge proof", statement });

/** The Decisions tab of `folder`. */
const tab = async (folder: string) =>
  (await call("rpc room.decisions", { folder, earlier: false }, context)) as {
    off: boolean;
    inForce: unknown[];
  };

test("a project's decisions the screen turns on, off or back to the room's mark its open Decisions screen and tab at once, lay its open seats at rest the tools and prompt in force at once, tell them none stand once off; saving other switches or its table marks nothing", async () => {
  const folder = projectFolder("dec");
  const supervisor = await seat("sup-dec", "claude-supervisor", null, "[Supervisor] dec", folder);
  const lead = await seat("lead-dec", "claude-lead", supervisor.agent.id, "[Lead] dec", folder);
  const done = [reloads(supervisor), reloads(lead)];
  const decisions = subscribe("room.changes", { shows: ["decisions"], folder });
  await until("the screen's first mark", () => decisions.events.length > 0);
  try {
    let marks = decisions.events.length;
    await saved("dec", null, { decisions: "on" });
    await until("the mark of decisions on", () => decisions.events.length > marks);
    assert.equal((await tab(folder)).off, false);
    assert.ok(
      !(await screen()).checks.some((check) => check.id === "older-seats"),
      "the open seats were said to be behind",
    );
    assert.deepEqual(
      done.map((count) => count()),
      [1, 1],
      "a seat at rest was not laid the tools and prompt in force at once",
    );
    for (const who of [supervisor, lead]) assert.ok((await who.listed()).includes("seatwork_decisions"), who.agent.id);
    await passes(settings.cacheColdMinutes - 2);
    assert.deepEqual(
      done.map((count) => count()),
      [1, 1],
      "a seat laid at once was laid again while warm",
    );

    const fresh = await seat("sup-dec-new", "claude-supervisor", null, "[Supervisor] dec new", folder);
    const turnId = await opened(fresh, () =>
      fresh.call("seatwork_decisions", rule("Every change is merged with a passing run.")),
    );
    await endTurn(fresh, [{ type: "assistant_message", text: "Recorded." }], turnId);
    assert.equal((await tab(folder)).inForce.length, 1);

    // the warm Supervisor is told the decision in force, so that only the switch tells it again
    await opened(supervisor);
    assert.match(await supervisor.hook("Bash", { command: "ls" }), /passing run/);
    await turnEnds(supervisor, "Noted.");

    marks = decisions.events.length;
    await saved("dec", null, { decisions: "off" });
    await until("the mark of decisions off", () => decisions.events.length > marks);
    assert.equal((await tab(folder)).off, true);
    assert.ok(!(await fresh.listed()).includes("seatwork_decisions"), "off: the seat at rest kept the tool");
    await opened(supervisor);
    assert.match(await supervisor.hook("Bash", { command: "ls" }), /No decisions are in force now/);
    await turnEnds(supervisor, "Noted.");

    marks = decisions.events.length;
    await saved("dec", null, { decisions: "on" });
    await until("the mark of decisions on again", () => decisions.events.length > marks);
    marks = decisions.events.length;
    await saved("dec", null, { decisions: "room" });
    await until("the mark of decisions given back to a room that has them off", () => decisions.events.length > marks);
    assert.equal((await tab(folder)).off, true);
    marks = decisions.events.length;
    await saved("dec", null, { decisions: "on" });
    await until("the mark of decisions on once more", () => decisions.events.length > marks);

    // saving other switches and a table, then a switch of another project known to mark its own screen after
    const other = projectFolder("dec-other");
    const otherScreen = subscribe("room.changes", { shows: ["decisions"], folder: other });
    await until("the other screen's first mark", () => otherScreen.events.length > 0);
    marks = decisions.events.length;
    const otherMarks = otherScreen.events.length;
    await saved("dec", LEAD_ROW, { timeline: "off", acceptance: "off", knowledge: "on", decisions: "on" });
    await saved("dec", null, { timeline: "shadow", acceptance: "room", knowledge: "room", decisions: "on" });
    await saved("dec-other", null, { knowledge: "on", decisions: "on" });
    await until("the other project's mark", () => otherScreen.events.length > otherMarks);
    otherScreen.release();
    assert.equal(
      decisions.events.length,
      marks,
      "a save that left the decisions as they were marked the Decisions screen",
    );
    await saved("dec-other", null, ROOM);
  } finally {
    decisions.release();
    await saved("dec", null, ROOM);
  }
});

test("a project's knowledge the screen turns while no open seat's prompt or tools follow it asks the app nothing of its open seats: none of the project's is open, and HQ keeps the record the room has on", async () => {
  projectFolder("unseated");
  const hq = await seat("hq-unseated", "claude-hq", null, "[HQ] room", roomProjectDir());
  const list = client.agents.list;
  let asked = 0;
  client.agents.list = (options?: { subscribe?: object }) => {
    if (!options?.subscribe) asked += 1;
    return list(options);
  };
  try {
    await saved("unseated", null, { knowledge: "off" });
    await saved("unseated", null, { knowledge: "room" });
  } finally {
    client.agents.list = list;
  }
  assert.ok((await hq.listed()).includes("seatwork_knowledge"));
  assert.equal(asked, 0, "the app was asked for its open seats for a change no open seat follows");
});
