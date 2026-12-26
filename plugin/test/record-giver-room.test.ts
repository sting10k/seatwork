import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { openingRow, projectFolder, turnOf, type TestSeat } from "./support/seats";

/** Who gave each prompt of a seat's turns, as the record keeps it, from the app's word of the turn's end. */

const { call, context, cutTurn, endTurn, seat, startsSeats, typed } = pluginRoom([
  "claude-supervisor",
  "claude-lead",
  "claude-peer",
]);
const starts = startsSeats();

const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

const said = (text: string) => ({ type: "assistant_message", text });

/** A Supervisor's Lead in the project `name`, and the Peer it opens on `brief` with its start as the room asked it. */
async function opened(name: string, brief: string) {
  const root = projectFolder(name);
  const supervisor = await seat(`sup-${name}`, "claude-supervisor", null, "[Supervisor] demo", root);
  const lead = await seat(`lead-${name}`, "claude-lead", supervisor.agent.id, "[Lead] demo", root);
  const before = starts.length;
  await lead.call("seatwork_open", { role: "peer", tier: "standard", title: "Hours", brief });
  const start = starts[before];
  assert.ok(start?.seat, start?.error?.message ?? "the Peer did not start");
  return { supervisor, lead, peer: start.seat, asked: start.request };
}

/** The kind and words of each prompt the record keeps of `who`, by the search of `reader`, oldest turn first; every prompt a test gives holds the word "hours". */
async function promptsOf(reader: TestSeat, who: TestSeat): Promise<string[]> {
  const { hits } = JSON.parse(
    await reader.call("seatwork_knowledge", {
      do: "search",
      q: "hours",
      agent: who.agent.id,
      kinds: ["owner", "prompt", "mail"],
    }),
  ) as { hits: { kind: string; at: string; address: string; text: string }[] };
  const place = (hit: { at: string; address: string }) => `${hit.at}${hit.address}`;
  return hits
    .sort((a, b) => place(a).localeCompare(place(b)))
    .map((hit) => `${hit.kind}: ${hit.text.replace(/[[\]]/g, "")}`);
}

test("the brief a Lead opened a Peer on is kept as a brief, and what a person types into that same turn as the person's", async () => {
  const { lead, peer, asked } = await opened("giver-open", "Parse the hours.");
  await startTurn(peer, "open-1");
  await endTurn(
    peer,
    [openingRow(asked), said("Started."), { type: "user_message", text: "Round the hours.", clientMessageId: "app-1" }],
    "open-1",
  );
  assert.deepEqual(await promptsOf(lead, peer), ["prompt: Parse the hours.", "owner: Round the hours."]);
});

test("after the app cut a seat's first turn, by a restart that kept nothing of it or with its runtime, what a person types next is the person's, not the seat's brief", async () => {
  for (const cause of ["daemon_restarted", "agent_closed"]) {
    const { lead, peer } = await opened(`giver-${cause.replace("_", "-")}`, "Parse the hours.");
    await startTurn(peer, `${cause}-1`);
    await cutTurn(peer, cause);
    await typed(peer, "Keep the hours whole.");
    await endTurn(peer, [said("Kept.")]);
    assert.deepEqual(await promptsOf(lead, peer), ["owner: Keep the hours whole."], cause);
  }
});

test("a person's words that open a Supervisor the person made are the person's, and another plugin's prompt to it, which the turn's result names, is mail", async () => {
  const { supervisor } = await opened("giver-person", "Parse the hours.");
  const at = new Date().toISOString();
  const prompts = [
    { text: "Plan the hours.", messageId: "app-2", source: { kind: "person" }, timestamp: at },
    { text: "The hours check failed.", messageId: "x-1", source: { kind: "plugin", pluginId: "lint" }, timestamp: at },
  ];
  const turn = turnOf("person-1");
  await call("agent.turn.before", { agent: supervisor.agent, turnId: "person-1", turn }, context);
  const items = prompts.map(({ text, messageId }, index) => ({
    item: { type: "user_message", text, clientMessageId: messageId },
    timestamp: at,
    seqStart: index + 1,
    seqEnd: index + 1,
  }));
  const result = { finalText: null, prompts, items, omittedItems: 0, rows: { epoch: "e", startSeq: 1, endSeq: 2 } };
  await call(
    "agent.turn.after",
    {
      agent: supervisor.agent,
      turnId: "person-1",
      outcome: { kind: "completed" },
      turn: { ...turn, endedAt: at },
      result,
    },
    context,
  );
  assert.deepEqual(await promptsOf(supervisor, supervisor), [
    "owner: Plan the hours.",
    "mail: The hours check failed.",
  ]);
});
