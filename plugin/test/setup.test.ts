import { hostOf, installRoom, MAIL_CHARS, MAIL_POLICY, PLUGIN_DIR, PROJECT, ROOM_HOME } from "./support/room";
import { loginStoreOn, programNamed } from "./support/acp";
import { layProgram, ownPath } from "./support/path";
import assert from "node:assert/strict";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, posix } from "node:path";
import { beforeEach, test } from "node:test";
import { PASEO_HOME } from "../server/paths";
import shippedPolicy from "../paseo/policy.json";
import { loadPolicy } from "../server/policy";
import { ensureRuntime, envFor, runtimeDir } from "../server/orchestration/runtimes";
import { parseToml } from "../server/toml";
import { seatsOf } from "../server/orchestration/models";
import { parseSeat, type BuiltIn } from "../server/orchestration/seats";
import { toolNamesOf } from "../server/room/tool-table";
import { HARNESSES } from "../server/orchestration/seats";
import HARNESS_TABLE from "../shared/harnesses.json";
import workflow from "../shared/workflow.json";
import { maySpawn, rolesWhere, ROOM_ROLE, toolless, traits } from "../shared/workflow";
import { ACP_AGENTS, type AcpAgent } from "../shared/harness";
import moved from "../shared/policy-moved.json";
import { addSeats, setUpRoom } from "../server/paseo/setup/init";
import { applyWithSdk } from "../server/paseo/setup/paseo-config";
import {
  claudeReadRules,
  planRoom,
  roomModels,
  type Catalog,
  type RoomPlan,
  type Setup,
} from "../server/paseo/setup/plan";
import { registerProject } from "../server/orchestration/onboard";
import { Collector, sweepRemoved } from "../server/gc";
import { MailEngine, type NewMail } from "../server/coordination/engine";
import { MutableDaemonConfigPatchSchema } from "@getpaseo/protocol/messages";
import { ProviderOverrideSchema } from "@getpaseo/protocol/provider-config";
import { PASEO_TOOL_NAMES } from "@getpaseo/protocol/paseo-tool-presentation/index";
import { IDLE, seatRecord } from "./support/mail";
import { FORK_SEAMS } from "./support/server";
import { isSetUp, readSetup } from "../server/paseo/setup/room-home";
import { ON_OFF, TIMELINE_MODES, type ProjectSwitches } from "../shared/project-switches";
import {
  addOther,
  changedRoles,
  chooseFirst,
  chooseOther,
  chooseSeat,
  chooseTier,
  clearRole,
  dropOther,
  dropTier,
  freeModels,
  freshSeat,
  hasOthers,
  makeFirst,
  merge,
  mergeProject,
  openedBy,
  otherSeats,
  SEAT_ROLES,
  seatChanged,
  seatChoice,
  type Table,
  tierChoices,
  tierDiff,
} from "../shared/model-choices";

const path = ownPath();

// every harness has the same two models, plus the one the room's own table puts HQ on
const catalog: Catalog = async () => ({
  "m-one": { label: "One", thinking: ["low", "medium", "high"], defaultThinking: "medium" },
  "vendor/m-two": { label: "Two", thinking: [] },
  "claude-opus-5-5": { label: "Opus", thinking: ["medium", "high"], defaultThinking: "high" },
  "claude-fable-5-1": { label: "Fable", thinking: ["high"], defaultThinking: "high" },
  "claude-fable-5-2": { label: "Fable 5.2", thinking: ["high"], defaultThinking: "high" },
});
const source = { pluginDir: PLUGIN_DIR, roomHome: ROOM_HOME, catalog, version: "9.9.9", seams: FORK_SEAMS };
const paseoAccepts = () => {};

/** Fails unless the fork tree the plugin's @getpaseo packages link to, as its daemon is built, takes an ACP seat's options: each key one its ACP provider options name (the schema lets unknown keys through, so a misnamed one would pass its parse) and every value of the type it names. */
function acpOptionsTaken(options: unknown, id: string): void {
  const built = join(realpathSync(join(PLUGIN_DIR, "node_modules", "@getpaseo", "protocol")), "..", "server", "dist");
  const { ACPProviderOptionsSchema } = require(join(built, "server", "server", "agent", "providers", "acp-options.js"));
  for (const key of Object.keys(options as object))
    assert.ok(key in ACPProviderOptionsSchema.shape, `${id}: the fork's ACP provider options know ${key}`);
  const parsed = ACPProviderOptionsSchema.safeParse(options);
  assert.ok(parsed.success, `${id}: ${JSON.stringify(parsed.error?.issues)}`);
}
const plan = (setup: Setup = {}) => planRoom({ ...source, setup });

beforeEach(() => rmSync(ROOM_HOME, { recursive: true, force: true }));

/** Changes the room home's policy by hand, as its owner would. */
function editPolicy(change: (policy: Record<string, any>) => void): void {
  const file = join(ROOM_HOME, "policy.json");
  const policy = JSON.parse(readFileSync(file, "utf8"));
  change(policy);
  writeFileSync(file, JSON.stringify(policy));
}

/** The warnings setup gave about the room's policy. */
const policyWarnings = (warnings: string[]) => warnings.filter((w) => w.startsWith("policy.json:"));

test("the provider written for a seat starts it as the plugin does: the same environment, the same flags, the same denials", async () => {
  installRoom([]);
  // every install gets Claude and Codex seats; this machine added one of each other harness
  const { providers } = await plan({ seats: ["pi-peer", "opencode-peer"] });
  const policy = loadPolicy();

  assert.deepEqual([...new Set(Object.keys(providers).map((id) => parseSeat(id)!.harness))].sort(), [
    "claude",
    "codex",
    "opencode",
    "pi",
  ]);
  for (const [id, provider] of Object.entries(providers)) {
    const seat = parseSeat(id)!;
    assert.deepEqual(provider.env, envFor(seat, policy), id);
    // Claude Code's own settings ride with its flags, as --settings
    const { settings, ...flags } = provider.options?.extraArgs ?? {};
    assert.deepEqual(flags, policy.launch[seat.harness as BuiltIn].extraArgs ?? {}, id);
    assert.equal(settings !== undefined, seat.harness === "claude", id);
    if (seat.harness === "claude")
      for (const denied of [...claudeReadRules(posix.join(PASEO_HOME, "local-credential")), "Skill(skill:design)"])
        assert.ok(provider.disallowedTools?.includes(denied), `${id} denies ${denied}`);
    if (seat.harness === "opencode")
      assert.deepEqual(
        provider.options?.permission,
        policy.opencode.config.permission,
        `${id} carries the policy's permissions`,
      );
  }
});

test("an owner's launch environment that names a seat's home gives the provider the same home as the seat's start, a seat the room lays no home for among them", async () => {
  installRoom([]);
  const file = join(ROOM_HOME, "policy.json");
  writeFileSync(join(ROOM_HOME, "policy.shipped.json"), readFileSync(file));
  const policy = JSON.parse(readFileSync(file, "utf8"));
  for (const harness of HARNESSES) policy[harness].launch.env.OWNER_HOME = "{runtime}";
  writeFileSync(file, JSON.stringify(policy));
  const { providers } = await plan({ seats: ["pi-peer", "opencode-peer"] });

  assert.deepEqual(
    [...new Set(Object.keys(providers).map((id) => parseSeat(id)!.harness))].sort(),
    [...HARNESSES].sort(),
  );
  for (const [id, provider] of Object.entries(providers))
    assert.deepEqual(provider.env, envFor(parseSeat(id)!, loadPolicy()), id);
});

test("every seat setup writes, of each role on each harness, has options Paseo's own provider schema takes: the daemon refuses to open a seat whose options it does not", async () => {
  installRoom([]);
  const seats = HARNESSES.flatMap((harness) => Object.keys(workflow.roles).map((role) => `${harness}-${role}`));
  const { providers } = await plan({ seats });
  // the provider schemas of the fork tree the plugin's @getpaseo packages link to, as its daemon is built
  const built = join(realpathSync(join(PLUGIN_DIR, "node_modules", "@getpaseo", "protocol")), "..", "server", "dist");
  const at = (file: string) => require(join(built, "server", "server", "agent", "providers", file));
  const schemas = {
    claude: at("claude/options.js").ClaudeProviderOptionsSchema,
    codex: at("codex/options.js").CodexProviderOptionsSchema,
    opencode: at("opencode/options.js").OpenCodeProviderOptionsSchema,
    pi: at("pi/agent.js").PiProviderOptionsSchema,
  };

  for (const id of seats) {
    assert.ok(id in providers, id);
    const parsed = schemas[parseSeat(id)!.harness as BuiltIn].safeParse(providers[id].options ?? {});
    assert.ok(parsed.success, `${id}: ${JSON.stringify(parsed.error?.issues)}`);
  }
});

test("every Codex seat setup writes, of each role, toolless seats too, asks the app to hold it at work while a command it left running runs; a seat on another harness is written no such option, and none is while the Codex row does not ask it", async (t) => {
  installRoom([]);
  const seats = HARNESSES.flatMap((harness) => Object.keys(workflow.roles).map((role) => `${harness}-${role}`));
  const holds = async () =>
    Object.fromEntries(
      Object.entries((await plan({ seats })).providers)
        .filter(([id]) => seats.includes(id))
        .map(([id, entry]) => [id, entry.options?.holdBackgroundCommands]),
    );
  const written = await holds();
  assert.ok(
    seats.some((id) => toolless(parseSeat(id)!.role) && parseSeat(id)!.harness === "codex"),
    "no toolless Codex seat was laid",
  );
  for (const id of seats) assert.equal(written[id], parseSeat(id)!.harness === "codex" ? true : undefined, id);
  const row = HARNESS_TABLE.harnesses.codex as { holdBackgroundCommands?: boolean };
  const kept = row.holdBackgroundCommands;
  delete row.holdBackgroundCommands;
  t.after(() => void (row.holdBackgroundCommands = kept));
  assert.deepEqual(
    Object.values(await holds()).filter((hold) => hold !== undefined),
    [],
  );
});

