import { installRoom, PLUGIN_DIR, ROOM_HOME, USER_CODEX, USER_HOME, USER_PI } from "./support/room";
import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { loadPolicy, type CodexRuntimePolicy, type RuntimePolicy } from "../server/policy";
import {
  claudeRoleDir,
  claudeSkillsDir,
  codexTrustKey,
  ensureRuntime,
  roleSkillNames,
  runtimeDir,
  skillsExcluded,
  skillsLoaded,
  trustSeatFolder,
} from "../server/orchestration/runtimes";
import { gitShell } from "../server/programs";
import { ROLES } from "../shared/workflow";
import { acpGateScript, acpHookCommand, claudePlugin, codexHookHash, codexWindowsCommand } from "../server/hook/hooks";
import { parseSeat } from "../server/orchestration/seats";
import { laidGroups, selects } from "./support/harness-hooks";
import { keyText, parseToml, type TomlTable } from "../server/toml";
import { addSkill, listSkills, removeSkill } from "../server/orchestration/local-skills";
import { HOOK_DIR, LOCAL_SKILLS_DIR } from "../server/paths";

const seat = { harness: "codex", role: "peer" } as const;
const userConfig = join(USER_CODEX, "config.toml");
const seatConfig = join(runtimeDir(seat), "config.toml");

function policyWith(over: Partial<CodexRuntimePolicy> = {}): RuntimePolicy {
  const codex: CodexRuntimePolicy = {
    shareFiles: [],
    shareSkills: [],
    sharePlugins: false,
    shareHooks: false,
    stripTables: ["mcp_servers", "hooks"],
    stripKeys: ["notify"],
    featuresOff: ["multi_agent"],
    multiAgentV2Off: false,
    agentsOff: false,
    projectTrust: "trusted",
    ...over,
  };
  // the room's hook is laid in by its own test below; these read the stripping alone
  return { codex, hook: { mode: "off" } } as RuntimePolicy;
}

/** The config.toml a new Codex seat gets when the user's own config is `user`. */
function seatConfigFor(user: string, policy = policyWith()): string {
  rmSync(runtimeDir(seat), { recursive: true, force: true });
  writeFileSync(userConfig, user);
  ensureRuntime(seat, policy);
  return readFileSync(seatConfig, "utf8");
}

const OFF = "[features]\nmulti_agent = false\n";
const BUNDLED_OFF = "\n[skills]\n\n[skills.bundled]\nenabled = false\n";

