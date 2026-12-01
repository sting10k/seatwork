import { installRoom, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { followOwned, loadPolicy, REQUIRED_KEYS } from "../server/policy";
import { editPolicy } from "./support/plugin";

test("a room policy without a key the room cannot run without stops the loader, which names the key, rather than run on a value of the code's", () => {
  installRoom([]);
  const key = REQUIRED_KEYS.findLast((one) => one.includes("."))!;
  const [parent, leaf] = [key.split(".").slice(0, -1), key.split(".").at(-1)!];
  editPolicy((policy) => delete parent.reduce((node, part) => node[part], policy)[leaf]);
  assert.throws(loadPolicy, new RegExp(`is missing "${key.replaceAll(".", "\\.")}"`));
});

test("a room policy saved by a Windows editor, with a byte order mark and CRLF line ends, is loaded, and a budget changed in it holds", () => {
  installRoom([]);
  const file = join(ROOM_HOME, "policy.json");
  const policy = JSON.parse(readFileSync(file, "utf8"));
  const windows = (value: unknown) => `\uFEFF${JSON.stringify(value, null, 2).replace(/\n/g, "\r\n")}\r\n`;
  policy.knowledge.keepDays = 30;
  writeFileSync(file, windows(policy));

  const running = loadPolicy();
  assert.equal(running.knowledge?.keepDays, 30);

  const follow = followOwned(running);
  policy.budget.projects = { "/work/app": { dailyTurns: 500 } };
  writeFileSync(file, windows(policy));
  follow();
  assert.deepEqual(running.budget?.projects, { "/work/app": { dailyTurns: 500 } });
});