test("every Claude seat setup writes, of each role, starts Claude Code rendering its prompt and tool texts fresh at each request, so a reloaded prompt reaches the model at its next request; a seat on another harness gets no such flag", async () => {
  installRoom([]);
  const seats = HARNESSES.flatMap((harness) => Object.keys(workflow.roles).map((role) => `${harness}-${role}`));
  const { providers } = await plan({ seats });
  for (const id of seats) {
    const flag = providers[id].options?.extraArgs?.["system-prompt-snapshot"];
    assert.equal(flag, parseSeat(id)!.harness === "claude" ? "off" : undefined, id);
  }
});

test("a seat of a role that starts with no tool is set up with none on each harness: Codex's in a read-only sandbox with its own tools off", async () => {
  installRoom([]);
  const every = shippedPolicy.claude.launch.extraArgs.tools.split(",");
  // the screen gives the narrator another harness's model as it does any role of one model
  const claude = await plan({
    models: chooseSeat({}, "scribe", { harness: "claude", model: "m-one", thinking: "low" }),
  });
  assert.deepEqual(claude.models.seats.scribe, { provider: "claude-scribe/m-one", thinking: "low" });
  assert.ok(!("codex-scribe" in claude.providers), "the Codex narrator's seat goes with it");
  for (const tool of every)
    assert.ok(claude.providers["claude-scribe"].disallowedTools?.includes(tool), `claude-scribe denies ${tool}`);
  // the shipped table puts the narrator on Codex; this machine gave the Peer a Codex model too
  const codex = await plan({
    models: chooseTier({}, "peer", "second", { harness: "codex", model: "gpt-6", thinking: "high" }, "a second family"),
  });
  assert.deepEqual(codex.models.seats.scribe, { provider: "codex-scribe/gpt-5.6-luna", thinking: "low" });
  const options = codex.providers["codex-scribe"].options as Record<string, unknown>;
  assert.deepEqual([options.sandbox_mode, options.web_search], ["read-only", "disabled"]);
  assert.equal(codex.providers["codex-peer"].options?.sandbox_mode, undefined, "a working seat keeps its sandbox");
  assert.deepEqual(
    codex.warnings.filter((line) => /codex-scribe.*(start|tool)/.test(line)),
    [],
  );
  ensureRuntime({ harness: "codex", role: "scribe" }, loadPolicy());
  const home = parseToml(readFileSync(join(runtimeDir({ harness: "codex", role: "scribe" }), "config.toml"), "utf8"));
  assert.deepEqual([home.get("sandbox_mode"), home.get("web_search")], ['"read-only"', '"disabled"']);
  const features = home.get("features") as Map<string, string>;
  for (const feature of [
    "shell_tool",
    "unified_exec",
    "apps",
    "browser_use",
    "browser_use_external",
    "computer_use",
    "multi_agent",
    "goals",
    "image_generation",
    "view_image",
    "plugins",
    "skill_search",
  ])
    assert.equal(features.get(feature), "false", `${feature} is off`);
  ensureRuntime({ harness: "codex", role: "peer" }, loadPolicy());
  const peer = parseToml(readFileSync(join(runtimeDir({ harness: "codex", role: "peer" }), "config.toml"), "utf8"));
  assert.equal(peer.get("sandbox_mode"), undefined);
  assert.equal((peer.get("features") as Map<string, string>).get("shell_tool"), undefined);
});

test("a role's seat and profile follow the model this machine chose for it", async () => {
  const { providers, profiles, models } = await plan({
    models: {
      seats: {
        hq: { provider: "opencode-hq/vendor/m-two", thinking: "default" },
        supervisor: { provider: "pi-supervisor/m-one", thinking: "high" },
      },
    },
  });
  const profile = (id: string) => {
    const { provider, model, modeId, thinkingOptionId } = profiles.find((p) => p.id === id)!;
    return { provider, model, modeId, thinkingOptionId };
  };

  // choosing a model for a role is what sets its seat up
  assert.ok("opencode-hq" in providers && "pi-supervisor" in providers);
  assert.deepEqual(models.seats.hq, { provider: "opencode-hq/vendor/m-two", thinking: "default" });
  // a model without thinking options and a harness without session modes take no such setting
  assert.deepEqual(profile("agent_profile_seatwork_hq"), {
    provider: "opencode-hq",
    model: "vendor/m-two",
    modeId: "build",
    thinkingOptionId: undefined,
  });
  assert.deepEqual(profile("agent_profile_seatwork_supervisor"), {
    provider: "pi-supervisor",
    model: "m-one",
    modeId: undefined,
    thinkingOptionId: "high",
  });
  // a seat lists only the models the table gives it, the first as its default
  assert.deepEqual(providers["pi-supervisor"].models, [
    {
      id: "m-one",
      label: "One",
      thinkingOptions: [
        { id: "low", label: "low" },
        { id: "medium", label: "medium", isDefault: true },
        { id: "high", label: "high" },
      ],
      isDefault: true,
    },
  ]);
});

test("a seat of one model with alternatives lists its own first, as its default, then each alternative, as its harness's catalog names them", async () => {
  const { providers, models } = await plan();
  for (const role of ["supervisor", "lead"]) {
    const listed = seatsOf(models, role).map((seat) => seat.provider.split("/"));
    assert.ok(listed.length > 1, `the room's table gives the ${role} no alternative`);
    assert.deepEqual(
      providers[listed[0][0]].models?.map((row) => [row.id, row.label, row.isDefault === true]),
      listed.map(([, model], i) => [
        model,
        { "claude-opus-5-5": "Opus", "claude-fable-5-1": "Fable", "claude-fable-5-2": "Fable 5.2" }[model],
        i === 0,
      ]),
      role,
    );
  }
});

const fableDeep = { peer: { tiers: { deep: { providers: ["claude-peer/claude-fable-5-2"] } } } };
const fableRow = {
  id: "claude-fable-5-2",
  label: "Fable 5.2",
  thinkingOptions: [{ id: "high", label: "high", isDefault: true }],
};

test("a model a registered project's table names for a seat is in that seat's list in Paseo, after the room's own, as its harness's catalog names it", async () => {
  await setUpRoom(source, {}, paseoAccepts);
  mkdirSync(join(ROOM_HOME, "projects", "demo"), { recursive: true });
  writeFileSync(join(ROOM_HOME, "projects", "demo", "project.json"), JSON.stringify({ models: fableDeep }));
  writeFileSync(join(ROOM_HOME, "projects.json"), JSON.stringify({ projects: [{ name: "demo", cwd: PROJECT }] }));

  const rows = (await plan()).providers["claude-peer"].models!;

  assert.deepEqual(rows.at(-1), fableRow);
  // the room's own model stays the seat's default
  assert.notEqual(rows[0].id, fableRow.id);
  assert.equal(rows[0].isDefault, true);
});

test("a seat this machine added, which the room's table gives no model, keeps its harness's whole list in Paseo when a registered project's table names a model for it", async () => {
  await setUpRoom(source, { seats: ["codex-lead"] }, paseoAccepts);
  mkdirSync(join(ROOM_HOME, "projects", "demo"), { recursive: true });
  const models = { seats: { lead: { provider: "codex-lead/m-one" } } };
  writeFileSync(join(ROOM_HOME, "projects", "demo", "project.json"), JSON.stringify({ models }));
  writeFileSync(join(ROOM_HOME, "projects.json"), JSON.stringify({ projects: [{ name: "demo", cwd: PROJECT }] }));

  const { providers } = await plan(readSetup(ROOM_HOME));

  assert.ok("codex-lead" in providers);
  assert.equal(providers["codex-lead"].models, undefined);
});

test("a project's table saved on a running room that names a model the room's table does not puts it in its seat's list in Paseo", async () => {
  await setUpRoom(source, {}, paseoAccepts);
  mkdirSync(PROJECT, { recursive: true });
  let planned: RoomPlan | null = null;

  await registerProject(
    async () => [{ name: "demo", path: PROJECT }],
    { path: PROJECT, models: fableDeep },
    async (providers) => {
      planned = await addSeats(source, providers);
    },
  );

  assert.deepEqual((planned as RoomPlan | null)?.providers["claude-peer"].models?.at(-1), fableRow);
});

test("the screen's choices become the table the room runs on: one model for a seat, several named ones for a Peer", async () => {
  const room = roomModels(PLUGIN_DIR) as unknown as Table;
  let choices = chooseSeat({}, "lead", { harness: "pi", model: "vendor/m-1", thinking: "low" });
  choices = chooseTier(choices, "peer", "light", { harness: "pi", model: "m-one", thinking: "" }); // a model of the room's table, changed
  choices = chooseTier(
    choices,
    "peer",
    "long",
    { harness: "opencode", model: "vendor/m-two", thinking: "" },
    "the long jobs",
  ); // one more
  choices = dropTier(choices, room, "peer", "deep"); // one of the room's own, taken out

  const { models, providers } = await plan({ models: choices });
  const table = models as unknown as Table;

  assert.deepEqual(seatChoice(table, "lead"), { harness: "pi", model: "vendor/m-1", thinking: "low" });
  assert.deepEqual(
    tierChoices(table, "peer").map((tier) => [tier.label, tier.harness, tier.model, tier.use]),
    [
      ...tierChoices(room, "peer")
        .filter((tier) => tier.label !== "deep")
        .map((tier) =>
          tier.label === "light"
            ? ["light", "pi", "m-one", tier.use]
            : [tier.label, tier.harness, tier.model, tier.use],
        ),
      ["long", "opencode", "vendor/m-two", "the long jobs"],
    ],
  );
  // choosing a model for a role is what sets its seat up
  for (const seat of ["pi-lead", "pi-peer", "opencode-peer"]) assert.ok(seat in providers, seat);
  // a model the choices added leaves them whole; one of the room's own stays out
  assert.deepEqual(dropTier(choices, room, "peer", "long").peer, {
    tiers: { light: (choices.peer as { tiers: Record<string, unknown> }).tiers.light, deep: null },
  });
});

