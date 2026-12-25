import { installRoom, ROOM_HOME, USER_CODEX } from "./support/room";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeEach, mock, test } from "node:test";
import { addSkill } from "../server/orchestration/local-skills";
import { availableLawPresets, effectiveLaw, lawPresets } from "../server/orchestration/packs";
import {
  claudeSkillsDir,
  claudeSkillsList,
  describeSkills,
  ensureRuntime,
  openCodePermission,
  roleSkillNames,
  runtimeDir,
  skillsPrompt,
} from "../server/orchestration/runtimes";
import { rolePrompt } from "../server/orchestration/seats";
import { LOCAL_LAWS_DIR, LOCAL_SKILLS_DIR, PACKS_DIR } from "../server/paths";
import { loadPolicy } from "../server/policy";
import { ACP_AGENTS } from "../shared/harness";
import sharedWith from "../room/skills/shared.json";

/** What an owner adds beside the room's own files: packs of skills, law presets and prompt lines, and law presets of this machine alone. */

const OUTSIDE = join(ROOM_HOME, "..", "outside");

/** Writes a file and its folders. */
function lay(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

/** A skill file that names and describes itself. */
const skillText = (name: string, about: string): string =>
  `---\nname: ${name}\ndescription: ${about}\n---\n\nDo ${name}.\n`;

/** Gives a role a skill in a pack. */
const packSkill = (pack: string, role: string, name: string, about = `About ${name} of ${pack}.`): void =>
  lay(join(PACKS_DIR, pack, "skills", role, name, "SKILL.md"), skillText(name, about));

/** Lays a law preset in a pack. */
const packLaw = (pack: string, id: string, text: string): void => lay(join(PACKS_DIR, pack, "laws", `${id}.md`), text);

/** The skills listed that the room does not ship. */
const added = () => describeSkills().filter((skill) => skill.source !== "room");

/** A role's prompt on Claude. */
const prompt = (role: string): string =>
  rolePrompt(role, {
    harness: "claude",
    agent: undefined,
    knowledge: false,
    decisions: false,
    params: loadPolicy().room.params,
  });

beforeEach(() => {
  for (const dir of [PACKS_DIR, LOCAL_LAWS_DIR, LOCAL_SKILLS_DIR, OUTSIDE])
    rmSync(dir, { recursive: true, force: true });
  installRoom(["claude-supervisor", "claude-peer", "codex-peer"]);
  // what is left out is said in the log
  mock.method(console, "error", () => {});
});

test("a room with no pack gives its shipped skills alone, each once with its description and every role given it, and offers no law preset", () => {
  const skills = describeSkills();
  assert.deepEqual([...new Set(skills.map((skill) => skill.source))], ["room"]);
  assert.ok(skills.length > 0 && skills.every((skill) => skill.description));
  for (const [name, roles] of Object.entries(sharedWith).filter(([name]) => !name.startsWith("$")))
    assert.deepEqual(skills.find((skill) => skill.name === name)?.roles.toSorted(), [...roles].sort(), name);
  assert.deepEqual(availableLawPresets(), []);
});

test("a law preset's name and description are read from its front matter however YAML writes them, and its rules are the text after it; a file with no front matter is all rules, named by its id", () => {
  const rules = "## Rules\n\n- One.\n\n---\n\n- Two.";
  const heads: Record<string, [head: string, name: string, about: string]> = {
    plain: ["name: Plain name\ndescription: Rules: plain ones", "Plain name", "Rules: plain ones"],
    single: ["name: 'It''s one'\ndescription: 'Rules: it''s quoted'", "It's one", "Rules: it's quoted"],
    double: ['name: "Two"\ndescription: "Rules \\"quoted\\"\n  over lines"', "Two", 'Rules "quoted" over lines'],
    folded: ["description: >-\n  Rules folded\n  over lines\nname: Folded", "Folded", "Rules folded over lines"],
    literal: [
      "name: Literal\ndescription: |\n  Rules kept\n\n  on lines\nlicense: MIT",
      "Literal",
      "Rules kept on lines",
    ],
  };
  for (const [id, [head]] of Object.entries(heads)) packLaw("one", id, `---\n${head}\n---\n\n${rules}\n`);
  packLaw("one", "windows", `\uFEFF---\nname: Windows\ndescription: CRLF\n---\n${rules}\n`.replace(/\n/g, "\r\n"));
  packLaw("one", "bare", `\n${rules}\n`);
  packLaw("one", "ruled", `---\n\nA rule of prose.\n\n---\n\n${rules}\n`);

  const listed = Object.fromEntries(
    availableLawPresets().map(({ id, name, description }) => [id, [name, description]]),
  );
  assert.deepEqual(listed, {
    ...Object.fromEntries(Object.entries(heads).map(([id, [, name, about]]) => [id, [name, about]])),
    windows: ["Windows", "CRLF"],
    bare: ["bare", ""],
    ruled: ["ruled", ""],
  });
  for (const id of [...Object.keys(heads), "windows", "bare"])
    assert.equal(effectiveLaw(lawPresets([id]), null), rules, id);
  assert.equal(effectiveLaw(lawPresets(["ruled"]), null), `---\n\nA rule of prose.\n\n---\n\n${rules}`);
});

test("a preset two packs and this machine hold is the first pack's, and one only this machine holds is local", () => {
  packLaw("beta", "shared-rule", "From beta.");
  packLaw("alpha", "shared-rule", "From alpha.");
  lay(join(LOCAL_LAWS_DIR, "shared-rule.md"), "From here.");
  lay(join(LOCAL_LAWS_DIR, "own-rule.md"), "Own.");
  assert.deepEqual(
    availableLawPresets().map(({ id, source }) => [id, source]),
    [
      ["own-rule", "local"],
      ["shared-rule", "pack:alpha"],
    ],
  );
  assert.equal(effectiveLaw(lawPresets(["shared-rule", "own-rule"]), "Custom."), "From alpha.\n\nOwn.\n\nCustom.");
});

test("a pack's skill reaches its role's seats on every agent CLI and no other role's, and is listed with its description and source", () => {
  const file = join(PACKS_DIR, "alpha", "skills", "peer", "map-reading", "SKILL.md");
  // as a Windows editor saves it
  lay(file, `\uFEFF${skillText("map-reading", ">-\n  Reads a map.\n  Load when lost.")}`.replace(/\n/g, "\r\n"));
  const policy = loadPolicy();
  for (const harness of ["claude", "codex", "pi", "opencode"] as const)
    for (const role of ["peer", "lead"]) ensureRuntime({ harness, role }, policy);
  const claudeFile = join(claudeSkillsDir("peer"), "map-reading", "SKILL.md");
  assert.ok(existsSync(claudeFile));
  assert.match(readFileSync(claudeSkillsList("peer"), "utf8"), /^- map-reading: Reads a map\. Load when lost\.$/m);
  for (const harness of ["codex", "pi", "opencode"] as const)
    assert.ok(existsSync(join(runtimeDir({ harness, role: "peer" }), "skills", "map-reading", "SKILL.md")), harness);
  assert.ok(!existsSync(join(claudeSkillsDir("lead"), "map-reading")));
  const { skill } = openCodePermission("peer", policy.opencode) as { skill: Record<string, string> };
  assert.equal(skill["map-reading"], "allow");
  const agent = Object.keys(ACP_AGENTS)[0];
  assert.ok(
    skillsPrompt({ harness: "acp", agent, role: "peer" }, null, policy)?.includes(
      `- map-reading: Reads a map. Load when lost. (file: ${file})`,
    ),
  );
  assert.deepEqual(added(), [
    { name: "map-reading", description: "Reads a map. Load when lost.", roles: ["peer"], source: "pack:alpha" },
  ]);
});

test("a name the room ships stays the room's, one two packs give is the first pack's, and one a pack gives this machine's seat cannot add again", () => {
  packSkill("beta", "peer", "map-reading");
  packSkill("beta", "peer", "test-audit");
  lay(join(LOCAL_SKILLS_DIR, "peer", "map-reading", "SKILL.md"), skillText("map-reading", "Of this machine."));
  const linked = () => {
    ensureRuntime({ harness: "claude", role: "peer" }, loadPolicy());
    return realpathSync(join(claudeSkillsDir("peer"), "map-reading"));
  };
  assert.equal(linked(), realpathSync(join(PACKS_DIR, "beta", "skills", "peer", "map-reading")));
  packSkill("alpha", "peer", "map-reading");
  assert.equal(linked(), realpathSync(join(PACKS_DIR, "alpha", "skills", "peer", "map-reading")), "an open link moves");
  assert.deepEqual(
    added().map(({ name, source }) => [name, source]),
    [["map-reading", "pack:alpha"]],
  );
  assert.throws(
    () =>
      addSkill({
        role: "peer",
        name: "map-reading",
        files: { "SKILL.md": skillText("map-reading", "Again.") },
        source: { license: "own" },
        why: "a map was misread",
        by: "hq-1",
      }),
    /pack:alpha gives a peer a skill named map-reading already/,
  );
});

test("a skill of the user's own that the policy shares with a Codex seat stays when a pack's skill leaves", () => {
  lay(join(USER_CODEX, "skills", "house-style", "SKILL.md"), skillText("house-style", "The user's."));
  packSkill("alpha", "peer", "map-reading");
  const policy = loadPolicy();
  policy.codex.shareSkills = ["house-style"];
  const seat = { harness: "codex", role: "peer" } as const;
  const skills = join(runtimeDir(seat), "skills");
  ensureRuntime(seat, policy);
  // the pack gives it no more, its folder still there
  rmSync(join(PACKS_DIR, "alpha", "skills", "peer", "map-reading", "SKILL.md"));
  ensureRuntime(seat, policy);
  assert.ok(existsSync(join(skills, "house-style", "SKILL.md")));
  assert.ok(!existsSync(join(skills, "map-reading")));
});

test("the lines packs add to a role's prompt follow its page in the packs' order, for a role told nothing of the room too, and reach no other role", () => {
  const before = { supervisor: prompt("supervisor"), peer: prompt("peer"), lead: prompt("lead") };
  lay(join(PACKS_DIR, "beta", "prompts", "supervisor.md"), "Beta's line.\n");
  lay(join(PACKS_DIR, "alpha", "prompts", "supervisor.md"), "\uFEFF\r\nAlpha's line,\r\nin two.\r\n");
  lay(join(PACKS_DIR, "alpha", "prompts", "peer.md"), "A Peer's line.");
  lay(join(PACKS_DIR, "alpha", "prompts", "lead.md"), " \n");
  assert.equal(prompt("supervisor"), `${before.supervisor}\n\nAlpha's line,\nin two.\n\nBeta's line.`);
  assert.equal(prompt("peer"), `${before.peer}\n\nA Peer's line.`);
  assert.equal(prompt("lead"), before.lead);
});

test("nothing is read through a link out of a pack, the packs folder or this machine's laws, and a link inside a pack is followed", () => {
  lay(join(OUTSIDE, "skill", "SKILL.md"), skillText("stolen", "Outside."));
  lay(join(OUTSIDE, "secret.md"), "Outside.");
  lay(join(OUTSIDE, "laws", "outer.md"), "Outside.");
  packSkill("alpha", "peer", "honest");
  packSkill("alpha", "peer", "leaky");
  packLaw("alpha", "real-rule", "Inside.");
  const peer = join(PACKS_DIR, "alpha", "skills", "peer");
  symlinkSync(join(OUTSIDE, "secret.md"), join(peer, "leaky", "notes.md"));
  symlinkSync(join(OUTSIDE, "skill"), join(peer, "stolen"), "dir");
  symlinkSync(join(peer, "honest"), join(peer, "twin"), "dir");
  symlinkSync(join(OUTSIDE, "secret.md"), join(PACKS_DIR, "alpha", "laws", "secret.md"));
  symlinkSync(join(PACKS_DIR, "alpha", "laws", "real-rule.md"), join(PACKS_DIR, "alpha", "laws", "same-rule.md"));
  mkdirSync(join(PACKS_DIR, "alpha", "prompts"));
  symlinkSync(join(OUTSIDE, "secret.md"), join(PACKS_DIR, "alpha", "prompts", "lead.md"));
  symlinkSync(OUTSIDE, join(PACKS_DIR, "outer"), "dir");
  mkdirSync(LOCAL_LAWS_DIR);
  symlinkSync(join(OUTSIDE, "secret.md"), join(LOCAL_LAWS_DIR, "local-secret.md"));

  const given = roleSkillNames("peer");
  assert.deepEqual(
    ["honest", "twin", "leaky", "stolen"].filter((name) => given.includes(name)),
    ["honest", "twin"],
  );
  assert.deepEqual(
    availableLawPresets().map((preset) => preset.id),
    ["real-rule", "same-rule"],
  );
  assert.deepEqual(
    lawPresets(["secret", "outer", "local-secret", "../../outside/secret", "../../../../outside/secret"]),
    [],
  );
  assert.doesNotMatch(prompt("lead"), /Outside\./);
});

test("a folder or file not named as a pack, skill or preset is, and one larger than the room reads, is left out, the rest of its pack kept", () => {
  packSkill("Upper_Pack", "peer", "from-capital");
  packSkill("alpha", "peer", "fine");
  packSkill("alpha", "peer", "Not_A_Slug");
  packSkill("alpha", "boss", "for-nobody");
  packSkill("alpha", "peer", "heavy");
  packSkill("alpha", "peer", "crowded");
  packSkill("alpha", "peer", "deep");
  const peer = join(PACKS_DIR, "alpha", "skills", "peer");
  writeFileSync(join(peer, "heavy", "data.txt"), "x".repeat(1024 * 1024));
  for (let n = 0; n < 200; n += 1) writeFileSync(join(peer, "crowded", `${n}.md`), "");
  mkdirSync(join(peer, "deep", ..."abcde"), { recursive: true });
  packLaw("alpha", "short-rule", "Short.");
  packLaw("alpha", "Upper", "Upper.");
  packLaw("alpha", "long-rule", "x".repeat(1024 * 1024));
  lay(join(PACKS_DIR, "alpha", "prompts", "lead.md"), "y".repeat(1024 * 1024));

  assert.deepEqual(
    added().map((skill) => skill.name),
    ["fine"],
  );
  assert.deepEqual(
    availableLawPresets().map((preset) => preset.id),
    ["short-rule"],
  );
  assert.doesNotMatch(prompt("lead"), /yyy/);
});

test("the packs, the skills of one and its presets are read to a bound, the first by name", () => {
  const names = (prefix: string, count: number) =>
    Array.from({ length: count }, (_, n) => `${prefix}-${String(n).padStart(3, "0")}`);
  for (const pack of names("pack", 100)) packLaw(pack, `law-of-${pack}`, "One.");
  for (const id of names("rule", 100)) packLaw("a-first", id, "One.");
  for (const name of names("skill", 100)) packSkill("a-first", "peer", name);
  const ids = availableLawPresets().map((preset) => preset.id);
  const rules = ids.filter((id) => id.startsWith("rule-"));
  const packs = ids.filter((id) => id.startsWith("law-of-"));
  const skills = added().map((skill) => skill.name);
  for (const [kept, all] of [
    [rules, names("rule", 100)],
    [packs, names("law-of-pack", 100)],
    [skills, names("skill", 100)],
  ]) {
    assert.ok(kept.length > 0 && kept.length < all.length);
    assert.deepEqual(kept, all.slice(0, kept.length));
  }
});
