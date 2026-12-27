import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { git } from "./support/git";

/** The boundary of the public repository: what is kept private is tracked here neither as a file nor by name. Each word is joined from parts, so that this file does not hold it. */

const REPO = join(__dirname, "..", "..");
const word = (...parts: string[]) => parts.join("");

const KIT = word("main", "tainer");
const HOT = word("hot", "patch");
const WIN = word("win-", "verify");

/** Where private files live, whatever folder holds them: a folder of that name, or a script whose name starts so. */
const PRIVATE_PATHS = [
  new RegExp(`(^|/)(${KIT}|research|packs)/`, "i"),
  new RegExp(`(^|/)scripts/(${HOT}|switch|${WIN})`, "i"),
];

/** Words no tracked file holds, in its path or its text, whatever their case. */
const PRIVATE_NAMES = [
  KIT,
  HOT,
  WIN,
  word("ngh", "iant0704"),
  word("switch", ".cjs"),
  word("seatwork", "_bridge"),
  word("bridge", "-room"),
  word("packs/", "next"),
  word("packs/", "member"),
  word("MAIN", "TAINER_", "PRIVATE"),
  word("seatwork-", KIT, "-private"),
  word("sk-or", "-v1-"),
];

/** The lines that keep the plain word `KIT`: applied migrations, whose checksums hold them as they are. */
const FROZEN = [
  "plugin/room/sql/operations/V7__run_cards.sql:1",
  "plugin/room/sql/operations/V8__cards_without_issues.sql:1",
];

const tracked = git(REPO, "ls-files", "-z").split("\0").filter(Boolean);
/** The private words a text holds. */
const namesIn = (text: string) => PRIVATE_NAMES.filter((name) => text.toLowerCase().includes(name.toLowerCase()));

/** Every line of the tracked files, as `path:line` counted from 1, with its text. */
const lines = tracked.flatMap((file) =>
  readFileSync(join(REPO, file), "utf8")
    .split(/\r?\n/)
    .map((text, i) => ({ at: `${file}:${i + 1}`, text })),
);

test("no file of a private part of the project is tracked", () => {
  assert.ok(tracked.includes("plugin/package.json"), "the repository's files are listed");
  assert.deepEqual(
    tracked.filter((file) => PRIVATE_PATHS.some((path) => path.test(file)) || namesIn(file).length > 0),
    [],
  );
});

test("no line of a tracked file names a private part of the project, but the plain word in the headers of two applied migrations", () => {
  assert.deepEqual(
    lines.filter(({ at, text }) => namesIn(text).some((name) => name !== KIT || !FROZEN.includes(at))),
    [],
  );
});
