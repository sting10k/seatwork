import { PLUGIN_DIR, PROJECT, registerProject, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { dropSwitchesCache, roomProjectDir } from "../server/orchestration/registry";
import { PACKS_DIR } from "../server/paths";
import { loadPolicy } from "../server/policy";
import { promptMark } from "../server/room/launch";
import { pluginRoom } from "./support/plugin";
import type { TestSeat } from "./support/seats";

/** A project's law presets: what its seats read of them, how the Seatwork screen and HQ set them, and how the seats open follow a change. */

const { agents, call, client, context, seat, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "codex-peer", "codex-scribe"],
  { client: { providers: { waitForReady: async () => ({ entries: [] }) } } },
);

/** The law preset `id` of the pack `demo`, and how to take it out. */
function preset(id: string, rules: string): () => void {
  const file = join(PACKS_DIR, "demo", "laws", `${id}.md`);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `---\nname: The ${id}\ndescription: "About ${id}."\n---\n\n${rules}\n`);
  return () => rmSync(file);
}
const FIRST = "- First: every change is proved (`test-audit` applies).";
const SECOND = "- Second: one task, one commit.";

/** A registered project with this project.json and law; its folder. */
function project(name: string, settings: object, law?: string): string {
  const folder = join(PROJECT, "..", name);
  registerProject(folder, name, { "project.json": JSON.stringify(settings), ...(law ? { "law.md": law } : {}) });
  return folder;
}

const settingsFile = (name: string) => join(ROOM_HOME, "projects", name, "project.json");
const settingsOf = (name: string) => JSON.parse(readFileSync(settingsFile(name), "utf8"));

/** The screen's state, as the app reads it with the plugin's folder in its config. */
async function screen() {
  const config = client.config;
  client.config = {
    ...config,
    get: async () => ({ config: { ...(await config.get()).config, plugins: { seatwork: { path: PLUGIN_DIR } } } }),
  };
  try {
    return (await call("rpc setup.state", {}, context)) as {
      projects: { name: string; lawPresets: string[]; error: string | null }[];
      skills: { name: string; description: string; roles: string[]; source: string }[];
      lawPresets: { id: string; name: string; description: string; source: string }[];
    };
  } finally {
    client.config = config;
  }
}
const listed = async (name: string) => (await screen()).projects.find((one) => one.name === name)!;

/** The screen saves a project's law presets, its table and switches left as they are. */
const saves = (name: string, lawPresets?: string[]) =>
  call("rpc setup.project", { name, models: null, ...(lawPresets ? { lawPresets } : {}) }, context);

/** The projects the app knows, for HQ's calls. */
const known = (folders: Record<string, string>) =>
  Object.assign(client.projects, {
    list: async () => ({
      projects: Object.entries(folders).map(([projectDisplayName, projectRootPath]) => ({
        projectDisplayName,
        projectRootPath,
      })),
    }),
  });

/** How many times the app was asked to reload a seat, counted from now. */
function reloads(who: TestSeat): () => number {
  const handle = agents[who.agent.id] as { reload(options: object): Promise<unknown> };
  const reload = handle.reload;
  let asked = 0;
  handle.reload = (options) => ((asked += 1), reload(options));
  return () => asked;
}

test("a project's seats read its presets' rules in the order it names them, then its own law, with no front matter, and only the role whose skill a preset names is told to load it", async () => {
  preset("first-rule", FIRST);
  preset("second-rule", SECOND);
  const folder = project("composed", { lawPresets: ["second-rule", "first-rule"] }, "- Own: push nothing.\n");
  const lead = await seat("lead-composed", "claude-lead", null, "[Lead] composed", folder);
  const peer = await seat("peer-composed", "claude-peer", lead.agent.id, "[Peer] composed", folder);
  for (const who of [lead, peer]) {
    assert.ok(who.prompt.includes(`${SECOND}\n\n${FIRST}\n\n- Own: push nothing.`));
    assert.doesNotMatch(who.prompt, /About first-rule/);
  }
  assert.match(peer.prompt, /Skills this law names: `test-audit`\./);
  assert.doesNotMatch(lead.prompt, /this law names/);
});

