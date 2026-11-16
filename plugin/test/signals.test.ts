import assert from "node:assert/strict";
import { test } from "node:test";
import { priorityOf } from "../server/signals";

test("a mail's priority comes from its signal, else from what it asks", () => {
  assert.equal(priorityOf("FAILED", "nothing", false), "blocking");
  assert.equal(priorityOf("REJECT", "nothing", true), "blocking");
  assert.equal(priorityOf("", "reply", false), "action");
  assert.equal(priorityOf("", "nothing", false), "fyi");
});
