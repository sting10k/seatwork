import { PLUGIN_DIR, PROJECT, ROOM_HOME } from "./support/room";
import { loginStoreOn, programNamed } from "./support/acp";
import { layProgram, ownPath } from "./support/path";
import fs from "node:fs";
import assert from "node:assert/strict";
import { diffSwitches, draftSwitches, type SetupCheck } from "../shared/setup";
import { ON_OFF, TIMELINE_MODES, type ProjectSwitches, type RoomSwitches } from "../shared/project-switches";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { afterEach, mock, test } from "node:test";
import { editPolicy, pluginRoom } from "./support/plugin";
import { until } from "./support/until";
import { agentCreate, FORK_SEAMS, fakeServer } from "./support/server";
import contribute from "../index.server";
import settings from "../shared/settings.json";
import { ACCEPTANCE_DIR, PASEO_HOME } from "../server/paths";
import { AcceptanceStore } from "../server/acceptance/store";
import { storeStats } from "../server/sqlite";
import { git, repoWith } from "./support/git";
import { MutableDaemonConfigPatchSchema } from "@getpaseo/protocol/messages";
import childProcess from "node:child_process";
import { chooseSeat } from "../shared/model-choices";
import { ACP_AGENTS } from "../shared/harness";
import { parseSeat } from "../server/orchestration/seats";
import { standInTree } from "./support/paseo-cli";

/** The user's own login, as Antigravity keeps it in the user's home, which a room's link may point at and nothing of the room may reach through: its bytes, time and inode as the test laid it. */
const ownLogin = join(process.env.HOME!, ".gemini", "antigravity-cli", "antigravity-oauth-token");
const loginLink = join(ROOM_HOME, "acp", "agy", "antigravity-cli", "antigravity-oauth-token");
const ownLoginNow = () => {
  const found = statSync(ownLogin);
  return [readFileSync(ownLogin, "utf8"), found.mtimeMs, found.ino, found.mode & 0o777];
};
let ownLoginWas: unknown[] = [];
/** Whether this system lets the test make a symbolic link, as Windows does only for a user with that right. */
let linkable = true;

const path = ownPath();
/** The daemon tree the plugin's worker runs from, as a packed tree lays it: Paseo's CLI beside the worker deletes the room's records. */
const paseoCli = standInTree(mkdtempSync(join(process.env.SEATWORK_TEST_BASE!, "tree-")), "packed");
process.argv[1] = paseoCli.worker;
const { call, names, restart, stop, client, subscribe } = pluginRoom(null, {
  before: () => {
    mkdirSync(dirname(ownLogin), { recursive: true });
    writeFileSync(ownLogin, "the user's own login");
    utimesSync(ownLogin, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    ownLoginWas = ownLoginNow();
    // a room set aside long ago whose home a link of the room's signed in
    const aside = join(`${ROOM_HOME}.removed-20260101-000000`, "acp", "agy", "antigravity-cli");
    mkdirSync(aside, { recursive: true });
    try {
      symlinkSync(ownLogin, join(aside, "antigravity-oauth-token"), "file");
    } catch {
      linkable = false;
    }
    // this machine keeps the room's mail server off the port the policy names
    writeFileSync(join(ROOM_HOME, "setup.json"), JSON.stringify({ mailPort: 0 }));
    // a folder Remove set aside long ago: the plugin deletes it as it starts, room or no room
  },
});

const daemon = {
  config: {
    providers: { "my-own": { extends: "claude" }, claude: { enabled: true } } as Record<string, unknown>,
    agentProfiles: [{ id: "mine", name: "Mine", provider: "claude" }] as {
      id: string;
      name?: string;
      provider?: string;
    }[],
    // the owner's own switches, before the room sets its own
    mcp: { enabled: true, injectIntoAgents: false } as Record<string, boolean>,
    browserTools: { enabled: true },
    enableTerminalAgentHooks: false,
    skills: {} as { selection?: unknown },
    features: { dictation: { enabled: true }, voiceMode: { enabled: true } },
    plugins: { seatwork: { path: PLUGIN_DIR } } as Record<string, { path: string }>,
  },
  workspaces: [] as string[],
  open: [] as { id: string; provider: string; title: string }[],
  archived: [] as Record<string, unknown>[],
  archivedIds: [] as string[],
  patches: [] as object[],
  refuses: "",
  refusesPatch: 0,
  refusesList: false,
  removing: null as Promise<void> | null,
  patching: null as Promise<void> | null,
  homeless: [] as string[],
  reread: [] as string[][],
};
/** A config as the fork's daemon-config-store patches it: the patch checked by its schema, only the fields the daemon applies kept, the skill selection not among them, merged in key by key with plugins replaced whole, then the providers named removed taken out; dictation and voice mode read back as configured. */
function patched<T extends { providers: Record<string, unknown> }>(config: T, raw: unknown): T {
  const patch = MutableDaemonConfigPatchSchema.parse(raw);
  /** The fields given, or nothing when none is. */
  const some = (fields: Record<string, unknown>) => {
    const given = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
    return Object.keys(given).length ? given : undefined;
  };
  const applied = {
    relay: some({ enabled: patch.relay?.enabled, requireProtectedSecurity: patch.relay?.requireProtectedSecurity }),
    mcp: some({ injectIntoAgents: patch.mcp?.injectIntoAgents }),
    browserTools: some({ enabled: patch.browserTools?.enabled }),
    providers: patch.providers,
    metadataGeneration: some({ providers: patch.metadataGeneration?.providers }),
    autoArchiveAfterMerge: patch.autoArchiveAfterMerge,
    enableTerminalAgentHooks: patch.enableTerminalAgentHooks,
    appendSystemPrompt: patch.appendSystemPrompt,
    terminalProfiles: patch.terminalProfiles,
    agentProfiles: patch.agentProfiles,
    features: patch.features && {
      ...(patch.features.dictation && { dictation: { enabled: patch.features.dictation.enabled } }),
      ...(patch.features.voiceMode && { voiceMode: { enabled: patch.features.voiceMode.enabled } }),
    },
    pluginsEnabled: patch.pluginsEnabled,
    plugins: patch.plugins,
  };
  const merged = merge(config, applied) as T;
  if (patch.plugins !== undefined) (merged as Record<string, unknown>).plugins = patch.plugins;
  for (const id of patch.removeProviders ?? []) delete merged.providers[id];
  return merged;
}

/** The seats' homes a patch's providers name that are not there: Paseo reads a provider's catalog as it arrives, and Codex, Pi and OpenCode start on the folder or file their env names, before any hook of the room. */
function homeless(raw: unknown): string[] {
  const providers = (raw as { providers?: Record<string, { env?: Record<string, string> } | null> }).providers ?? {};
  const runtimes = join(ROOM_HOME, "runtimes");
  return Object.entries(providers).flatMap(([id, entry]) =>
    Object.values(entry?.env ?? {})
      .filter((value) => value.startsWith(runtimes) && !existsSync(value))
      .map((value) => `${id}: ${value}`),
  );
}

/** Paseo's merge of a config patch: objects key by key, anything else replaced. */
function merge(current: unknown, patch: unknown): unknown {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isRecord(current) || !isRecord(patch)) return patch;
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) if (value !== undefined) next[key] = merge(next[key], value);
  return next;
}

const VERSION = JSON.parse(readFileSync(join(PLUGIN_DIR, "package.json"), "utf8")).version as string;
const shipped = JSON.parse(readFileSync(join(PLUGIN_DIR, "room", "models.json"), "utf8")) as {
  peer: { tiers: Record<string, unknown> };
};
/** The archived agents Paseo still holds: those its CLI did not delete. */
const stillArchived = () => daemon.archived.filter((agent) => !paseoCli.deleted().includes(agent.id as string));
const paseo = {
  config: {
    get: async () => ({ config: structuredClone(daemon.config) }),
    patch: async (raw: unknown) => {
      daemon.patches.push(raw as object);
      daemon.homeless.push(...homeless(raw));
      await daemon.patching;
      if (daemon.refuses) throw new Error(daemon.refuses);
      if (daemon.patches.length === daemon.refusesPatch) {
        daemon.refusesPatch = 0;
        throw new Error("the daemon stopped");
      }
      Object.assign(daemon.config, patched(daemon.config, raw));
    },
  },
  providers: {
    refresh: async ({ providers }: { providers?: string[] }) => void daemon.reread.push(providers ?? []),
    waitForReady: async () => ({
      entries: [
        {
          provider: "claude",
          status: "ready",
          label: "Claude",
          models: [
            {
              id: "claude-opus-5-5",
              label: "Opus 5.5",
              thinkingOptions: [{ id: "medium" }, { id: "high" }],
              defaultThinkingOptionId: "high",
            },
          ],
        },
        { provider: "codex", status: "unavailable", label: "Codex", error: "codex is not installed" },
      ],
    }),
  },
  projects: {
    list: async () => ({
      projects: [...new Set(daemon.workspaces)].map((path) => ({ projectId: path, projectRootPath: path })),
    }),
    remove: async (projectId: string) => {
      await daemon.removing;
      const removedWorkspaceIds = daemon.workspaces.filter((dir) => dir === projectId);
      daemon.workspaces = daemon.workspaces.filter((dir) => dir !== projectId);
      return { removedWorkspaceIds };
    },
  },
  workspaces: {
    list: async () => ({
      entries: daemon.workspaces.map((projectRootPath) => ({ id: projectRootPath, projectRootPath })),
    }),
    open: async ({ cwd }: { cwd: string }) => (daemon.workspaces.push(cwd), { setTitle: async () => {} }),
    archive: async (id: string) => void (daemon.workspaces = daemon.workspaces.filter((dir) => dir !== id)),
  },
  agents: {
    // a background agent is listed only when asked, as the fork lists for a client that knows background agents
    list: async ({ filter }: { filter?: { includeArchived?: boolean; includeBackground?: boolean } } = {}) => {
      if (daemon.refusesList) throw new Error("the daemon stopped");
      return {
        entries: [...daemon.open, ...(filter?.includeArchived ? stillArchived() : [])]
          .filter(
            (agent) => filter?.includeBackground === true || (agent as { background?: boolean }).background !== true,
          )
          .map((agent) => ({ agent })),
      };
    },
    ref: (id: string) => ({
      refresh: async () => {},
      current: () => daemon.open.find((agent) => agent.id === id) ?? null,
      reload: async () => {
        throw Object.assign(new Error(`the provider could not resume ${id}`), { code: null });
      },
      archive: async () => {
        daemon.open = daemon.open.filter((agent) => agent.id !== id);
        daemon.archivedIds.push(id);
        return { archivedAt: new Date().toISOString() };
      },
    }),
  },
};
Object.assign(client, paseo);
const context = { paseo: client };
const MARK_MS = settings.markSeconds * 1000;
const init = (choices: object = {}) =>
  call("rpc setup.init", { models: {}, notify: true, ...choices }, context) as Promise<{
    seats: string[];
    removed: string[];
    notes: string[];
  }>;
const state = () =>
  call("rpc setup.state", {}, context) as Promise<{
    applied: { models: unknown; notify: boolean; version: string; seats: string[] } | null;
    harnesses: { id: string; available: boolean; why: string; models: { id: string; defaultThinking: string }[] }[];
    checks: SetupCheck[];
    table: unknown;
  }>;
const createPeer = () =>
  call(
    "agent.create.before",
    agentCreate({ provider: "claude-peer", cwd: PROJECT, title: "[Peer] task" }),
    context,
  ) as Promise<{ config: { systemPrompt: string; mcpServers?: object } }>;
/** Paseo's removal of a project answers nothing until it is released, as a daemon busy with its watchers is slow to. */
function slowProjectRemoval(): { release(): void } {
  let release = () => {};
  daemon.removing = new Promise((done) => (release = done));
  return {
    release() {
      release();
      daemon.removing = null;
    },
  };
}
const setupFile = join(ROOM_HOME, "setup.json");
const stamp = () => JSON.parse(readFileSync(setupFile, "utf8")).version as string;
/** The plugin as it starts after an update: the room's files are still an earlier version's. */
async function updated(): Promise<void> {
  writeFileSync(setupFile, JSON.stringify({ ...JSON.parse(readFileSync(setupFile, "utf8")), version: "0.1.0" }));
  daemon.patches.length = 0;
  await restart();
}
/** The timers this process holds. */
const timeouts = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;
/** A question to the stopped instance's setup screen, as a test alone can still ask it: it waits behind each start a timer put on that instance before it, so a try that ran has changed Paseo's config by its answer; under a stop that leaves the instance open it would try a start of its own too. */
const askedAfterTries = () => call("rpc setup.state", {}, context);

