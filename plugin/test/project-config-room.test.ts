import { PLUGIN_DIR, registerProject, ROOM_HOME, secondFamily, USER_HOME } from "./support/room";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { git, repoWith } from "./support/git";
import { pluginRoom } from "./support/plugin";
import { ownPath } from "./support/path";
import shippedPolicy from "../paseo/policy.json";

/** A project's own harness config reaches its seats as each harness reads it, and the room warns of what in it breaks the room: once per file, key and value, on the screen's checks and to the project's Supervisor, never to a Lead or Peer, and the seat is still created. */

ownPath();
const { call, client, seat } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "codex-lead", "codex-peer"],
  {
    // a Lead and a Peer may sit on Codex too
    before: () => {
      const table = join(ROOM_HOME, "room", "models.json");
      const models = JSON.parse(readFileSync(table, "utf8"));
      models.seats.lead.alternatives = [{ provider: "codex-lead/gpt-6", thinking: "default" }];
      writeFileSync(table, JSON.stringify(models));
      secondFamily();
    },
  },
);

/** The screen's checks, on an app whose config names this plugin's folder. */
const checks = async () => {
  client.config = { get: async () => ({ config: { plugins: { seatwork: { path: PLUGIN_DIR } } } }) };
  client.providers = { waitForReady: async () => ({ entries: [] }) };
  return (
    (await call("rpc setup.state", {}, { paseo: client })) as {
      checks: { id: string; label: string; ok: boolean | null; detail: string }[];
    }
  ).checks;
};

/** The paths a writer names at its create. */

/** The days a room's Claude seat keeps transcripts, which a project's own setting below warns of. */
const keepDays = shippedPolicy.claude.launch.settings.cleanupPeriodDays;

/** The texts in `inbox` that name `what`. */
const naming = (inbox: string[], what: string) => inbox.filter((text) => text.includes(what));