test("a preset a project names that is not installed keeps no seat out: it opens on the rest, the screen still lists the name, and a save that leaves the presets out keeps it", async () => {
  preset("first-rule", FIRST);
  const remove = preset("gone-rule", "- Gone.");
  const folder = project("missing", {}, "- Own: push nothing.\n");
  await saves("missing", ["gone-rule", "first-rule"]);
  remove();
  const lead = await seat("lead-missing", "claude-lead", null, "[Lead] missing", folder);
  assert.ok(lead.prompt.includes(`${FIRST}\n\n- Own: push nothing.`));
  const { lawPresets, error } = await listed("missing");
  assert.deepEqual([lawPresets, error], [["gone-rule", "first-rule"], null]);
  assert.ok(!(await screen()).lawPresets.some((one) => one.id === "gone-rule"));
  await saves("missing");
  assert.deepEqual(settingsOf("missing").lawPresets, ["gone-rule", "first-rule"]);
  await saves("missing", ["first-rule"]);
  assert.deepEqual(settingsOf("missing").lawPresets, ["first-rule"]);
});

test("the screen lists each installed law preset and each skill with its description, roles and source", async () => {
  preset("first-rule", FIRST);
  const skill = join(PACKS_DIR, "demo", "skills", "lead", "map-reading", "SKILL.md");
  mkdirSync(dirname(skill), { recursive: true });
  writeFileSync(skill, "---\nname: map-reading\ndescription: 'Reads a map.'\n---\nRead it.\n");
  try {
    const { lawPresets, skills } = await screen();
    assert.deepEqual(
      lawPresets.find((one) => one.id === "first-rule"),
      { id: "first-rule", name: "The first-rule", description: "About first-rule.", source: "pack:demo" },
    );
    assert.deepEqual(
      skills.find((one) => one.name === "map-reading"),
      { name: "map-reading", description: "Reads a map.", roles: ["lead"], source: "pack:demo" },
    );
    const shipped = skills.find((one) => one.name === "test-audit")!;
    assert.deepEqual([shipped.roles, shipped.source], [["peer"], "room"]);
    assert.ok(shipped.description);
  } finally {
    rmSync(join(PACKS_DIR, "demo", "skills"), { recursive: true });
  }
});

test("the screen sets and clears a project's presets and leaves every other key as it was", async () => {
  preset("first-rule", FIRST);
  const kept = {
    instructions: ["docs/rules.md"],
    timeline: { mode: "shadow" },
  };
  project("vaulted", kept);
  assert.equal((await listed("vaulted")).error, null, "the fixture's own settings are not the room's shape");
  await saves("vaulted", ["first-rule"]);
  assert.deepEqual(settingsOf("vaulted"), { ...kept, lawPresets: ["first-rule"] });

  await saves("vaulted", []);
  assert.deepEqual(settingsOf("vaulted"), kept);
});

test("law presets of a shape the room does not read are refused from the screen and HQ with nothing written, and by hand refuse a seat until they are set right", async () => {
  const folder = project("misshapen", {});
  known({ misshapen: folder });
  const hq = await seat("hq-misshapen", "claude-hq", null, "[HQ] room", roomProjectDir());
  const many = Array.from({ length: 200 }, (_, n) => `rule-${n}`);
  for (const wrong of [["../law"], ["Upper"], ["first-rule", "first-rule"], many]) {
    await assert.rejects(saves("misshapen", wrong), /`lawPresets` in .* is read there/);
    await assert.rejects(
      hq.call("seatwork_register_project", { path: folder, law: "- New.", lawPresets: wrong }),
      /`lawPresets` is .* is read there/,
    );
  }
  assert.deepEqual(settingsOf("misshapen"), {});
  assert.doesNotMatch(await hq.call("seatwork_projects", {}), /law: yes/);

  writeFileSync(settingsFile("misshapen"), JSON.stringify({ lawPresets: "one" }));
  dropSwitchesCache(settingsFile("misshapen"));
  await assert.rejects(
    seat("lead-misshapen", "claude-lead", null, "[Lead] misshapen", folder),
    /`lawPresets` in .*project\.json is "one"/,
  );
  assert.match((await listed("misshapen")).error ?? "", /`lawPresets`/);
  await saves("misshapen", ["first-rule"]);
  assert.equal((await listed("misshapen")).error, null);
});