afterEach(() => {
  const missing = daemon.homeless.splice(0);
  assert.deepEqual(missing, [], "Paseo was given a seat's provider before the seat's home was laid");
});

/** The daemon keys of the policy 2.12.2 shipped, by which the room sets every part it can: the owner's own agents kept to the roles' Paseo tools and started in the seats' mode, browser tools and terminal hooks on. */
const DAEMON_2122 = {
  browserTools: true,
  enableTerminalAgentHooks: true,
  voice: false,
  ownAgentTools: "roles",
  ownAgentMode: "room",
};
/** The room's policy set to set every part of the daemon it can, as the owner may choose. */
const setsAll = () => editPolicy((policy) => Object.assign(policy.daemon, DAEMON_2122));
const OWN_CLIS = ["claude", "codex", "pi", "opencode"];
/** The Paseo tools an earlier version gave the owner's agents: today's list without its last tool, as one Paseo added since. */
function olderOwnTools(): { enabled: boolean; disabledTools: string[] } {
  const today = (daemon.config.providers.claude as { paseoTools: { disabledTools: string[] } }).paseoTools;
  return { enabled: true, disabledTools: today.disabledTools.slice(0, -1) };
}

test("a daemon that only downloaded the plugin: nothing is created, a room seat is refused, the app is told there is no room", async () => {
  // the plugin's start sweeps it once Paseo said which seats are open
  await until("the room set aside long ago deleted", () => !existsSync(`${ROOM_HOME}.removed-20260101-000000`));
  assert.deepEqual(ownLoginNow(), ownLoginWas, "deleting a room set aside reached through its link");
  assert.deepEqual(readdirSync(ROOM_HOME), ["setup.json"]);
  await assert.rejects(createPeer(), /no room is set up on this daemon.*the Seatwork screen/);
  const own = agentCreate({ provider: "claude", cwd: PROJECT });
  assert.deepEqual(await call("agent.create.before", own), own.request, "an agent that is not a room seat");
  assert.deepEqual(await call("rpc room.waiting", {}, context), { waiting: [], seats: [] });
  assert.deepEqual(await call("rpc room.status", {}, context), { waiting: [], projects: [] });

  const screen = await state();
  assert.equal(screen.applied, null);
  assert.deepEqual(
    screen.harnesses.map((h) => [h.id, h.available]),
    [
      ["claude", true],
      ["codex", false],
      ["pi", false],
      ["opencode", false],
      ["agy", false],
    ],
  );
  assert.equal(screen.harnesses[1].why, "codex is not installed");
});

test("the clean-up runs when the screen asks, room or no room, and says what it cleared", async () => {
  const aside = `${ROOM_HOME}.removed-20260102-000000`;
  mkdirSync(aside);
  const { lines, running } = (await call("rpc room.clean", {}, context)) as { lines: string[]; running: boolean };
  assert.equal(existsSync(aside), false);
  assert.equal(running, false);
  assert.deepEqual(lines.filter((line) => line.includes("removed-20260102-000000")).length, 1, lines.join("\n"));
  assert.deepEqual(((await call("rpc room.clean", {}, context)) as { lines: string[] }).lines, []);
});

