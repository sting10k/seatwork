import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginRoom } from "./support/plugin";
import type { TestSeat } from "./support/seats";

/** What a seat is told of its open seats where mail opens its turn, and of mail that waits while its turn runs. */

const { seat, turnEnds } = pluginRoom(["claude-supervisor", "claude-lead", "claude-peer"]);

/** The seats a seat's own seatwork_seats call prints, its minute counts left out, as they move with the clock. */
const seatsShown = async (who: TestSeat): Promise<string> =>
  (await who.call("seatwork_seats", {})).replace(/\d+ min/g, "N min");

/** The last text the room handed `who`, from the room's seats text on, its minute counts left out; empty where it holds none. */
const roomSeatsIn = (who: TestSeat): string => {
  const text = who.inbox.at(-1) ?? "";
  const at = text.lastIndexOf("\n[room] ");
  return at < 0 ? "" : text.slice(at + 1).replace(/\d+ min/g, "N min");
};

test("a Lead whose turn mail opens is handed, last, its open seats directly under it as seatwork_seats shows them, marked as the room's, once two are open", async () => {
  const supervisor = await seat("sup-seats", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-seats", "claude-lead", supervisor.agent.id, "[Lead] mesh");
  await seat("peer-seats-a", "claude-peer", lead.agent.id, "[Peer] parser");
  await supervisor.mail({ to: lead.agent.id, subject: "the parser", body: "Look at the parser first." });
  assert.match(lead.inbox.at(-1) ?? "", /Look at the parser first/);
  assert.equal(roomSeatsIn(lead), "", "a Lead with one open seat was handed its seats");
  await turnEnds(lead, "Looked at it.");

  await seat("peer-seats-b", "claude-peer", lead.agent.id, "[Peer] lexer");
  await supervisor.mail({ to: lead.agent.id, subject: "the lexer", body: "Now the lexer." });
  const got = lead.inbox.at(-1) ?? "";
  assert.match(got, /Now the lexer/);
  assert.equal(
    roomSeatsIn(lead),
    `[room] ${await seatsShown(lead)}`,
    "the Lead was not handed its seats as it lists them",
  );
  assert.ok(got.lastIndexOf("</mail>") < got.lastIndexOf("\n[room] "), "the seats went before the mail");
  await turnEnds(lead, "Looked at the lexer.");
});

test("a Supervisor whose turn mail opens is handed no seats text, however many Leads are open under it", async () => {
  const supervisor = await seat("sup-watch", "claude-supervisor", null, "[Supervisor] project");
  const first = await seat("lead-watch-a", "claude-lead", supervisor.agent.id, "[Lead] mesh");
  await seat("lead-watch-b", "claude-lead", supervisor.agent.id, "[Lead] docs");
  await first.mail({
    to: supervisor.agent.id,
    signal: "DECISION_NEEDED",
    subject: "which parser",
    body: "Stream or two passes?",
  });
  assert.match(supervisor.inbox.at(-1) ?? "", /Stream or two passes/);
  assert.equal(roomSeatsIn(supervisor), "", "a Supervisor was handed its seats");
});