test("HQ reads the presets to choose from, gives a project some, which count as its law, and takes them out; the project's other settings stay", async () => {
  preset("first-rule", FIRST);
  const folder = project("chosen", { timeline: { mode: "shadow" }, instructions: ["docs/rules.md"] });
  known({ chosen: folder });
  const hq = await seat("hq-chosen", "claude-hq", null, "[HQ] room", roomProjectDir());
  const before = await hq.call("seatwork_projects", {});
  assert.match(before, /registered as chosen .* law: no /);
  assert.match(before, /^first-rule: About first-rule\.$/m);

  const answer = await hq.call("seatwork_register_project", { path: folder, lawPresets: ["first-rule", "typo-rule"] });
  assert.match(answer, /lawPresets: first-rule, typo-rule \(not installed\)/);
  assert.match(answer, /Its law is in place\./);
  assert.match(await hq.call("seatwork_projects", {}), /registered as chosen .* law: yes /);
  await hq.call("seatwork_register_project", { path: folder, timeline: "off" });
  assert.deepEqual(settingsOf("chosen").lawPresets, ["first-rule", "typo-rule"], "a call without them took them out");

  await hq.call("seatwork_register_project", { path: folder, lawPresets: [] });
  assert.deepEqual(settingsOf("chosen"), { timeline: { mode: "off" }, instructions: ["docs/rules.md"] });
  assert.match(await hq.call("seatwork_projects", {}), /registered as chosen .* law: no /);
});

test("a change of a project's presets, from the screen or from HQ, is laid at once in its open seat at rest and at its turn's end in one at work, and in no other seat; the same presets saved again lay nothing", async () => {
  preset("first-rule", FIRST);
  preset("second-rule", SECOND);
  const folder = project("followed", {});
  preset("aside-rule", "- Aside.");
  const elsewhere = project("elsewhere", { lawPresets: ["aside-rule"] });
  known({ followed: folder, elsewhere });
  const hq = await seat("hq-followed", "claude-hq", null, "[HQ] room", roomProjectDir());
  const other = await seat("lead-elsewhere", "claude-lead", null, "[Lead] elsewhere", elsewhere);
  const idle = await seat("lead-followed", "claude-lead", null, "[Lead] followed", folder);
  const busy = await seat("lead-busy", "claude-lead", null, "[Lead] busy", folder);
  // what the other seats read moved too: a change of this project's presets lays them nothing
  preset("aside-rule", "- Aside, changed.");
  const page = join(PACKS_DIR, "demo", "prompts", "hq.md");
  mkdirSync(dirname(page), { recursive: true });
  writeFileSync(page, "A line for HQ.");
  const [idles, hqs, others] = [reloads(idle), reloads(hq), reloads(other)];
  const handle = agents[busy.agent.id] as { current(): object };
  const rest = handle.current;
  handle.current = () => ({ status: "running", provider: "claude-lead" });

  await saves("followed", ["first-rule"]);
  assert.ok(idle.prompt.includes(FIRST));
  assert.ok(!busy.prompt.includes(FIRST), "a turn under way was cut");
  handle.current = rest;
  await turnEnds(busy, "Done.");
  assert.ok(busy.prompt.includes(FIRST));

  await saves("followed", ["first-rule"]);
  assert.equal(idles(), 1);
  await hq.call("seatwork_register_project", { path: folder, lawPresets: ["second-rule"] });
  assert.ok(idle.prompt.includes(SECOND) && !idle.prompt.includes(FIRST));
  assert.deepEqual([idles(), hqs(), others()], [2, 0, 0]);
});

test("a project's presets move the prompt of its seats, but not of its narrator, which reads no law", async () => {
  preset("first-rule", FIRST);
  const folder = project("narrated", {});
  const mark = (provider: string, cwd: string) => promptMark({ provider, title: null, cwd }, loadPolicy(), () => null);
  const marks = () => [
    mark("claude-lead", folder),
    mark("codex-scribe", join(ROOM_HOME, "projects", "narrated", "narrator")),
  ];
  const [lead, narrator] = marks();
  assert.ok(lead && narrator);
  await saves("narrated", ["first-rule"]);
  const [leadNow, narratorNow] = marks();
  assert.notEqual(leadNow, lead);
  assert.equal(narratorNow, narrator);
});