test("Init sets the room up and starts it without a reload; Apply restarts it on the new choices with its hooks registered once", async () => {
  const first = await init({ notify: false });

  assert.ok(
    first.seats.includes("claude-hq") && "claude-hq" in daemon.config.providers && "my-own" in daemon.config.providers,
  );
  assert.deepEqual(daemon.config.agentProfiles.map((p) => p.id).slice(0, 2), ["mine", "agent_profile_seatwork_hq"]);
  assert.deepEqual(daemon.workspaces, [realpathSync(join(ROOM_HOME, "hq-seatwork"))]);
  const policy = () => JSON.parse(readFileSync(join(ROOM_HOME, "policy.json"), "utf8"));
  assert.deepEqual([policy().owner.notify, policy().mail.port], [false, 0]);
  // the screen shows the switch as set, and as the running room has it where setup.json holds none
  assert.equal((await state()).applied?.notify, false);
  const setupFile = join(ROOM_HOME, "setup.json");
  const saved = readFileSync(setupFile, "utf8");
  const { notify: _, ...unswitched } = JSON.parse(saved);
  writeFileSync(setupFile, JSON.stringify(unswitched));
  assert.equal((await state()).applied?.notify, false);
  writeFileSync(setupFile, saved);
  // the daemon as the room's policy has it: browser tools and terminal hooks off, the owner's own agents as the owner has them
  assert.deepEqual([daemon.config.browserTools.enabled, daemon.config.enableTerminalAgentHooks], [false, false]);
  assert.deepEqual(
    OWN_CLIS.map((cli) => daemon.config.providers[cli]),
    [{ enabled: true }, undefined, undefined, undefined],
  );
  assert.deepEqual(daemon.config.features, { dictation: { enabled: false }, voiceMode: { enabled: false } });
  // the room runs: a seat created now gets its role, and a Peer none of the room's tools
  const seat = await createPeer();
  assert.match(seat.config.systemPrompt, /^# How you work\n/);
  assert.ok(!("seatwork" in (seat.config.mcpServers ?? {})));

  // the Lead moved to a harness of its own: its seat is set up, and nothing is registered twice
  await init({ models: { seats: { lead: { provider: "pi-lead/m", thinking: "high" } } }, notify: true });
  assert.ok("pi-lead" in daemon.config.providers);
  assert.equal(policy().owner.notify, true);
  const hooks = names();
  assert.deepEqual(hooks.filter((name) => name === "agent.turn.after").length, 1);
  assert.deepEqual(daemon.workspaces.length, 1, "the HQ project was opened a second time");

  const screen = await state();
  assert.deepEqual(screen.applied?.models, { seats: { lead: { provider: "pi-lead/m", thinking: "high" } } });
  assert.ok(screen.applied?.seats.includes("pi-lead"));
  // the room's own table, by which it fits its seats, takes the choice too, though no other file of the room changed
  const table = JSON.parse(readFileSync(join(ROOM_HOME, "room", "models.json"), "utf8"));
  assert.deepEqual(
    [table.seats.lead.provider, table.seats.lead.thinking],
    ["pi-lead/m", "high"],
    "the room's table kept the Lead of before",
  );
});

test("the room's switches on the screen: the state shows the shipped ones beside those in force, Apply lays those given and takes each it leaves out back to the shipped value, a change made by hand too, and the screen keeps as its choices only those that differ from the shipped ones", async () => {
  const screen = () =>
    call("rpc setup.state", {}, context) as Promise<{
      applied: { models: object; notify: boolean; switches: ProjectSwitches } | null;
      switches: RoomSwitches;
      shippedSwitches: RoomSwitches;
    }>;
  const policy = JSON.parse(readFileSync(join(PLUGIN_DIR, "paseo", "policy.json"), "utf8"));
  const shipped: RoomSwitches = {
    timeline: policy.timeline.mode,
    acceptance: policy.acceptance.mode,
    knowledge: policy.knowledge.mode,
    decisions: policy.decisions.mode,
  };
  const other = <W extends string>(word: W, words: readonly W[]) => words.find((one) => one !== word)!;
  const { models, notify } = (await screen()).applied!;
  const apply = (switches: ProjectSwitches = {}) => init({ models, notify, switches });

  await apply();
  let now = await screen();
  assert.deepEqual([now.shippedSwitches, now.switches, now.applied?.switches], [shipped, shipped, {}]);

  const turned: ProjectSwitches = {
    timeline: other(shipped.timeline, TIMELINE_MODES),
    decisions: other(shipped.decisions, ON_OFF),
  };
  await apply(turned);
  now = await screen();
  assert.deepEqual(now.switches, { ...shipped, ...turned });
  assert.deepEqual(now.applied?.switches, turned);
  assert.deepEqual(
    diffSwitches(now.switches, now.shippedSwitches),
    turned,
    "the screen's choices seeded from the room",
  );
  assert.deepEqual(draftSwitches(now.shippedSwitches, turned), now.switches, "the screen's draft is what runs");

  // a switch turned by hand: the screen's next Apply, which gives none, takes it back with the others
  editPolicy((laid) => (laid.knowledge.mode = other(shipped.knowledge, ON_OFF)));
  await apply();
  now = await screen();
  assert.deepEqual([now.switches, now.applied?.switches], [shipped, {}]);
  assert.deepEqual(JSON.parse(readFileSync(join(ROOM_HOME, "setup.json"), "utf8")).switches, {});
});

test("a GC pass the screen asks for while Apply, or a seat set up for a project's table, rewrites a seat's provider, taking it out of Paseo and laying it again, waits until Paseo holds it again: it never reads Paseo between the two", async (t) => {
  t.after(() => rmSync(join(ROOM_HOME, "projects.json"), { force: true }));
  writeFileSync(join(ROOM_HOME, "projects.json"), JSON.stringify({ projects: [{ name: "shop", cwd: PROJECT }] }));
  const rewriting = [
    ["Apply", () => init()],
    [
      "a project's table",
      () =>
        call(
          "rpc setup.project",
          { name: "shop", models: { seats: { supervisor: { provider: "codex-supervisor/m", thinking: "default" } } } },
          context,
        ),
    ],
  ] as const;
  for (const [what, rewrite] of rewriting) {
    // a key the room no longer lays, so the provider is taken out before it is laid again
    daemon.config.providers["claude-peer"] = { ...(daemon.config.providers["claude-peer"] as object), dropped: true };
    let release = () => {};
    daemon.patching = new Promise((done) => (release = done));
    const asked = daemon.patches.length;
    const changing = rewrite();
    try {
      await until(`${what} taking the rewritten provider out`, () =>
        daemon.patches
          .slice(asked)
          .some((patch) => ((patch as { removeProviders?: string[] }).removeProviders ?? []).includes("claude-peer")),
      );
      let cleaned = false;
      const cleaning = call("rpc room.clean", {}, context).then(() => void (cleaned = true));
      await new Promise((done) => setTimeout(done, 100));
      assert.equal(cleaned, false, `the pass read Paseo while ${what} was between its patches`);
      release();
      await changing;
      await cleaning;
      assert.ok("claude-peer" in daemon.config.providers);
    } finally {
      release();
      daemon.patching = null;
    }
  }
  await call("rpc setup.project", { name: "shop", models: {} }, context);
});

test("the room's policy, its rights opened or made read-only by hand, is its owner's alone again at the next Apply", async () => {
  // the choices the room has, applied again: nothing but the rights differs
  const same = { models: { seats: { lead: { provider: "pi-lead/m", thinking: "high" } } }, notify: true };
  await init(same);
  const file = join(ROOM_HOME, "policy.json");
  // Windows keeps only whether a file is read-only
  const ownerOnly = () =>
    process.platform === "win32" ? (statSync(file).mode & 0o200) !== 0 : (statSync(file).mode & 0o777) === 0o600;
  try {
    for (const opened of [0o644, 0o444]) {
      chmodSync(file, opened);
      await init(same);
      assert.ok(ownerOnly(), `the policy was left at ${opened.toString(8)}`);
    }
  } finally {
    chmodSync(file, 0o600);
  }
});

test("a Lead chosen on an ACP agent whose program is not here, or whose home is not signed in: Apply goes through, the role keeps the seat it ran on, the screen says what to do with the command that signs the home in, a seat on it is refused in the same words, and once the home is signed in the next Apply gives the Lead its seat", async (t) => {
  // a home with no login file is not signed in where the agent keeps its login only there
  loginStoreOn(t, []);
  const same = { models: { seats: { lead: { provider: "pi-lead/m", thinking: "high" } } }, notify: true };
  await init(same);
  const agy = { models: { seats: { lead: { provider: "agy-lead/agy-model" } } }, notify: true };
  // no path named and the program not on the PATH: Apply goes through, the Lead keeps its seat, and the screen says what to do
  const program = programNamed(t, "made-up-agent");
  editPolicy((policy) => void (policy.acp.agents.agy = { ...policy.acp.agents.agy, command: "" }));
  await init(agy);
  assert.equal(
    JSON.parse(readFileSync(join(ROOM_HOME, "room", "models.json"), "utf8")).seats.lead.provider,
    "pi-lead/m",
    "the Lead lost the seat it ran on",
  );
  const unnamed = (await state()).checks.find((one) => one.id === "acp-agy");
  assert.equal(unnamed?.ok, false, "the screen said nothing of the seat chosen");
  assert.ok(unnamed?.detail.includes(program) && unnamed.detail.includes("acp.agents.agy.command"), unnamed?.detail);
  assert.deepEqual(
    [unnamed?.acp?.agent, unnamed?.acp?.line, unnamed?.acp?.press, unnamed?.acp?.command],
    ["agy", `Not set up: ${program} is not on Paseo's PATH.`, "How to set it up", null],
  );
  editPolicy((policy) => void (policy.acp.agents.agy = { ...policy.acp.agents.agy, command: "/opt/agy/agy" }));
  const { notes } = await init(agy);
  const lead = () => JSON.parse(readFileSync(join(ROOM_HOME, "room", "models.json"), "utf8")).seats.lead.provider;
  assert.equal(lead(), "pi-lead/m", "the Lead lost the seat it ran on");
  assert.ok(
    notes.includes(
      "the lead role keeps pi-lead until agy-lead is set up: see the Antigravity check on the Seatwork screen",
    ),
    notes.join("\n"),
  );
  assert.ok(!("agy-lead" in daemon.config.providers), "a provider was laid on a home with no sign-in");
  const home = join(ROOM_HOME, "acp", "agy");
  const check = (await state()).checks.find((one) => one.id === "acp-agy");
  assert.equal(check?.ok, false);
  assert.ok(check?.detail.includes(`/opt/agy/agy acp --gemini_dir ${home} --login`), check?.detail);
  assert.deepEqual(
    [check?.acp?.line, check?.acp?.press, check?.acp?.command],
    ["Not set up: its home is not signed in.", "How to sign in", `/opt/agy/agy acp --gemini_dir ${home} --login`],
  );
  const create = call(
    "agent.create.before",
    agentCreate({ provider: "agy-lead", cwd: PROJECT, title: "[Lead] task" }),
    context,
  );
  await assert.rejects(Promise.resolve(create), (error: Error) => {
    const words = error.message.slice(error.message.indexOf("refused: ") + "refused: ".length);
    assert.ok(check?.detail.includes(words), `${check?.detail}\n${error.message}`);
    return true;
  });

  const token = join(home, "antigravity-cli", "antigravity-oauth-token");
  mkdirSync(dirname(token), { recursive: true });
  writeFileSync(token, "{}");
  try {
    await init(agy);
    assert.equal(lead(), "agy-lead/agy-model");
    assert.ok("agy-lead" in daemon.config.providers);
  } finally {
    rmSync(token);
    await init(same);
  }
});

test("a room whose table an earlier version laid, writing a role's other seats in a shape this one does not read, with that role's first seat chosen on an ACP agent the room cannot lay: the room comes up after the update and Apply goes through, the role on the room's own row, and the setup says so", async (t) => {
  loginStoreOn(t, []);
  programNamed(t, "made-up-agent");
  const same = { models: { seats: { lead: { provider: "pi-lead/m", thinking: "high" } } }, notify: true };
  const agy = { models: { seats: { lead: { provider: "agy-lead/agy-model" } } }, notify: true };
  const laidFile = join(ROOM_HOME, "room", "models.json");
  const lead = () => JSON.parse(readFileSync(laidFile, "utf8")).seats.lead;
  const room = JSON.parse(readFileSync(join(PLUGIN_DIR, "room", "models.json"), "utf8")).seats.lead;
  // the Lead's row as an earlier version laid it: its other seats bare entries
  const laidEarlier = () => {
    const laid = JSON.parse(readFileSync(laidFile, "utf8"));
    laid.seats.lead.alternatives = laid.seats.lead.alternatives.map((seat: { provider: string }) => seat.provider);
    writeFileSync(laidFile, JSON.stringify(laid));
  };
  try {
    await init(same);
    editPolicy((policy) => void (policy.acp.agents.agy = { ...policy.acp.agents.agy, command: "" }));
    laidEarlier();
    writeFileSync(setupFile, JSON.stringify({ ...JSON.parse(readFileSync(setupFile, "utf8")), models: agy.models }));
    await updated();
    await state();
    assert.equal(stamp(), VERSION, "the room's files were not brought to this version");
    assert.deepEqual(lead(), room);

    laidEarlier();
    const { notes } = await init(agy);
    assert.deepEqual(lead(), room);
    const seat = room.provider.slice(0, room.provider.indexOf("/"));
    assert.ok(
      notes.includes(
        `the lead role keeps ${seat} until agy-lead is set up: see the Antigravity check on the Seatwork screen`,
      ),
      notes.join("\n"),
    );
  } finally {
    await init(same);
  }
});

test("a seat on Antigravity is chosen on the Seatwork screen, as the owner's steps say: where this machine's policy names its program's path the screen lists it, not ready, with the command that signs its home in; signed in, it is ready with its models, a Lead given one of them on the screen is laid by Apply and a seat is created on it; signed in by a link to the owner's own login, it is ready before the link is made, which Apply makes", async (t) => {
  // a home with no login file is not signed in where the agent keeps its login only there
  loginStoreOn(t, []);
  const same = { models: { seats: { lead: { provider: "pi-lead/m", thinking: "high" } } }, notify: true };
  await init(same);
  const way = (signIn: string) =>
    editPolicy((policy) => void (policy.acp.agents.agy = { command: "/opt/agy/agy", signIn }));
  const home = join(ROOM_HOME, "acp", "agy");
  const token = join(home, "antigravity-cli", "antigravity-oauth-token");
  const lead = () => JSON.parse(readFileSync(join(ROOM_HOME, "room", "models.json"), "utf8")).seats.lead.provider;
  const listed = async () => {
    const screen = await state();
    return {
      screen,
      agy: screen.harnesses.find((h) => h.id === "agy"),
      check: screen.checks.find((c) => c.id === "acp-agy"),
    };
  };
  way("own");
  try {
    // the program named, the home not signed in: listed, not ready, the words with the command on the screen, the check failing nothing while no seat is chosen on it
    const before = await listed();
    assert.equal(before.agy?.available, false, "Antigravity was not listed, or listed ready");
    const login = `/opt/agy/agy acp --gemini_dir ${home} --login`;
    assert.ok(before.agy?.why.includes(login), before.agy?.why);
    assert.equal(before.check?.ok, null);
    assert.ok(before.check?.detail.includes(login), before.check?.detail);
    assert.deepEqual(
      [before.check?.acp?.line, before.check?.acp?.press, before.check?.acp?.command],
      ["Not set up: its home is not signed in.", "How to sign in", login],
    );

    // signed in: ready, with the models its profile lists
    mkdirSync(dirname(token), { recursive: true });
    writeFileSync(token, "{}");
    const ready = await listed();
    assert.equal(ready.agy?.available, true);
    assert.equal(
      ready.check?.ok,
      true,
      "an agent here and signed in, with no seat chosen on it, shows no passing check",
    );
    assert.deepEqual(
      ready.agy?.models.map((m) => m.id),
      ACP_AGENTS.agy.models,
    );
    assert.deepEqual(
      [ready.check?.acp?.line, ready.check?.acp?.press, ready.check?.acp?.command, ready.check?.acp?.modelsRead],
      ["Signed in, by its home's own login.", "Details", null, false],
    );

    // the Lead given its first model on the screen, as the screen writes the choice, and Apply
    const model = ready.agy!.models[0];
    const models = chooseSeat(ready.screen.applied!.models as Record<string, unknown>, "lead", {
      harness: "agy",
      model: model.id,
      thinking: model.defaultThinking,
    });
    await init({ models, notify: true });
    assert.equal(lead(), `agy-lead/${model.id}`);
    assert.ok("agy-lead" in daemon.config.providers);
    const made = (await call(
      "agent.create.before",
      agentCreate({ provider: "agy-lead", cwd: PROJECT, title: "[Lead] task" }),
      context,
    )) as { config: { modeId?: string } };
    // the entry as the room sent it, which the daemon took: the mode a seat is created in is the one it declares
    const sent = daemon.patches
      .flatMap((patch) => (patch as { providers?: Record<string, unknown> }).providers?.["agy-lead"] ?? [])
      .at(-1) as { models?: { id: string }[]; modes?: { id: string; isDefault?: boolean }[] };
    assert.ok(
      sent.models?.some((one) => one.id === model.id),
      "the Lead's model is not among its provider's",
    );
    assert.deepEqual(
      sent.modes?.filter((one) => one.isDefault).map((one) => one.id),
      [made.config.modeId],
      "the seat is created in a mode its provider does not declare as its default",
    );

    // by a link to the owner's own login: ready before the link is made, Apply set to make it, and Apply makes it
    rmSync(token);
    way("link");
    if (linkable) {
      const linkWay = await listed();
      assert.equal(linkWay.agy?.available, true, linkWay.agy?.why);
      assert.equal(linkWay.check?.ok, false);
      assert.equal(linkWay.check?.applies, true, "the screen offers no Apply that makes the link");
      assert.deepEqual(
        [linkWay.check?.acp?.line, linkWay.check?.acp?.press, linkWay.check?.acp?.command],
        ["Not set up yet: Apply makes the link to your own login.", "Details", null],
      );
      await init({ models, notify: true });
      assert.ok(lstatSync(token).isSymbolicLink());
      assert.equal(lead(), `agy-lead/${model.id}`);
    }
  } finally {
    rmSync(token, { force: true });
    way("own");
    await init(same);
  }
  assert.deepEqual(ownLoginNow(), ownLoginWas, "the room touched the user's own login");
});

test("an ACP agent whose policy names no path is offered by its program's name: without a file by that name on the PATH, not ready with the words that say what to do, no check while no seat is chosen on it, and once one is, a failing check, no seat laid and a create refused in the same words; with one, ready, its seat laid with that name for Paseo to find and created, a check that fails nothing once no seat is chosen; nothing of it run", async (t) => {
  // a home with no login file is not signed in where the agent keeps its login only there
  loginStoreOn(t, []);
  const program = programNamed(t, "made-up-agent");
  const same = { models: { seats: { lead: { provider: "pi-lead/m", thinking: "high" } } }, notify: true };
  const agy = { models: { seats: { lead: { provider: "agy-lead/agy-model" } } }, notify: true };
  await init(same);
  let kept: unknown;
  editPolicy((policy) => void (kept = policy.acp.agents.agy));
  const way = (signIn: string) => editPolicy((policy) => void (policy.acp.agents.agy = { command: "", signIn }));
  const token = join(ROOM_HOME, "acp", "agy", "antigravity-cli", "antigravity-oauth-token");
  const listed = async () => {
    const screen = await state();
    return {
      agy: screen.harnesses.find((h) => h.id === "agy"),
      check: screen.checks.find((c) => c.id === "acp-agy"),
    };
  };
  const create = () =>
    call("agent.create.before", agentCreate({ provider: "agy-lead", cwd: PROJECT, title: "[Lead] task" }), context);
  try {
    // signed in by a link to the owner's own login, which is there and which the next Apply would link to: the program is still not here
    way("link");
    assert.equal(
      (await listed()).agy?.available,
      false,
      "a link Apply would make offered an agent whose program is not here",
    );
    way("own");
    mkdirSync(dirname(token), { recursive: true });
    writeFileSync(token, "{}");
    const absent = await listed();
    assert.equal(absent.agy?.available, false, "an agent whose program is not here was offered ready");
    const why = absent.agy!.why;
    assert.ok(why.includes(program) && why.includes("acp.agents.agy.command"), why);
    assert.equal(absent.check, undefined, "a check of an agent neither here nor chosen");

    await init(agy);
    assert.ok(!("agy-lead" in daemon.config.providers), "a provider was laid for a program not here");
    const chosen = (await listed()).check;
    assert.equal(chosen?.ok, false, "a seat chosen on an agent whose program is not here shows no failing check");
    assert.ok(chosen?.detail.includes(why), chosen?.detail);
    await assert.rejects(Promise.resolve(create()), (error: Error) => {
      assert.equal(error.message.slice(error.message.indexOf("refused: ") + "refused: ".length), why);
      return true;
    });

    const laid = layProgram(path(), program);
    assert.equal((await listed()).agy?.available, true, "an agent whose program is here was not offered ready");
    await init(agy);
    assert.equal((daemon.config.providers["agy-lead"] as { command?: string[] } | undefined)?.command?.[0], program);
    await create();
    rmSync(token);
    await init(same);
    const idle = (await listed()).check;
    assert.equal(idle?.ok, null, "an agent here, signed out, with no seat chosen on it, shows a failing check");
    // the policy asks for the room's link to the owner's own login: the check fails until Apply makes it
    way("link");
    assert.equal(
      (await listed()).check?.ok,
      false,
      "a link the policy asks for and Apply would make shows no failing check",
    );
    way("own");
    assert.equal(laid.ran(), false, "the room ran the program it looked for");
  } finally {
    rmSync(token, { force: true });
    editPolicy((policy) => void (policy.acp.agents.agy = kept));
    await init(same);
  }
});

test("a way of signing in this machine's policy names that the room does not know is said on the screen, with what is in force, never taken silently", async () => {
  const home = join(ROOM_HOME, "acp", "agy");
  const token = join(home, "antigravity-cli", "antigravity-oauth-token");
  editPolicy((policy) => void (policy.acp.agents.agy = { command: "/opt/agy/agy", signIn: "Link" }));
  mkdirSync(dirname(token), { recursive: true });
  writeFileSync(token, "{}");
  try {
    const check = (await state()).checks.find((c) => c.id === "acp-agy");
    assert.equal(check?.ok, false);
    assert.ok(check?.detail.includes('acp.agents.agy.signIn is "Link"'), check?.detail);
    assert.ok(check?.detail.includes('"own" is in force'), check?.detail);
    assert.equal(
      check?.acp?.line,
      "Signed in, by its home's own login. The sign-in way its policy names is not taken.",
    );
  } finally {
    rmSync(token, { force: true });
    editPolicy((policy) => void (policy.acp.agents.agy = { command: "/opt/agy/agy", signIn: "own" }));
  }
});

test("a home the policy has the room sign in by a link: Apply links it to the user's own login where that is there, and the screen says the room and the user share one login file; with no login of the user's, the screen and a create say to sign in with the program itself; a dangling link is no sign-in; a login of the home's own is left in force; back to its own sign-in, Apply takes the link away; the user's login is never touched", async (t) => {
  if (!linkable) return t.skip("this system lets the test make no symbolic link");
  const same = { models: { seats: { lead: { provider: "pi-lead/m", thinking: "high" } } }, notify: true };
  const agy = { models: { seats: { lead: { provider: "agy-lead/agy-model" } } }, notify: true };
  const lead = () => JSON.parse(readFileSync(join(ROOM_HOME, "room", "models.json"), "utf8")).seats.lead.provider;
  const check = async () => (await state()).checks.find((one) => one.id === "acp-agy");
  const way = (signIn: string) =>
    editPolicy((policy) => void (policy.acp.agents.agy = { command: "/opt/agy/agy", signIn }));
  const hidden = `${ownLogin}.hidden`;
  way("link");
  try {
    // no login of the user's: no link is made, and both the screen and a create say what to do
    renameSync(ownLogin, hidden);
    await init(agy);
    assert.equal(lstatSync(loginLink, { throwIfNoEntry: false }), undefined, "a link was made to no file");
    const missing = await check();
    assert.equal(missing?.ok, false);
    assert.ok(missing?.detail.includes(`${ownLogin} is not there: sign in with Antigravity itself`), missing?.detail);
    assert.ok(missing?.detail.includes("(in a terminal: /opt/agy/agy acp --login)"), missing?.detail);
    assert.deepEqual(
      [missing?.acp?.line, missing?.acp?.press, missing?.acp?.command],
      [
        "Not set up: a link to your own login is asked, and you are not signed in to Antigravity.",
        "How to sign in",
        "/opt/agy/agy acp --login",
      ],
    );
    const create = call(
      "agent.create.before",
      agentCreate({ provider: "agy-lead", cwd: PROJECT, title: "[Lead] t" }),
      context,
    );
    await assert.rejects(Promise.resolve(create), (error: Error) => {
      assert.ok(missing?.detail.includes(error.message.slice(error.message.indexOf("refused: ") + 9)), error.message);
      return true;
    });
    renameSync(hidden, ownLogin);

    // the user's login there: Apply links the home to it, and the Lead gets its seat; while the room does so its
    // owner alone may read it, so a read or a copy through the link fails, and a change of its rights shows
    const rights = statSync(ownLogin).mode & 0o777;
    const shut = process.platform !== "win32";
    if (shut) chmodSync(ownLogin, 0o000);
    let linked: Awaited<ReturnType<typeof check>>;
    try {
      await init(agy);
      assert.ok(lstatSync(loginLink).isSymbolicLink());
      assert.equal(readlinkSync(loginLink), ownLogin);
      linked = await check();
      if (shut) assert.equal(statSync(ownLogin).mode & 0o777, 0, "the room changed the rights of the user's own login");
    } finally {
      chmodSync(ownLogin, rights);
    }
    assert.equal(linked?.ok, true);
    assert.deepEqual(
      [linked?.acp?.line, linked?.acp?.press, linked?.acp?.command],
      ["Signed in, by a link to your own login.", "Details", null],
    );
    assert.ok(
      linked?.detail.includes(
        "The room's seats and your own Antigravity share one login file. Antigravity rewrites that file each time it renews the login, and two renewals at the same moment can break it: then the room's seats and your own Antigravity are signed out until you sign in again. signIn \"own\" keeps the two apart.",
      ),
      linked?.detail,
    );
    assert.equal(lead(), "agy-lead/agy-model");

    // a link whose file is gone is no sign-in
    renameSync(ownLogin, hidden);
    assert.equal((await check())?.ok, false);
    renameSync(hidden, ownLogin);

    // the home's own sign-in again: Apply takes the room's link away and leaves the user's login
    way("own");
    await init(same);
    assert.equal(lstatSync(loginLink, { throwIfNoEntry: false }), undefined, "the room's link was left");

    // a system that refuses the link, as Windows does a user without the right: no link and no copy in its place,
    // the Lead keeps the seat it ran on, and Antigravity is no longer offered as ready: the screen says the system
    // refused the link, with Apply offered to try it again
    way("link");
    const refused = mock.method(fs, "symlinkSync", () => {
      throw Object.assign(new Error("EPERM: operation not permitted, symlink"), { code: "EPERM" });
    });
    try {
      await init(agy);
    } finally {
      refused.mock.restore();
    }
    assert.equal(lstatSync(loginLink, { throwIfNoEntry: false }), undefined, "the room made a copy for a refused link");
    assert.equal(lead(), "pi-lead/m", "the Lead was given a seat on a home with no sign-in");
    const unmade = await check();
    assert.equal(unmade?.ok, false);
    assert.equal(unmade?.applies, true, "Apply is not offered to try the link again");
    assert.ok(unmade?.detail.includes(`refused to make it at ${loginLink} (EPERM)`), unmade?.detail);
    assert.deepEqual(
      [unmade?.acp?.line, unmade?.acp?.press, unmade?.acp?.command],
      ["Not set up: this system refused the link to your own login.", "What to do", null],
    );
    const offered = (await state()).harnesses.find((h) => h.id === "agy");
    assert.equal(offered?.available, false, "Antigravity is offered as ready where its link was refused");
    assert.ok(offered?.why.includes(`refused to make it at ${loginLink}`), offered?.why);
    // the right given: the next Apply makes the link, and Antigravity is ready again
    await init(same);
    assert.ok(lstatSync(loginLink).isSymbolicLink());
    rmSync(loginLink);
    assert.equal(
      (await state()).harnesses.find((h) => h.id === "agy")?.available,
      true,
      "a refusal the room's own link has since answered still holds Antigravity back",
    );

    // a login of the home's own stands under a link policy, and the screen says it is the one in force
    writeFileSync(loginLink, "the home's own login");
    way("link");
    await init(agy);
    assert.ok(lstatSync(loginLink).isFile(), "the room put a link over the home's own login");
    assert.equal(readFileSync(loginLink, "utf8"), "the home's own login");
    const own = await check();
    assert.match(own?.detail ?? "", /holds a login of its own .* which is in force/);
    assert.equal(own?.acp?.line, "Signed in, by its home's own login, not the link the policy asks for.");
  } finally {
    rmSync(loginLink, { force: true });
    way("own");
    await init(same);
  }
  assert.deepEqual(ownLoginNow(), ownLoginWas, "the room touched the user's own login");
});

test("a seat Paseo holds without its home, as one added before the room laid homes first, gets its home when the plugin starts again, and Paseo reads it again", async () => {
  const home = join(ROOM_HOME, "runtimes", "codex", "peer");
  assert.ok(existsSync(home) && "codex-peer" in daemon.config.providers);
  rmSync(home, { recursive: true });
  daemon.reread.length = 0;
  await restart();
  assert.ok(existsSync(join(home, "config.toml")));
  assert.deepEqual(daemon.reread, [["codex-peer"]]);
  await restart();
  assert.deepEqual(daemon.reread, [["codex-peer"]], "a start that laid no home anew has Paseo read nothing again");

  // an update brings the room up on the next version's files and lays the home before Paseo is given anything
  rmSync(home, { recursive: true });
  daemon.reread.length = 0;
  await updated();
  await state();
  assert.ok(existsSync(join(home, "config.toml")));
  assert.deepEqual(daemon.reread, [["codex-peer"]]);
});

test("a seat on an ACP agent Paseo holds without its home, as one signed in through the system's credential store, gets its home when the plugin starts again, and Paseo reads it again", async (t) => {
  loginStoreOn(t, [process.platform]);
  editPolicy((policy) => void (policy.acp.agents.agy = { ...policy.acp.agents.agy, command: "/opt/agy/agy" }));
  await init({ models: { seats: { lead: { provider: "agy-lead/agy-model" } } }, notify: true });
  const home = join(ROOM_HOME, "acp", "agy");
  try {
    assert.ok(existsSync(home) && "agy-lead" in daemon.config.providers);
    rmSync(home, { recursive: true });
    daemon.reread.length = 0;
    await restart();
    assert.ok(existsSync(home));
    assert.deepEqual(daemon.reread, [["agy-lead"]]);
  } finally {
    await init({ models: { seats: { lead: { provider: "pi-lead/m", thinking: "high" } } }, notify: true });
  }
});

test("on a Paseo without a seam the room calls, the set-up room does not start: its seats and Init are refused, and the screen names the seam", async () => {
  const lacking = fakeServer(FORK_SEAMS.filter((id) => id !== "S3"));
  const output = { log: console.log, error: console.error };
  console.log = console.error = () => {};
  const dispose = contribute(lacking.server);
  try {
    const said =
      "This Paseo lacks S3: the room runs only on the Seatwork fork of Paseo. See Install in the plugin's README: github.com/nghiant0704/seatwork#install";
    const peer = agentCreate({ provider: "claude-peer", cwd: PROJECT, title: "[Peer] task" });
    await assert.rejects(lacking.call("agent.create.before", peer, context), {
      message: `seatwork: claude-peer refused: ${said}`,
    });
    await assert.rejects(lacking.call("rpc setup.init", { models: {}, notify: true }, context), /\bS3\b/);
    const screen = (await lacking.call("rpc setup.state", {}, context)) as Awaited<ReturnType<typeof state>>;
    assert.deepEqual(
      screen.checks.filter((check) => check.ok === false && /\bS3\b/.test(check.detail)).map((check) => check.id),
      ["paseo-fork"],
    );
    assert.equal(screen.checks.find((check) => check.id === "paseo-fork")?.detail, said);
  } finally {
    await dispose();
    Object.assign(console, output);
  }
});

test("on a Paseo whose failed Claude turns carry no kind of error, one without S8, the room does not start, and the screen names S8", async () => {
  const lacking = fakeServer(FORK_SEAMS.filter((id) => id !== "S8"));
  const output = { log: console.log, error: console.error };
  console.log = console.error = () => {};
  const dispose = contribute(lacking.server);
  try {
    const peer = agentCreate({ provider: "claude-peer", cwd: PROJECT, title: "[Peer] task" });
    await assert.rejects(lacking.call("agent.create.before", peer, context), /\bS8\b/);
    const screen = (await lacking.call("rpc setup.state", {}, context)) as Awaited<ReturnType<typeof state>>;
    assert.ok(screen.checks.some((check) => check.id === "paseo-fork" && /\bS8\b/.test(check.detail ?? "")));
  } finally {
    await dispose();
    Object.assign(console, output);
  }
});

test("the screen names the room's seats and profiles Paseo lacks, as an uninstall cut off midway left them, and Apply puts them back", async () => {
  delete daemon.config.providers["claude-hq"];
  daemon.config.agentProfiles = daemon.config.agentProfiles.filter((p) => p.id !== "agent_profile_seatwork_hq");

  const screen = await state();
  const row = screen.checks.find((check) => check.id === "paseo-seats") as {
    ok: boolean;
    detail: string;
    applies?: boolean;
  };
  assert.deepEqual([row?.ok, row?.applies], [false, true]);
  assert.match(row.detail, /claude-hq, the HQ Supervisor profile\. Apply puts them back\./);
  await init({ models: screen.applied!.models, notify: true });
  assert.ok("claude-hq" in daemon.config.providers);
  assert.ok(!(await state()).checks.some((check) => check.id === "paseo-seats"));
});

test("an update over a room whose seat providers Paseo holds with a key this version no longer lays lays each again without it, and leaves the rest of Paseo's config as this version lays it", async () => {
  const laid = structuredClone(daemon.config);
  const seats = Object.keys(daemon.config.providers).filter((id) => parseSeat(id));
  assert.ok(seats.length > 1, "no seat provider is laid");
  // each seat's provider as an earlier version laid it: this version's entry and one key it no longer lays
  for (const id of seats)
    daemon.config.providers[id] = { ...(daemon.config.providers[id] as object), laidByAnEarlierVersion: false };

  await updated();
  await until("the room's files brought to this version", () => stamp() === VERSION);

  assert.deepEqual(daemon.config, laid);
});

test("an update over a room whose Codex seat providers Paseo holds with Codex's goals kept off inside their options lays each again with no goals key, which Paseo's Codex options do not take, and leaves Paseo's config as this version lays it", async () => {
  const laid = structuredClone(daemon.config);
  const codex = Object.keys(daemon.config.providers).filter((id) => parseSeat(id)?.harness === "codex");
  assert.ok(codex.length, "no Codex seat provider is laid");
  // each Codex seat's provider as an earlier version laid it: goals off, a key inside its options
  for (const id of codex) {
    const provider = daemon.config.providers[id] as { options?: Record<string, unknown> };
    daemon.config.providers[id] = { ...provider, options: { ...provider.options, features: { goals: false } } };
  }

  await updated();
  await until("the room's files brought to this version", () => stamp() === VERSION);

  for (const id of codex)
    assert.equal(
      (daemon.config.providers[id] as { options?: { features?: { goals?: boolean } } }).options?.features?.goals,
      undefined,
      id,
    );
  assert.deepEqual(daemon.config, laid);
});

test("a project's own models are written into its home from the screen and taken out again; a table the room cannot run on changes nothing", async () => {
  writeFileSync(join(ROOM_HOME, "projects.json"), JSON.stringify({ projects: [{ name: "shop", cwd: PROJECT }] }));
  const file = join(ROOM_HOME, "projects", "shop", "project.json");
  const project = async () => ((await state()) as unknown as { projects: object[] }).projects[0];
  const marker = () => JSON.parse(readFileSync(file, "utf8")) as { models?: object };
  const write = (name: string, models: object | null) => call("rpc setup.project", { name, models }, context);
  const shop = { name: "shop", root: realpathSync(PROJECT), file, switches: {}, error: null };
  assert.deepEqual(await project(), { ...shop, own: false, models: {} });

  // its Supervisor moves to an agent CLI the room has no seat for: the seat is set up first
  const own = { seats: { supervisor: { provider: "opencode-supervisor/m", thinking: "default" } } };
  assert.deepEqual(await write("shop", own), { own: true, seats: ["opencode-supervisor"] });
  assert.ok("opencode-supervisor" in daemon.config.providers);
  assert.deepEqual(marker().models, own);
  assert.deepEqual(await project(), { ...shop, own: true, models: own });

  await assert.rejects(
    write("shop", {
      peer: { tiers: Object.fromEntries(Object.keys(shipped.peer.tiers).map((tier) => [tier, null])) },
    }),
    /leaves the peer role without a model/,
  );
  assert.deepEqual(marker().models, own, "a table the room refused was written");
  await assert.rejects(write("elsewhere", own), /elsewhere is not a registered project/);

  // edited by hand to name a seat the room lacks: the screen says why, and saving sets the seat up
  const byHand = { seats: { lead: { provider: "opencode-lead/m", thinking: "default" } } };
  writeFileSync(file, JSON.stringify({ models: byHand }));
  assert.match(((await project()) as { error: string }).error, /names opencode-lead, which the room has not enabled/);
  assert.deepEqual(await write("shop", byHand), { own: true, seats: ["opencode-lead"] });
  assert.deepEqual(await project(), { ...shop, own: true, models: byHand });

  assert.deepEqual(await write("shop", {}), { own: false, seats: [] });
  assert.deepEqual(marker(), {});
  rmSync(join(ROOM_HOME, "projects.json"));
});

test("an update of the plugin finishes itself: the next seat starts on this version's files, on the choices the room had, sets the room's values where Paseo still holds what the room set before and leaves what the owner changed by hand since, which Apply sets; a start on its own version's files changes nothing", async () => {
  const choices = JSON.parse(readFileSync(setupFile, "utf8"));
  setsAll();
  await init({ models: choices.models, notify: choices.notify });
  const today = structuredClone((daemon.config.providers.claude as { paseoTools: object }).paseoTools);
  // the room set other values before: its policy then let the owner's agents keep one more tool, and browser tools off
  const kept = (daemon.config.providers.claude as { paseoTools: { disabledTools: string[] } }).paseoTools.disabledTools;
  const extra = kept[kept.length - 1];
  editPolicy((policy) => {
    policy.paseoTools.allow.hq.push(extra);
    policy.daemon.browserTools = false;
  });
  await init({ models: choices.models, notify: choices.notify });
  editPolicy((policy) => {
    policy.paseoTools.allow.hq = policy.paseoTools.allow.hq.filter((tool: string) => tool !== extra);
    policy.daemon.browserTools = true;
  });
  writeFileSync(join(ROOM_HOME, "room", "roles", "peer.md"), "the prompt of 0.1.0");
  delete daemon.config.providers["claude-peer"];
  // and the owner changed some of what the room set by hand since
  daemon.config.providers.codex = { paseoTools: { enabled: false } };
  daemon.config.enableTerminalAgentHooks = false;
  daemon.config.features.dictation.enabled = true;
  /** The parts of Paseo's config the room sets at a setup. */
  const parts = () => ({
    ownTools: Object.fromEntries(
      OWN_CLIS.map((cli) => [cli, (daemon.config.providers[cli] as { paseoTools?: unknown }).paseoTools]),
    ),
    browserTools: daemon.config.browserTools.enabled,
    terminalHooks: daemon.config.enableTerminalAgentHooks,
    features: daemon.config.features,
  });
  const byHand = {
    ownTools: { claude: today, codex: { enabled: false }, pi: today, opencode: today },
    browserTools: true,
    terminalHooks: false,
    features: { dictation: { enabled: true }, voiceMode: { enabled: false } },
  };
  await updated();

  const seat = await createPeer();

  assert.match(seat.config.systemPrompt, /^# How you work\n/);
  assert.doesNotMatch(seat.config.systemPrompt, /the prompt of 0\.1\.0/);
  assert.deepEqual(JSON.parse(readFileSync(setupFile, "utf8")), { ...choices, version: VERSION });
  assert.ok("claude-peer" in daemon.config.providers && "pi-lead" in daemon.config.providers);
  assert.ok(!(await state()).checks.some((check) => check.id === "version"));
  assert.deepEqual(names().filter((name) => name === "agent.turn.after").length, 1);
  assert.deepEqual(parts(), byHand);
  // the next update still leaves them: the room's note of what it set is not moved by them
  await updated();
  await createPeer();
  assert.deepEqual(parts(), byHand);
  const relaid = structuredClone(daemon.config);
  await init({ models: choices.models, notify: choices.notify });
  assert.deepEqual(daemon.config, {
    ...relaid,
    providers: { ...relaid.providers, codex: { paseoTools: today } },
    enableTerminalAgentHooks: true,
    features: { dictation: { enabled: false }, voiceMode: { enabled: false } },
  });

  daemon.patches.length = 0;
  await restart();
  await createPeer();
  assert.deepEqual(daemon.patches, [], "a start on the room's own version's files changed Paseo's config");

  // with the app open its own question is enough: no seat has to be created first
  await updated();
  await call("rpc room.waiting", {}, context);
  assert.equal(stamp(), VERSION);
});

test("the plugin started on an earlier version's files brings them to this version before the room opens: no hook, tool, timer or store runs on the old ones", async () => {
  await updated();
  assert.ok(!names().includes("agent.turn.after"), "the room opened on the files of 0.1.0");

  await until("the room open", () => names().includes("agent.turn.after"));
  assert.equal(stamp(), VERSION);
});

test("while an update brings the room's files up, the file sweep at the plugin's start leaves the seat records alone, since the seats the room still needs are not known until it runs", async () => {
  const file = join(ROOM_HOME, "registry-log.jsonl");
  const day = 86_400_000;
  const line = (agentId: string, days: number) =>
    JSON.stringify({
      at: new Date(Date.now() - days * day).toISOString(),
      agentId,
      parentAgentId: null,
      role: "peer",
      provider: "claude-peer",
      title: null,
      cwd: join(ROOM_HOME, "..", "swept"),
      archived: new Date(Date.now() - days * day).toISOString(),
    });
  appendFileSync(file, `${line("peer-older", 20)}\n${line("peer-newer", 10)}\n`);
  const aside = `${ROOM_HOME}.removed-20260103-000000`;
  mkdirSync(aside);
  // the update waits on Paseo's providers until released
  const ready = client.providers.waitForReady;
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  client.providers.waitForReady = async (...args: unknown[]) => {
    await held;
    return ready(...args);
  };
  try {
    await updated();
    await until("the file sweep at the plugin's start", () => !existsSync(aside));
    assert.notEqual(stamp(), VERSION, "the update was not under way");
    assert.match(readFileSync(file, "utf8"), /peer-older/, "a seat record was dropped before the room ran");
  } finally {
    client.providers.waitForReady = ready;
    release();
    await until("the room brought to this version", () => stamp() === VERSION);
  }
});

test("an update the room cannot finish keeps new seats out and says why; it is tried again when a seat is created or the screen opens, not at every question of the app", async () => {
  daemon.refuses = "the daemon is busy";
  await updated();

  await assert.rejects(
    createPeer(),
    /set up by version 0\.1\.0 .*could not bring them to .*: the daemon is busy.*Press Apply on the Seatwork screen/,
  );
  assert.equal(stamp(), "0.1.0", "a room whose seats Paseo refused was marked as brought up");
  const tried = daemon.patches.length;
  await call("rpc room.waiting", {}, context);
  assert.equal(daemon.patches.length, tried, "the app's question tried again within the minute");
  const row = (await state()).checks.find((check) => check.id === "version");
  assert.deepEqual([row?.ok, /the daemon is busy/.test(row?.detail ?? "")], [false, true]);

  daemon.refuses = "";
  assert.ok(!(await state()).checks.some((check) => check.id === "version"));
  assert.equal(stamp(), VERSION);
});

test("an update the room could not finish at its start is tried again by the room itself each minute: with no app open and no seat created, it comes up once Paseo takes it", async () => {
  daemon.refuses = "the daemon is busy";
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await updated();
    await until("the first try's change of Paseo's config", () => daemon.patches.length > 0);
    assert.equal(stamp(), "0.1.0");
    // a screen open while the room is down is told when it comes up: a start with no stop before it
    const pills = subscribe("room.changes", { shows: ["waiting"] });
    try {
      await until("the screen's first mark", () => pills.events.length > 0);
      const told = pills.events.length;
      daemon.refuses = "";
      mock.timers.tick(60_000);
      await until("the room up by itself", () => names().includes("agent.turn.after"));
      assert.equal(stamp(), VERSION);
      mock.timers.tick(MARK_MS);
      await until("the mark of the room's start", () => pills.events.length > told);
      assert.equal(pills.events.length, told + 1, "the room's start did not reach the open screen as one mark");
    } finally {
      pills.release();
    }
  } finally {
    daemon.refuses = "";
    mock.timers.reset();
  }
});

test("a plugin stopped while its room could not come up leaves no try behind: no timer of its own is left, and Paseo taking the update a minute later starts no room", async () => {
  daemon.refuses = "the daemon is busy";
  try {
    // the plugin's timers run on the process's own clock while it lives, so the process counts them
    await stop();
    const none = timeouts();
    await updated();
    await until("the first try's change of Paseo's config", () => daemon.patches.length > 0);
    await stop();
    assert.equal(timeouts(), none, "the stopped plugin left a timer behind");
    const tried = daemon.patches.length;
    mock.timers.enable({ apis: ["setTimeout"] });
    daemon.refuses = "";
    mock.timers.tick(60_000);
    assert.equal(daemon.patches.length, tried, "the stopped plugin tried its room again");
    assert.equal(stamp(), "0.1.0");
  } finally {
    daemon.refuses = "";
    mock.timers.reset();
    await restart();
    await until("the room brought to this version", () => stamp() === VERSION);
  }
});

test("a try of the room's own that finds nothing changed since the last writes nothing to the room home, and still asks Paseo again", async () => {
  /** Each entry under the room home as written: its inode and the time of its last change. */
  const written = (dir = ROOM_HOME): Record<string, string> =>
    Object.fromEntries(
      readdirSync(dir, { withFileTypes: true, recursive: true }).map((entry) => {
        const path = join(entry.parentPath, entry.name);
        const { ino, mtimeMs, ctimeMs } = statSync(path);
        return [path.slice(dir.length + 1), `${ino} ${mtimeMs} ${ctimeMs}`];
      }),
    );
  daemon.refuses = "the daemon is busy";
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await updated();
    await until("the first try's change of Paseo's config", () => daemon.patches.length > 0);
    const [home, tried] = [written(), daemon.patches.length];
    mock.timers.tick(60_000);
    // a try writes the room home before it changes Paseo's config
    await until("the room asking Paseo again", () => daemon.patches.length > tried);
    const now = written();
    const changed = Object.keys({ ...home, ...now }).filter((path) => home[path] !== now[path]);
    assert.deepEqual(changed, [], "a try that found nothing changed wrote the room home again");
    assert.equal(stamp(), "0.1.0");
  } finally {
    daemon.refuses = "";
    mock.timers.reset();
    await restart();
    await until("the room brought to this version", () => stamp() === VERSION);
  }
});