const cases: { name: string; user: string; seat: string; policy?: Partial<CodexRuntimePolicy> }[] = [
  {
    name: "an array table ends the stripped table before it",
    user: '[mcp_servers.x]\ncommand = "a"\n[[profiles]]\nname = "keep"\n[other]\nk = 1\n',
    seat: `[[profiles]]\nname = "keep"\n\n[other]\nk = 1\n\n${OFF}`,
  },
  {
    name: "an array table under a stripped name is stripped",
    user: 'model = "m"\n[[hooks.PreToolUse]]\ncommand = "x"\n',
    seat: `model = "m"\n\n${OFF}`,
  },
  {
    name: "a flag is switched off in [features], not in the array table after it",
    user: '[features]\nmulti_agent = true\nweb = true\n[[x]]\nmulti_agent = "mine"\n',
    seat: '[features]\nmulti_agent = false\nweb = true\n\n[[x]]\nmulti_agent = "mine"\n',
  },
  {
    name: "a stripped table written with dotted keys or inline is stripped",
    user: 'mcp_servers.github.command = "gh"\nhooks = { Stop = [{ command = "x" }] }\nmodel = "m"\n',
    seat: `model = "m"\n\n${OFF}`,
  },
  {
    name: "a header with a trailing comment is still a header",
    user: '[mcp_servers.x] # work\ncommand = "a"\n[keep] # mine\nk = 1\n',
    seat: `[keep]\nk = 1\n\n${OFF}`,
  },
  {
    name: "a stripped key goes at the top only, however many lines it takes",
    user: 'notify = [\n  "say",\n  "done",\n]\nmodel = "m"\n[[x]]\nnotify = "kept"\n',
    seat: `model = "m"\n\n[[x]]\nnotify = "kept"\n\n${OFF}`,
  },
  {
    name: "every other value is kept as written",
    user: 'banner = """\n[not a table]\n# not a comment\n"""\nargs = [\n  ["a", "b"],  # nested\n  "c",\n]\nwhen = 1979-05-27 07:32:00Z\npath = \'C:\\dir\'\n',
    seat: `banner = """\n[not a table]\n# not a comment\n"""\nargs = [\n  ["a", "b"],  # nested\n  "c",\n]\nwhen = 1979-05-27 07:32:00Z\npath = 'C:\\dir'\n\n${OFF}`,
  },
  {
    name: "an inline features table is switched off like any other",
    user: "features = { multi_agent = true, web = true }\n",
    seat: "[features]\nmulti_agent = false\nweb = true\n",
  },
  {
    name: "multi_agent_v2 written as a table is disabled in place",
    user: "[features.multi_agent_v2]\nenabled = true\nmax = 4\n",
    seat: "[features]\nmulti_agent = false\n\n[features.multi_agent_v2]\nenabled = false\nmax = 4\n",
    policy: { multiAgentV2Off: true },
  },
  {
    name: "the user's own skills table gives way to the room's",
    user: '[skills]\ninclude_instructions = false\n[[skills.config]]\nname = "x"\nenabled = true\n',
    seat: OFF,
  },
  {
    name: "with no config of the user's, the seat gets only the switches",
    user: "",
    seat: "[agents]\nenabled = false\n\n[features]\nmulti_agent = false\nmulti_agent_v2 = false\n",
    policy: { multiAgentV2Off: true, agentsOff: true },
  },
  {
    name: "a tool the policy turns off is off in [tools], beside the user's own tools",
    user: "[tools]\nview_image = true\n",
    seat: `[tools]\nview_image = true\n\n[tools.experimental_request_user_input]\nenabled = false\n\n${OFF}`,
    policy: { toolsOff: ["experimental_request_user_input"] },
  },
];

for (const { name, user, seat: expected, policy } of cases) {
  test(`Codex seat config: ${name}`, () => {
    assert.deepEqual(parseToml(seatConfigFor(user, policyWith(policy))), parseToml(expected + BUNDLED_OFF));
  });
}

test("a user config that is not TOML refuses the runtime and names the file", () => {
  assert.throws(
    () => seatConfigFor('model = "unclosed\n'),
    (error: Error) => error.message.includes(userConfig),
  );
});

test("a Codex runtime is rebuilt when the policy changes", () => {
  seatConfigFor('model = "m"\n');
  ensureRuntime(seat, policyWith({ featuresOff: ["multi_agent", "apps"] }));
  assert.match(readFileSync(seatConfig, "utf8"), /^apps = false$/m);
});

test("a Codex runtime is rebuilt when the user's config.toml changes", () => {
  seatConfigFor('model = "old"\n');
  writeFileSync(userConfig, 'model = "new"\n');
  ensureRuntime(seat, policyWith());
  assert.match(readFileSync(seatConfig, "utf8"), /^model = "new"$/m);
});

test("a Codex runtime is left alone when neither the policy nor the user's config changed", () => {
  seatConfigFor('model = "m"\n');
  writeFileSync(seatConfig, "# untouched\n");
  ensureRuntime(seat, policyWith());
  assert.equal(readFileSync(seatConfig, "utf8"), "# untouched\n");
});

