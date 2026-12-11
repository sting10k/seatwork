import { ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, mock, test } from "node:test";
import settings from "../shared/settings.json";
import { roomProjectDir } from "../server/orchestration/registry";
import { pluginRoom } from "./support/plugin";
import { projectFolder, turnOf, type TestSeat } from "./support/seats";

/** An open seat whose page lists part of its project's model table learns of a change to that part with no restart of the room where its next turn opens or in the answer of its next room tool that uses the table, once, and its page is laid again only when its provider's cache of it is cold. */

const { seat, agents, client, call, context, endTurn, inBackground, restart, startsSeats } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "codex-lead", "codex-scribe", "claude-peer", "codex-peer"],
  {
    timers: "clock",
    // a Lead may sit on Codex too
    before: () => {
      const table = join(ROOM_HOME, "room", "models.json");
      const models = JSON.parse(readFileSync(table, "utf8"));
      models.seats.lead.alternatives = [
        ...(models.seats.lead.alternatives ?? []),
        { provider: "codex-lead/gpt-6", thinking: "high" },
      ];
      writeFileSync(table, JSON.stringify(models));
    },
  },
);

const settle = async () => {
  for (let waited = 0; waited < 10; waited += 1) await new Promise((resolve) => setTimeout(resolve, 10));
};

/** Minutes pass on the room's clock, its minute's pass running each. */
async function passes(minutes: number): Promise<void> {
  for (let minute = 0; minute < minutes; minute += 1) {
    mock.timers.tick(60_000);
    for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  }
  await settle();
}

/** How many times the room has laid `who`'s prompt again since this was asked. */
function reloads(who: TestSeat): () => number {
  const handle = agents[who.agent.id] as { reload(options: object): Promise<unknown> };
  const reload = handle.reload;
  let done = 0;
  handle.reload = async (options) => {
    const answer = await reload(options);
    done += 1;
    return answer;
  };
  return () => done;
}

/** The room's own table, as shipped. */
const shipped = () => JSON.parse(readFileSync(join(ROOM_HOME, "room", "models.json"), "utf8"));

/** A project's own Lead row: one seat, no other. */
const LEAD_ROW = { seats: { lead: { provider: "claude-lead/claude-fable-5-2", thinking: "high" } } };

/** A project's own Peer tiers: the room's, the light tier on another model. */
function peerTiers(): object {
  const peer = shipped().peer;
  return {
    peer: {
      ...peer,
      tiers: { ...peer.tiers, light: { ...peer.tiers.light, providers: ["claude-peer/claude-sonnet-5-5"] } },
    },
  };
}

const LEAD_LINE = /in the project's workspace on `claude-lead\/claude-fable-5-2`/;
const TIER_LINE = /\| light \| `claude-peer\/claude-sonnet-5-5` \|/;
const NOTE = "The model table of your project changed.";
const notes = (text: string) => text.split(NOTE).length - 1;

/** The screen saves a project's own table. */
const saved = (name: string, models: object) => call("rpc setup.project", { name, models }, context);

/** The text `from` mails `to`, as the turn it opens begins. */
async function mailed(from: TestSeat, to: TestSeat, body: string): Promise<string> {
  await from.mail({ to: to.agent.id, subject: body.slice(0, 20), body, needs: "nothing" });
  await settle();
  const text = to.inbox.at(-1)!;
  await endTurn(to, [{ type: "assistant_message", text: "On it." }]);
  await settle();
  return text;
}

// the room's first minute holds its start's look, a reload of its own
before(() => passes(1));

test("at a change of a project's Lead row on the screen, its open Supervisor is told the Lead's seats in force where its next mail opens a turn, once, never at a call inside a turn, and is not laid again while warm; its Lead, whose page lists no Lead seat, is told nothing", async () => {
  const folder = projectFolder("table-lead");
  const supervisor = await seat("sup-table-lead", "claude-supervisor", null, "[Supervisor] lead", folder);
  const lead = await seat("lead-table-lead", "claude-lead", supervisor.agent.id, "[Lead] lead", folder);
  const [sups, leads] = [reloads(supervisor), reloads(lead)];
  await saved("table-lead", LEAD_ROW);
  await call("agent.turn.before", { agent: supervisor.agent, turnId: "sup-own", turn: turnOf("sup-own") }, context);
  assert.equal(notes(await supervisor.hook("Bash", { command: "git status" }, folder)), 0, "told inside a turn");
  await endTurn(supervisor, [{ type: "assistant_message", text: "Where things stand." }]);
  const opened = await mailed(lead, supervisor, "The parser is half done.");
  assert.equal(notes(opened), 1);
  assert.match(opened, LEAD_LINE);
  assert.equal(notes(await mailed(lead, supervisor, "The parser is done.")), 0, "it is told once");
  assert.equal(
    notes(await mailed(supervisor, lead, "Take the printer.")),
    0,
    "the Lead was told of a row its page lists not",
  );
  assert.deepEqual([sups(), leads()], [0, 0]);
  const starts = startsSeats();
  const answer = await supervisor.call("seatwork_open", {
    role: "lead",
    title: "Build the printer",
    brief: "Build it.",
  });
  assert.ok(starts[0]?.seat, starts[0]?.error?.message ?? "no start");
  assert.equal(notes(answer), 0, "the tool told it again");
});

