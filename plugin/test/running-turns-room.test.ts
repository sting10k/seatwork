import { PROJECT } from "./support/room";
import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { type TestSeat, turnOf } from "./support/seats";

/** A seat's turn as Paseo reports it at its end (S1): the steps a turn's end leaves to be paged. */

const { call, context, seat, history } = pluginRoom(["claude-lead", "claude-peer"]);

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
let calls = 0;
/** One run of a failing check, as the app's timeline holds it. */
const failing = () => ({
  type: "tool_call",
  callId: `check-${(calls += 1)}`,
  name: "Bash",
  status: "completed",
  error: null,
  detail: { type: "shell", command: "npm test", output: "session refresh: timeout", exitCode: 1 },
});

/** `items` put in the seat's timeline in its turn, as the entries Paseo sends of them. */
function kept(who: TestSeat, turn: { id: string }, items: object[]) {
  const page = history(who.agent.id).append(items, turn.id).read({ limit: items.length });
  return page.entries.slice(-items.length);
}

test("a turn whose end leaves steps out is read whole: the room pages its earlier rows into the seat's record", async () => {
  const lead = await seat("lead-omitted", "claude-lead", null, "[Lead] omitted", PROJECT);
  const peer = await seat("peer-omitted", "claude-peer", lead.agent.id, "[Peer] omitted", PROJECT);
  const turn = turnOf("omitted");
  await call("agent.turn.before", { agent: peer.agent, turnId: turn.id, turn }, context);
  const entries = kept(peer, turn, [
    ...Array.from({ length: 4 }, failing),
    { type: "assistant_message", text: "Looked at the scan again." },
    { type: "assistant_message", text: "DONE: the scan is done" },
  ]);
  await call(
    "agent.turn.after",
    {
      agent: peer.agent,
      turnId: turn.id,
      outcome: { kind: "completed" },
      timeline: [],
      turn: { ...turn, endedAt: new Date().toISOString() },
      result: {
        finalText: "DONE: the scan is done",
        prompts: [],
        items: entries.slice(-2),
        omittedItems: entries.length - 2,
        rows: {
          epoch: history(peer.agent.id).read({ limit: 1 }).epoch,
          startSeq: entries[0].seqStart,
          endSeq: entries.at(-1)!.seqEnd,
        },
      },
    },
    context,
  );
  await call("agent.finish.after", { agent: peer.agent, outcome: { kind: "idle" } }, context);
  for (let waited = 0; waited < 10; waited += 1) await settle();
  const found = JSON.parse(await lead.call("seatwork_knowledge", { do: "search", q: "session refresh timeout" }));
  assert.ok(
    found.hits.some((hit: { kind: string }) => hit.kind === "shell"),
    JSON.stringify(found),
  );
});