test("a Pi seat's home takes the user's settings without their packages, extensions and skills", () => {
  installRoom(["pi-peer"]);
  const pi = { harness: "pi", role: "peer" } as const;
  writeFileSync(
    join(USER_PI, "settings.json"),
    JSON.stringify({ theme: "dark", packages: ["npm:pi-mcp-adapter", "npm:mine"], extensions: ["-builtin:mcp"] }),
  );

  ensureRuntime(pi, loadPolicy());

  // nothing of the user's may stand in for Pi's own MCP: that is where Paseo puts the room's servers
  assert.deepEqual(JSON.parse(readFileSync(join(runtimeDir(pi), "settings.json"), "utf8")), {
    theme: "dark",
    packages: [],
    extensions: [],
    skills: [skillsExcluded(join(USER_HOME, ".agents", "skills"))],
  });
});

test("a Claude seat's skill folder holds the role's skills as they are named now: a link to a skill that is gone is dropped", () => {
  ensureRuntime({ harness: "claude", role: "peer" }, loadPolicy());
  const skills = claudeSkillsDir("peer");
  symlinkSync(join(skills, "..", "no-such-skill"), join(skills, "renamed-skill"));
  ensureRuntime({ harness: "claude", role: "peer" }, loadPolicy());
  assert.deepEqual(readdirSync(skills).sort(), roleSkillNames("peer"));
  assert.ok(existsSync(join(skills, "test-audit", "SKILL.md")));
});

test("a skill several roles share is given to each role the room's map names, and to no other", () => {
  const map = JSON.parse(readFileSync(join(PLUGIN_DIR, "room", "skills", "shared.json"), "utf8")) as Record<
    string,
    unknown
  >;
  const skills = (role: string) => readdirSync(claudeSkillsDir(role)).sort();
  for (const role of ["hq", "supervisor", "lead", "peer"]) {
    ensureRuntime({ harness: "claude", role }, loadPolicy());
    for (const [skill, roles] of Object.entries(map))
      if (Array.isArray(roles))
        assert.equal(skills(role).includes(skill), roles.includes(role), `${skill} for ${role}`);
  }
  assert.deepEqual(skills("lead"), ["dual-seat", "seat-law"]);
  assert.ok(existsSync(join(claudeSkillsDir("lead"), "seat-law", "references", "room-law.md")));
});