test("a Supervisor owed its table's part is told it in the answer of its next seatwork_open, and the turn that opens after carries it no more", async () => {
  const folder = projectFolder("table-tool");
  const supervisor = await seat("sup-table-tool", "claude-supervisor", null, "[Supervisor] tool", folder);
  const lead = await seat("lead-table-tool", "claude-lead", supervisor.agent.id, "[Lead] tool", folder);
  await saved("table-tool", LEAD_ROW);
  startsSeats();
  const answer = await supervisor.call("seatwork_open", {
    role: "lead",
    title: "Build the printer",
    brief: "Build it.",
  });
  assert.equal(notes(answer), 1);
  assert.match(answer, LEAD_LINE);
  assert.equal(notes(await mailed(lead, supervisor, "The parser is done.")), 0, "it is told twice");
});

test("at a change of a project's Peer tiers by HQ, its open Lead and Supervisor are each told the tier table in force where their next turn opens", async () => {
  const folder = projectFolder("table-tiers");
  client.projects.list = async () => ({ projects: [{ projectDisplayName: "table-tiers", projectRootPath: folder }] });
  const hq = await seat("hq-table-tiers", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-table-tiers", "claude-supervisor", hq.agent.id, "[Supervisor] tiers", folder);
  const lead = await seat("lead-table-tiers", "claude-lead", supervisor.agent.id, "[Lead] tiers", folder);
  // the Lead's first turn, on its brief, and the Supervisor's turn its report opens, come before the change
  await endTurn(lead, [{ type: "assistant_message", text: "Read the brief." }]);
  await endTurn(supervisor, [{ type: "assistant_message", text: "Read the plan." }]);
  await hq.call("seatwork_register_project", { path: folder, name: "table-tiers", models: peerTiers() });
  const toLead = await mailed(supervisor, lead, "Take the printer.");
  assert.equal(notes(toLead), 1);
  assert.match(toLead, TIER_LINE);
  const toSupervisor = await mailed(lead, supervisor, "The printer is next.");
  assert.equal(notes(toSupervisor), 1);
  assert.match(toSupervisor, TIER_LINE);
  assert.doesNotMatch(toSupervisor, LEAD_LINE);
});

test("a Supervisor owed its table's part and untold when the room starts again is given its page at the start's look, and told nothing", async () => {
  const folder = projectFolder("table-restart");
  const untold = await seat("sup-table-untold", "claude-supervisor", null, "[Supervisor] untold", folder);
  const below = await seat("lead-table-untold", "claude-lead", untold.agent.id, "[Lead] untold", folder);
  const laid = reloads(untold);
  await saved("table-restart", LEAD_ROW);
  await restart();
  await passes(1);
  assert.equal(laid(), 1, "its page was not laid at the start's look");
  assert.match(untold.prompt, LEAD_LINE);
  assert.equal(notes(await mailed(below, untold, "The printer is done.")), 0);
});

test("a Supervisor behind on its table is laid again at rest past the cache's time, and one compacted at that turn's end, which then reads its page and is told nothing more", async () => {
  const folder = projectFolder("table-reload");
  const cold = await seat("sup-table-cold", "claude-supervisor", null, "[Supervisor] cold", folder);
  const compacted = await seat("sup-table-compact", "claude-supervisor", null, "[Supervisor] compact", folder);
  const below = await seat("lead-table-compact", "claude-lead", compacted.agent.id, "[Lead] compact", folder);
  const [colds, compacts] = [reloads(cold), reloads(compacted)];
  await saved("table-reload", LEAD_ROW);

  assert.equal(notes(await mailed(below, compacted, "The parser is half done.")), 1);
  await endTurn(compacted, [
    { type: "compaction", status: "completed" },
    { type: "assistant_message", text: "still on it" },
  ]);
  await settle();
  assert.equal(compacts(), 1, "not laid again at the end of its compacted turn");
  assert.match(compacted.prompt, LEAD_LINE);
  assert.equal(notes(await mailed(below, compacted, "The parser is done.")), 0);

  await passes(settings.cacheColdMinutes - 2);
  assert.equal(colds(), 0, "laid again while its cache may be warm");
  await passes(3);
  assert.equal(colds(), 1, "not laid again once cold");
  assert.match(cold.prompt, LEAD_LINE);
});

test("a Supervisor behind on its table, compacted in a run its background work holds, is not laid again at that run's finish after a later turn, is told its table's part where its next turn opens, once, and is laid again at the finish of a later compacted turn that comes with it, told nothing after", async () => {
  const folder = projectFolder("table-held");
  const supervisor = await seat("sup-table-held", "claude-supervisor", null, "[Supervisor] held", folder);
  const below = await seat("lead-table-held", "claude-lead", supervisor.agent.id, "[Lead] held", folder);
  const laid = reloads(supervisor);
  await saved("table-held", LEAD_ROW);
  assert.equal(notes(await mailed(below, supervisor, "The parser is half done.")), 1);
  inBackground(supervisor);
  await endTurn(supervisor, [
    { type: "compaction", status: "completed" },
    { type: "assistant_message", text: "the review runs in the background" },
  ]);
  await settle();
  inBackground(supervisor, false);
  await endTurn(supervisor, [{ type: "assistant_message", text: "the review passed" }]);
  await settle();
  assert.equal(laid(), 0, "laid again at a finish after a turn that began since its compaction");
  const opened = await mailed(below, supervisor, "The parser is done.");
  assert.equal(notes(opened), 1, "the note the compaction may have taken is not told again");
  assert.match(opened, LEAD_LINE);
  assert.equal(notes(await mailed(below, supervisor, "The printer is half done.")), 0, "told twice");
  await endTurn(supervisor, [
    { type: "compaction", status: "completed" },
    { type: "assistant_message", text: "still on it" },
  ]);
  await settle();
  assert.equal(laid(), 1, "not laid again at the finish of its compacted turn");
  assert.match(supervisor.prompt, LEAD_LINE);
  assert.equal(notes(await mailed(below, supervisor, "The printer is done.")), 0, "told after it was laid again");
});

test("a Lead whose agent CLI keeps the page it began on is told its table's part once, across a start of the room again and past the cache's time, and again after a compaction its context shows, as the note may be gone with what it held", async () => {
  const folder = projectFolder("table-keeps");
  client.projects.list = async () => ({ projects: [{ projectDisplayName: "table-keeps", projectRootPath: folder }] });
  const hq = await seat("hq-table-keeps", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-table-keeps", "claude-supervisor", hq.agent.id, "[Supervisor] keeps", folder);
  const lead = await seat("lead-table-keeps", "codex-lead", supervisor.agent.id, "[Lead] keeps", folder);
  await hq.call("seatwork_register_project", { path: folder, name: "table-keeps", models: peerTiers() });
  assert.equal(notes(await mailed(supervisor, lead, "Take the parser.")), 1);
  await restart();
  await passes(settings.cacheColdMinutes + 1);
  // the app reports the Lead's context as it stands after each turn
  const handle = agents[lead.agent.id] as { current(): object };
  const shown = handle.current.bind(handle);
  const held = (tokens: number) =>
    Object.assign(handle, { current: () => ({ ...shown(), lastUsage: { contextWindowUsedTokens: tokens } }) });
  held(150_000);
  assert.equal(notes(await mailed(supervisor, lead, "Take the printer.")), 0, "told again before a compaction");
  held(40_000);
  await endTurn(lead, [{ type: "assistant_message", text: "still on it" }]);
  await settle();
  const again = await mailed(supervisor, lead, "Take the docs.");
  assert.equal(notes(again), 1, "not told again after its compaction");
  assert.match(again, TIER_LINE);
  assert.equal(notes(await mailed(supervisor, lead, "Take the tests.")), 0, "told again twice");
});

test("a Supervisor owed its table's part is told it in the answer of its seatwork_rotate, and of one that asks again after the next change", async () => {
  const folder = projectFolder("table-rotate");
  const supervisor = await seat("sup-table-rotate", "claude-supervisor", null, "[Supervisor] rotate", folder);
  const lead = await seat("lead-table-rotate", "claude-lead", supervisor.agent.id, "[Lead] rotate", folder);
  await saved("table-rotate", LEAD_ROW);
  const asked = await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  assert.equal(notes(asked), 1);
  assert.match(asked, LEAD_LINE);
  await saved("table-rotate", { seats: { lead: { provider: "codex-lead/gpt-6", thinking: "high" } } });
  const again = await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  assert.equal(notes(again), 1);
  assert.match(again, /in the project's workspace on `codex-lead\/gpt-6`/);
});
