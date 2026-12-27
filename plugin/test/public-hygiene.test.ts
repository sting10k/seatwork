import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { git } from "./support/git";

/** The boundary of the public repository: what is kept private is tracked here neither as a file nor by name. Each word is joined from parts, so that this file does not hold it. */

const REPO = join(__dirname, "..", "..");
const word = (...parts: string[]) => parts.join("");

const PRIVATE_PATHS = [
  word("main", "tainer/"),
  word("rese", "arch/"),
  word("plugin/", "packs/"),
  word("scripts/", "hot", "patch"),
  word("scripts/", "swi", "tch"),
  word("scripts/", "win-", "verify"),
];

const PRIVATE_NAMES = [
  word("seatwork", "_bridge"),
  word("bridge", "-room"),
  word("packs/", "next"),
  word("packs/", "member"),
  word("MAIN", "TAINER_", "PRIVATE"),
  word("seatwork-", "main", "tainer-", "private"),
];

const tracked = git(REPO, "ls-files", "-z").split("\0").filter(Boolean);

test("no file of a private part of the project is tracked", () => {
  assert.ok(tracked.includes("plugin/package.json"), "the repository's files are listed");
  assert.deepEqual(
    tracked.filter((file) => PRIVATE_PATHS.some((path) => file.toLowerCase().startsWith(path))),
    [],
  );
});

test("no tracked file names a private part of the project, in its path or its text", () => {
  const holds = (names: string[]) => {
    const patterns = names.flatMap((name) => ["-e", name]);
    const found = spawnSync("git", ["grep", "-n", "-i", "-F", ...patterns], { cwd: REPO, encoding: "utf8" });
    // git grep ends with 1 where nothing is found and with more where it could not look
    assert.ok(found.status === 0 || found.status === 1, found.stderr);
    return found.stdout.split("\n").filter(Boolean);
  };
  assert.notDeepEqual(holds(['"name": "seatwork"']), [], "the files are searched");
  assert.deepEqual(holds(PRIVATE_NAMES), []);
  assert.deepEqual(
    tracked.filter((file) => PRIVATE_NAMES.some((name) => file.toLowerCase().includes(name.toLowerCase()))),
    [],
  );
});