test("a seat's home holds the room's hook while it is on: Codex's hooks.json with its trust, Pi's extension, OpenCode's plugin, and a Claude role's plugin folder the hook's plugin", () => {
  for (const [path, text] of Object.entries(claudePlugin())) {
    mkdirSync(dirname(join(HOOK_DIR, "claude", path)), { recursive: true });
    writeFileSync(join(HOOK_DIR, "claude", path), text);
  }
  const homes = (mode: "on" | "off") => {
    const policy = {
      ...policyWith(),
      pi: { shareFiles: [], shareDirs: [], settings: { extensions: [], packages: [] } },
      opencode: { shareEntries: [], config: {} },
      hook: { mode },
    } as RuntimePolicy;
    for (const harness of ["codex", "pi", "opencode"] as const) {
      rmSync(runtimeDir({ harness, role: "lead" }), { recursive: true, force: true });
      ensureRuntime({ harness, role: "lead" }, policy);
    }
    ensureRuntime({ harness: "claude", role: "lead" }, policy);
    return {
      claude: join(claudeRoleDir("lead"), "room-guard", "hooks", "hooks.json"),
      codexHooks: join(runtimeDir({ harness: "codex", role: "lead" }), "hooks.json"),
      codexConfig: readFileSync(join(runtimeDir({ harness: "codex", role: "lead" }), "config.toml"), "utf8"),
      pi: join(runtimeDir({ harness: "pi", role: "lead" }), "extensions", "room-guard.ts"),
      opencode: join(runtimeDir({ harness: "opencode", role: "lead" }), "plugins", "room-guard.ts"),
    };
  };
  writeFileSync(userConfig, "");
  const on = homes("on");
  const [hook] = JSON.parse(readFileSync(on.codexHooks, "utf8")).hooks.PreToolUse;
  // every call a seat makes asks the hook: the harness's own tools, Paseo's, the room's and a role server's
  const servers = ["mcp__paseo__create_agent", "mcp__paseo__seatwork_mail", "mcp__docs__search"];
  for (const tool of ["Bash", "apply_patch", "view_image", "web__run", "request_user_input", ...servers])
    assert.ok(
      laidGroups("codex", "lead").some((group) => selects(group.matcher, tool)),
      `Codex asks no hook at ${tool}`,
    );
  for (const tool of ["Bash", "Write", "Read", "Grep", "Glob", "WebFetch", "WebSearch", "Skill", "Monitor", ...servers])
    assert.ok(
      laidGroups("claude", "lead").some((group) => selects(group.matcher, tool)),
      `Claude asks no hook at ${tool}`,
    );
  // Codex runs the hook as laid only where its home trusts that very matcher and command
  const laid = { async: false, command: hook.hooks[0].command, timeout: hook.hooks[0].timeout, type: "command" };
  const trusted = codexHookHash({ event_name: "pre_tool_use", hooks: [laid], matcher: hook.matcher });
  assert.ok(on.codexConfig.includes(`trusted_hash = "${trusted}"`), "Codex's trust is not of the hook laid");
  // on Windows Codex runs the line in PowerShell, which calls Git's sh on the script laid in the seat's home
  if (process.platform === "win32")
    assert.equal(
      hook.hooks[0].command,
      codexWindowsCommand(
        gitShell()!,
        join(runtimeDir({ harness: "codex", role: "lead" }), "room-guard.sh").replaceAll("\\", "/"),
      ),
    );
  else assert.match(hook.hooks[0].command, /^\/bin\/sh -c '[\s\S]+' room-guard codex$/);
  // the key is a TOML string, which doubles a Windows path's backslashes
  assert.match(
    on.codexConfig,
    new RegExp(
      `\\[hooks\\.state\\."${on.codexHooks.replaceAll("\\", "\\\\").replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}:pre_tool_use:0:0"\\]\\ntrusted_hash = "sha256:[0-9a-f]{64}"`,
    ),
  );
  assert.ok(existsSync(on.pi) && existsSync(on.opencode) && existsSync(on.claude));
  const off = homes("off");
  assert.ok(!existsSync(off.codexHooks) && !existsSync(off.pi) && !existsSync(off.opencode) && !existsSync(off.claude));
  assert.doesNotMatch(off.codexConfig, /hooks\.state/);
});

test("a Claude role's hook plugin, linked by an earlier release to the hook's folder under the district's earlier name, is linked to the hook's own folder, and the earlier folder is left as it was", () => {
  const earlier = join(ROOM_HOME, "safety", "claude");
  for (const dir of [earlier, join(HOOK_DIR, "claude")])
    for (const [path, text] of Object.entries(claudePlugin())) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
  const link = join(claudeRoleDir("lead"), "room-guard");
  rmSync(link, { force: true });
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(earlier, link, "junction");
  const files = () => readdirSync(earlier, { recursive: true }).map(String).sort();
  const before = files();
  ensureRuntime({ harness: "claude", role: "lead" }, { ...policyWith(), hook: { mode: "on" } } as RuntimePolicy);
  assert.equal(realpathSync(link), realpathSync(join(HOOK_DIR, "claude")));
  assert.deepEqual(files(), before);
  assert.ok(before.length > 0);
});