test("the room's own try that comes due while the plugin stops, behind a start still under way, does not run once the plugin stopped", async () => {
  daemon.refuses = "the daemon is busy";
  mock.timers.enable({ apis: ["setTimeout"] });
  let release = () => {};
  try {
    await updated();
    await until("the first try's change of Paseo's config", () => daemon.patches.length > 0);
    // a seat asked for starts the room again, and Paseo answers its first change late
    daemon.patching = new Promise((done) => (release = done));
    const asked = daemon.patches.length;
    const creating = Promise.resolve(createPeer()).catch(() => undefined);
    await until("the start under way at its change of Paseo's config", () => daemon.patches.length > asked);
    const [stopping, before] = [stop(), daemon.patches.length];
    // the minute's try comes due while the plugin waits for that start to end
    mock.timers.tick(60_000);
    release();
    await stopping;
    await creating;
    await askedAfterTries();
    assert.equal(daemon.patches.length, before, "a try of the room ran after the plugin stopped");
    mock.timers.tick(60_000);
    await askedAfterTries();
    assert.equal(daemon.patches.length, before, "a try of the room was left to run after the plugin stopped");
    assert.equal(stamp(), "0.1.0");
  } finally {
    release();
    daemon.patching = null;
    daemon.refuses = "";
    mock.timers.reset();
    await restart();
    await until("the room brought to this version", () => stamp() === VERSION);
  }
});