test("a role's other seats as the screen chooses them: added, changed, made first and taken out, each at its own level, the row written whole and run on as written, and a change to the others alone waits for Apply", async () => {
  const room = roomModels(PLUGIN_DIR) as unknown as Table;
  const before = otherSeats(room, "lead");
  const first = seatChoice(room, "lead");
  const added = { harness: "codex", model: "m-one", thinking: "low" };
  let choices = addOther({}, room, "lead", added);
  let table = merge(room, choices) as Table;
  assert.deepEqual([seatChoice(table, "lead"), otherSeats(table, "lead")], [first, [...before, added]]);
  assert.equal(seatChanged(room, table, "lead"), true, "a seat added to the others does not wait for Apply");
  assert.equal(otherSeats(table, "lead").length, before.length + 1);

  choices = makeFirst(choices, table, "lead", before.length);
  table = merge(room, choices) as Table;
  assert.deepEqual([seatChoice(table, "lead"), otherSeats(table, "lead")], [added, [...before, first]]);

  const pi = { harness: "pi", model: "vendor/m-two", thinking: "" };
  choices = chooseOther(choices, table, "lead", 0, pi);
  table = merge(room, choices) as Table;
  choices = dropOther(choices, table, "lead", 1);
  table = merge(room, choices) as Table;
  const kept = [pi, ...before.slice(2), first];
  assert.deepEqual(otherSeats(table, "lead"), kept);

  const { models, providers } = await plan({ models: choices });
  assert.deepEqual((models as unknown as Table).seats.lead, {
    provider: "codex-lead/m-one",
    thinking: "low",
    alternatives: kept.map((seat) => ({
      provider: `${seat.harness}-lead/${seat.model}`,
      thinking: seat.thinking || "default",
    })),
  });
  for (const seat of ["codex-lead", "pi-lead"]) assert.ok(seat in providers, seat);
  // the same row in another order differs too
  const swapped = merge(room, makeFirst({}, room, "lead", 0)) as Table;
  assert.equal(seatChanged(merge(room, makeFirst({}, swapped, "lead", 0)) as Table, swapped, "lead"), true);
  assert.equal(seatChanged(room, merge(room, makeFirst({}, swapped, "lead", 0)) as Table, "lead"), false);
});

test("a project's change to a role's other seats makes the row its own, written whole; the row given back is the room's whole", () => {
  const room = roomModels(PLUGIN_DIR) as unknown as Table;
  const own = dropOther({}, room, "lead", 0);
  assert.deepEqual(changedRoles(own), ["lead"]);
  assert.deepEqual(Object.keys((own.seats as Table["seats"]).lead).sort(), ["alternatives", "provider", "thinking"]);
  assert.deepEqual(otherSeats(merge(room, own) as Table, "lead"), otherSeats(room, "lead").slice(1));
  const back = merge(room, clearRole(own, "lead")) as Table;
  assert.deepEqual(
    [seatChoice(back, "lead"), otherSeats(back, "lead")],
    [seatChoice(room, "lead"), otherSeats(room, "lead")],
  );
});

test("a project's change to a role's first seat makes the row its own, written whole as it shows: a later change to the room's others does not reach it, and the row given back is the room's as it is then", () => {
  const room = roomModels(PLUGIN_DIR) as unknown as Table;
  const pi = { harness: "pi", model: "vendor/m-two", thinking: "" };
  const own = chooseFirst({}, room, "lead", pi);
  const later = merge(room, dropOther({}, room, "lead", 0)) as Table;
  const project = merge(later, own) as Table;
  assert.deepEqual([seatChoice(project, "lead"), otherSeats(project, "lead")], [pi, otherSeats(room, "lead")]);
  const back = merge(later, clearRole(own, "lead")) as Table;
  assert.deepEqual(
    [seatChoice(back, "lead"), otherSeats(back, "lead")],
    [seatChoice(later, "lead"), otherSeats(later, "lead")],
  );
});

test("the screen offers a row no seat twice and no agent CLI that is not ready, and the other seats only to a role a role opens", () => {
  const room = roomModels(PLUGIN_DIR) as unknown as Table;
  const row = [seatChoice(room, "lead"), ...otherSeats(room, "lead")];
  const onClaude = row.filter((seat) => seat.harness === "claude").map((seat) => seat.model);
  const models = (ids: string[]) => ids.map((id) => ({ id, defaultThinking: "high" }));
  const claude = { id: "claude", available: true, models: models([...onClaude, "claude-haiku-5-5"]) };
  const unready = { id: "kite", available: false, models: models(["kite-model"]) };
  const codex = { id: "codex", available: true, models: models(["gpt-6"]) };
  assert.deepEqual(freshSeat(room, "lead", [unready, claude, codex]), {
    harness: "claude",
    model: "claude-haiku-5-5",
    thinking: "high",
  });
  const full = { ...claude, models: models(onClaude) };
  assert.deepEqual(freshSeat(room, "lead", [unready, full, codex])?.harness, "codex");
  assert.equal(freshSeat(room, "lead", [unready, full]), null);
  // a seat may keep its own model, and take none another seat of the row is on
  assert.deepEqual(
    freeModels(room, "lead", 1, claude).map((model) => model.id),
    [row[1].model, "claude-haiku-5-5"],
  );

  const opened = SEAT_ROLES.filter((role) => hasOthers(role));
  assert.ok(opened.length > 0 && opened.length < SEAT_ROLES.length, opened.join(", "));
  assert.ok(!opened.includes(ROOM_ROLE!), "the room's own seat, which no role opens, is offered others");
  for (const role of opened)
    assert.ok(
      rolesWhere(() => true).some((parent) => maySpawn(parent, role)),
      role,
    );
});

test("the line under a row names, by its label, each role that opens the row's role, and no other", () => {
  const roles = rolesWhere(() => true);
  assert.ok(
    roles.some((role) => roles.filter((parent) => maySpawn(parent, role)).length > 1),
    "no role is opened by several",
  );
  for (const role of roles)
    for (const parent of roles)
      assert.equal(openedBy(role).includes(traits(parent).label), maySpawn(parent, role), `${parent} opening ${role}`);
});

test("a project's custom seat row omitting alternatives owns no alternatives and keeps its selected model free in the editor, even when matching a room alternative or when the room changes later; room-wide edits and tiers stay unchanged", async () => {
  const shipped = roomModels(PLUGIN_DIR) as unknown as Table;
  const room = merge(shipped, {
    seats: {
      supervisor: {
        provider: "claude-supervisor/claude-opus-5-5",
        thinking: "high",
        alternatives: [{ provider: "claude-supervisor/claude-fable-5-2", thinking: "high" }],
      },
      lead: {
        provider: "claude-lead/claude-opus-5-5",
        thinking: "high",
        alternatives: [
          { provider: "claude-lead/claude-fable-5-2", thinking: "high" },
          { provider: "codex-lead/gpt-6", thinking: "medium" },
        ],
      },
    },
  }) as Table;
  const own = {
    seats: {
      supervisor: { provider: "claude-supervisor/claude-fable-5-2", thinking: "high" },
    },
  };
  const project = mergeProject(room, own) as Table;
  const claude = {
    id: "claude",
    available: true,
    models: [
      { id: "claude-opus-5-5", defaultThinking: "high" },
      { id: "claude-fable-5-2", defaultThinking: "high" },
      { id: "claude-sonnet-5-5", defaultThinking: "high" },
    ],
  };

  assert.deepEqual(seatChoice(project, "supervisor"), {
    harness: "claude",
    model: "claude-fable-5-2",
    thinking: "high",
  });
  assert.deepEqual(otherSeats(project, "supervisor"), []);
  assert.deepEqual(
    freeModels(project, "supervisor", 0, claude).map((m) => m.id),
    ["claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-5"],
  );
  assert.deepEqual(freshSeat(project, "supervisor", [claude]), {
    harness: "claude",
    model: "claude-opus-5-5",
    thinking: "high",
  });
  assert.deepEqual([seatChanged(room, project, "supervisor"), seatChanged(room, project, "lead")], [true, false]);
  assert.deepEqual(changedRoles(own), ["supervisor"]);
  // Unoverridden Lead inherits the whole room row (default + alternatives)
  assert.deepEqual(otherSeats(project, "lead"), otherSeats(room, "lead"));

  // Later room changes to Supervisor alternatives do not bleed into the project, while Lead follows the room
  const later = merge(room, {
    seats: {
      supervisor: {
        provider: "claude-supervisor/claude-opus-5-5",
        thinking: "high",
        alternatives: [{ provider: "codex-supervisor/gpt-6", thinking: "low" }],
      },
      lead: {
        provider: "claude-lead/claude-opus-5-5",
        thinking: "high",
        alternatives: [{ provider: "claude-lead/claude-fable-5-1", thinking: "high" }],
      },
    },
  }) as Table;
  const afterRoomChange = mergeProject(later, own) as Table;
  assert.deepEqual(otherSeats(afterRoomChange, "supervisor"), []);
  assert.deepEqual(otherSeats(afterRoomChange, "lead"), otherSeats(later, "lead"));

  // Editor actions from the partial override write explicit alternatives (including []) and clearRole restores room inheritance
  const edited = chooseFirst(own, project, "supervisor", {
    harness: "claude",
    model: "claude-fable-5-2",
    thinking: "medium",
  });
  assert.deepEqual((edited.seats as Table["seats"]).supervisor, {
    provider: "claude-supervisor/claude-fable-5-2",
    thinking: "medium",
    alternatives: [],
  });
  const withAlt = addOther(own, project, "supervisor", {
    harness: "claude",
    model: "claude-opus-5-5",
    thinking: "high",
  });
  assert.deepEqual(otherSeats(mergeProject(later, withAlt) as Table, "supervisor"), [
    { harness: "claude", model: "claude-opus-5-5", thinking: "high" },
  ]);
  const dropped = dropOther(withAlt, mergeProject(later, withAlt) as Table, "supervisor", 0);
  assert.deepEqual((dropped.seats as Table["seats"]).supervisor.alternatives, []);
  assert.deepEqual(otherSeats(mergeProject(later, dropped) as Table, "supervisor"), []);
  const back = mergeProject(later, clearRole(own, "supervisor")) as Table;
  assert.deepEqual(
    [seatChoice(back, "supervisor"), otherSeats(back, "supervisor")],
    [seatChoice(later, "supervisor"), otherSeats(later, "supervisor")],
  );

  // Legacy partial shapes and empty seat object stay consistent between mergeProject and changedRoles
  const providerOnly = { seats: { supervisor: { provider: "claude-supervisor/claude-fable-5-2" } } };
  assert.deepEqual(changedRoles(providerOnly), ["supervisor"]);
  assert.deepEqual(seatChoice(mergeProject(room, providerOnly) as Table, "supervisor"), {
    harness: "claude",
    model: "claude-fable-5-2",
    thinking: "high",
  });
  assert.deepEqual(otherSeats(mergeProject(room, providerOnly) as Table, "supervisor"), []);

  const thinkingOnly = { seats: { supervisor: { thinking: "medium" } } };
  assert.deepEqual(changedRoles(thinkingOnly), ["supervisor"]);
  assert.deepEqual(seatChoice(mergeProject(room, thinkingOnly) as Table, "supervisor"), {
    harness: "claude",
    model: "claude-opus-5-5",
    thinking: "medium",
  });
  assert.deepEqual(otherSeats(mergeProject(room, thinkingOnly) as Table, "supervisor"), []);

  const altsOnly = {
    seats: { supervisor: { alternatives: [{ provider: "codex-supervisor/gpt-6", thinking: "low" }] } },
  };
  assert.deepEqual(changedRoles(altsOnly), ["supervisor"]);
  assert.deepEqual(otherSeats(mergeProject(room, altsOnly) as Table, "supervisor"), [
    { harness: "codex", model: "gpt-6", thinking: "low" },
  ]);

  const emptySeat = { seats: { supervisor: {} } };
  assert.deepEqual(changedRoles(emptySeat), []);
  assert.deepEqual(otherSeats(mergeProject(room, emptySeat) as Table, "supervisor"), otherSeats(room, "supervisor"));

  // Tiered role overrides still inherit untouched room tiers under mergeProject
  const tierOwn = chooseTier({}, "peer", "light", { harness: "pi", model: "m-one", thinking: "" });
  assert.deepEqual(
    tierChoices(mergeProject(room, tierOwn) as Table, "peer").map((tier) => tier.label),
    tierChoices(room, "peer").map((tier) => tier.label),
  );

  // Room-wide default edits via chooseSeat + planRoom still inherit shipped alternatives
  const roomEdit = chooseSeat({}, "lead", { harness: "pi", model: "vendor/m-two", thinking: "" });
  const { models } = await plan({ models: roomEdit });
  assert.deepEqual(otherSeats(models as unknown as Table, "lead"), otherSeats(shipped, "lead"));
});