test("a Codex seat's home forbids the commands its role is denied on Claude, as Codex rules beside the user's own, which are linked and never written", () => {
  const userRules = join(USER_CODEX, "rules");
  rmSync(userRules, { recursive: true, force: true });
  mkdirSync(userRules, { recursive: true });
  writeFileSync(join(userRules, "default.rules"), 'prefix_rule(pattern = ["git", "push"], decision = "prompt")\n');
  writeFileSync(userConfig, "");
  const policy = loadPolicy();
  rmSync(runtimeDir(seat), { recursive: true, force: true });
  ensureRuntime(seat, policy);
  const rules = join(runtimeDir(seat), "rules");
  assert.ok(!lstatSync(rules).isSymbolicLink(), "the rules folder is the seat's own");
  assert.ok(lstatSync(join(rules, "default.rules")).isSymbolicLink(), "the user's rules are linked");
  const room = readFileSync(join(rules, "seatwork-room.rules"), "utf8");
  for (const program of ["claude", "codex", "pi", "opencode", "paseo"])
    assert.match(
      room,
      new RegExp(
        `^prefix_rule\\(pattern = \\["${program}"\\], decision = "forbidden", justification = "[^"]+"\\)$`,
        "m",
      ),
    );
  assert.deepEqual(readdirSync(userRules), ["default.rules"], "nothing is written into the user's folder");
  rmSync(userRules, { recursive: true, force: true });
});

