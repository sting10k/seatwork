import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { deliveryId, eventOf, eventsOf, openingId, otherPlugins } from "../server/paseo/timeline";
import room from "../shared/host.json";
import { PaseoHost } from "../server/paseo/host";
import { ROOM_HOME } from "./support/room";
import { deliveredRow, StandInApp } from "./support/stand-in-app";

const item = (shape: Record<string, unknown>) => ({ type: "compaction", ...shape });

test("a completed compaction item is one event, with any trigger or none and with no status, and one still running is none", () => {
  for (const trigger of ["auto", "manual", undefined]) {
    assert.deepEqual(eventOf(item({ status: "completed", trigger })), { kind: "compaction" }, String(trigger));
    assert.equal(eventOf(item({ status: "loading", trigger })), null, "a compaction that has not finished");
  }
  assert.deepEqual(eventOf(item({})), { kind: "compaction" }, "no status");
  assert.deepEqual(
    eventsOf(
      [item({ status: "loading" }), { type: "assistant_message", text: "ok" }, item({ status: "completed" })].map(
        (one) => ({ item: one }),
      ),
      false,
    ),
    [{ kind: "say", text: "ok" }, { kind: "compaction" }],
    "the marker that opens a compaction and the one that closes it are one compaction",
  );
});

test("a Claude Bash call, which Paseo gives no exit code, reads as passed when it completed and by its error when it failed", () => {
  const bash = (status: string, error?: unknown) => ({
    type: "tool_call",
    name: "Bash",
    status,
    ...(error ? { error } : {}),
    detail: { type: "shell", command: "npm test", output: "" },
  });
  const exit = (shape: unknown) => {
    const event = eventOf(shape);
    return event?.kind === "shell" ? event.exitCode : "not a shell";
  };
  assert.equal(exit(bash("completed")), 0);
  assert.equal(
    exit(bash("failed", { type: "tool_result", content: "Exit code 127\nrsync: not found", is_error: true })),
    127,
  );
  assert.equal(
    exit(bash("failed", { type: "tool_result", content: "<tool_use_error>Blocked</tool_use_error>" })),
    null,
  );
  assert.equal(exit(bash("running")), null);
  assert.equal(exit({ ...bash("completed"), name: "bash" }), null, "another CLI's shell that says no exit code");
  assert.equal(exit({ ...bash("completed"), detail: { type: "shell", command: "x", exitCode: 2 } }), 2);
});

/** A PaseoHost over a fresh stand-in app, and the app. */
function hostOn(name: string) {
  const app = new StandInApp(join(ROOM_HOME, "..", name));
  const host = new PaseoHost(app.client(), { readSeconds: 1, historySeconds: 1, writeSeconds: 1, startSeconds: 1 });
  return { app, host };
}

const said = (text: string) => ({ type: "assistant_message", text });

test("the rows a turn's result leaves out are read from the turn's first row, page by page, up to the result's own and no more than asked", async () => {
  const { app, host } = hostOn("stand-in-rows");
  app.put({ id: "s", status: "idle" });
  const history = app.historyOf("s");
  history.append([said("the turn before")]);
  history.append(Array.from({ length: 500 }, (_, i) => said(`step ${i}`)));
  const { epoch } = history.read({ limit: 1 });
  const rows = { epoch, startSeq: 2, endSeq: 501 };
  const read = (await host.turnRows("s", rows, 402, 1000))!;
  assert.deepEqual(
    [read.length, (read[0].item as { text: string }).text, (read.at(-1)!.item as { text: string }).text],
    [400, "step 0", "step 399"],
  );
  assert.equal((await host.turnRows("s", rows, 402, 50))!.length, 50);
});

test("a turn's rows in a history the app has since replaced are unread, not another turn's", async () => {
  const { app, host } = hostOn("stand-in-rows-reset");
  app.put({ id: "s", status: "idle" });
  app.historyOf("s").append(Array.from({ length: 10 }, (_, i) => said(`step ${i}`)));
  const { epoch } = app.historyOf("s").read({ limit: 1 });
  app.historyOf("s").reset([{ item: said("a new history") }]);
  assert.equal(await host.turnRows("s", { epoch, startSeq: 1, endSeq: 10 }, 8, 100), null);
});