test("a project's own choices name the roles they change, and a role given back leaves nothing of itself behind", () => {
  let own = chooseSeat({}, "lead", { harness: "claude", model: "m", thinking: "low" });
  own = chooseTier(own, "peer", "light", { harness: "pi", model: "m-one", thinking: "" });
  assert.deepEqual(changedRoles(own), ["lead", "peer"]);

  own = clearRole(own, "peer");
  assert.deepEqual(changedRoles(own), ["lead"]);
  assert.deepEqual(clearRole(own, "lead"), {}, "a project with no role of its own is on the room's table");
});

test("what applying would change is named model by model: changed, added, taken out", async () => {
  const room = roomModels(PLUGIN_DIR) as unknown as Table;
  let choices = chooseSeat({}, "lead", { harness: "claude", model: "claude-sonnet-5-5", thinking: "medium" });
  choices = chooseTier(choices, "peer", "light", { harness: "pi", model: "m-one", thinking: "" });
  choices = chooseTier(
    choices,
    "peer",
    "long",
    { harness: "claude", model: "claude-opus-5-5", thinking: "high" },
    "the long jobs",
  );
  choices = dropTier(choices, room, "peer", "deep");
  const next = merge(room, choices) as Table;

  assert.deepEqual([seatChanged(room, next, "lead"), seatChanged(room, next, "supervisor")], [true, false]);
  assert.deepEqual(
    tierDiff(room, next, "peer").map((tier) => [tier.label, tier.change]),
    [
      ...tierChoices(room, "peer")
        .filter((tier) => tier.label !== "deep")
        .map((tier) => [tier.label, tier.label === "light" ? "changed" : "same"]),
      ["long", "added"],
      ["deep", "removed"],
    ],
  );
  // a daemon with no room yet has nothing to compare with: nothing waits
  assert.deepEqual(
    [seatChanged(null, next, "lead"), tierDiff(null, next, "peer").some((tier) => tier.change !== "same")],
    [false, false],
  );
});

test("choices the room cannot run on are refused before anything is written", async () => {
  const cases: [setup: Setup, error: RegExp][] = [
    [{ models: { seats: { supervisor: { provider: "pi-peer/m-one" } } } }, /not a supervisor seat/],
    [{ models: { seats: { lead: { provider: "emacs-lead/m-one" } } } }, /"emacs-lead", which is not a seat/],
  ];
  for (const [setup, error] of cases)
    await assert.rejects(setUpRoom(source, setup, paseoAccepts), error, JSON.stringify(setup));
  assert.ok(!isSetUp(ROOM_HOME));
});

test("setting the room up again replaces the room's files and keeps what the room wrote since", async () => {
  await setUpRoom(source, { seats: ["pi-peer", "opencode-peer"], notify: false }, paseoAccepts);
  for (const kept of ["mail", "runtimes/pi/peer", "runtimes/opencode/peer", "runtimes/claude/peer"])
    mkdirSync(join(ROOM_HOME, kept), { recursive: true });
  writeFileSync(join(ROOM_HOME, "mail", "log.jsonl"), "{}\n");
  writeFileSync(join(ROOM_HOME, "room", "roles", "dropped-from-the-plugin.md"), "stale");

  await setUpRoom(source, { seats: ["pi-peer"] }, paseoAccepts);

  const policy = JSON.parse(readFileSync(join(ROOM_HOME, "policy.json"), "utf8"));
  assert.equal(policy.owner.notify, true);
  assert.ok(existsSync(join(ROOM_HOME, "mail", "log.jsonl")));
  assert.ok(!existsSync(join(ROOM_HOME, "room", "roles", "dropped-from-the-plugin.md")));
  // a seat no longer enabled loses its runtime; a Claude seat runs on the user's own home and has none
  assert.deepEqual(
    ["pi/peer", "opencode/peer", "claude/peer"].map((dir) => existsSync(join(ROOM_HOME, "runtimes", dir))),
    [true, false, false],
  );
  assert.equal(readSetup(ROOM_HOME).version, "9.9.9");
});

test("setting the room up again keeps what was changed in the room's policy and takes a new version's defaults everywhere else", async () => {
  await setUpRoom(source, { notify: true }, paseoAccepts);
  const file = join(ROOM_HOME, "policy.json");
  const changed = JSON.parse(readFileSync(file, "utf8"));
  changed.budget.projects["/work/app"] = { dailyTurns: 500 };
  changed.knowledge.keepDays = 30;
  delete changed.knowledge.mode;
  changed.owner.notify = false;
  writeFileSync(file, JSON.stringify(changed));

  // the next version ships other defaults
  const next = join(ROOM_HOME, "..", "plugin-next");
  for (const dir of ["paseo", "room"]) cpSync(join(PLUGIN_DIR, dir), join(next, dir), { recursive: true });
  const shipped = JSON.parse(readFileSync(join(next, "paseo", "policy.json"), "utf8"));
  shipped.knowledge.keepDays = 120;
  shipped.mail.dedupeSeconds = 7;
  writeFileSync(join(next, "paseo", "policy.json"), JSON.stringify(shipped));

  const { warnings } = await setUpRoom({ ...source, pluginDir: next }, { notify: true }, paseoAccepts);

  const policy = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(policy.budget.projects, { "/work/app": { dailyTurns: 500 } });
  assert.equal(policy.knowledge.keepDays, 30);
  assert.equal("mode" in policy.knowledge, false);
  assert.equal(policy.mail.dedupeSeconds, 7);
  // what the screen sets wins over the file
  assert.equal(policy.owner.notify, true);
  assert.equal(loadPolicy().knowledge?.keepDays, 30);
  assert.deepEqual(policyWarnings(warnings), []);
});

test("a room policy saved by a Windows editor, with a byte order mark and CRLF line ends, is set up again with its changes kept", async () => {
  await setUpRoom(source, {}, paseoAccepts);
  const file = join(ROOM_HOME, "policy.json");
  const changed = JSON.parse(readFileSync(file, "utf8"));
  changed.knowledge.keepDays = 30;
  writeFileSync(file, `\uFEFF${JSON.stringify(changed, null, 2).replace(/\n/g, "\r\n")}\r\n`);

  const { warnings } = await setUpRoom(source, {}, paseoAccepts);

  assert.equal(loadPolicy().knowledge?.keepDays, 30);
  assert.deepEqual(policyWarnings(warnings), []);
});

