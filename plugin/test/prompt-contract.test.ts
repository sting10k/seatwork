import { installRoom, PLUGIN_DIR, PROJECT, registerProject, ROOM_HOME, secondFamily, USER_HOME } from "./support/room";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { envFor, roleSkillNames, runtimeDir } from "../server/orchestration/runtimes";
import { parseToml } from "../server/toml";
import { toolNamesOf, toolsOf, type ToolSwitches } from "../server/room/tool-table";
import assert from "node:assert/strict";
import { before, test } from "node:test";
import signals from "../shared/signals.json";
import tools from "../shared/tools.json";
import PASEO_TOOLS from "../shared/paseo-tools.json";
import { inRoom, narrates, readByPerson, ROLES, ROOM_PROJECT } from "../shared/workflow";
import { HARNESSES, knownSpecs, rolePrompt } from "../server/orchestration/seats";
import { loadPolicy } from "../server/policy";
import { loadModels, promptVars } from "../server/orchestration/models";
import { SIGNAL_VARS } from "../shared/signal-words";
import { KNOWLEDGE_VARS } from "../shared/knowledge-words";
import { PROJECT_FILES } from "../server/paths";
import { launch } from "../server/room/launch";

/** What a seat is told holds: every placeholder filled, every room tool real, every skill named its own. */

before(() => installRoom(["claude-hq", "claude-supervisor", "claude-lead", "claude-peer"]));

const params = () => loadPolicy().room.params;
// every pair of the switched tools, each off and on, as a project may set them
const SWITCHES: ToolSwitches[] = [false, true].flatMap((knowledge) =>
  [false, true].map((decisions) => ({ knowledge, decisions })),
);
const said = (switches: ToolSwitches) =>
  `knowledge ${switches.knowledge ? "on" : "off"}, decisions ${switches.decisions ? "on" : "off"}`;
// each prompt with each pair of switches
const prompts = () =>
  SWITCHES.flatMap((switches) => [
    ...ROLES.flatMap((role) =>
      HARNESSES.map((harness) => ({
        role,
        switches,
        harness: `${harness}, ${said(switches)}`,
        text: rolePrompt(role, { harness, agent: undefined, params: params(), ...switches }),
      })),
    ),
    // each spec sheet, as a seat of every role started on it with its reviews folder reads it
    ...knownSpecs().flatMap((spec) =>
      ROLES.map((role) => ({
        role,
        switches,
        harness: `claude on the ${spec} spec, ${said(switches)}`,
        text: rolePrompt(role, {
          harness: "claude",
          agent: undefined,
          spec,
          params: params(),
          reviews: "/home/ann/reviews",
          ...switches,
        }),
      })),
    ),
  ]);

const given = toolNamesOf;

// the text of each role's room tools, with each pair of switches
const toolTexts = () =>
  SWITCHES.flatMap((switches) =>
    ROLES.map((role) => ({
      role,
      switches,
      where: `${role}'s room tools, ${said(switches)}`,
      text: JSON.stringify(toolsOf(role, switches)),
    })),
  );

