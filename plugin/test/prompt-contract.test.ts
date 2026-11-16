import { installRoom, PLUGIN_DIR, PROJECT, registerProject, ROOM_HOME, secondFamily, USER_HOME } from "./support/room";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { envFor, roleSkillNames, runtimeDir } from "../server/orchestration/runtimes";
import { parseToml } from "../server/toml";
import { toolNamesOf } from "../server/room/tool-table";
import assert from "node:assert/strict";
import { before, test } from "node:test";
import signals from "../shared/signals.json";
import tools from "../shared/tools.json";
import PASEO_TOOLS from "../shared/paseo-tools.json";
import { inRoom, narrates, readByPerson, ROLES, ROOM_PROJECT } from "../shared/workflow";
import { HARNESSES, knownSpecs, rolePrompt } from "../server/orchestration/seats";
import { loadPolicy } from "../server/policy";
import { PROJECT_FILES } from "../server/paths";
import { launch } from "../server/room/launch";

/** What a seat is told holds: every placeholder filled, every room tool real, every skill named its own. */

before(() => installRoom(["claude-hq", "claude-supervisor", "claude-lead", "claude-peer"]));

const params = () => loadPolicy().room.params;
// each prompt with the room's decisions off, as a room starts, and on
const prompts = () =>
  [false, true].flatMap((decisions) => [
    ...ROLES.flatMap((role) =>
      HARNESSES.map((harness) => ({
        role,
        harness: `${harness}, decisions ${decisions ? "on" : "off"}`,
        text: rolePrompt(role, { harness, params: params(), decisions }),
      })),
    ),
    // each spec sheet, as a seat of every role started on it with its reviews folder reads it
    ...knownSpecs().flatMap((spec) =>
      ROLES.map((role) => ({
        role,
        harness: `claude on the ${spec} spec, decisions ${decisions ? "on" : "off"}`,
        text: rolePrompt(role, { harness: "claude", spec, params: params(), reviews: "/home/ann/reviews", decisions }),
      })),
    ),
  ]);

const given = toolNamesOf;