test("a plugin checked out with CRLF line ends, as Git for Windows lays it, lays the room's files with LF ends, as an LF checkout does", async () => {
  const crlf = mkdtempSync(join(ROOM_HOME, "..", "plugin-crlf-"));
  for (const dir of ["paseo", "room"]) cpSync(join(PLUGIN_DIR, dir), join(crlf, dir), { recursive: true });
  const files = (readdirSync(join(crlf, "room"), { recursive: true }) as string[]).filter((file) =>
    statSync(join(crlf, "room", file)).isFile(),
  );
  const lf = (file: string) => readFileSync(join(PLUGIN_DIR, "room", file), "utf8").replace(/\r\n/g, "\n");
  for (const file of files) writeFileSync(join(crlf, "room", file), lf(file).replace(/\n/g, "\r\n"));

  await setUpRoom({ ...source, pluginDir: crlf }, {}, paseoAccepts);

  const laid = files.filter((file) => file !== "models.json");
  assert.ok(laid.length > 0);
  assert.deepEqual(
    laid.filter((file) => readFileSync(join(ROOM_HOME, "room", file), "utf8") !== lf(file)),
    [],
    "files laid otherwise than an LF checkout lays them",
  );
});

test("setting the room up again puts back a key the room cannot run without, and keeps the other changes made beside it", async () => {
  await setUpRoom(source, {}, paseoAccepts);
  const file = join(ROOM_HOME, "policy.json");
  const changed = JSON.parse(readFileSync(file, "utf8"));
  delete changed.mail.dedupeSeconds;
  changed.hook.mode = "off";
  delete changed.knowledge.mode;
  writeFileSync(file, JSON.stringify(changed));
  assert.throws(loadPolicy, /mail\.dedupeSeconds/);

  const { warnings } = await setUpRoom(source, {}, paseoAccepts);

  const shipped = JSON.parse(readFileSync(join(PLUGIN_DIR, "paseo", "policy.json"), "utf8"));
  const policy = loadPolicy();
  assert.equal(policy.mail.dedupeSeconds, shipped.mail.dedupeSeconds);
  assert.equal(policy.hook.mode, "off");
  assert.equal("mode" in JSON.parse(readFileSync(file, "utf8")).knowledge, false);
  assert.ok(policyWarnings(warnings).some((warning) => warning.includes("mail.dedupeSeconds")));
});

test("a room whose policy lost what GC clears from seats' homes stops until set up again, then clears by the shipped rule", async () => {
  await setUpRoom(source, {}, paseoAccepts);
  const file = join(ROOM_HOME, "policy.json");
  const changed = JSON.parse(readFileSync(file, "utf8"));
  delete changed.gc.runtimes;
  writeFileSync(file, JSON.stringify(changed));
  assert.throws(loadPolicy, /gc\.runtimes/);

  await setUpRoom(source, {}, paseoAccepts);

  const shipped = JSON.parse(readFileSync(join(PLUGIN_DIR, "paseo", "policy.json"), "utf8"));
  const rebuilt: string[] = shipped.gc.runtimes.codex.rebuilt;
  const home = join(ROOM_HOME, "runtimes", "codex", "lens");
  for (const name of rebuilt) mkdirSync(join(home, name), { recursive: true });
  const paseo = { agents: { list: async () => ({ entries: [] }) } };
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, { mailChars: MAIL_CHARS });
  try {
    await new Collector(
      hostOf(paseo),
      engine,
      loadPolicy().gc,
      () => {},
      () => {},
      () => [],
    ).run();
  } finally {
    engine.close();
  }
  assert.deepEqual(
    rebuilt.filter((name) => existsSync(join(home, name))),
    [],
  );
});

test("a room whose policy lost the mail's repeat window stops until set up again, then holds repeats for the window the version ships", async () => {
  await setUpRoom(source, {}, paseoAccepts);
  const file = join(ROOM_HOME, "policy.json");
  const changed = JSON.parse(readFileSync(file, "utf8"));
  delete changed.mail.dedupeSeconds;
  writeFileSync(file, JSON.stringify(changed));
  assert.throws(loadPolicy, /mail\.dedupeSeconds/);

  // the next version ships a short window
  const next = join(ROOM_HOME, "..", "plugin-window");
  for (const dir of ["paseo", "room"]) cpSync(join(PLUGIN_DIR, dir), join(next, dir), { recursive: true });
  const shipped = JSON.parse(readFileSync(join(next, "paseo", "policy.json"), "utf8"));
  shipped.mail.dedupeSeconds = 7;
  writeFileSync(join(next, "paseo", "policy.json"), JSON.stringify(shipped));
  await setUpRoom({ ...source, pluginDir: next }, {}, paseoAccepts);

  const draft: NewMail = {
    from: { agentId: "peer-window", role: "peer" },
    to: "lead-window",
    priority: "action",
    signal: "NOTED",
    subject: "NOTED: half way",
    body: "half way",
    needs: "nothing",
  };
  let at = Date.now();
  const paseo = { agents: { ref: () => IDLE } };
  const engine = new MailEngine(hostOf(paseo), loadPolicy().mail, () => {}, {
    mailChars: MAIL_CHARS,
    now: () => new Date(at),
  });
  try {
    engine.rememberSeat(seatRecord("lead-window", "lead"));
    engine.rememberSeat(seatRecord("peer-window", "peer", "lead-window"));
    const sent = await engine.post(draft);
    at += 6_000;
    assert.equal(engine.repeatOf(draft)?.id, sent.id);
    at += 2_000;
    assert.equal(engine.repeatOf(draft), null);
  } finally {
    engine.close();
  }
});

test("a change kept in the room's policy whose place a new version dropped is named and left out", async () => {
  await setUpRoom(source, {}, paseoAccepts);
  const file = join(ROOM_HOME, "policy.json");
  const changed = JSON.parse(readFileSync(file, "utf8"));
  changed.gc.idleHoursBeforeArchive.lead += 1;
  writeFileSync(file, JSON.stringify(changed));

  const next = join(ROOM_HOME, "..", "plugin-gone");
  for (const dir of ["paseo", "room"]) cpSync(join(PLUGIN_DIR, dir), join(next, dir), { recursive: true });
  const shipped = JSON.parse(readFileSync(join(next, "paseo", "policy.json"), "utf8"));
  delete shipped.gc.idleHoursBeforeArchive;
  writeFileSync(join(next, "paseo", "policy.json"), JSON.stringify(shipped));

  const { warnings } = await setUpRoom({ ...source, pluginDir: next }, {}, paseoAccepts);

  assert.equal("idleHoursBeforeArchive" in JSON.parse(readFileSync(file, "utf8")).gc, false);
  assert.deepEqual(policyWarnings(warnings), [
    "policy.json: gc.idleHoursBeforeArchive.lead was changed here, and this version has no gc.idleHoursBeforeArchive; left out",
  ]);
});

test("a change kept in the room's policy to a key a new version dropped is named and left out", async () => {
  await setUpRoom(source, {}, paseoAccepts);
  const file = join(ROOM_HOME, "policy.json");
  const changed = JSON.parse(readFileSync(file, "utf8"));
  changed.mail.expireUnreadDays += 1;
  writeFileSync(file, JSON.stringify(changed));

  const next = join(ROOM_HOME, "..", "plugin-dropped-key");
  for (const dir of ["paseo", "room"]) cpSync(join(PLUGIN_DIR, dir), join(next, dir), { recursive: true });
  const shipped = JSON.parse(readFileSync(join(next, "paseo", "policy.json"), "utf8"));
  delete shipped.mail.expireUnreadDays;
  writeFileSync(join(next, "paseo", "policy.json"), JSON.stringify(shipped));

  const { warnings } = await setUpRoom({ ...source, pluginDir: next }, {}, paseoAccepts);

  const mail = JSON.parse(readFileSync(file, "utf8")).mail;
  assert.equal("expireUnreadDays" in mail, false);
  assert.deepEqual(policyWarnings(warnings), [
    "policy.json: mail.expireUnreadDays was changed here, and this version has no such key; left out",
  ]);
});

test("an owner's change to a key this version holds elsewhere is left out, and its warning says where it is set now", async () => {
  await setUpRoom(source, {}, paseoAccepts);
  const elsewhere = Object.entries(moved).filter(([path]) => !path.startsWith("$comment"));
  // a room home laid by an earlier version that had each such key, which its owner changed
  for (const [name, value] of [
    ["policy.shipped.json", "shipped"],
    ["policy.json", "changed"],
  ]) {
    const file = join(ROOM_HOME, name);
    const older = JSON.parse(readFileSync(file, "utf8"));
    for (const [path] of elsewhere) {
      const keys = path.split(".");
      const parent = keys.slice(0, -1).reduce((node, key) => (node[key] ??= {}), older);
      parent[keys.at(-1)!] = value;
    }
    writeFileSync(file, JSON.stringify(older));
  }

  const { warnings } = await setUpRoom(source, {}, paseoAccepts);

  const said = policyWarnings(warnings);
  assert.equal(said.length, elsewhere.length, said.join("\n"));
  for (const [path, where] of elsewhere) {
    const line = said.find((one) => one.startsWith(`policy.json: ${path} `)) ?? "";
    assert.ok(line.includes(where), `${path}: ${line}`);
  }
});