test("while Paseo still lists the folder of the version before, the room is not brought up from it", async () => {
  const older = join(ROOM_HOME, "..", "the-checkout-before");
  for (const [file, text] of [
    ["package.json", '{"version":"0.1.0"}'],
    ["room/models.json", '{"seats":{"hq":{"provider":"claude-hq/an-old-model"}}}'],
    ["paseo/policy.json", "{}"],
  ]) {
    mkdirSync(join(older, file, ".."), { recursive: true });
    writeFileSync(join(older, file), text);
  }
  daemon.config.plugins = { seatwork: { path: older } };
  await updated();

  await assert.rejects(createPeer(), new RegExp(`folder holds version 0\\.1\\.0 and the plugin running is ${VERSION}`));
  assert.deepEqual([stamp(), daemon.patches.length], ["0.1.0", 0]);

  daemon.config.plugins = { seatwork: { path: PLUGIN_DIR } };
  await createPeer();
  assert.equal(stamp(), VERSION);
  rmSync(older, { recursive: true });
});

test("an agent created while an update brings the room up waits for it: a seat's own helper the room refuses is refused, and a person's agent gets the room's mode", async () => {
  appendFileSync(
    join(ROOM_HOME, "registry-log.jsonl"),
    `${JSON.stringify({ agentId: "peer-at-update", parentAgentId: null, provider: "claude-peer", role: "peer", title: null, cwd: PROJECT })}\n`,
  );
  setsAll();
  await updated();
  const own = (parent: string | null) =>
    call("agent.create.before", agentCreate({ provider: "claude", cwd: PROJECT, title: "a helper" }, parent), context);

  await assert.rejects(own("peer-at-update"), /no seat of the room \(provider claude\) refused/);
  const mode = JSON.parse(readFileSync(join(ROOM_HOME, "room", "models.json"), "utf8")).modes.claude as string;
  assert.equal(((await own(null)) as { config: { modeId?: string } } | undefined)?.config.modeId, mode);
  assert.equal(stamp(), VERSION);
});

