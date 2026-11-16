import assert from "node:assert/strict";
import { test } from "node:test";
import contribute from "../index.server";
import limits from "../shared/host.json";
import { installRoom } from "./support/room";
import { fakeServer } from "./support/server";

const settled = async () => {
  for (let i = 0; i < 20; i += 1) await new Promise((done) => setImmediate(done));
};

/** The plugin started on a stand-in whose workspace list fails `failing` times; how often it was listed and what was opened. */
function started(failing: number) {
  const fake = fakeServer();
  const seen = { lists: 0, opened: [] as string[] };
  fake.client.workspaces = {
    list: async () => {
      seen.lists += 1;
      if (seen.lists <= failing) throw new Error("the daemon is not ready");
      return { entries: [] };
    },
    open: async ({ cwd }: { cwd: string }) => {
      seen.opened.push(cwd);
      return { id: "ws-room", setTitle: async () => ({ title: null }) };
    },
  };
  const output = { log: console.log, error: console.error };
  console.log = console.error = () => {};
  const dispose = contribute(fake.server);
  return {
    seen,
    async stop() {
      await dispose();
      Object.assign(console, output);
    },
  };
}

test("the room opens its own project as it starts; one that fails to open is tried again after a growing wait, and no more once it is open", async (t) => {
  installRoom(["claude-hq"]);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const first = limits.projectRetryFirstSeconds * 1000;
  const room = started(2);
  try {
    await settled();
    assert.deepEqual([room.seen.lists, room.seen.opened.length], [1, 0], "the first try failed");
    t.mock.timers.tick(first - 1);
    await settled();
    assert.equal(room.seen.lists, 1, "nothing is tried before the wait");
    t.mock.timers.tick(1);
    await settled();
    assert.equal(room.seen.lists, 2, "the try after the wait fails too");
    t.mock.timers.tick(first);
    await settled();
    assert.equal(room.seen.lists, 2, "the wait has grown");
    t.mock.timers.tick(first);
    await settled();
    assert.deepEqual([room.seen.lists, room.seen.opened.length], [3, 1], "the try after the longer wait opened it");
    t.mock.timers.tick(limits.projectRetryMostSeconds * 1000);
    await settled();
    assert.equal(room.seen.lists, 3, "an open project is not asked for again");
  } finally {
    await room.stop();
  }
});

test("a room that stops while its project waits to be tried again leaves no try behind", async (t) => {
  installRoom(["claude-hq"]);
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const room = started(Infinity);
  await settled();
  assert.equal(room.seen.lists, 1);
  await room.stop();
  t.mock.timers.tick(limits.projectRetryMostSeconds * 1000);
  await settled();
  assert.equal(room.seen.lists, 1);
});
