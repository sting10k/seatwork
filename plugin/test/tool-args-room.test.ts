import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { projectFolder, type TestSeat } from "./support/seats";
import { roomProjectDir } from "../server/orchestration/registry";

/** A room tool's arguments as a seat sends them, through the schema Paseo checks them by. */

const { seat, turnEnds } = pluginRoom(["claude-hq", "claude-supervisor", "claude-lead", "claude-peer"]);

/** A seat's id as a mail's header shows it. */
const short = (who: TestSeat) => who.agent.id.slice(0, 8);

test("a null in a field a seat may leave out is read as left out, not refused: a Lead's mail with null for its Owner, signal and copies goes up", async () => {
  const supervisor = await seat("sup-nulls", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-nulls", "claude-lead", supervisor.agent.id, "[Lead] stream");
  await lead.mail({
    to: null,
    signal: null,
    cc: null,
    needs: null,
    files: null,
    subject: "a question",
    body: "Which store?",
  });
  assert.equal(supervisor.inbox.length, 1);
  assert.match(supervisor.inbox[0], /Which store\?/);
});

test("a null where a tool reads a field's absence as a choice is that absence: HQ's trace with a null id opens a trace instead of looking one up", async () => {
  const hq = await seat("hq-nulls", "claude-hq", null, "[HQ] room", roomProjectDir());
  const opened = await hq.call("seatwork_room", {
    do: "trace",
    id: null,
    incident: null,
    hypothesis: "the store locks under two writers",
  });
  assert.match(opened, /the store locks under two writers/);
});

test("a seat named by the short id its mail's header shows is the seat its whole id names: copy, a follow-up's `from`, a search of the record and a rotation take it (l/doi-don-vi-9 F4)", async () => {
  const dir = projectFolder("short-ids");
  const sup = await seat("a7c1e0f2-sup", "claude-supervisor", null, "[Supervisor] short ids", dir);
  const lead = await seat("b7c1e0f2-lead", "claude-lead", sup.agent.id, "[Lead] short ids", dir);
  const peer = await seat("c7c1e0f2-peer", "claude-peer", lead.agent.id, "[Peer] short ids", dir);
  for (const word of [short(peer), `peer ${short(peer)}`])
    assert.match(await lead.call("seatwork_acceptance", { seat: word }), new RegExp(peer.agent.id), word);

  const made = JSON.parse(
    await lead.call("seatwork_followups", {
      do: "create",
      kind: "next",
      title: "Constants file",
      text: "The parser's constants move to a file of their own.",
      from: short(peer),
    }),
  ) as { id: string };
  const shown = JSON.parse(await lead.call("seatwork_followups", { do: "show", id: made.id })) as { from_task: string };
  assert.equal(shown.from_task, peer.agent.id, "the follow-up is not under the Peer's task");

  await turnEnds(peer, "The parser reads one more constant.");
  const found = JSON.parse(
    await lead.call("seatwork_knowledge", { do: "search", q: "parser constant", agent: short(peer) }),
  ) as { hits: unknown[] };
  assert.ok(found.hits.length > 0, "a search by the Peer's short id found none of its turns");

  await sup.call("seatwork_rotate", { agent_id: short(lead) });
  assert.ok(
    lead.inbox.some((text) => text.includes("HANDOFF")),
    "the Lead was not asked for its handoff",
  );
});

test("a word a tool's `seat` takes is refused for what is wrong with it: a short id two seats share as ambiguous, a seat that is not the caller's as not its own, a word that names no seat as none", async () => {
  const dir = projectFolder("seat-words");
  const sup = await seat("d4e5f6a7-sup", "claude-supervisor", null, "[Supervisor] seat words", dir);
  const lead = await seat("e4e5f6a7-lead", "claude-lead", sup.agent.id, "[Lead] seat words", dir);
  const other = await seat("f4e5f6a7-lead", "claude-lead", sup.agent.id, "[Lead] other words", dir);
  await seat("0a1b2c3d-peer-one", "claude-peer", lead.agent.id, "[Peer] one", dir);
  await seat("0a1b2c3d-peer-two", "claude-peer", lead.agent.id, "[Peer] two", dir);
  const theirs = await seat("1a1b2c3d-peer", "claude-peer", other.agent.id, "[Peer] theirs", dir);
  for (const [word, code] of [
    ["0a1b2c3d", "AMBIGUOUS_SEAT"],
    [short(theirs), "NOT_YOUR_SEAT"],
    [theirs.agent.id, "NOT_YOUR_SEAT"],
    ["2a1b2c3d", "UNKNOWN_SEAT"],
  ])
    await assert.rejects(lead.call("seatwork_acceptance", { seat: word }), new RegExp(`"code":"${code}"`), word);
});

test("a timeline read for a seat by a short id two Leads share is refused, not read for one of them", async () => {
  const dir = projectFolder("short-timeline");
  const sup = await seat("5b6c7d8e-sup", "claude-supervisor", null, "[Supervisor] short timeline", dir);
  const one = await seat("6b6c7d8e-lead-one", "claude-lead", sup.agent.id, "[Lead] one", dir);
  await seat("6b6c7d8e-lead-two", "claude-lead", sup.agent.id, "[Lead] two", dir);
  await assert.rejects(sup.call("seatwork_timeline", { do: "read", seat: short(one) }), /"code":"BAD_REQUEST"/);
  await sup.call("seatwork_timeline", { do: "read", seat: one.agent.id });
});