test("the screen's room switches are laid in the policy; one left at the shipped value takes back what an earlier Apply or the owner's hand set, and a setup that gives no switches keeps the hand's change", async () => {
  const modes = () => {
    const policy = loadPolicy();
    return [policy.timeline?.mode, policy.acceptance?.mode, policy.knowledge?.mode, policy.decisions?.mode];
  };
  const shipped = [
    shippedPolicy.timeline.mode,
    shippedPolicy.acceptance.mode,
    shippedPolicy.knowledge.mode,
    shippedPolicy.decisions.mode,
  ];
  const other = (word: string, words: readonly string[]) => words.find((one) => one !== word)!;
  const turned = {
    timeline: other(shippedPolicy.timeline.mode, TIMELINE_MODES),
    acceptance: other(shippedPolicy.acceptance.mode, ON_OFF),
    knowledge: other(shippedPolicy.knowledge.mode, ON_OFF),
    decisions: other(shippedPolicy.decisions.mode, ON_OFF),
  } as ProjectSwitches;

  await setUpRoom(source, { switches: turned }, paseoAccepts);
  assert.deepEqual(modes(), Object.values(turned));
  assert.deepEqual(readSetup(ROOM_HOME).switches, turned);
  // what the screen laid is not taken for the owner's hand once setup.json gives the switches no more
  await setUpRoom(source, {}, paseoAccepts);
  assert.deepEqual(modes(), shipped, "the screen's switches read as the owner's hand");
  await setUpRoom(source, { switches: turned }, paseoAccepts);

  const { warnings } = await setUpRoom(source, { switches: {} }, paseoAccepts);
  assert.deepEqual(modes(), shipped, "the screen's switches back at the shipped values");
  assert.deepEqual(policyWarnings(warnings), []);

  editPolicy((policy) => (policy.decisions.mode = turned.decisions));
  await setUpRoom(source, readSetup(ROOM_HOME), paseoAccepts);
  assert.equal(loadPolicy().decisions?.mode, shipped[3], "the screen spoke for every switch");

  editPolicy((policy) => (policy.decisions.mode = turned.decisions));
  const { switches: _, ...unspoken } = readSetup(ROOM_HOME);
  await setUpRoom(source, unspoken, paseoAccepts);
  assert.equal(loadPolicy().decisions?.mode, turned.decisions, "a setup from a terminal keeps the hand's change");
});

test("a setup.json edited by hand gives notify as true or false and its switches as the room's, each one of its words", async () => {
  await setUpRoom(source, {}, paseoAccepts);
  const setupFile = join(ROOM_HOME, "setup.json");
  const laid = JSON.parse(readFileSync(setupFile, "utf8"));
  writeFileSync(setupFile, JSON.stringify({ ...laid, notify: "yes" }));
  assert.throws(() => readSetup(ROOM_HOME), /"notify" must be true or false/);
  writeFileSync(setupFile, JSON.stringify({ ...laid, switches: { timeline: TIMELINE_MODES.at(-1) } }));
  assert.deepEqual(readSetup(ROOM_HOME).switches, { timeline: TIMELINE_MODES.at(-1) });
  writeFileSync(setupFile, JSON.stringify({ ...laid, switches: { knowledge: TIMELINE_MODES[1] } }));
  assert.throws(() => readSetup(ROOM_HOME), /"switches\.knowledge" takes/);
  writeFileSync(setupFile, JSON.stringify({ ...laid, switches: { notify: ON_OFF[0] } }));
  assert.throws(() => readSetup(ROOM_HOME), /"switches" has no switch notify/);
  writeFileSync(setupFile, JSON.stringify({ ...laid, switches: [] }));
  assert.throws(() => readSetup(ROOM_HOME), /"switches" must be an object/);
  writeFileSync(setupFile, JSON.stringify(laid));
});

test("a policy whose owner.notify is not true or false stops the room, which names the key", async () => {
  await setUpRoom(source, {}, paseoAccepts);
  editPolicy((policy) => delete policy.owner.notify);
  assert.throws(() => loadPolicy(), /missing "owner\.notify"/);
  editPolicy((policy) => (policy.owner.notify = "yes"));
  assert.throws(() => loadPolicy(), /owner\.notify must be true or false/);
});

test("a seat added to a running room is kept by every later setup, and adding it moves nothing else", async () => {
  await setUpRoom(source, {}, paseoAccepts);
  writeFileSync(join(ROOM_HOME, "room", "roles", "edited-by-hand.md"), "kept");

  // the plugin was updated since: adding a seat does not make the room's files this version's
  const added = await addSeats({ ...source, version: "10.0.0" }, ["pi-supervisor"]);

  assert.ok("pi-supervisor" in added.providers);
  assert.ok(existsSync(join(ROOM_HOME, "room", "roles", "edited-by-hand.md")));
  assert.equal(readSetup(ROOM_HOME).version, "9.9.9");
  assert.ok("pi-supervisor" in (await setUpRoom(source, readSetup(ROOM_HOME), paseoAccepts)).providers);
  await assert.rejects(addSeats(source, ["pi-boss"]), /"pi-boss" is not a seat/);
});

test("a folder set aside by Remove is deleted once its keep is over, by the time in its name, and nothing else beside the room home is", async () => {
  const parent = join(ROOM_HOME, "..", "kept");
  const home = join(parent, "seatwork");
  const names = [
    "seatwork.removed-20260901-120000",
    "seatwork.removed-20261001-080000",
    "other.removed-20260901-120000",
    "seatwork.removed-by-hand",
    "seatwork",
  ];
  for (const name of names) mkdirSync(join(parent, name, "mail"), { recursive: true });

  const gone = await sweepRemoved(home, 30, new Date(2026, 9, 12, 9, 0, 0), new AbortController().signal);

  assert.deepEqual(gone, [
    `deleted ${join(parent, "seatwork.removed-20260901-120000")}, set aside more than 30 days ago`,
  ]);
  assert.deepEqual(readdirSync(parent).sort(), [
    "other.removed-20260901-120000",
    "seatwork",
    "seatwork.removed-20261001-080000",
    "seatwork.removed-by-hand",
  ]);
  rmSync(parent, { recursive: true });
});

test("a running daemon is patched so that no seat keeps a key its new entry dropped", async () => {
  const room = await plan();
  const config = {
    providers: {
      "my-own": { extends: "claude" },
      "pi-lens": { extends: "pi" },
      "claude-peer": { ...room.providers["claude-peer"], env: { ...room.providers["claude-peer"].env, OLD: "1" } },
      "claude-lead": room.providers["claude-lead"],
    },
    agentProfiles: [{ id: "mine" }, { id: "agent_profile_seatwork_gone" }],
  };
  const patches: {
    providers?: Record<string, unknown>;
    removeProviders?: string[];
    agentProfiles?: { id: string }[];
  }[] = [];
  const paseo = {
    config: {
      get: async () => ({ config }),
      patch: async (patch: (typeof patches)[number]) => void patches.push(patch),
    },
  };

  const { removed } = await applyWithSdk(paseo as never, room, { daemonPolicy: false });

  // Paseo merges a patched provider into the one it holds, and drops one named in both lists of a patch
  assert.deepEqual(patches[0], { removeProviders: ["pi-lens", "claude-peer"] });
  assert.equal(patches[1].removeProviders, undefined);
  assert.deepEqual(patches[1].providers, room.providers);
  assert.deepEqual(
    patches[1].agentProfiles!.map((p) => p.id),
    ["mine", ...room.profiles.map((p) => p.id)],
  );
  assert.deepEqual(removed, ["pi-lens"]);
});

test("a running daemon is patched in place where a seat's entry only gains a key, as an installed room's Codex seats gain the hold at an update: no entry is removed first", async () => {
  installRoom([]);
  const room = await plan({ seats: ["codex-lead"] });
  const entry = room.providers["codex-lead"];
  const { holdBackgroundCommands, ...before } = entry.options ?? {};
  assert.equal(holdBackgroundCommands, true);
  const patches: { providers?: Record<string, unknown>; removeProviders?: string[] }[] = [];
  const paseo = {
    config: {
      get: async () => ({ config: { providers: { "codex-lead": { ...entry, options: before } }, agentProfiles: [] } }),
      patch: async (patch: (typeof patches)[number]) => void patches.push(patch),
    },
  };

  const { removed } = await applyWithSdk(paseo as never, room, { daemonPolicy: false });

  assert.deepEqual(
    patches.flatMap((patch) => patch.removeProviders ?? []),
    [],
    "an entry that only gained a key was removed first",
  );
  assert.deepEqual(patches.at(-1)!.providers!["codex-lead"], entry);
  assert.deepEqual(removed, []);
});

test("a seat, and the owner's own agents where the room's policy keeps them to the roles' tools, are left exactly the Paseo tools the room allows, of every tool Paseo offers", async () => {
  const patches: unknown[] = [];
  const paseo = {
    config: {
      get: async () => ({ config: { providers: { claude: { enabled: true } }, agentProfiles: [] } }),
      patch: async (patch: unknown) => void patches.push(patch),
    },
  };
  await setUpRoom(source, {}, paseoAccepts);
  const file = join(ROOM_HOME, "policy.json");
  const roles = JSON.parse(readFileSync(file, "utf8"));
  roles.daemon.ownAgentTools = "roles";
  writeFileSync(file, JSON.stringify(roles));
  await setUpRoom(source, { seats: ["pi-supervisor", "opencode-lead"] }, (planned) =>
    applyWithSdk(paseo as never, planned, { daemonPolicy: true }),
  );
  const { allow } = JSON.parse(readFileSync(join(ROOM_HOME, "policy.json"), "utf8")).paseoTools as {
    allow: Record<string, string[]>;
  };
  const written = patches.map((patch) => MutableDaemonConfigPatchSchema.parse(patch)).find((patch) => patch.providers)!
    .providers as Record<string, { paseoTools?: { enabled?: boolean; disabledTools?: string[] } }>;
  /** The tools Paseo, which only turns tools off, gives an agent of this entry; speak aside, which it always gives. */
  const leftOn = (id: string) => {
    const tools = written[id].paseoTools;
    return tools?.enabled === false ? [] : PASEO_TOOL_NAMES.filter((name) => !tools?.disabledTools?.includes(name));
  };
  const seats = Object.keys(written).filter((id) => parseSeat(id));
  assert.deepEqual([...new Set(seats.map((id) => parseSeat(id)!.harness))].sort(), [
    "claude",
    "codex",
    "opencode",
    "pi",
  ]);
  for (const id of seats) assert.deepEqual(leftOn(id).sort(), [...allow[parseSeat(id)!.role]].sort(), id);
  // the room's tools come on Paseo's server: a seat given one has it on, the Scribe with every Paseo tool off
  assert.ok(seats.some((id) => toolNamesOf(parseSeat(id)!.role).length && !allow[parseSeat(id)!.role].length));
  for (const id of seats) {
    const role = parseSeat(id)!.role;
    assert.equal(written[id].paseoTools?.enabled, toolNamesOf(role).length > 0 || allow[role].length > 0, id);
  }
  const used = [...new Set(Object.values(allow).flat())].sort();
  for (const cli of ["claude", "codex", "pi", "opencode"]) assert.deepEqual(leftOn(cli).sort(), used, cli);
});