test("a text the room handed a seat reads as the room's in its history, by the id it went with, and one typed in the app as a person's", async () => {
  const { app, host } = hostOn("stand-in-sender");
  app.put({ id: "seat-sender", provider: "claude-peer", status: "idle" });
  await host.deliver("seat-sender", "Round the hours down.", "idle", "a1b2");
  app.type("seat-sender", "Keep the old reader.");
  const events = eventsOf(app.historyOf("seat-sender").read({ limit: 50 }).entries, true);
  assert.deepEqual(
    events.flatMap((event) => (event.kind === "prompt" ? [[event.text, event.from ?? "unmarked"]] : [])),
    [
      ["Round the hours down.", "room"],
      ["Keep the old reader.", "person"],
    ],
  );
});

test("in a turn's result, a text another plugin handed the seat is that plugin's, under an id or none, as the result names its source; the room's own carries the id it handed the text under, and the prompt it opened the seat on says so, though the result calls that one a person's; one with no id the result calls a person's bears no giver", () => {
  const [at, later] = ["2026-10-25T00:00:00.000Z", "2026-10-25T00:00:01.000Z"];
  const items = [
    { item: deliveredRow(deliveryId("a1b2"), "Round the hours down.") },
    { item: deliveredRow("typed-1", "Keep the old reader.") },
    { item: deliveredRow("x-1", "Lint passed.") },
    { item: { type: "user_message", text: "Types passed." }, timestamp: later },
    { item: deliveredRow(openingId("k-1"), "Outcome: parse hours."), timestamp: at },
    { item: { type: "user_message", text: "Go on." }, timestamp: at },
  ];
  const prompts = [
    {
      text: "Round the hours down.",
      messageId: deliveryId("a1b2"),
      source: { kind: "plugin", pluginId: room.pluginId },
      timestamp: at,
    },
    { text: "Keep the old reader.", messageId: "typed-1", source: { kind: "person" }, timestamp: at },
    { text: "Lint passed.", messageId: "x-1", source: { kind: "plugin", pluginId: "another" }, timestamp: at },
    { text: "Types passed.", messageId: null, source: { kind: "plugin", pluginId: "another" }, timestamp: later },
    { text: "Outcome: parse hours.", messageId: openingId("k-1"), source: { kind: "person" }, timestamp: at },
    { text: "Go on.", messageId: null, source: { kind: "person" }, timestamp: at },
  ];
  assert.deepEqual(
    eventsOf(items, false, otherPlugins(prompts)).map((event) =>
      event.kind === "prompt" ? [event.from ?? "unmarked", event.opens ? "opens" : (event.id ?? null)] : null,
    ),
    [
      ["room", "a1b2"],
      ["person", null],
      ["plugin", null],
      ["plugin", null],
      ["room", "opens"],
      ["unmarked", null],
    ],
  );
});

test("a command Claude Code's Monitor starts is kept with its call, which shows no exit, and a tool Paseo knows no more of keeps none", () => {
  const call = (name: string, input: unknown) => ({
    type: "tool_call",
    name,
    status: "completed",
    detail: { type: "unknown", input, output: null },
  });
  assert.deepEqual(eventOf(call("Monitor", { command: "npm run e2e 2>&1 | grep FAIL", description: "e2e" })), {
    kind: "tool",
    name: "Monitor",
    command: "npm run e2e 2>&1 | grep FAIL",
    status: "completed",
  });
  assert.deepEqual(eventOf(call("Other", { command: "npm test" })), {
    kind: "tool",
    name: "Other",
    status: "completed",
  });
});

test("a prompt with no id on it, as a CLI's own history gives one, is neither the room's nor a person's", () => {
  assert.deepEqual(eventOf({ type: "user_message", text: "words" }), { kind: "prompt", text: "words" });
});

test("a seat's words past what the room keeps of an entry are kept up to there with a line that says they were cut; at the bound they are kept whole", () => {
  const at = (chars: number) => eventOf({ type: "assistant_message", text: "a".repeat(chars) }) as { text: string };
  assert.equal(at(20_000).text, "a".repeat(20_000));
  assert.equal(at(20_001).text, `${"a".repeat(20_000)}\n[cut by the room at 20000 characters]`);
});
