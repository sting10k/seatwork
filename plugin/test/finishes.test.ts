import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Finishes, type EndedTurn } from "../server/room/finishes";

/** The turns kept toward each seat's finish, on files one instance of the room hands to the next, and after a finish that failed. */

/** An instance's finishes, on the files of the one before it. */
function instances(t: TestContext): () => Finishes {
  const dir = mkdtempSync(join(process.env.SEATWORK_TEST_BASE ?? tmpdir(), "finishes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return () => new Finishes(join(dir, "finishes.json"), join(dir, "at-work.json"), join(dir, "left.json"));
}

const turn = (text: string): EndedTurn => ({
  turnId: text,
  text,
  outcome: { kind: "completed" },
  record: null,
  task: "",
  wake: [],
  cutIn: false,
  cutInFrom: [],
  briefed: false,
  unheard: false,
  events: [],
});

test("what a stopped instance keeps of a seat reaches the next one until that one starts, and changes nothing of it after", (t) => {
  const start = instances(t);
  const old = start();
  old.close();
  old.ended("late", turn("The late end."));
  old.left("late", true);
  old.signalled("late", "DONE");
  const next = start();
  const taken = next.take("late")!;
  assert.deepEqual([taken.run.text, taken.before], ["The late end.", { signal: "DONE", atWork: true }]);
  next.over(taken);
  next.left("held", true);
  next.signalled("held", "BLOCKED");
  old.ended("late", turn("Again."));
  old.left("late", false);
  old.signalled("late", undefined);
  const last = start();
  assert.deepEqual(last.open(), []);
  assert.equal(last.lastSignal("late"), "DONE");
  last.ended("held", turn("Held."));
  assert.deepEqual(last.take("held")!.before, { signal: "BLOCKED", atWork: true });
});

test("a finish that failed leaves its seat at rest with its turns kept, so its next turn opens new work and the next finish holds both", (t) => {
  const finishes = instances(t)();
  finishes.ended("a", turn("The first part."));
  finishes.left("a", true);
  finishes.signalled("a", "DONE");
  const failed = finishes.take("a")!;
  finishes.signalled("a", undefined);
  finishes.failed(failed);
  assert.deepEqual([finishes.atWork("a"), finishes.began("a")], [false, true]);
  finishes.ended("a", turn("The second part."));
  const taken = finishes.take("a")!;
  assert.deepEqual(taken.run.texts, ["The first part.", "The second part."]);
  assert.deepEqual(taken.before, { signal: "DONE", atWork: true });
});