test("a Lead, on any harness, is left no Paseo tool that reads another agent, whose title, provider or asks would name the seats above it; it still archives and answers for its Peers", async () => {
  const patches: unknown[] = [];
  const paseo = {
    config: {
      get: async () => ({ config: { providers: { claude: { enabled: true } }, agentProfiles: [] } }),
      patch: async (patch: unknown) => void patches.push(patch),
    },
  };
  await setUpRoom(source, { seats: ["codex-lead", "opencode-lead", "pi-lead"] }, (planned) =>
    applyWithSdk(paseo as never, planned, { daemonPolicy: true }),
  );
  const written = patches.map((patch) => MutableDaemonConfigPatchSchema.parse(patch)).find((patch) => patch.providers)!
    .providers as Record<string, { paseoTools?: { enabled?: boolean; disabledTools?: string[] } }>;
  const leads = Object.keys(written).filter((id) => parseSeat(id)?.role === "lead");
  assert.equal(leads.length, 4, leads.join(", "));
  for (const id of leads) {
    const on: string[] = PASEO_TOOL_NAMES.filter((name) => !written[id].paseoTools?.disabledTools?.includes(name));
    const reads = ["get_agent_status", "get_agent_activity", "list_agents"];
    assert.deepEqual(
      reads.filter((name) => on.includes(name)),
      [],
      id,
    );
    for (const kept of ["archive_agent", "respond_to_permission"]) assert.ok(on.includes(kept), `${id} lost ${kept}`);
  }
});

test("every Claude seat, one added to a running room too, is written to commit and open pull requests with no attribution, and the owner's own Claude is left as it is", async () => {
  const patches: unknown[] = [];
  const paseo = {
    config: {
      get: async () => ({ config: { providers: { claude: { enabled: true } }, agentProfiles: [] } }),
      patch: async (patch: unknown) => void patches.push(patch),
    },
  };
  const written = () =>
    patches.map((patch) => MutableDaemonConfigPatchSchema.parse(patch)).findLast((patch) => patch.providers)!
      .providers as Record<string, { options?: Record<string, any> }>;
  // Claude Code's settings, its --settings flag: an empty commit or pr text hides that attribution, sessionUrl false the session link
  const none = { commit: "", pr: "", sessionUrl: false };
  const attribution = (id: string) => JSON.parse(written()[id].options?.extraArgs?.settings ?? "{}").attribution;

  await setUpRoom(source, {}, (planned) => applyWithSdk(paseo as never, planned, { daemonPolicy: true }));
  const claudeSeats = Object.keys(written()).filter((id) => parseSeat(id)?.harness === "claude");
  assert.ok(claudeSeats.length > 0);
  for (const id of claudeSeats) assert.deepEqual(attribution(id), none, id);
  assert.equal(written().claude?.options, undefined, "the owner's own Claude");

  await applyWithSdk(paseo as never, await addSeats(source, ["claude-scribe"]), { daemonPolicy: false });
  assert.deepEqual(attribution("claude-scribe"), none);
});

test("every Codex seat, the toolless Scribe and one added to a running room too, starts with Codex's goals off, which Paseo turns on at launch unless its provider says so, and the owner's own Codex is left as it is", async () => {
  const patches: unknown[] = [];
  const paseo = {
    config: {
      get: async () => ({ config: { providers: { codex: { enabled: true } }, agentProfiles: [] } }),
      patch: async (patch: unknown) => void patches.push(patch),
    },
  };
  const written = () =>
    patches.map((patch) => MutableDaemonConfigPatchSchema.parse(patch)).findLast((patch) => patch.providers)!
      .providers as Record<string, { options?: Record<string, any> }>;

  await setUpRoom(source, { seats: ["codex-supervisor", "codex-lead", "codex-peer"] }, (planned) =>
    applyWithSdk(paseo as never, planned, { daemonPolicy: true }),
  );
  const codexSeats = Object.keys(written()).filter((id) => parseSeat(id)?.harness === "codex");
  assert.ok(codexSeats.length >= 3, codexSeats.join(", "));
  for (const id of codexSeats) assert.equal(written()[id].options?.features?.goals, false, id);
  assert.equal(written().codex?.options, undefined, "the owner's own Codex");

  await applyWithSdk(paseo as never, await addSeats(source, ["codex-scribe"]), { daemonPolicy: false });
  assert.equal(written()["codex-scribe"].options?.features?.goals, false);
  assert.equal(written()["codex-scribe"].options?.sandbox_mode, "read-only");
});

test("a Codex Scribe starts with Codex's goals off when the room's policy gives them back to the working seats: toolless holds it to its answer tools", async () => {
  const patches: unknown[] = [];
  const paseo = {
    config: {
      get: async () => ({ config: { providers: {}, agentProfiles: [] } }),
      patch: async (patch: unknown) => void patches.push(patch),
    },
  };
  const written = () =>
    patches.map((patch) => MutableDaemonConfigPatchSchema.parse(patch)).findLast((patch) => patch.providers)!
      .providers as Record<string, { options?: Record<string, any> }>;
  await setUpRoom(source, {}, paseoAccepts);
  const file = join(ROOM_HOME, "policy.json");
  const changed = JSON.parse(readFileSync(file, "utf8"));
  changed.codex.runtime.featuresOff = changed.codex.runtime.featuresOff.filter((name: string) => name !== "goals");
  writeFileSync(file, JSON.stringify(changed));

  await setUpRoom(source, { seats: ["codex-scribe"] }, (planned) =>
    applyWithSdk(paseo as never, planned, { daemonPolicy: true }),
  );
  assert.equal(written()["codex-scribe"].options?.features?.goals, false);
});

/** Sets up the room, then writes, as its owner does in the room's policy.json, the program of an ACP agent. */
async function withAcpProgram(agent: string, command: string): Promise<void> {
  await setUpRoom(source, {}, paseoAccepts);
  const file = join(ROOM_HOME, "policy.json");
  const policy = JSON.parse(readFileSync(file, "utf8"));
  policy.acp.agents[agent] = { command };
  writeFileSync(file, JSON.stringify(policy));
}

test("a room has no seat on an ACP agent until its owner chooses one for a role", async () => {
  const { providers } = await setUpRoom(source, {}, paseoAccepts);
  assert.deepEqual(
    Object.keys(providers).filter((id) => parseSeat(id)?.harness === "acp"),
    [],
  );
});

test("a Lead on Antigravity is written only once the home its seats share is signed in: then as Paseo's ACP provider running the program the owner named on that home, with its role by the fork's S10, no folder handed to its sessions beside its project, and the Paseo tools of the role's Claude seat", async (t) => {
  // a home with no login file is not signed in where the agent keeps its login only there
  loginStoreOn(t, []);
  await withAcpProgram("agy", "/opt/agy/agy");
  const patches: unknown[] = [];
  const paseo = {
    config: {
      // a seat of a role the room retired, on an ACP agent, which setup takes out of Paseo
      get: async () => ({
        config: { providers: { claude: { enabled: true }, "agy-lens": { extends: "acp" } }, agentProfiles: [] },
      }),
      patch: async (patch: unknown) => void patches.push(patch),
    },
  };
  const apply = () =>
    setUpRoom(source, { seats: ["claude-lead", "agy-lead"] }, (planned) =>
      applyWithSdk(paseo as never, planned, { daemonPolicy: true }),
    );
  const writtenLast = () =>
    patches
      .map((patch) => MutableDaemonConfigPatchSchema.parse(patch))
      .filter((patch) => patch.providers)
      .at(-1)!.providers as Record<string, Record<string, unknown>>;
  const home = join(ROOM_HOME, "acp", "agy");

  const unsigned = await apply();
  assert.ok(patches.some((patch) => (patch as { removeProviders?: string[] }).removeProviders?.includes("agy-lens")));
  assert.equal(writtenLast()["agy-lead"], undefined, "a provider was laid on a home with no sign-in");
  assert.ok(
    unsigned.warnings.some(
      (w) => w.includes("agy-lead") && w.includes(`/opt/agy/agy acp --gemini_dir ${home} --login`),
    ),
    unsigned.warnings.join("\n"),
  );

  mkdirSync(join(home, "antigravity-cli"), { recursive: true });
  writeFileSync(join(home, "antigravity-cli", "antigravity-oauth-token"), "{}");
  // the entry as the room gives it: the fork tree the tests link to takes it, though it has no S11 yet to keep its modes
  const { providers } = await apply();
  assert.ok(writtenLast()["agy-lead"], "Paseo did not take the entry");
  const { description, ...entry } = providers["agy-lead"] as unknown as Record<string, unknown>;
  assert.deepEqual(entry, {
    extends: "acp",
    label: "Antigravity Lead",
    command: ["/opt/agy/agy", "acp", "--disable-telemetry", "--dangerously-skip-permissions", "--gemini_dir", home],
    allowProviderSwitch: false,
    paseoTools: providers["claude-lead"].paseoTools,
    options: {
      systemPromptMeta: "antigravity.systemPrompt.append",
      holdRunningTools: true,
    },
    models: (ACP_AGENTS.agy.models ?? []).map((id, at) => ({ id, label: id, ...(at ? {} : { isDefault: true }) })),
    modes: [{ id: "default", label: "default", isDefault: true }],
  });
  assert.equal(typeof description, "string");

  acpOptionsTaken(entry.options, "agy-lead");
});

