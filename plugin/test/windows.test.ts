import { ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import path, { join } from "node:path";
import { test } from "node:test";
import { isInside, linkTo, realOrSelf, realPath, samePath } from "../server/files";
import { skillsExcluded, skillsLoaded } from "../server/orchestration/runtimes";
import { git, repoWith } from "./support/git";

/** What the room does on native Windows: its paths and links taken in their Windows form, on any platform. */

// the user's own git config as Git for Windows writes it, in place before the room's first git call
const userConfig = join(ROOM_HOME, "user.gitconfig");
writeFileSync(userConfig, "[core]\n\tautocrlf = true\n");
process.env.GIT_CONFIG_GLOBAL = userConfig;

const win = path.win32;
const posix = path.posix;

test("on Windows a folder lies in a project whatever the case of its path or drive letter, and only inside it", () => {
  assert.ok(isInside("C:\\work\\shop\\src", "C:\\work\\shop", win));
  assert.ok(isInside("c:\\Work\\Shop\\src", "C:\\work\\shop", win));
  assert.ok(isInside("C:\\work\\shop", "c:\\work\\shop\\", win));
  assert.ok(!isInside("C:\\work\\shopping", "C:\\work\\shop", win));
  assert.ok(!isInside("D:\\work\\shop\\src", "C:\\work\\shop", win));
  assert.ok(!isInside("C:\\work", "C:\\work\\shop", win));
  assert.ok(isInside("/work/shop/src", "/work/shop", posix));
  assert.ok(isInside("/work/shop/..cache", "/work/shop", posix));
  assert.ok(isInside("/work/shop", "/work/shop/", posix));
  assert.ok(!isInside("/work/Shop/src", "/work/shop", posix));
  assert.ok(!isInside("/work/shopping", "/work/shop", posix));
  assert.ok(!isInside("/work", "/work/shop", posix));
});

test("on Windows two spellings of one folder are the same folder, case and a closing separator aside", () => {
  assert.ok(samePath("C:\\Work\\Shop", "c:\\work\\shop\\", win));
  assert.ok(!samePath("C:\\work\\shop", "C:\\work\\shop\\src", win));
  assert.ok(!samePath("C:\\work\\shop", "D:\\work\\shop", win));
  assert.ok(samePath("/work/shop", "/work/shop/", posix));
  assert.ok(!samePath("/work/Shop", "/work/shop", posix));
});

test(
  "on Windows a link is made as a folder's or a file's, each opened through it; where Windows refuses links, the refusal says to turn on Developer Mode",
  {
    skip: process.platform !== "win32" && "only Windows types a link as a folder's or a file's",
  },
  () => {
    const dir = join(ROOM_HOME, "links");
    mkdirSync(join(dir, "skills"), { recursive: true });
    writeFileSync(join(dir, "skills", "SKILL.md"), "skill");
    writeFileSync(join(dir, "auth.json"), "{}");
    let refused = false;
    try {
      symlinkSync(join(dir, "auth.json"), join(dir, "probe"), "file");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      refused = true;
    }
    if (refused) {
      assert.throws(
        () => linkTo(join(dir, "skills"), join(dir, "a")),
        /Developer Mode \(Settings > System > For developers\)/,
      );
      return;
    }
    linkTo(join(dir, "skills"), join(dir, "a"));
    linkTo(join(dir, "auth.json"), join(dir, "b"));
    assert.deepEqual(readdirSync(join(dir, "a")), ["SKILL.md"]);
    assert.equal(readFileSync(join(dir, "b"), "utf8"), "{}");
  },
);

test("realOrSelf resolves an existing linked parent even when the child folder does not exist yet", () => {
  const dir = join(ROOM_HOME, "real-or-self");
  const target = join(dir, "target");
  const link = join(dir, "alias");
  mkdirSync(target, { recursive: true });
  symlinkSync(target, link, process.platform === "win32" ? "junction" : undefined);
  const child = join(link, "missing", "narrator");
  assert.equal(realOrSelf(child), join(realPath(target), "missing", "narrator"));
  assert.ok(isInside(realOrSelf(child), realOrSelf(target)));
});

test("Pi is told to leave the user's skills out by a glob of forward slashes, and a skill read by a Windows path counts", () => {
  assert.equal(skillsExcluded("C:\\Users\\ann\\.agents\\skills", win), "!C:/Users/ann/.agents/skills/**");
  assert.equal(skillsExcluded("/home/ann/.agents/skills", posix), "!/home/ann/.agents/skills/**");
  const done = "completed" as const;
  assert.deepEqual(
    skillsLoaded([
      { kind: "read", path: "C:\\Users\\ann\\.seatwork\\runtimes\\pi\\lead\\skills\\seat-law\\SKILL.md" },
      {
        kind: "shell",
        command: "type C:\\Users\\ann\\.seatwork\\runtimes\\codex\\peer\\skills\\blast-radius\\SKILL.md",
        exitCode: 0,
        output: "",
        status: done,
      },
    ]),
    ["blast-radius", "seat-law"],
  );
});
