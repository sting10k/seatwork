import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { test } from "node:test";
import { realPath } from "../server/files";
import * as paths from "../server/paths";
import { toTrash } from "../server/paseo/setup/trash";

/** test/isolate.cjs keeps a test run off the owner's homes: every home the room reads lies in the run's throwaway folder. */

const base = process.env.SEATWORK_TEST_BASE ?? "";

/** Whether `path` lies below the run's throwaway folder. */
const inside = (path: string): boolean => {
  const rel = relative(base, path);
  return base !== "" && rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
};

test("every home server/paths.ts names lies in the test run's throwaway folder", () => {
  assert.ok(base, "run the tests with npm test: test/isolate.cjs gives them homes of their own");
  assert.equal(base, realPath(base));
  const homes = Object.entries(paths).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  assert.ok(homes.some(([name]) => name === "ROOM_HOME"));
  for (const [name, path] of homes) assert.ok(inside(path), `${name} is ${path}, outside ${base}`);
});

test("a file the room puts in the Trash goes to a Trash in the test run's throwaway folder", () => {
  // checked before the move, so a broken isolation fails here and moves nothing into the owner's Trash
  const dataHome = process.env.XDG_DATA_HOME?.trim() || join(paths.USER_HOME, ".local", "share");
  assert.ok(inside(dataHome), `the Trash's folder ${dataHome} is outside ${base}`);
  if (process.platform === "darwin") mkdirSync(join(paths.USER_HOME, ".Trash"), { recursive: true });
  const file = join(base, `isolate-${process.pid}.txt`);
  writeFileSync(file, "x");
  assert.equal(toTrash(file), true);
  const kept = (readdirSync(base, { recursive: true }) as string[]).filter((path) => basename(path) === basename(file));
  assert.equal(kept.length, 1, `the file went to a Trash outside ${base}`);
});