test("a seat the room could not give the prompt its kind has now is named on the screen until it is archived; one the room is still to reload, or one with no mark of its prompt, is not", async () => {
  const opened = (agentId: string, prompt?: string) =>
    `${JSON.stringify({ agentId, parentAgentId: null, provider: "claude-lead", role: "lead", title: null, cwd: PROJECT, prompt })}\n`;
  appendFileSync(join(ROOM_HOME, "registry-log.jsonl"), opened("before-1", "0123456789abcdef") + opened("before-2"));
  daemon.open = [
    { id: "before-1", provider: "claude-lead", title: "[Lead] billing" },
    { id: "before-2", provider: "claude-lead", title: "[Lead] search" },
    { id: "a2", provider: "claude", title: "not a seat" },
  ];
  await stop();
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    await restart();
    const older = async () => (await state()).checks.find((check) => check.id === "older-seats")?.detail ?? "";
    await call("rpc room.waiting", {}, context);
    assert.equal(await older(), "", "the room reloads its open seats in its first minute with the app");

    mock.timers.tick(60_000);
    let detail = "";
    await until("the open seats on an older prompt named", async () => (detail = await older()) !== "");
    assert.match(
      detail,
      /^1 open seat started on a prompt the room has since changed, and keeps it: \[Lead\] billing\. The room gives it the new one at its next start, at the price of a cache write\.$/,
    );
    daemon.open = [daemon.open[1]];
    assert.equal(await older(), "", "an archived seat is not named");
  } finally {
    daemon.open = [];
    await stop();
    mock.timers.reset();
    await restart();
  }
});

test("a seat's start commit is noted before the app hears the seat is set up, and a start noted with none takes the commit git gives later", async () => {
  const repo = repoWith(join(dirname(ROOM_HOME), "start-repo"), { "a.txt": "a" });
  const agent = { id: "start-1", provider: "claude-peer", cwd: repo, title: "[Peer] start", parentAgentId: null };
  await call("agent.create.after", { agent }, context);

  const store = new AcceptanceStore(ACCEPTANCE_DIR, 1000);
  try {
    assert.equal(store.startOf("start-1")?.start_head, git(repo, "rev-parse", "HEAD"));
    store.noteStart("start-2", repo, null);
    store.noteStart("start-2", repo, "abc");
    store.noteStart("start-2", repo, "def");
    assert.equal(store.startOf("start-2")?.start_head, "abc", "the first commit noted for a seat stands");
  } finally {
    store.close();
  }
});

test("the screen says when the room's own seat is not running, so the sidebar needs the Owner; an open one clears it", async () => {
  daemon.open = [];
  const missing = (await state()).checks.find((check) => check.id === "own-seat");
  assert.equal(missing?.ok, false);
  assert.match(missing?.detail ?? "", /not running/);
  daemon.open = [{ id: "hq-1", provider: "claude-hq", title: "[HQ] the room's operator" }];
  const open = (await state()).checks.find((check) => check.id === "own-seat");
  assert.deepEqual([open?.ok, open?.detail], [true, "[HQ] the room's operator runs the room."]);
  daemon.open = [];
});

test("the screen says when Paseo's orchestration skills are on for this host, Paseo's default, and says nothing once the owner turned every one off in Paseo", async () => {
  const line = async () => (await state()).checks.find((check) => check.id === "paseo-skills");
  try {
    for (const selection of [undefined, { mode: "all" }, { mode: "custom", skills: ["paseo-handoff"] }]) {
      daemon.config.skills = { selection };
      assert.equal((await line())?.ok, false, JSON.stringify(selection));
    }
    daemon.config.skills = { selection: { mode: "custom", skills: [] } };
    assert.equal(await line(), undefined);
  } finally {
    daemon.config.skills = {};
  }
});

