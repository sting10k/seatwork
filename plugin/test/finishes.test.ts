import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Finishes, type EndedTurn } from "../server/room/finishes";

/** What the room keeps on disk of its seats' finishes, handed from a stopped room to the next. */

const TURN: EndedTurn = {
  turnId: "turn-1",
  text: "The work is in.",
  outcome: { kind: "completed" },
  record: null,
  task: "",
  wake: [],
  cutIn: false,
  cutInFrom: [],
  briefed: false,
  unheard: false,
  events: [],
};

test("what a stopped room still does of a finish changes nothing the next room keeps: the finish that one told stays told, with the signal and the work going it left", () => {
  const dir = mkdtempSync(join(tmpdir(), "seatwork-finishes-"));
  const room = () => new Finishes(join(dir, "finishes.json"), join(dir, "at-work.json"), join(dir, "left.json"));
  const stopped = room();
  stopped.left("peer", true);
  stopped.signalled("peer", "PROGRESS");
  stopped.ended("peer", TURN);
  stopped.close();
  const next = room();
  next.over(next.take("peer")!);
  next.left("peer", true);
  next.signalled("peer", "DONE");
  stopped.take("peer");
  stopped.signalled("peer", undefined);
  const after = room();
  assert.deepEqual(after.open(), []);
  assert.equal(after.lastSignal("peer"), "DONE");
  after.ended("peer", TURN);
  assert.equal(after.take("peer")!.before.atWork, true);
});