test("a Codex seat told nothing of the room is refused the commands its role is denied for a reason that names no room and no role", () => {
  writeFileSync(userConfig, "");
  rmSync(runtimeDir(seat), { recursive: true, force: true });
  ensureRuntime(seat, loadPolicy());
  const room = readFileSync(join(runtimeDir(seat), "rules", "seatwork-room.rules"), "utf8");
  const reasons = [...room.matchAll(/^prefix_rule\(pattern = \["([^"]+)"[^\n]*justification = "([^"]*)"\)$/gm)];
  assert.deepEqual(
    reasons.map(([, program]) => program).sort(),
    ["claude", "codex", "opencode", "paseo", "pi"],
    "a denied command is not forbidden",
  );
  for (const [, program, reason] of reasons) {
    assert.ok(reason.trim(), `${program} is refused for no reason`);
    assert.doesNotMatch(reason, new RegExp(`\\b(room|${ROLES.join("|")})\\b`, "i"), `${program}: ${reason}`);
  }
});

test("a Codex, Pi or OpenCode seat is shown the room's skills only: the user's own, nested ones too, and Codex's bundled ones are off", () => {
  installRoom(["codex-peer", "pi-peer", "opencode-peer"]);
  const mine = join(USER_HOME, ".agents", "skills");
  const home = (harness: "codex" | "pi" | "opencode") => runtimeDir({ harness, role: "peer" });
  const build = () => {
    for (const harness of ["codex", "pi", "opencode"] as const) ensureRuntime({ harness, role: "peer" }, loadPolicy());
  };
  const codexSkills = () =>
    parseToml(readFileSync(join(home("codex"), "config.toml"), "utf8")).get("skills") as TomlTable;
  writeFileSync(userConfig, "");
  try {
    build();
    assert.equal(codexSkills().get("config"), undefined);

    // a skill the user adds after the home was built reaches the next seat's config
    for (const dir of ["mine", "group/deep"]) {
      mkdirSync(join(mine, dir), { recursive: true });
      writeFileSync(join(mine, dir, "SKILL.md"), "---\nname: x\ndescription: y\n---\n");
    }
    build();

    assert.deepEqual((codexSkills().get("bundled") as TomlTable).get("enabled"), "false");
    assert.deepEqual(
      (codexSkills().get("config") as TomlTable[]).map((entry) => [entry.get("path"), entry.get("enabled")]),
      [
        [JSON.stringify(join(mine, "group", "deep", "SKILL.md")), "false"],
        [JSON.stringify(join(mine, "mine", "SKILL.md")), "false"],
      ],
    );
    assert.deepEqual(JSON.parse(readFileSync(join(home("pi"), "settings.json"), "utf8")).skills, [
      skillsExcluded(mine),
    ]);
    assert.deepEqual(JSON.parse(readFileSync(join(home("opencode"), "opencode.json"), "utf8")).permission, {
      task: "deny",
      question: "deny",
      todowrite: "deny",
      repo_clone: "deny",
      repo_overview: "deny",
      skill: { "*": "deny", "blast-radius": "allow", "test-audit": "allow" },
    });
  } finally {
    rmSync(join(USER_HOME, ".agents"), { recursive: true, force: true });
  }
});

test("a skill the room's seat adds reaches its role's seats and no other's, keeps its source, and leaves by being set aside", () => {
  installRoom(["claude-peer", "claude-lead"]);
  const base = {
    role: "peer",
    name: "flaky-retry",
    files: {
      "SKILL.md": "---\nname: flaky-retry\ndescription: A test that passes only on a retry.\n---\nFind the race.\n",
      "references/notes.md": "Notes.\n",
    },
    source: { license: "own" },
    why: "Peers retried a flaky test three times in one task",
    by: "hq-1",
  };
  assert.deepEqual(addSkill(base), { added: "peer/flaky-retry", files: ["SKILL.md", "references/notes.md"] });
  for (const role of ["peer", "lead"]) ensureRuntime({ harness: "claude", role }, loadPolicy());
  const link = join(claudeSkillsDir("peer"), "flaky-retry");
  assert.ok(existsSync(join(link, "SKILL.md")));
  assert.ok(roleSkillNames("peer").includes("flaky-retry") && !roleSkillNames("lead").includes("flaky-retry"));

  const refused = (over: Record<string, unknown>, why: RegExp) =>
    assert.throws(() => addSkill({ ...base, ...over }), why);
  refused({ name: "test-audit" }, /the room ships a skill named test-audit/);
  refused({ files: { ...base.files, "run.sh": "rm -rf ~" } }, /run\.sh: a skill holds \.md and \.txt files/);
  refused({ files: { "SKILL.md": "Find the race." } }, /opens with front matter/);
  refused({ source: { license: "MIT" } }, /names source\.repo and source\.commit/);
  refused({ role: "boss" }, /no role boss/);

  writeFileSync(join(LOCAL_SKILLS_DIR, "peer", "flaky-retry", "SKILL.md"), "changed by hand");
  assert.deepEqual(
    listSkills().map(({ skill, intact, source, by }) => [skill, intact, source.license, by]),
    [["peer/flaky-retry", false, "own", "hq-1"]],
  );
  removeSkill("peer", "flaky-retry");
  ensureRuntime({ harness: "claude", role: "peer" }, loadPolicy());
  assert.ok(!existsSync(link));
  assert.deepEqual(listSkills(), []);
  assert.equal(readdirSync(join(LOCAL_SKILLS_DIR, "removed")).length, 1);
});

test("a skill the room's seat adds with Windows line ends is kept and handed with LF ones, its record intact", () => {
  installRoom(["claude-peer"]);
  const lf = "---\nname: crlf-notes\ndescription: Notes kept as Windows wrote them.\n---\nRead them.\n";
  addSkill({
    role: "peer",
    name: "crlf-notes",
    files: { "SKILL.md": `\uFEFF${lf.replace(/\n/g, "\r\n")}` },
    source: { license: "own" },
    why: "a skill pasted from a file a Windows checkout wrote",
    by: "hq-1",
  });
  try {
    assert.equal(readFileSync(join(LOCAL_SKILLS_DIR, "peer", "crlf-notes", "SKILL.md"), "utf8"), lf);
    assert.deepEqual(
      listSkills().map(({ skill, intact }) => [skill, intact]),
      [["peer/crlf-notes", true]],
    );
  } finally {
    removeSkill("peer", "crlf-notes");
  }
});

test("a turn's skill loads are read each agent CLI's way: Claude's and OpenCode's skill tools, a SKILL.md Codex reads in a shell or Pi reads", () => {
  const done = "completed" as const;
  assert.deepEqual(
    skillsLoaded([
      { kind: "tool", name: "Skill", label: "test-audit", status: done },
      { kind: "tool", name: "skill", label: "lenses", status: done },
      {
        kind: "shell",
        command: "sed -n 1,80p /h/runtimes/codex/peer/skills/blast-radius/SKILL.md",
        exitCode: 0,
        output: "",
        status: done,
      },
      { kind: "read", path: "/h/runtimes/pi/lead/skills/seat-law/SKILL.md" },
      { kind: "read", path: "/repo/src/SKILL.mdx" },
      { kind: "tool", name: "Read", label: "SKILL.md", status: done },
    ]),
    ["blast-radius", "lenses", "seat-law", "test-audit"],
  );
});

test("a Claude seat's skill loaded by the name its plugin lists counts as the room's skill, not as one it never loaded", () => {
  assert.deepEqual(skillsLoaded([{ kind: "tool", name: "Skill", label: "room:seat-law", status: "completed" }]), [
    "seat-law",
  ]);
});

test("a Codex seat's home holds its folder at the policy's trust, under the one key Codex looks it up by first, however the user's own config quotes that folder", () => {
  const folder = join(USER_HOME, "trusted-folder");
  mkdirSync(folder, { recursive: true });
  // the key as Codex writes a folder it trusted itself: its real path, on Windows in lower case and as a literal string
  const key = codexTrustKey(realpathSync.native(folder));
  seatConfigFor(`[projects.'${key}']\ntrust_level = "untrusted"\n`);
  const held = () =>
    [...(parseToml(readFileSync(seatConfig, "utf8")).get("projects") as TomlTable)]
      .filter(([quoted]) => keyText(quoted) === key)
      .map(([, entry]) => (entry as TomlTable).get("trust_level"));
  trustSeatFolder(seat, folder, "trusted");
  assert.deepEqual(held(), ['"trusted"'], "Codex refuses a config naming one folder twice");
  trustSeatFolder(seat, folder, "untrusted");
  assert.deepEqual(held(), ['"untrusted"']);
  assert.throws(() => trustSeatFolder(seat, folder, "full"), /codex\.runtime\.projectTrust/);
  // Windows: Codex compares a folder's key in lower case, its real path without the long-path prefix
  assert.equal(codexTrustKey("\\\\?\\D:\\Work\\My Project", "win32"), "d:\\work\\my project");
  assert.equal(codexTrustKey("D:\\Work\\Proj", "win32"), "d:\\work\\proj");
  assert.equal(codexTrustKey("/home/u/Proj", "linux"), "/home/u/Proj");
});

test("the room's hook is laid once in the home an ACP agent's seats share, in the file its profile names in the home's own config, a line per event its server runs through a shell; with the hook off a file laid before is emptied", () => {
  installRoom([]);
  const policy = loadPolicy();
  const lead = parseSeat("agy-lead")!;
  const home = ensureRuntime(lead, policy)!;
  assert.equal(ensureRuntime(parseSeat("agy-peer")!, policy), home);
  const folder = join(home, "config");
  const file = join(folder, "hooks.json");
  const laid = JSON.parse(readFileSync(file, "utf8"))["room-guard"];
  assert.equal(laid.PreToolUse.length, 1);
  assert.equal(laid.PreInvocation.length, 1);
  const lines = [laid.PreToolUse[0].hooks[0].command, laid.PreInvocation[0].command];
  const silent = ['{"decision":"allow"}', "{}"];
  if (process.platform === "win32") {
    const windows = { sh: gitShell()!, script: join(folder, "room-guard.sh") };
    assert.deepEqual(
      lines,
      silent.map((one) => acpHookCommand("agy", one, windows)),
    );
  } else
    assert.deepEqual(
      lines,
      silent.map((one) => `/bin/sh -c '${acpGateScript().replace(/'/g, "'\\''")}' room-guard agy '${one}'`),
    );

  ensureRuntime(lead, { ...policy, hook: { mode: "off" } });
  assert.equal(readFileSync(file, "utf8"), "{}\n");
  rmSync(file);
  ensureRuntime(lead, { ...policy, hook: { mode: "off" } });
  assert.ok(!existsSync(file), "a hooks file was written for a room with the hook off");
});
