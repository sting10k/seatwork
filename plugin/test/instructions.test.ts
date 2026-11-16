import { installRoom, PROJECT, registerProject, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path, { join } from "node:path";
import { before, test } from "node:test";
import { incidentOf } from "../server/operations/lines";
import { instructionPath } from "../server/orchestration/instructions";
import { loadPolicy, type RuntimePolicy } from "../server/policy";
import { launch, promptMark } from "../server/room/launch";
import { HOME_TEXT_BYTES, PROJECTS_MOST, projectHomeOf, realOrSelf } from "../server/orchestration/registry";

/** What a seat reads of the instruction files the room's policy and a project's project.json list. */

before(() => {
  installRoom(["claude-lead", "claude-peer"]);
  registerProject(PROJECT, "project");
});

const listing = (files: unknown): RuntimePolicy => {
  const policy = loadPolicy();
  policy.room.instructions = files as RuntimePolicy["room"]["instructions"];
  return policy;
};

const start = async (provider: string, policy: RuntimePolicy, cwd = PROJECT, lines: string[] = []) =>
  (await launch({ provider, cwd, title: "the cache" }, policy, (line) => lines.push(line))).systemPrompt;

const rules = (text: string) => text.match(/[A-Z0-9-]+-RULE/g) ?? [];

/** A registered project, its project.json holding `settings` as written, with these files in its root. */
function project(name: string, settings: string, files: Record<string, string> = {}): string {
  const root = join(PROJECT, "..", name);
  registerProject(root, name, { "project.json": settings });
  for (const [file, text] of Object.entries(files)) writeFileSync(join(root, file), text);
  return root;
}

test("instruction files by role: a seat reads the list for every role, then its role's; a key that is no role is told once and the rest applies", async () => {
  writeFileSync(join(ROOM_HOME, "every.md"), "EVERY-RULE");
  writeFileSync(join(ROOM_HOME, "lead.md"), "LEAD-RULE");
  writeFileSync(join(ROOM_HOME, "peer.md"), "PEER-RULE");
  const policy = listing({
    $comment: "kept by the owner",
    leed: ["lead.md"],
    lead: ["lead.md"],
    peer: ["peer.md"],
    all: ["every.md"],
  });
  const lines: string[] = [];
  assert.deepEqual(rules(await start("claude-lead", policy, PROJECT, lines)), ["EVERY-RULE", "LEAD-RULE"]);
  assert.deepEqual(rules(await start("claude-peer", policy, PROJECT, lines)), ["EVERY-RULE", "PEER-RULE"]);
  const told = lines.filter((line) => line.includes('"leed"'));
  assert.equal(told.length, 1);
  assert.ok(incidentOf(told[0]), told[0]);
});

test("a missing file or a folder in a list stops no seat's start: each is told once", async () => {
  const root = project("listed", "{}");
  mkdirSync(join(ROOM_HOME, "a-folder.md"), { recursive: true });
  writeFileSync(join(ROOM_HOME, "kept.md"), "KEPT-RULE");
  const policy = listing(["gone.md", "a-folder.md", "kept.md"]);
  const lines: string[] = [];
  for (let i = 0; i < 2; i += 1)
    assert.deepEqual(rules(await start("claude-peer", policy, root, lines)), ["KEPT-RULE"]);
  const about = (part: string) => lines.filter((line) => line.includes(part));
  assert.equal(about("gone.md").length, 1);
  assert.equal(about("a-folder.md").length, 1);
  assert.ok(incidentOf(about("a-folder.md")[0]));
});

test("a project whose project.json cannot be read starts no seat, whose start says what to fix: its seats would lose the project's models and rules unseen", async () => {
  const root = project("broken-settings", "{ not json");
  const policy = listing([]);
  await assert.rejects(
    start("claude-peer", policy, root, []),
    /projects[\\/]broken-settings[\\/]project\.json could not be read \(.+\); fix it/,
  );
  writeFileSync(join(ROOM_HOME, "projects", "broken-settings", "project.json"), "null");
  await assert.rejects(
    start("claude-peer", policy, root, []),
    /project\.json could not be read \(it is not a JSON object\)/,
  );
});

test("a project whose registered name cannot name a folder starts no seat, whose start says what to fix, and gets no home outside the room's projects", async () => {
  const root = join(PROJECT, "..", "escaping");
  mkdirSync(root, { recursive: true });
  const file = join(ROOM_HOME, "projects.json");
  const registry = JSON.parse(readFileSync(file, "utf8")) as { projects: object[] };
  writeFileSync(file, JSON.stringify({ projects: [...registry.projects, { name: "../escaping", cwd: root }] }));
  try {
    await assert.rejects(
      start("claude-peer", listing([]), root, []),
      /its name in .*projects\.json, "\.\.\/escaping", cannot name a folder .*; fix it and create the seat again/,
    );
    assert.equal(existsSync(join(ROOM_HOME, "escaping")), false);
  } finally {
    writeFileSync(file, JSON.stringify(registry));
  }
});

/** Runs `check` with projects.json holding these projects beside the registered ones, and `extra` keys, then puts the file back. */
async function withRegistry(projects: object[], check: () => Promise<void>, extra: object = {}): Promise<void> {
  const file = join(ROOM_HOME, "projects.json");
  const registry = JSON.parse(readFileSync(file, "utf8")) as { projects: object[] };
  writeFileSync(file, JSON.stringify({ ...extra, projects: [...registry.projects, ...projects] }));
  try {
    await check();
  } finally {
    writeFileSync(file, JSON.stringify(registry));
  }
}

test("two projects registered under one name, case aside, start no seat: each start names projects.json, as the two would share one home", async () => {
  const roots = ["Twin", "twin"].map((name) => join(PROJECT, "..", `twin-${name === "Twin" ? "upper" : "lower"}`));
  for (const root of roots) mkdirSync(root, { recursive: true });
  await withRegistry(
    [
      { name: "Twin", cwd: roots[0] },
      { name: "twin", cwd: roots[1] },
    ],
    async () => {
      for (const root of roots)
        await assert.rejects(
          start("claude-peer", listing([]), root, []),
          /its name in .*projects\.json, "[Tt]win", is also, case aside, the name of the project at .*twin-.*: rename one; fix it and create the seat again/,
        );
    },
  );
  // two entries at one root would give the seat one home and its mail the other
  const same = join(PROJECT, "..", "twin-same");
  mkdirSync(same, { recursive: true });
  await withRegistry(
    [
      { name: "Twin", cwd: same },
      { name: "twin", cwd: same },
    ],
    async () => {
      await assert.rejects(start("claude-peer", listing([]), same, []), /is also, case aside, the name of the project/);
      assert.equal(projectHomeOf(realOrSelf(same)), null);
    },
  );
});

test("a project whose law is larger than a seat's prompt takes starts no seat, whose start says what to fix", async () => {
  const root = join(PROJECT, "..", "long-law");
  const home = registerProject(root, "long-law", { "law.md": "x".repeat(HOME_TEXT_BYTES + 1) });
  await assert.rejects(
    start("claude-peer", listing([]), root, []),
    new RegExp(`long-law[\\\\/]law\\.md could not be read \\(it is larger than ${HOME_TEXT_BYTES} bytes\\); fix it`),
  );
  writeFileSync(join(home, "law.md"), "x".repeat(HOME_TEXT_BYTES));
  await start("claude-peer", listing([]), root, []);
});

test("a project registered under a Windows device name, with or without an extension, in any case, starts no seat", async () => {
  const root = join(PROJECT, "..", "device");
  mkdirSync(root, { recursive: true });
  for (const name of ["CON", "nul.txt", "Lpt9", "com1.tar.gz", "aux"])
    await withRegistry([{ name, cwd: root }], () =>
      assert.rejects(start("claude-peer", listing([]), root, []), /cannot name a folder/, name),
    );
});

test("a projects.json larger than the room reads, or listing more projects than it reads, starts no seat, and says so", async () => {
  await withRegistry(
    [],
    () => assert.rejects(start("claude-peer", listing([])), /projects\.json is larger than \d+ bytes/),
    {
      $comment: "x".repeat(1024 * 1024),
    },
  );
  const many = Array.from({ length: PROJECTS_MOST }, (_, i) => ({
    name: `many-${i}`,
    cwd: join(PROJECT, "..", `many-${i}`),
  }));
  await withRegistry(many, () =>
    assert.rejects(
      start("claude-peer", listing([])),
      new RegExp(`projects\\.json lists \\d+ projects, more than the ${PROJECTS_MOST} the room reads`),
    ),
  );
});

test("a file written on Windows, the room's role page among them, is read without its byte order mark and carriage returns", async () => {
  writeFileSync(join(ROOM_HOME, "windows.md"), "\uFEFFfirst line\r\nsecond line\r\n");
  const policy = listing(["windows.md"]);
  const page = join(ROOM_HOME, "room", "roles", "peer.md");
  const shipped = readFileSync(page, "utf8");
  writeFileSync(page, shipped.replace(/\r?\n/g, "\n"));
  const fromLf = await start("claude-peer", policy);
  writeFileSync(page, `\uFEFF${shipped.replace(/\r?\n/g, "\r\n")}`);
  try {
    const text = await start("claude-peer", policy);
    assert.match(text, /\n\nfirst line\nsecond line$/);
    assert.doesNotMatch(text, /[\r\uFEFF]/);
    assert.equal(text, fromLf);
  } finally {
    writeFileSync(page, shipped);
  }
});

test("a seat reads at most 16 files, 16 KB of each and 64 KB in all, and no path longer than 1024 characters; what is left out is told", async () => {
  mkdirSync(join(ROOM_HOME, "many"), { recursive: true });
  for (let i = 0; i < 20; i += 1) writeFileSync(join(ROOM_HOME, "many", `${i}.md`), `SMALL-${i}-RULE`);
  const lines: string[] = [];
  const many = await start(
    "claude-peer",
    listing(Array.from({ length: 20 }, (_, i) => `many/${i}.md`)),
    PROJECT,
    lines,
  );
  assert.deepEqual(
    rules(many),
    Array.from({ length: 16 }, (_, i) => `SMALL-${i}-RULE`),
  );
  assert.equal(lines.filter((line) => line.includes("at most 16 files")).length, 1);

  for (let i = 0; i < 5; i += 1)
    writeFileSync(join(ROOM_HOME, `big-${i}.md`), `BIG-${i}-RULE ${"x".repeat(20 * 1024)}`);
  const big = await start(
    "claude-peer",
    listing(["a".repeat(1025), ...Array.from({ length: 5 }, (_, i) => `big-${i}.md`)]),
    PROJECT,
    lines,
  );
  assert.deepEqual(rules(big), ["BIG-0-RULE", "BIG-1-RULE", "BIG-2-RULE", "BIG-3-RULE"]);
  for (const block of big.split("\n\n").filter((part) => part.startsWith("BIG-")))
    assert.equal(block.length, 16 * 1024);
  assert.equal(lines.filter((line) => line.includes("hold at most 65536 characters")).length, 1);
  assert.equal(lines.filter((line) => line.includes("at most 1024 characters")).length, 1);
});

test("a change to a project's instruction file changes the mark of its seats' prompt", () => {
  const root = project("marked", JSON.stringify({ instructions: ["rules.md"] }), { "rules.md": "ONE-RULE" });
  const seat = { provider: "claude-peer", title: "[Peer] the cache", cwd: root };
  const first = promptMark(seat, loadPolicy(), () => null);
  writeFileSync(join(root, "rules.md"), "TWO-RULE");
  const second = promptMark(seat, loadPolicy(), () => null);
  assert.ok(first && second);
  assert.notEqual(first, second);
});

test("a listed path takes its platform's forms: ~/ and ~\\ under the home, a drive or UNC path as written, any other under the folder that lists it", () => {
  const win = (name: unknown) => instructionPath(name, "C:\\work\\shop", "C:\\Users\\ann", path.win32);
  assert.equal(win("~\\notes\\rules.md"), "C:\\Users\\ann\\notes\\rules.md");
  assert.equal(win("~/notes/rules.md"), "C:\\Users\\ann\\notes\\rules.md");
  assert.equal(win("D:\\shared\\rules.md"), "D:\\shared\\rules.md");
  assert.equal(win("D:/shared/rules.md"), "D:\\shared\\rules.md");
  assert.equal(win("\\\\server\\team\\rules.md"), "\\\\server\\team\\rules.md");
  assert.equal(win("docs\\rules.md"), "C:\\work\\shop\\docs\\rules.md");
  assert.equal(win("docs/rules.md"), "C:\\work\\shop\\docs\\rules.md");
  const posix = (name: unknown) => instructionPath(name, "/work/shop", "/home/ann", path.posix);
  assert.equal(posix("~/notes/rules.md"), "/home/ann/notes/rules.md");
  assert.equal(posix("/etc/team/rules.md"), "/etc/team/rules.md");
  assert.equal(posix("docs/rules.md"), "/work/shop/docs/rules.md");
  for (const refused of ["a".repeat(1025), "a\nb", " ", 7, null]) assert.equal(posix(refused), null);
});