test("removing the room waits for its seats, then takes it out of Paseo, keeps all of it beside its home with each project's home, and leaves the plugin asleep", async () => {
  // a registered project with its home
  const shopHome = join(ROOM_HOME, "projects", "shop");
  mkdirSync(shopHome, { recursive: true });
  for (const file of ["project.json", "law.md"]) writeFileSync(join(shopHome, file), file);
  writeFileSync(join(PROJECT, "code.ts"), "the user's");
  const before = readdirSync(PROJECT, { recursive: true });
  writeFileSync(join(ROOM_HOME, "projects.json"), JSON.stringify({ projects: [{ name: "shop", cwd: PROJECT }] }));

  // the room's own seat is no work of a project's: the removal archives it itself
  daemon.open = [
    { id: "a1", provider: "claude-lead", title: "[Lead] billing" },
    { id: "a2", provider: "claude", title: "not a seat" },
    { id: "hq-1", provider: "claude-hq", title: "[HQ] the room's operator" },
  ];
  await assert.rejects(
    Promise.resolve(call("rpc setup.remove", {}, context)),
    /1 room seat is still open \(\[Lead\] billing\); archive them first/,
  );
  assert.ok("claude-hq" in daemon.config.providers && existsSync(join(shopHome, "law.md")));

  daemon.open = [daemon.open[1], daemon.open[2]];
  // a room home that cannot move (here its folder refuses a rename) stops the removal before Paseo is changed
  if (process.platform !== "win32") {
    const patched = daemon.patches.length;
    chmodSync(dirname(ROOM_HOME), 0o555);
    try {
      await assert.rejects(Promise.resolve(call("rpc setup.remove", {}, context)), /EACCES|EPERM/);
    } finally {
      chmodSync(dirname(ROOM_HOME), 0o755);
    }
    assert.equal(daemon.patches.length, patched, "Paseo was changed for a removal that could not finish");
    assert.ok("claude-hq" in daemon.config.providers && existsSync(join(ROOM_HOME, "seats.json")));
    assert.ok(names().includes("agent.turn.after"), "the room the removal stopped does not run again");
  }
  // the room's archived HQ seat and its Claude session, beside an agent of the owner's in the same folder
  const hqDir = join(ROOM_HOME, "hq-seatwork");
  const sessions = join(process.env.CLAUDE_CONFIG_DIR!, "projects", hqDir.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(sessions, { recursive: true });
  for (const id of ["hq-session", "own-session"]) writeFileSync(join(sessions, `${id}.jsonl`), "{}\n");
  daemon.archived = [
    { id: "z1", provider: "claude-hq", cwd: hqDir, archivedAt: "2026-10-17", persistence: { sessionId: "hq-session" } },
    { id: "z2", provider: "claude", cwd: hqDir, archivedAt: "2026-10-17", persistence: { sessionId: "own-session" } },
    // a project's narrator, which the room starts as a background agent
    { id: "z3", provider: "codex-scribe", cwd: PROJECT, archivedAt: "2026-10-17", background: true },
  ];
  paseoCli.plays({ z1: "deleted", z3: "deleted" });
  // a seat the app created a moment before: the room still notes where it starts as the room stops
  const late = { id: "late-1", provider: "claude-peer", cwd: PROJECT, title: "[Peer] late", parentAgentId: null };
  const creating = call("agent.create.after", { agent: late }, context);
  // the room's home signed in by a link to the user's own login
  if (linkable) {
    mkdirSync(dirname(loginLink), { recursive: true });
    symlinkSync(ownLogin, loginLink, "file");
  }
  const { removed, movedTo, notes } = (await call("rpc setup.remove", {}, context)) as {
    removed: string[];
    movedTo: string;
    notes: string[];
  };
  await creating;
  assert.deepEqual([daemon.open.map((agent) => agent.id), daemon.archivedIds], [["a2"], ["hq-1"]]);
  assert.deepEqual(
    storeStats()
      .map((store) => store.file)
      .filter((file) => file.startsWith(ROOM_HOME)),
    [],
    "a store of the room is open after its removal: on Windows it keeps the room home from moving",
  );

  assert.deepEqual(
    [Object.keys(daemon.config.providers), daemon.config.agentProfiles],
    [["my-own", "claude"], [{ id: "mine", name: "Mine", provider: "claude" }]],
  );
  assert.ok(removed.includes("claude-hq") && !removed.includes("my-own"));
  assert.deepEqual(
    [existsSync(ROOM_HOME), dirname(movedTo), existsSync(join(movedTo, "room", "models.json"))],
    [false, dirname(ROOM_HOME), true],
  );
  // the daemon-wide switches the room set are the owner's again
  assert.deepEqual(
    [daemon.config.mcp.injectIntoAgents, daemon.config.browserTools.enabled, daemon.config.enableTerminalAgentHooks],
    [false, true, false],
  );
  // the owner's agents have Paseo's whole set again, and an entry the room added for one goes
  assert.deepEqual(daemon.config.providers.claude, { enabled: true, paseoTools: { enabled: true, disabledTools: [] } });
  assert.deepEqual(daemon.config.features, { dictation: { enabled: true }, voiceMode: { enabled: true } });
  assert.deepEqual(readdirSync(sessions), ["own-session.jsonl"]);
  assert.ok(existsSync(join(movedTo, "claude-sessions", hqDir.replace(/[^A-Za-z0-9]/g, "-"), "hq-session.jsonl")));
  assert.deepEqual(
    [stillArchived().map((agent) => agent.id), notes.filter((note) => /archived seat/.test(note))],
    [["z2"], []],
  );
  assert.deepEqual(
    paseoCli
      .calls()
      .map((args) => args[1])
      .sort(),
    ["z1", "z3"],
    "Paseo's CLI was asked to delete an agent of the owner's",
  );
  assert.deepEqual(daemon.workspaces, [], "the HQ workspace is still listed in Paseo");

  // the link left with the room home, a link still, and the user's own login is as it was
  if (linkable) assert.ok(lstatSync(join(movedTo, relative(ROOM_HOME, loginLink))).isSymbolicLink());
  assert.deepEqual(ownLoginNow(), ownLoginWas, "Remove reached through the room's link");
  // every project's home leaves with the room home
  assert.equal(readFileSync(join(movedTo, "projects", "shop", "law.md"), "utf8"), "law.md");
  assert.deepEqual(readdirSync(PROJECT, { recursive: true }), before, "the room changed the project's repository");
  await assert.rejects(createPeer(), /no room is set up on this daemon/);
  assert.deepEqual(
    names().filter((name) => name.startsWith("agent.") && !["agent.create.before", "agent.open.before"].includes(name)),
    [],
  );
});

test("Remove deletes each archived seat's record by Paseo's CLI, four at a time; a record the CLI did not answer as deleted is looked for in Paseo's list, and only one still listed is told as not deleted", async (t) => {
  daemon.open = [];
  await init();
  const seat = (id: string) => ({ id, provider: "claude-peer", cwd: PROJECT, archivedAt: "2026-10-17" });
  daemon.archived = [
    seat("r1"),
    { id: "own-1", provider: "claude", cwd: PROJECT, archivedAt: "2026-10-17" },
    seat("r2"),
    seat("r3"),
    seat("r4"),
    seat("r5"),
  ];
  // every delete held until released; then one is answered with nothing deleted, one deleted and never answered
  paseoCli.plays({ r1: "deleted", r2: "deleted", r3: "nothing", r4: "cut", r5: "deleted" }, true);
  const execFile = t.mock.method(childProcess, "execFile");
  const started = () => execFile.mock.calls.filter((one) => one.arguments[0] === process.execPath);

  let answered = false;
  const removing = (call("rpc setup.remove", {}, context) as Promise<{ notes: string[] }>).finally(
    () => (answered = true),
  );
  try {
    await until("four deletes started", () => started().length >= 4);
    assert.equal(started().length, 4, "more than four deletes run at once");
    paseoCli.release();
    await until("the removal's answer", () => answered);
  } finally {
    for (const one of started()) (one.result as { kill(): boolean } | undefined)?.kill();
  }
  const { notes } = await removing;

  assert.deepEqual(
    paseoCli
      .calls()
      .map((args) => args[1])
      .sort(),
    ["r1", "r2", "r3", "r4", "r5"],
  );
  assert.deepEqual(
    stillArchived().map((agent) => agent.id),
    ["own-1", "r3"],
  );
  assert.deepEqual(
    notes.filter((note) => /archived seat/.test(note)).map((note) => note.match(/\d+ archived seats?\b/)?.[0]),
    ["1 archived seat"],
  );
});

test("a removal whose list of Paseo's records fails after the deletes still moves the room aside, and tells each record the CLI did not answer as deleted as not confirmed, since the list could not be read", async () => {
  daemon.open = [];
  await init();
  const seat = (id: string) => ({ id, provider: "claude-peer", cwd: PROJECT, archivedAt: "2026-10-17" });
  daemon.archived = [seat("s1"), seat("s2")];
  paseoCli.plays({ s1: "nothing", s2: "deleted" }, true);
  const removing = call("rpc setup.remove", {}, context) as Promise<{ movedTo: string; notes: string[] }>;
  await until("both deletes started", () => paseoCli.calls().length === 2);
  daemon.refusesList = true;
  try {
    paseoCli.release();
    const { movedTo, notes } = await removing;
    assert.deepEqual([existsSync(ROOM_HOME), existsSync(movedTo)], [false, true]);
    const told = notes.filter((note) => /archived seat/.test(note));
    assert.deepEqual(
      told.map((note) => note.match(/\d+ archived seats?\b/)?.[0]),
      ["1 archived seat"],
    );
    assert.ok(
      told.every((note) => !/still lists/.test(note) && /list could not be read/.test(note)),
      "a record was told as still listed though Paseo's list was not read",
    );
  } finally {
    daemon.refusesList = false;
  }
});

test("a removal whose every record the CLI answered as deleted tells nothing of its records, though Paseo's list after the deletes could not be read", async () => {
  daemon.open = [];
  await init();
  daemon.archived = [{ id: "u1", provider: "claude-peer", cwd: PROJECT, archivedAt: "2026-10-17" }];
  paseoCli.plays({ u1: "deleted" }, true);
  const removing = call("rpc setup.remove", {}, context) as Promise<{ notes: string[] }>;
  await until("the delete started", () => paseoCli.calls().length === 1);
  daemon.refusesList = true;
  try {
    paseoCli.release();
    const { notes } = await removing;
    assert.deepEqual(
      notes.filter((note) => /archived seat/.test(note)),
      [],
    );
  } finally {
    daemon.refusesList = false;
  }
});

test("a worker that runs from no daemon tree it knows starts no CLI: the removal goes on and tells each record as not deleted", async (t) => {
  daemon.open = [];
  await init();
  daemon.archived = [{ id: "t1", provider: "claude-peer", cwd: PROJECT, archivedAt: "2026-10-17" }];
  paseoCli.plays({ t1: "deleted" });
  const started = t.mock.method(childProcess, "execFile");
  process.argv[1] = join(dirname(paseoCli.worker), "elsewhere.js");
  try {
    const { notes } = (await call("rpc setup.remove", {}, context)) as { notes: string[] };
    assert.deepEqual(
      started.mock.calls.filter((one) => one.arguments[0] === process.execPath),
      [],
      "a process was started with the worker's Node",
    );
    assert.deepEqual(
      stillArchived().map((agent) => agent.id),
      ["t1"],
    );
    assert.deepEqual(
      notes.filter((note) => /archived seat/.test(note)).map((note) => note.match(/\d+ archived seats?\b/)?.[0]),
      ["1 archived seat"],
    );
  } finally {
    process.argv[1] = paseoCli.worker;
  }
});

test("what the room set and sets no more it gives back at that setup, and Remove the rest of what it last set, by an update too, whatever the room's policy says by then; what the owner changed since stays theirs", async () => {
  daemon.open = [];
  // the owner's own entry names its keys in another order, which Paseo keeps as it merges the room's in
  daemon.config.providers.claude = { enabled: true, paseoTools: { disabledTools: [], enabled: true } };
  await init();
  setsAll();
  await init();
  const today = structuredClone((daemon.config.providers.claude as { paseoTools: object }).paseoTools);
  // a home an earlier version set up, which noted nothing of what it set, that version's list of tools, and hooks the owner turned off by hand since
  rmSync(join(ROOM_HOME, "daemon-set.json"), { force: true });
  const older = olderOwnTools();
  for (const cli of OWN_CLIS)
    (daemon.config.providers[cli] as { paseoTools: { disabledTools: string[] } }).paseoTools.disabledTools =
      older.disabledTools;
  daemon.config.enableTerminalAgentHooks = false;
  await updated();
  await state();
  assert.deepEqual(
    [(daemon.config.providers.codex as { paseoTools: unknown }).paseoTools, daemon.config.enableTerminalAgentHooks],
    [today, true],
  );
  // the owner turns browser tools off by hand; the room's policy now leaves the owner's agents, dictation and voice mode as the owner has them
  daemon.config.browserTools.enabled = false;
  editPolicy((policy) => Object.assign(policy.daemon, { ownAgentTools: "owner", voice: true }));
  await updated();
  const { checks } = await state();
  assert.deepEqual(
    checks.filter((check) => check.id === "dictation" || check.id === "voice"),
    [],
    "the screen says the room keeps dictation and voice mode off",
  );
  assert.deepEqual(
    Object.fromEntries(
      OWN_CLIS.filter((cli) => cli in daemon.config.providers).map((cli) => [cli, daemon.config.providers[cli]]),
    ),
    { claude: { enabled: true, paseoTools: { disabledTools: [], enabled: true } } },
  );
  assert.deepEqual(
    [daemon.config.features, daemon.config.browserTools.enabled],
    [{ dictation: { enabled: true }, voiceMode: { enabled: true } }, false],
  );
  // then terminal hooks are turned off in the room's policy, and the owner gives Codex agents no Paseo tool by hand
  editPolicy((policy) => (policy.daemon.enableTerminalAgentHooks = false));
  daemon.config.providers.codex = { paseoTools: { enabled: false } };

  await call("rpc setup.remove", {}, context);

  assert.deepEqual(
    { ...daemon.config.providers },
    {
      "my-own": { extends: "claude" },
      claude: { enabled: true, paseoTools: { disabledTools: [], enabled: true } },
      codex: { paseoTools: { enabled: false } },
    },
  );
  assert.deepEqual([daemon.config.enableTerminalAgentHooks, daemon.config.browserTools.enabled], [false, false]);
  // the owner takes their Codex entry out again and turns browser tools on
  delete daemon.config.providers.codex;
  daemon.config.browserTools.enabled = true;
});

test("what the owner changed by hand to what the room sets now stays theirs at Remove after an update: the room notes it never set it", async () => {
  await init();
  setsAll();
  await init();
  // the room's policy kept terminal hooks off and let the owner's agents keep one more tool, and Apply set that
  const kept = (daemon.config.providers.claude as { paseoTools: { disabledTools: string[] } }).paseoTools.disabledTools;
  const today = { enabled: true, disabledTools: [...kept] };
  editPolicy((policy) => {
    policy.daemon.enableTerminalAgentHooks = false;
    policy.paseoTools.allow.hq.push(kept[kept.length - 1]);
  });
  await init();
  // this version's room turns them back, and the owner had already done so by hand
  editPolicy((policy) => {
    policy.daemon.enableTerminalAgentHooks = true;
    policy.paseoTools.allow.hq.pop();
  });
  daemon.config.enableTerminalAgentHooks = true;
  (daemon.config.providers.claude as { paseoTools: object }).paseoTools = today;
  await updated();
  await state();

  await call("rpc setup.remove", {}, context);

  assert.deepEqual(
    [daemon.config.enableTerminalAgentHooks, (daemon.config.providers.claude as { paseoTools: object }).paseoTools],
    [true, today],
  );
  daemon.config.enableTerminalAgentHooks = false;
  daemon.config.providers.claude = { enabled: true };
});

test("a screen open as the room is removed is told once that all it shows changed, with no seat or mail moving", async () => {
  await init();
  await state();
  const pills = subscribe("room.changes", { shows: ["waiting"] });
  await until("the screen's first mark", () => pills.events.length > 0);
  const told = pills.events.length;
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await call("rpc setup.remove", {}, context);
    mock.timers.tick(MARK_MS);
    await until("the mark of the room's stop", () => pills.events.length > told);
    assert.equal(pills.events.length, told + 1, "the room's stop did not reach the open screen as one mark");
  } finally {
    mock.timers.reset();
    pills.release();
  }
});