test("every role's prompt on every agent CLI is filled in and names only the room's real tools", () => {
  const known = new Set(Object.keys(tools.tools));
  for (const { role, switches, harness, text } of prompts()) {
    assert.doesNotMatch(text, /\{\{/, `${role} on ${harness}`);
    for (const [name] of text.matchAll(/\bseatwork_[a-z_]+\b/g)) {
      assert.ok(known.has(name), `${role} on ${harness} names ${name}, which the room does not serve`);
      assert.ok(
        given(role, switches).includes(name),
        `${role} on ${harness} is told of ${name}, which its seat is not given`,
      );
    }
  }
});

test("the alternatives a role's prompt names are its row's other seats, each by its provider alone, the first not among them", () => {
  const table = JSON.parse(readFileSync(join(PLUGIN_DIR, "room", "models.json"), "utf8")) as {
    seats: Record<string, { provider: string; alternatives?: { provider: string }[] }>;
  };
  const vars = promptVars(loadModels(), params());
  const rows = Object.entries(table.seats).filter(([, seat]) => seat.alternatives?.length);
  assert.ok(rows.length > 0, "the room's table lists no other seat");
  for (const [role, seat] of rows)
    assert.equal(vars[`${role}_alternatives`], seat.alternatives!.map((one) => `\`${one.provider}\``).join(", "), role);
});

test("a role's prompt and its room tools' texts name only the Paseo tools its role is given", () => {
  const { allow } = JSON.parse(readFileSync(join(ROOM_HOME, "policy.json"), "utf8")).paseoTools as {
    allow: Record<string, string[]>;
  };
  const texts = [
    ...prompts().map(({ role, harness, text }) => ({ role, where: `${role} on ${harness}`, text })),
    ...toolTexts(),
  ];
  for (const { role, where, text } of texts)
    for (const name of PASEO_TOOLS.tools) {
      // a name without an underscore, such as speak, counts only in backticks, where it is a tool and not a word
      const named = name.includes("_") ? new RegExp(`\\b${name}\\b`) : new RegExp(`\`${name}\``);
      if (named.test(text))
        assert.ok(allow[role]?.includes(name), `${where} name ${name}, a Paseo tool the ${role} is not given`);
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
    const text = rolePrompt(role, {
      harness: "claude",
      agent: undefined,
      params: params(),
      knowledge: true,
      decisions: true,
    });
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

test("lint: every notice, line name or room word a prompt, skill, spec or room tool's text quotes is one shared/signals.json lists, or one its own table defines", () => {
  const listed = new Set([...signals.signals, ...signals.room, ...signals.notices].map((row) => row.name));
  const texts: [string, string][] = [
    ...ROLES.map((role): [string, string] => [
      role,
      rolePrompt(role, { harness: "claude", agent: undefined, params: params(), knowledge: true, decisions: true }),
    ]),
    ...filesUnder("room/skills", ".md"),
    ...filesUnder("room/specs", ".md"),
    ...toolTexts().map(({ where, text }): [string, string] => [where, text]),
  ];
  for (const [where, text] of texts) {
    // a word a text names in the first cell of its own table rows, as a skill's classes, is that text's own
    const defined = new Set([...text.matchAll(/^\| `([A-Z][A-Z_]*)` \|/gm)].map(([, word]) => word));
    for (const [, name] of text.matchAll(/`([A-Z][A-Z_ -]*[A-Z])(?: #n)?:`/g))
      assert.ok(listed.has(name), `${where} quotes ${name}, which shared/signals.json does not list`);
    for (const [, name] of text.matchAll(/`([A-Z][A-Z_ -]*[A-Z])`/g))
      assert.ok(
        listed.has(name) || defined.has(name),
        `${where} quotes ${name}, which shared/signals.json does not list`,
      );
  }
});

test("an argument or action a prompt or skill quotes after a room tool's name is one that tool takes", () => {
  // every name and enum word anywhere in each room tool's schema, as every role is shown it with the room's decisions on
  const takes = new Map<string, { names: Set<string>; words: Map<string, Set<string>> }>();
  type Field = { enum?: string[]; items?: Field; anyOf?: Field[]; oneOf?: Field[]; properties?: Record<string, Field> };
  // the words a field takes, a list's items and each of its alternatives included
  const wordsOf = (field: Field | undefined): string[] =>
    field
      ? [
          ...(field.enum ?? []),
          ...wordsOf(field.items),
          ...[...(field.anyOf ?? []), ...(field.oneOf ?? [])].flatMap(wordsOf),
        ]
      : [];
  const walk = (schema: Field | undefined, into: { names: Set<string>; words: Map<string, Set<string>> }) => {
    if (!schema) return;
    for (const [name, field] of Object.entries(schema.properties ?? {})) {
      into.names.add(name);
      into.words.set(name, new Set([...(into.words.get(name) ?? []), ...wordsOf(field)]));
      walk(field, into);
    }
    for (const one of [schema.items, ...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]) walk(one, into);
  };
  for (const role of ROLES)
    for (const tool of toolsOf(role, { knowledge: true, decisions: true })) {
      const into = takes.get(tool.name) ?? { names: new Set<string>(), words: new Map<string, Set<string>>() };
      takes.set(tool.name, into);
      walk(tool.inputSchema as Field, into);
    }
  const texts: [string, string][] = [
    ...ROLES.map((role): [string, string] => [
      role,
      rolePrompt(role, { harness: "claude", agent: undefined, params: params(), knowledge: true, decisions: true }),
    ]),
    ...filesUnder("room/skills", ".md"),
  ];
  let read = 0;
  for (const [where, text] of texts)
    for (const line of text.split("\n"))
      // what follows a tool's name, up to the next tool's, is read as that tool's
      for (const part of line.split(/(?=`seatwork_[a-z_]+`)/)) {
        const tool = /^`(seatwork_[a-z_]+)`/.exec(part);
        const own = tool && takes.get(tool[1]);
        if (!tool || !own) continue;
        const every = new Set([...own.names, ...[...own.words.values()].flatMap((words) => [...words])]);
        for (const [, quoted] of part.slice(tool[0].length).matchAll(/`([^`]+)`/g)) {
          const pair = /^([a-z_]+): (.+)$/.exec(quoted);
          if (pair) {
            const words = own.words.get(pair[1]);
            assert.ok(own.names.has(pair[1]), `${where} quotes ${quoted} for ${tool[1]}, which takes no ${pair[1]}`);
            // a list is read word by word
            for (const word of pair[2].replace(/[[\]"]/g, "").split(/,\s*/))
              assert.ok(
                !words?.size || words.has(word),
                `${where} quotes ${quoted} for ${tool[1]}, whose ${pair[1]} takes no ${word}`,
              );
            read += 1;
          } else if (/^[a-z_]+$/.test(quoted)) {
            assert.ok(
              every.has(quoted),
              `${where} quotes ${quoted} for ${tool[1]}, which takes no such argument or word`,
            );
            read += 1;
          }
        }
      }
  assert.ok(read > 0, "the prompts and skills quote arguments of the room's tools");
});

test("a skill names as many of the room's laws as the room's page lists", () => {
  const laws = readFileSync(join(PLUGIN_DIR, "room", "harness", "room.md"), "utf8").match(/^\d+\. \*\*/gm)?.length;
  assert.ok(laws, "the room's page lists its laws");
  const counts = filesUnder("room/skills", ".md").flatMap(([where, text]) =>
    [...text.matchAll(/\b(\d+) laws\b/g)].map(([, count]) => [where, Number(count)] as const),
  );
  assert.ok(counts.length > 0, "a skill names the room's laws by their number");
  for (const [where, count] of counts) assert.equal(count, laws, `${where} names ${count} laws`);
});

test("a room word's placeholder is no other variable's name, so a word added to shared/signals.json changes no prompt but where its own placeholder stands", () => {
  const words = [...signals.signals, ...signals.room, ...signals.notices].map((row) => row.name);
  assert.equal(Object.keys(SIGNAL_VARS).length, words.length, "two of the room's words share one placeholder");
  const others = new Set([...Object.keys(promptVars(loadModels(), params())), ...Object.keys(KNOWLEDGE_VARS)]);
  assert.deepEqual(
    Object.keys(SIGNAL_VARS).filter((name) => others.has(name)),
    [],
    "a room word's placeholder is also a model's, the policy's or the knowledge tool's",
  );
});

test("the specs the Lead may open all have a sheet, and a seat on a spec the room lacks is refused with the ones it has", async () => {
  const lead = rolePrompt("lead", {
    harness: "claude",
    agent: undefined,
    params: params(),
    knowledge: true,
    decisions: true,
  });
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