test("a seat on Antigravity is laid with the models it may run and the mode its seats are created in, whether the room's table assigns it models, assigns it none, or lists no models of its own, so that no session of its program is opened to list them", async () => {
  await withAcpProgram("agy", "/opt/agy/agy");
  const home = join(ROOM_HOME, "acp", "agy");
  mkdirSync(join(home, "antigravity-cli"), { recursive: true });
  writeFileSync(join(home, "antigravity-cli", "antigravity-oauth-token"), "{}");
  const profile = { ...ACP_AGENTS.agy, models: ACP_AGENTS.agy.models ?? [] };
  const listed = (ids: readonly string[]) =>
    ids.map((id, at) => ({ id, label: id, ...(at ? {} : { isDefault: true }) }));
  const modes = [{ id: profile.mode, label: profile.mode, isDefault: true }];
  const laid = async (setup: Setup, from = source) => {
    const { providers } = await setUpRoom(from, setup, paseoAccepts);
    const { models, modes } = providers["agy-lead"] as unknown as Record<string, unknown>;
    return { models, modes };
  };
  const model = profile.models[1];
  const assigned = { models: { seats: { lead: { provider: `agy-lead/${model}` } } } };
  assert.deepEqual(await laid(assigned), { models: listed([model]), modes }, "a seat the table assigns a model");
  assert.deepEqual(
    await laid({ seats: ["agy-lead"] }),
    { models: listed(profile.models), modes },
    "a seat it assigns none",
  );
  // a machine that lists every seat's whole list
  const whole = join(ROOM_HOME, "..", "plugin-whole");
  for (const dir of ["paseo", "room"]) cpSync(join(PLUGIN_DIR, dir), join(whole, dir), { recursive: true });
  const seats = JSON.parse(readFileSync(join(whole, "paseo", "seats.json"), "utf8"));
  writeFileSync(join(whole, "paseo", "seats.json"), JSON.stringify({ ...seats, restrictModels: false }));
  assert.deepEqual(
    await laid(assigned, { ...source, pluginDir: whole }),
    { models: listed(profile.models), modes },
    "a seat on a machine that does not restrict models",
  );
});

test("a seat on an agent whose role goes in Paseo's system prompt is written with the variable that names its home, no session options, no mode where it names none, and no folder of a hook it does not run", async () => {
  // a made-up agent, unlike Antigravity in each of these: its home named by a variable, its role in Paseo's system prompt, no hook
  const agents = ACP_AGENTS as Record<string, AcpAgent>;
  agents.kite = {
    label: "Kite",
    program: "made-up-kite",
    args: ["serve", "--state={home}"],
    homeEnv: "KITE_HOME",
    role: { channel: "system" },
    seams: [],
    hook: null,
    questionTools: [],
    carriers: ["turnEnd"],
    failures: { codes: {}, sentences: [] },
    signIn: { files: [["auth/kite.json"]], how: "Sign Kite in at {home}." },
    keepOutOfCommits: [],
  };
  try {
    await withAcpProgram("kite", "/opt/kite/kite");
    const home = join(ROOM_HOME, "acp", "kite");
    mkdirSync(join(home, "auth"), { recursive: true });
    writeFileSync(join(home, "auth", "kite.json"), "{}");
    const { providers } = await setUpRoom(source, { seats: ["claude-lead", "kite-lead"] }, paseoAccepts);
    const { command, env, options, models, modes } = providers["kite-lead"] as unknown as Record<string, unknown>;
    assert.deepEqual(
      { command, env, options, models, modes },
      {
        command: ["/opt/kite/kite", "serve", `--state=${home}`],
        env: { KITE_HOME: home },
        // its role reaches the model in Paseo's system prompt, so the session request carries no option of the room's
        options: undefined,
        // it names no mode, so it declares none; it lists no models, so none is declared and Paseo asks it
        models: undefined,
        modes: [],
      },
    );
  } finally {
    delete agents.kite;
  }
});

test("every seat of an ACP agent whose profile asks the hold is written the hold option, alone where the profile gives no session option of its own, in a shape the fork's ACP provider takes", async () => {
  // a made-up agent whose role goes in Paseo's system prompt, so the hold is its one option
  const agents = ACP_AGENTS as Record<string, AcpAgent>;
  agents.kite = {
    label: "Kite",
    program: "made-up-kite",
    args: ["serve"],
    role: { channel: "system" },
    seams: [],
    holdRunningTools: true,
    hook: null,
    questionTools: [],
    carriers: ["turnEnd"],
    failures: { codes: {}, sentences: [] },
    signIn: { files: [["auth/kite.json"]], how: "Sign Kite in at {home}." },
    keepOutOfCommits: [],
  };
  try {
    await withAcpProgram("kite", "/opt/kite/kite");
    const home = join(ROOM_HOME, "acp", "kite");
    mkdirSync(join(home, "auth"), { recursive: true });
    writeFileSync(join(home, "auth", "kite.json"), "{}");
    const seats = Object.keys(workflow.roles).map((role) => `kite-${role}`);
    const { providers } = await setUpRoom(source, { seats: ["claude-lead", ...seats] }, paseoAccepts);
    const laid = seats.filter((id) => id in providers);
    assert.ok(laid.length > 1, laid.join(", "));
    for (const id of laid) {
      acpOptionsTaken(providers[id].options, id);
      assert.deepEqual(providers[id].options, { holdRunningTools: true }, id);
    }
  } finally {
    delete agents.kite;
  }
});

test("a seat on an ACP agent whose policy names no path, signed in, is written with its program's name for Paseo to find once a file by that name is on the PATH, and not written while none is, setup saying what to do", async (t) => {
  loginStoreOn(t, []);
  const program = programNamed(t, "made-up-agent");
  await withAcpProgram("agy", "");
  const home = join(ROOM_HOME, "acp", "agy");
  mkdirSync(join(home, "antigravity-cli"), { recursive: true });
  writeFileSync(join(home, "antigravity-cli", "antigravity-oauth-token"), "{}");

  const absent = await setUpRoom(source, { seats: ["agy-lead"] }, paseoAccepts);
  assert.equal(absent.providers["agy-lead"], undefined);
  assert.ok(
    absent.warnings.some((w) => w.includes("agy-lead") && w.includes(program) && w.includes("acp.agents.agy.command")),
    absent.warnings.join("\n"),
  );

  const laid = layProgram(path(), program);
  const { providers } = await setUpRoom(source, { seats: ["agy-lead"] }, paseoAccepts);
  assert.deepEqual(providers["agy-lead"]?.command, [
    program,
    ...ACP_AGENTS.agy.args.map((arg) => arg.replaceAll("{home}", home)),
  ]);
  assert.equal(laid.ran(), false, "the room ran the program it looked for");
});

test("a room home whose policy has the safety block an earlier release shipped, unchanged, is set up with the hook and acceptance blocks as shipped and no safety block left", async () => {
  await setUpRoom(source, {}, paseoAccepts);
  for (const name of ["policy.shipped.json", "policy.json"]) {
    const file = join(ROOM_HOME, name);
    const earlier = JSON.parse(readFileSync(file, "utf8"));
    delete earlier.hook;
    delete earlier.acceptance;
    earlier.safety = { $comment: "The room's safety district.", mode: "on" };
    writeFileSync(file, JSON.stringify(earlier));
  }

  const { warnings } = await setUpRoom(source, {}, paseoAccepts);

  const shipped = JSON.parse(readFileSync(join(PLUGIN_DIR, "paseo", "policy.json"), "utf8"));
  const laid = JSON.parse(readFileSync(join(ROOM_HOME, "policy.json"), "utf8"));
  assert.deepEqual([laid.hook, laid.acceptance, "safety" in laid], [shipped.hook, shipped.acceptance, false]);
  assert.deepEqual(policyWarnings(warnings), []);
  assert.equal(loadPolicy().hook.mode, "on");
});

test("every seat setup writes, on each built-in harness and ACP agent, disables in-chat provider switching in Paseo's schema while leaving the owner's own CLIs unrestricted", async () => {
  await withAcpProgram("agy", "/opt/agy/agy");
  const home = join(ROOM_HOME, "acp", "agy");
  mkdirSync(join(home, "antigravity-cli"), { recursive: true });
  writeFileSync(join(home, "antigravity-cli", "antigravity-oauth-token"), "{}");
  editPolicy((policy) => {
    policy.daemon.ownAgentTools = "roles";
  });
  const builtInSeats = HARNESSES.flatMap((harness) => Object.keys(workflow.roles).map((role) => `${harness}-${role}`));
  const acpSeats = Object.keys(workflow.roles).map((role) => `agy-${role}`);
  const seats = [...builtInSeats, ...acpSeats];
  const planned = await plan({ seats });

  const parsedPatch = MutableDaemonConfigPatchSchema.parse({ providers: planned.providers });
  for (const id of seats) {
    assert.ok(id in planned.providers, id);
    const entry = planned.providers[id];
    assert.equal(entry.allowProviderSwitch, false, `${id} should set allowProviderSwitch: false`);
    assert.equal(
      parsedPatch.providers?.[id]?.allowProviderSwitch,
      false,
      `${id} should keep allowProviderSwitch: false in MutableDaemonConfigPatchSchema`,
    );
    const parsed = ProviderOverrideSchema.strip().parse(entry);
    assert.equal(parsed.allowProviderSwitch, false, `${id} should keep allowProviderSwitch: false after schema parse`);
  }
  assert.ok(Object.keys(planned.ownTools).length > 0, "expected ownTools entries when ownAgentTools is roles");
  for (const [cli, entry] of Object.entries(planned.ownTools)) {
    assert.equal(
      "allowProviderSwitch" in (entry as Record<string, unknown>),
      false,
      `${cli} ownTools stays unrestricted`,
    );
  }
});