test("Paseo tools an agent of the owner's holds as the room set them, listed in another order or twice, are the room's: an update sets this version's and Remove gives them back", async () => {
  await init();
  setsAll();
  await init();
  const today = structuredClone((daemon.config.providers.claude as { paseoTools: object }).paseoTools);
  // an earlier version let the owner's agents keep one more tool
  const extra = (today as { disabledTools: string[] }).disabledTools.at(-1)!;
  editPolicy((policy) => policy.paseoTools.allow.hq.push(extra));
  await init();
  editPolicy((policy) => policy.paseoTools.allow.hq.pop());
  // the owner's config names Codex's the other way round, one twice, and leaves Paseo's tools on by default
  const older = (daemon.config.providers.codex as { paseoTools: { disabledTools: string[] } }).paseoTools.disabledTools;
  daemon.config.providers.codex = { paseoTools: { disabledTools: [...older].reverse().concat(older[0]) } };
  await updated();
  await state();
  assert.deepEqual((daemon.config.providers.codex as { paseoTools: object }).paseoTools, today);

  await call("rpc setup.remove", {}, context);

  assert.ok(!("codex" in daemon.config.providers), "Codex agents kept the room's Paseo tools");
  daemon.config.providers.claude = { enabled: true };
});

test("an update Paseo took only part of, as a daemon that stopped between its patches, is finished by the next try: the room's notes match what Paseo holds, and Remove gives all of it back", async () => {
  for (const refused of [1, 2]) {
    await init();
    setsAll();
    await init();
    const today = structuredClone((daemon.config.providers.claude as { paseoTools: object }).paseoTools);
    const extra = (today as { disabledTools: string[] }).disabledTools.at(-1)!;
    editPolicy((policy) => policy.paseoTools.allow.hq.push(extra));
    await init();
    // this version lets the owner's agents keep one tool fewer, and leaves dictation and voice mode as the owner has them
    editPolicy((policy) => {
      policy.paseoTools.allow.hq.pop();
      policy.daemon.voice = true;
    });
    writeFileSync(setupFile, JSON.stringify({ ...JSON.parse(readFileSync(setupFile, "utf8")), version: "0.1.0" }));
    daemon.patches.length = 0;
    daemon.refusesPatch = refused;
    await restart();
    await state();
    assert.equal(stamp(), VERSION, `refused patch ${refused}`);
    assert.deepEqual(
      (daemon.config.providers.codex as { paseoTools: object }).paseoTools,
      today,
      `refused patch ${refused}`,
    );

    await call("rpc setup.remove", {}, context);

    assert.deepEqual(
      [
        OWN_CLIS.map((cli) => (daemon.config.providers[cli] as { paseoTools?: unknown } | undefined)?.paseoTools),
        daemon.config.features,
      ],
      [
        [{ enabled: true, disabledTools: [] }, undefined, undefined, undefined],
        { dictation: { enabled: true }, voiceMode: { enabled: true } },
      ],
      `refused patch ${refused}`,
    );
    daemon.config.providers.claude = { enabled: true };
  }
});

test("an update names as changed by hand only what the room still sets: a part its policy no longer sets is the owner's whatever it holds", async () => {
  await init();
  setsAll();
  await init();
  daemon.config.providers.codex = { paseoTools: { enabled: false } };
  daemon.config.features.dictation.enabled = true;
  editPolicy((policy) => Object.assign(policy.daemon, { ownAgentTools: "owner", voice: true }));
  const logged: string[] = [];
  const quiet = console.log;
  console.log = (...line: unknown[]) => void logged.push(line.join(" "));
  try {
    await updated();
    await state();
  } finally {
    console.log = quiet;
  }
  assert.equal(stamp(), VERSION);
  assert.deepEqual(
    logged.filter((line) => /by hand/.test(line)),
    [],
  );

  await call("rpc setup.remove", {}, context);
  delete daemon.config.providers.codex;
  daemon.config.providers.claude = { enabled: true };
  daemon.config.features.dictation.enabled = true;
});

/** Writes daemon keys into the room home's policy and the shipped one beside it, as a version that shipped them left them. */
function shippedAs(keys: object): void {
  for (const name of ["policy.json", "policy.shipped.json"]) {
    const file = join(ROOM_HOME, name);
    const policy = JSON.parse(readFileSync(file, "utf8"));
    Object.assign(policy.daemon, keys);
    writeFileSync(file, JSON.stringify(policy));
  }
}
/** The mode an agent of the owner's own Claude starts in when its creator picks plan mode, after the room's hook. */
const ownAgentMode = async () =>
  (
    (await call(
      "agent.create.before",
      agentCreate({ provider: "claude", cwd: PROJECT, title: "mine", modeId: "plan" }),
      context,
    )) as { config: { modeId?: string } }
  ).config.modeId;

test("a room 2.12.2 set up, its daemon keys left as shipped, started on this version: the owner's own agents get back their Paseo tools as the room first found them and the mode their creator gives, and browser tools and terminal hooks go off; what the owner changed by hand since stays theirs", async () => {
  daemon.open = [];
  // the owner's config before the room: Claude agents listed, the other three not, Paseo's two switches as Paseo ships them
  for (const cli of OWN_CLIS) delete daemon.config.providers[cli];
  daemon.config.providers.claude = { enabled: true };
  Object.assign(daemon.config, { browserTools: { enabled: false }, enableTerminalAgentHooks: false });
  await init();
  setsAll();
  await init();
  shippedAs(DAEMON_2122);
  // since then the owner gave Pi agents a model of their own, and Codex agents no Paseo tool, by hand
  const piModel = { id: "my-model", label: "Mine" };
  (daemon.config.providers.pi as Record<string, unknown>).additionalModels = [piModel];
  daemon.config.providers.codex = { paseoTools: { enabled: false } };

  await updated();
  await state();

  const all = { enabled: true, disabledTools: [] };
  assert.deepEqual(Object.fromEntries(OWN_CLIS.map((cli) => [cli, daemon.config.providers[cli]])), {
    claude: { enabled: true, paseoTools: all },
    codex: { paseoTools: { enabled: false } },
    pi: { paseoTools: all, additionalModels: [piModel] },
    opencode: undefined,
  });
  assert.deepEqual([daemon.config.browserTools.enabled, daemon.config.enableTerminalAgentHooks], [false, false]);
  assert.equal(await ownAgentMode(), "plan", "the room changed the mode its creator gave");

  await call("rpc setup.remove", {}, context);
  delete daemon.config.providers.codex;
  delete daemon.config.providers.pi;
  daemon.config.providers.claude = { enabled: true };
  daemon.config.browserTools.enabled = true;
});

test("a room whose owner changed one of these daemon keys keeps it through an update; the keys left alone take this version's", async () => {
  daemon.config.enableTerminalAgentHooks = false;
  await init();
  shippedAs(DAEMON_2122);
  // the owner keeps terminal hooks on in this room's policy, every other key as shipped
  const file = join(ROOM_HOME, "policy.shipped.json");
  const shippedThen = JSON.parse(readFileSync(file, "utf8"));
  shippedThen.daemon.enableTerminalAgentHooks = false;
  writeFileSync(file, JSON.stringify(shippedThen));

  await updated();
  await state();

  const daemonKeys = JSON.parse(readFileSync(join(ROOM_HOME, "policy.json"), "utf8")).daemon;
  assert.deepEqual(
    [daemonKeys.enableTerminalAgentHooks, daemonKeys.browserTools, daemonKeys.ownAgentTools],
    [true, false, "owner"],
  );
  assert.deepEqual([daemon.config.enableTerminalAgentHooks, daemon.config.browserTools.enabled], [true, false]);

  await call("rpc setup.remove", {}, context);
  daemon.config.enableTerminalAgentHooks = false;
});

test("a room set up on this version leaves the owner's own agents their Paseo tools and their creator's mode, and notes nothing of them to give back", async () => {
  for (const cli of OWN_CLIS) delete daemon.config.providers[cli];
  daemon.config.providers.claude = { enabled: true };
  const before = structuredClone(daemon.config.providers);

  await init();

  assert.deepEqual(
    Object.fromEntries(OWN_CLIS.map((cli) => [cli, daemon.config.providers[cli]])),
    Object.fromEntries(OWN_CLIS.map((cli) => [cli, before[cli]])),
  );
  assert.deepEqual(JSON.parse(readFileSync(join(ROOM_HOME, "daemon-set.json"), "utf8")).ownTools, {});
  assert.equal(await ownAgentMode(), "plan", "the room changed the mode its creator gave");

  await call("rpc setup.remove", {}, context);
  daemon.config.providers.claude = { enabled: true };
});

test("removing the plugin takes the room out of Paseo by itself, and puts its home, what was set aside and an earlier version's backups of Paseo's config in the Trash", async () => {
  const trash =
    process.platform === "darwin"
      ? join(process.env.HOME!, ".Trash")
      : join(process.env.HOME!, ".local", "share", "Trash", "files");
  mkdirSync(trash, { recursive: true });
  daemon.archived = [];
  await init();
  assert.ok("claude-hq" in daemon.config.providers);
  mkdirSync(PASEO_HOME, { recursive: true });
  const backup = "config.json.bak-20260901-120000";
  writeFileSync(join(PASEO_HOME, backup), "{}");
  const setAside = readdirSync(dirname(ROOM_HOME)).filter((name) =>
    name.startsWith(`${basename(ROOM_HOME)}.removed-`),
  ).length;
  const removal = slowProjectRemoval();
  daemon.config.plugins = {};
  const stopping = stop();

  await until("the room home set aside", () => !existsSync(ROOM_HOME));
  const trashed = () => readdirSync(trash).filter((name) => name.startsWith(`${basename(ROOM_HOME)}.removed-`));
  assert.deepEqual(
    [existsSync(ROOM_HOME), trashed().length],
    [false, setAside + 1],
    "the room waited on Paseo's removal of its project",
  );
  removal.release();
  await stopping;

  assert.deepEqual(
    [Object.keys(daemon.config.providers), daemon.config.agentProfiles],
    [["my-own", "claude"], [{ id: "mine", name: "Mine", provider: "claude" }]],
  );
  assert.deepEqual(
    [daemon.config.mcp.injectIntoAgents, daemon.config.browserTools.enabled, daemon.config.enableTerminalAgentHooks],
    [false, true, false],
  );
  assert.equal(existsSync(ROOM_HOME), false);
  assert.equal(trashed().length, setAside + 1, "the home this removal set aside and those Remove set aside before");
  assert.deepEqual(
    readdirSync(dirname(ROOM_HOME)).filter((name) => name.startsWith(`${basename(ROOM_HOME)}.removed-`)),
    [],
  );
  assert.deepEqual([existsSync(join(PASEO_HOME, backup)), readdirSync(trash).includes(backup)], [false, true]);
  assert.deepEqual(ownLoginNow(), ownLoginWas, "the Trash took the user's own login through the room's link");
});
