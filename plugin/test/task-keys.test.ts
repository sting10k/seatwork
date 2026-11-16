import { ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { TaskKeys } from "../server/orchestration/task-keys";

const file = (name: string) => join(ROOM_HOME, `task-keys-${name}.json`);

test("a successor takes the key of the first seat of its chain, and may read the seats before it", () => {
  const keys = new TaskKeys(file("chain"));
  assert.equal(keys.of("lead-0"), "lead-0", "a seat that replaced none is its own key");
  keys.succeed("lead-0", "lead-1");
  keys.succeed("lead-1", "lead-2");
  assert.equal(keys.of("lead-2"), "lead-0");
  assert.deepEqual(keys.before("lead-2"), ["lead-0", "lead-1"]);
  assert.deepEqual(keys.before("lead-0"), []);
  assert.equal(new TaskKeys(file("chain")).of("lead-2"), "lead-0", "the key outlives a restart");
});

test("the chain a seat may read is bounded, the oldest seat leaving first", () => {
  const keys = new TaskKeys(file("long"));
  for (let i = 0; i < 40; i += 1) keys.succeed(`seat-${i}`, `seat-${i + 1}`);
  const before = keys.before("seat-40");
  assert.ok(before.length <= 20, `${before.length} predecessors are kept`);
  assert.equal(before.at(-1), "seat-39");
});

test("a seat that is gone takes its key with it; the rounds of a key go only when no other seat holds it", () => {
  const keys = new TaskKeys(file("gone"));
  keys.succeed("lead-0", "lead-1");
  assert.equal(keys.forget("lead-0"), null, "the successor continues the key lead-0");
  assert.equal(keys.forget("lead-1"), "lead-0", "the last seat of a key takes its rounds with it");
  assert.equal(keys.forget("plain"), "plain", "a seat with no entry: its own id");
  assert.equal(new TaskKeys(file("gone")).of("lead-1"), "lead-1", "the forgotten seat is not read back");
});

test("seats the room no longer knows lose their key, and a file that cannot be read starts the keys empty", () => {
  const path = file("expire");
  const keys = new TaskKeys(path);
  keys.succeed("lead-0", "peer-live");
  keys.succeed("lead-1", "peer-lost");
  assert.equal(
    keys.expire((seat) => seat === "peer-live"),
    1,
  );
  assert.equal(
    keys.expire((seat) => seat === "peer-live"),
    0,
  );
  assert.equal(new TaskKeys(path).of("peer-lost"), "peer-lost");
  assert.equal(new TaskKeys(path).of("peer-live"), "lead-0");

  writeFileSync(path, '{"peer-live": {"key": 7}, "bad": [], "ok": {"key": "lead-9", "before": ["lead-9"]}}');
  const damaged = new TaskKeys(path);
  assert.equal(damaged.of("peer-live"), "peer-live", "an entry of the wrong shape is not a key");
  assert.equal(damaged.of("ok"), "lead-9");
  writeFileSync(path, "{not json");
  assert.equal(new TaskKeys(path).of("peer-live"), "peer-live");
});