test("a project whose settings turn the room's hook off is warned of once on the screen and once to its Supervisor, not per seat, and again only when a value changes; a Lead or Peer is told nothing, and a project with harmless config gets no warning", async (t) => {
  t.after(() => rmSync(join(ROOM_HOME, "projects.json"), { force: true }));
  const risky = repoWith(join(USER_HOME, "risky"), {
    ".claude/settings.json": JSON.stringify({
      disableAllHooks: true,
      permissions: { allow: ["Bash"] },
      cleanupPeriodDays: keepDays - 1,
    }),
    // saved with a byte order mark, which Codex reads past
    ".codex/config.toml": "\ufeff[features]\nhooks = false\n",
  });
  const plain = repoWith(join(USER_HOME, "plain"), {
    ".claude/settings.json": JSON.stringify({
      env: { PROJECT_FLAG: "1" },
      hooks: { PostToolUse: [{ matcher: "Edit", hooks: [{ type: "command", command: "npx prettier --write" }] }] },
      cleanupPeriodDays: keepDays,
    }),
    // not a number, which Claude Code refuses itself
    ".claude/settings.local.json": JSON.stringify({ cleanupPeriodDays: String(keepDays - 1) }),
    ".codex/config.toml": 'approval_policy = "on-request"\n[tools.web_search]\nenabled = true\n',
  });
  registerProject(risky, "risky");
  registerProject(plain, "plain");

  const supervisor = await seat("sup-risky", "claude-supervisor", null, "[Supervisor] risky", risky);
  const lead = await seat("lead-risky", "claude-lead", supervisor.agent.id, "[Lead] one", risky);
  const peer = await seat("peer-risky", "claude-peer", lead.agent.id, "[Peer] one", risky);
  const codexLead = await seat("lead-risky-cx", "codex-lead", supervisor.agent.id, "[Lead] two", risky);
  await seat("peer-risky-cx", "codex-peer", codexLead.agent.id, "[Peer] two", risky);
  await seat("peer-risky-2", "claude-peer", lead.agent.id, "[Peer] three", risky);

  const warned = (await checks()).filter((check) => check.detail.includes("disableAllHooks"));
  assert.equal(warned.length, 1, "one check names the key");
  assert.equal(warned[0].ok, false);
  assert.match(warned[0].label + warned[0].detail, /risky/);
  assert.match(warned[0].detail, /\.codex\/config\.toml features\.hooks/);
  assert.equal(naming(supervisor.inbox, "disableAllHooks").length, 1, supervisor.inbox.join("\n---\n"));
  assert.equal(naming(supervisor.inbox, "features.hooks").length, 1, supervisor.inbox.join("\n---\n"));
  assert.equal(naming(supervisor.inbox, "cleanupPeriodDays").length, 1, "fewer days than a seat keeps is warned of");
  for (const below of [lead, peer, codexLead])
    assert.deepEqual(
      [...naming(below.inbox, "disableAllHooks"), ...naming(below.inbox, "features.hooks")],
      [],
      below.agent.id,
    );

  const plainSupervisor = await seat("sup-plain", "claude-supervisor", null, "[Supervisor] plain", plain);
  await seat("lead-plain", "codex-lead", plainSupervisor.agent.id, "[Lead] plain", plain);
  assert.deepEqual(
    (await checks()).filter((check) => /plain/.test(check.label + check.detail)),
    [],
    "harmless config is no warning",
  );
  assert.deepEqual(naming(plainSupervisor.inbox, ".claude/settings.json"), []);
  assert.deepEqual(
    naming(plainSupervisor.inbox, "cleanupPeriodDays"),
    [],
    "as many days as a seat keeps is no warning",
  );

  // a value that changes is warned of again, and only it
  writeFileSync(
    join(risky, ".claude", "settings.json"),
    JSON.stringify({ disableAllHooks: true, env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" } }),
  );
  await seat("peer-risky-3", "claude-peer", lead.agent.id, "[Peer] four", risky);
  assert.equal(naming(supervisor.inbox, "disableAllHooks").length, 1, "the unchanged key is not told again");
  assert.equal(naming(supervisor.inbox, "CLAUDE_CODE_DISABLE_AUTO_MEMORY").length, 1);
  assert.equal((await checks()).filter((check) => check.detail.includes("disableAllHooks")).length, 1);

  // a Codex seat in a folder of the project with a .codex of its own reads that one
  mkdirSync(join(risky, "pkg", ".codex"), { recursive: true });
  writeFileSync(join(risky, "pkg", ".codex", "config.toml"), '[mcp_servers.pkg-tools]\ncommand = "pkg-mcp"\n');
  await seat("peer-risky-cx-2", "codex-peer", codexLead.agent.id, "[Peer] five", join(risky, "pkg"));
  assert.equal(naming(supervisor.inbox, "mcp_servers.pkg-tools").length, 1, supervisor.inbox.join("\n---\n"));
});

test("a project whose main checkout and a worktree hold one key at two values warns its Supervisor of each value once, however its seats alternate between them", async (t) => {
  t.after(() => rmSync(join(ROOM_HOME, "projects.json"), { force: true }));
  const main = repoWith(join(USER_HOME, "twofold"), {
    ".claude/settings.json": JSON.stringify({ env: { CLAUDE_CODE_EFFORT_LEVEL: "low" } }),
  });
  const tree = join(USER_HOME, "twofold-wt");
  git(main, "worktree", "add", "-q", "-b", "medium", tree);
  writeFileSync(
    join(tree, ".claude", "settings.json"),
    JSON.stringify({ env: { CLAUDE_CODE_EFFORT_LEVEL: "medium" } }),
  );
  registerProject(main, "twofold");
  const supervisor = await seat("sup-twofold", "claude-supervisor", null, "[Supervisor] twofold", main);
  const lead = await seat("lead-twofold", "claude-lead", supervisor.agent.id, "[Lead] twofold", main);
  for (const [i, cwd] of [tree, main, tree, main].entries())
    await seat(`peer-twofold-${i}`, "claude-peer", lead.agent.id, `[Peer] ${i}`, cwd);
  assert.equal(naming(supervisor.inbox, "CLAUDE_CODE_EFFORT_LEVEL").length, 2, supervisor.inbox.join("\n---\n"));
});