test("every role's prompt on every agent CLI is filled in and names only the room's real tools", () => {
  const known = new Set(Object.keys(tools.tools));
  for (const { role, harness, text } of prompts()) {
    assert.doesNotMatch(text, /\{\{/, `${role} on ${harness}`);
    for (const [name] of text.matchAll(/\bseatwork_[a-z_]+\b/g)) {
      assert.ok(known.has(name), `${role} on ${harness} names ${name}, which the room does not serve`);
      assert.ok(given(role).includes(name), `${role} is told of ${name}, which its seat is not given`);
    }
  }
});

test("a role's prompt names only the Paseo tools its role is given", () => {
  const { allow } = JSON.parse(readFileSync(join(ROOM_HOME, "policy.json"), "utf8")).paseoTools as {
    allow: Record<string, string[]>;
  };
  for (const { role, harness, text } of prompts())
    for (const name of PASEO_TOOLS.tools) {
      // a name without an underscore, such as speak, counts only in backticks, where it is a tool and not a word
      const named = name.includes("_") ? new RegExp(`\\b${name}\\b`) : new RegExp(`\`${name}\``);
      if (named.test(text))
        assert.ok(
          allow[role]?.includes(name),
          `${role} on ${harness} is told of ${name}, a Paseo tool it is not given`,
        );
    }
});

test("a role only a person reads is told how to put a question on that person's list, and no other role may", () => {
  assert.ok(ROLES.some(readByPerson), "some role is read by a person alone");
  for (const { role, harness, text } of prompts())
    if (readByPerson(role)) assert.match(text, /\bseatwork_owner\b/, `${role} on ${harness}`);
    else assert.ok(!given(role).includes("seatwork_owner"), role);
});

test("a role's prompt names as a skill only one that role is given, so a skill gone from the room is named by no prompt", () => {
  const shipped = new Set(
    (readdirSync(join(PLUGIN_DIR, "room", "skills"), { recursive: true }) as string[])
      .filter((path) => basename(path) === "SKILL.md")
      .map((path) => basename(dirname(path))),
  );
  assert.ok(shipped.size > 0, "the room ships skills");
  for (const role of ROLES) {
    const own = new Set(roleSkillNames(role));
    const text = rolePrompt(role, { harness: "claude", params: params(), decisions: true });
    for (const [, name] of text.matchAll(/`([a-z][a-z-]*)` skill\b/g))
      assert.ok(own.has(name), `the ${role} prompt names the ${name} skill, which the ${role} is not given`);
    // lint: a skill the room ships is named as one, so the check above reads it
    for (const [, name] of text.matchAll(/`([a-z][a-z-]*)`(?! skill\b)/g))
      assert.ok(!shipped.has(name), `the ${role} prompt names ${name} without calling it a skill`);
  }
});

/** The text of every file under a folder of the plugin whose name ends in `suffix`, keyed by its path. */
const filesUnder = (folder: string, suffix: string): [string, string][] =>
  (readdirSync(join(PLUGIN_DIR, folder), { recursive: true }) as string[])
    .filter((path) => path.endsWith(suffix))
    .map((path) => [join(folder, path), readFileSync(join(PLUGIN_DIR, folder, path), "utf8")]);

test("lint: every notice or line name a prompt, skill or spec quotes is one shared/signals.json lists", () => {
  const listed = new Set([...signals.signals, ...signals.room, ...signals.notices].map((row) => row.name));
  const texts: [string, string][] = [
    ...ROLES.map((role): [string, string] => [
      role,
      rolePrompt(role, { harness: "claude", params: params(), decisions: true }),
    ]),
    ...filesUnder("room/skills", ".md"),
    ...filesUnder("room/specs", ".md"),
  ];
  for (const [where, text] of texts)
    for (const [, name] of text.matchAll(/`([A-Z][A-Z_ -]*[A-Z])(?: #n)?:`/g))
      assert.ok(listed.has(name), `${where} quotes ${name}, which shared/signals.json does not list`);
});

test("the specs the Lead may open all have a sheet, and a seat on a spec the room lacks is refused with the ones it has", async () => {
  const lead = rolePrompt("lead", { harness: "claude", params: params(), decisions: true });
  const named = /the spec ((?:`[a-z-]+`(?:, | or )?)+)/.exec(lead)?.[1] ?? "";
  const specs = [...named.matchAll(/`([a-z-]+)`/g)].map((m) => m[1]);
  assert.ok(specs.length > 0, "the Lead's prompt names its specs");
  for (const spec of specs) assert.ok(knownSpecs().includes(spec), spec);

  await assert.rejects(
    launch(
      { provider: "claude-peer", cwd: PROJECT, title: "[Peer] the cache", spec: "research" },
      loadPolicy(),
      () => {},
    ),
    // each name as a word: "research" holds "search" and "arch"
    (error: Error) => ["research", ...knownSpecs()].every((spec) => new RegExp(`\\b${spec}\\b`).test(error.message)),
  );
  for (const spec of knownSpecs()) {
    const ok = await launch(
      { provider: "claude-peer", cwd: PROJECT, title: "[Peer] the cache", spec },
      loadPolicy(),
      () => {},
    );
    const sheet = readFileSync(join(PLUGIN_DIR, "room", "specs", `${spec}.md`), "utf8")
      .replace(/\r\n/g, "\n")
      .trim();
    for (const part of sheet.split(/\{\{[a-z_]+\}\}/))
      assert.ok(ok.systemPrompt.includes(part), `a ${spec} seat is given its sheet`);
  }
});

test("the room's instruction files reach a Claude and a Codex seat, a file of the user's only when listed, a Codex seat its project's own AGENTS.md, and a Claude seat loads none of the user's settings", async () => {
  const providers = ["claude-peer", "codex-peer"];
  installRoom(providers);
  secondFamily();
  writeFileSync(join(ROOM_HOME, "AGENTS.md"), "ROOM-RULE: a commit names its issue.");
  mkdirSync(join(USER_HOME, "notes"), { recursive: true });
  writeFileSync(join(USER_HOME, "notes", "rules.md"), "LISTED-RULE: run the linter.");
  const start = (provider: string, policy = loadPolicy()) =>
    launch({ provider, cwd: PROJECT, title: "[Peer] the cache" }, policy, () => {});
  for (const provider of providers) {
    const text = (await start(provider)).systemPrompt;
    assert.match(text, /ROOM-RULE/, provider);
    assert.doesNotMatch(text, /LISTED-RULE/, provider);
  }
  // Claude Code reads ~/.claude's settings and hooks only from the "user" setting source
  const sources = (await start("claude-peer")).claude?.args["setting-sources"];
  assert.equal(typeof sources, "string", "a Claude seat names its setting sources, else Claude Code loads them all");
  assert.ok(!sources!.split(",").includes("user"), `a Claude seat loads ${sources}`);
  assert.equal(existsSync(join(runtimeDir({ harness: "codex", role: "peer" }), "AGENTS.md")), false);
  // Claude Code reads a CLAUDE.md in each folder from the seat's up to the root, ~/.claude/CLAUDE.md among them, whatever the setting sources
  assert.equal(envFor({ harness: "claude", role: "hq" }, loadPolicy()).CLAUDE_CODE_DISABLE_CLAUDE_MDS, "1");
  // Codex reads its project's AGENTS.md from the git root down to the seat's folder, as it does for the user
  const codex = readFileSync(join(runtimeDir({ harness: "codex", role: "peer" }), "config.toml"), "utf8");
  assert.notEqual(parseToml(codex).get("project_doc_max_bytes"), "0");
  const listed = loadPolicy();
  listed.room.instructions = ["AGENTS.md", "~/notes/rules.md"];
  assert.match((await start("codex-peer", listed)).systemPrompt, /ROOM-RULE[\s\S]*LISTED-RULE/);
});

test("a seat whose agent CLI reads no AGENTS.md itself, a Claude seat or a Codex seat started untrusted, is handed its project's, from the git root down to its folder, and nothing above; a Codex seat in the folder it trusts, as the room starts it, reads them itself and is not handed them again, and the narrator gets none", async (t) => {
  t.after(() => rmSync(join(ROOM_HOME, "projects.json"), { force: true }));
  installRoom(HARNESSES.flatMap((harness) => ROLES.map((role) => `${harness}-${role}`)));
  secondFamily();
  const root = join(USER_HOME, "work", "app");
  mkdirSync(join(root, ".git"), { recursive: true });
  mkdirSync(join(root, "sub"), { recursive: true });
  writeFileSync(join(USER_HOME, "work", "AGENTS.md"), "ABOVE-RULE: never read.");
  writeFileSync(join(root, "AGENTS.md"), "ROOT-RULE: run the tests.\n@imported.md");
  writeFileSync(join(root, "imported.md"), "IMPORTED-RULE: never read.");
  writeFileSync(join(root, "sub", "AGENTS.md"), "SUB-RULE: keep the cache warm.");
  const start = (provider: string, cwd: string, policy = loadPolicy()) =>
    launch({ provider, cwd, title: "[Peer] the cache" }, policy, () => {});
  const untrusting = loadPolicy();
  untrusting.codex = { ...untrusting.codex, projectTrust: "untrusted" };
  for (const [provider, policy] of [
    ["claude-peer", loadPolicy()],
    ["codex-peer", untrusting],
  ] as const) {
    const told = (await start(provider, join(root, "sub"), policy)).systemPrompt;
    assert.match(told, /ROOT-RULE[\s\S]*SUB-RULE/, provider);
    assert.doesNotMatch(told, /ABOVE-RULE|IMPORTED-RULE/, provider);
  }
  // Codex reads them itself in a folder it trusts
  assert.doesNotMatch((await start("codex-peer", join(root, "sub"))).systemPrompt, /ROOT-RULE|SUB-RULE/);
  const narrator = ROLES.find((role) => narrates(role))!;
  // a narrator on an agent CLI that reads no AGENTS.md itself, by the project's own model table
  const models = JSON.parse(readFileSync(join(PLUGIN_DIR, "room", "models.json"), "utf8"));
  models.seats[narrator].provider = `claude-${narrator}/claude-haiku-5-5`;
  const home = registerProject(root, "app", { [PROJECT_FILES.settings]: JSON.stringify({ models }) });
  const cwd = join(home, PROJECT_FILES.timeline);
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, "AGENTS.md"), "NARRATOR-RULE: never read.");
  const told = (await start(`claude-${narrator}`, cwd)).systemPrompt;
  assert.doesNotMatch(told, /ROOT-RULE|SUB-RULE|NARRATOR-RULE/);
});

test("every seat but the narrator, a Peer told nothing of the room included, is told once that it is an AI model, not a person", async () => {
  const roles = ROLES.filter((role) => !narrates(role));
  installRoom(roles.map((role) => `claude-${role}`));
  for (const role of roles) {
    const cwd = inRoom(role) ? join(ROOM_HOME, ROOM_PROJECT) : PROJECT;
    const seat = { provider: `claude-${role}`, cwd, title: `[${role}] the cache` };
    const text = (await launch(seat, loadPolicy(), () => {})).systemPrompt;
    assert.equal(text.split("You are an AI model, not a person.").length - 1, 1, role);
  }
});
