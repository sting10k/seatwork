import assert from "node:assert/strict";
import { test } from "node:test";
import { CutOpens } from "../server/room/open-cut";
import limits from "../shared/open.json";

/** What the room keeps of seatwork_open calls cut off while their creates went on is bounded in count, the oldest let go first, and holds nothing of a caller whose seat closed, or of a create that made none; the bound in time: open-cut-keep-room.test.ts. */

/** An open under way that a test never ends. */
const running = () => new Promise<never>(() => {});

/** The key of `title` opened by `caller`. */
const keyOf = (caller: string, title: string) => CutOpens.keyOf(caller, { role: "peer", title, brief: title });

test("at most cutMost cut-off calls are kept, the oldest let go first, and a create still running is kept however long it runs", () => {
  const cuts = new CutOpens();
  for (let at = 0; at <= limits.cutMost; at += 1) cuts.cut(keyOf("lead", `t${at}`), "lead", running(), 0);
  assert.equal(cuts.take(keyOf("lead", "t0"), 0), null, "the oldest was kept past the bound");
  assert.notEqual(cuts.take(keyOf("lead", "t1"), Number.MAX_SAFE_INTEGER), null);
});

test("a cut-off call is let go once its create made no seat, and every one of a caller whose seat closed, the others' kept", () => {
  const cuts = new CutOpens();
  cuts.ended(cuts.cut(keyOf("lead", "failed"), "lead", running(), 0), false, 0);
  assert.equal(cuts.take(keyOf("lead", "failed"), 0), null);

  const closed = cuts.cut(keyOf("lead", "closed"), "lead", running(), 0);
  cuts.cut(keyOf("other", "closed"), "other", running(), 0);
  cuts.closed("lead");
  assert.equal(closed.spent, true, "the closed seat would still be told");
  assert.equal(cuts.take(keyOf("lead", "closed"), 0), null);
  assert.notEqual(cuts.take(keyOf("other", "closed"), 0), null);
});

test("a call's key is its caller and every word it gave, a word left out the same as null, in any order", () => {
  const words = { role: "peer", title: "t", brief: "b" };
  assert.equal(
    CutOpens.keyOf("lead", { ...words, tier: null }),
    CutOpens.keyOf("lead", { brief: "b", title: "t", role: "peer" }),
  );
  assert.notEqual(CutOpens.keyOf("lead", words), CutOpens.keyOf("lead", { ...words, spec: "review" }));
  assert.notEqual(CutOpens.keyOf("lead", words), CutOpens.keyOf("other", words));
});
