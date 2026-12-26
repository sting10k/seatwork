import { PROJECT, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { roomProjectDir } from "../server/orchestration/registry";
import bounds from "../shared/knowledge.json";
import settings from "../shared/settings.json";
import { REGISTRY_LOG } from "../server/paths";
import { decisionsOn, pluginRoom } from "./support/plugin";
import { projectFolder, turnOf, type TestSeat } from "./support/seats";

/** A seat open when the room's files change its role's prompt is given the new one through Paseo's reload, which keeps its session: at the room's start on the new files, or at its turn end where it was at work. */

const { seat, restart, turnEnds, agents, call, context } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer"],
  {
    timers: "clock",
    policy: decisionsOn,
  },
);

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const role = (name: string) => join(ROOM_HOME, "room", "roles", `${name}.md`);

/** The room's files moved on and the plugin started again on them, and a minute passes with no word from the app. */
async function movedOn(change: () => void): Promise<void> {
  change();
  await restart();
  mock.timers.tick(60_000);
  for (let waited = 0; waited < 10; waited += 1) await settle();
}

/** How many times the app was asked to reload a seat, counted from now. */
function reloads(who: TestSeat): () => number {
  const handle = agents[who.agent.id] as { reload(options: object): Promise<unknown> };
  const reload = handle.reload;
  let asked = 0;
  handle.reload = (options) => ((asked += 1), reload(options));
  return () => asked;
}

/** A role's page with one more line, and a way to put it back. */
function added(name: string, line: string): { write(): void; restore(): void } {
  const before = readFileSync(role(name), "utf8");
  return {
    write: () => writeFileSync(role(name), `${before.trimEnd()}\n${line}\n`),
    restore: () => writeFileSync(role(name), before),
  };
}

test("an open seat whose role's prompt changed runs, once the room starts on the new files, on the prompt a new seat of its kind starts on, and is asked for nothing; a seat whose prompt stands is not reloaded", async () => {
  const hq = await seat("hq-stands", "claude-hq", null, "[HQ] room", roomProjectDir());
  const lead = await seat("lead-changed", "claude-lead", null, "[Lead] stream", PROJECT);
  const peer = await seat("peer-changed", "claude-peer", lead.agent.id, "[Peer:review] abc1", PROJECT, "review");
  const [hqReloads, leadReloads] = [reloads(hq), reloads(lead)];
  const leadLine = added("lead", "- A Lead names the commit it accepts.");
  const peerLine = added("peer", "- Run the tests before you hand in.");
  try {
    await movedOn(() => (leadLine.write(), peerLine.write()));
    assert.ok(lead.prompt.includes("- A Lead names the commit it accepts."));
    assert.ok(peer.prompt.includes("- Run the tests before you hand in."));
    const freshLead = await seat("lead-fresh", "claude-lead", null, "[Lead] stream", PROJECT);
    const freshPeer = await seat(
      "peer-fresh",
      "claude-peer",
      freshLead.agent.id,
      "[Peer:review] abc1",
      PROJECT,
      "review",
    );
    assert.equal(lead.prompt, freshLead.prompt);
    assert.equal(peer.prompt, freshPeer.prompt, "a seat told nothing of the room too, by its own page");
    assert.deepEqual([lead.inbox, peer.inbox], [[], []], "no turn is started for it");
    assert.equal(hqReloads(), 0);

    await movedOn(() => {});
    assert.equal(leadReloads(), 1, "a seat on the prompt in force is not reloaded again at the next start");
  } finally {
    leadLine.restore();
    peerLine.restore();
    await movedOn(() => {});
  }
});

test("a seat at work when the room starts on changed files gets the new prompt at its turn end, never in its turn, and the room's log says so", async () => {
  const lead = await seat("lead-busy", "claude-lead", null, "[Lead] busy", PROJECT);
  const handle = agents[lead.agent.id] as { current(): object };
  const idle = handle.current;
  handle.current = () => ({ status: "running", provider: "claude-lead" });
  const line = added("lead", "- A Lead reads the timeline before it plans.");
  try {
    await movedOn(line.write);
    assert.ok(!lead.prompt.includes("- A Lead reads the timeline before it plans."), "a turn under way is not cut");

    handle.current = idle;
    await turnEnds(lead, "on it");
    assert.ok(lead.prompt.includes("- A Lead reads the timeline before it plans."));
    const hq = await seat("hq-reads-log", "claude-hq", null, "[HQ] room", roomProjectDir());
    const { lines } = JSON.parse(await hq.call("seatwork_room", { do: "log", q: "lead-busy" })) as {
      lines: { line: string }[];
    };
    assert.ok(
      lines.some(({ line }) => /reloaded lead-busy on its changed prompt/.test(line)),
      "a reload at a turn end left no line in the room's log",
    );
  } finally {
    line.restore();
    await movedOn(() => {});
  }
});

/** A turn a person opens in `who`, in which it records a rule. */
async function records(who: TestSeat, topic: string, statement: string, turnId: string): Promise<void> {
  await call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
  await who.call("seatwork_decisions", {
    do: "decide",
    whose: bounds.decide.byOwner,
    kind: bounds.decide.ruleKind,
    topic,
    statement,
  });
}

/** The text `from` mails `to`, as the turn it opens begins. */
async function mailed(from: TestSeat, to: TestSeat, body: string): Promise<string> {
  await from.mail({ to: to.agent.id, subject: body.slice(0, 20), body, needs: "nothing" });
  await settle();
  return to.inbox.at(-1)!;
}

/** Minutes pass on the room's clock, its minute's pass running each. */
async function passes(minutes: number): Promise<void> {
  for (let minute = 0; minute < minutes; minute += 1) {
    mock.timers.tick(60_000);
    for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  }
  for (let waited = 0; waited < 10; waited += 1) await settle();
}

/** A Lead of a new project and its Supervisor, the Lead at rest. */
async function pair(name: string): Promise<{ folder: string; supervisor: TestSeat; lead: TestSeat }> {
  const folder = projectFolder(name);
  const supervisor = await seat(`sup-${name}`, "claude-supervisor", null, `[Supervisor] ${name}`, folder);
  const lead = await seat(`lead-${name}`, "claude-lead", supervisor.agent.id, `[Lead] ${name}`, folder);
  return { folder, supervisor, lead };
}

/** The Supervisor records a rule in a turn of its own that ends. */
async function rules(supervisor: TestSeat, topic: string, statement: string): Promise<void> {
  await records(supervisor, topic, statement, `rules-${topic}`);
  await turnEnds(supervisor, "Recorded.");
  await settle();
}

/** The room's log of seats as the released version wrote it for `who`: without the mark of its prompt less its decisions, and without its prompt's mark too where `unmarked`. */
function released(who: TestSeat, unmarked = false): void {
  const lines = readFileSync(REGISTRY_LOG, "utf8").trim().split("\n");
  const kept = lines.map((line) => {
    const record = JSON.parse(line) as Record<string, unknown>;
    if (record.agentId !== who.agent.id) return line;
    const { base: _base, prompt, ...rest } = record;
    return JSON.stringify(unmarked ? rest : { ...rest, prompt });
  });
  writeFileSync(REGISTRY_LOG, `${kept.join("\n")}\n`);
}

test("a rule recorded before a restart of the plugin reaches the open Lead of its project: by no reload at the start's look while its cache may be warm, by a note where its next turn opens, and by its prompt laid again once it rested past the cache's time", async () => {
  const { supervisor, lead } = await pair("reload-rules");
  const leads = reloads(lead);
  await rules(supervisor, "review depth", "Every change gets one review from another family.");
  await movedOn(() => {});
  assert.equal(leads(), 0, "a warm seat was reloaded for its decisions alone");
  assert.doesNotMatch(lead.prompt, /review-depth/);
  assert.match(
    await mailed(supervisor, lead, "Review the parser."),
    /review-depth: Every change gets one review from another family\./,
  );
  await turnEnds(lead, "On it.");
  await passes(settings.cacheColdMinutes + 1);
  assert.equal(leads(), 1);
  assert.match(lead.prompt, /review-depth: Every change gets one review from another family\./);
});

test("an open Lead whose record the released version wrote, on the prompt in force, gains the mark of its prompt less its decisions at the start's look, so a rule recorded after and another restart reload it not while warm", async () => {
  const { supervisor, lead } = await pair("released-same");
  const leads = reloads(lead);
  await movedOn(() => released(lead));
  assert.equal(leads(), 0);
  await rules(supervisor, "branch names", "Every branch is named for its task.");
  await movedOn(() => {});
  assert.equal(leads(), 0, "reloaded for its decisions alone");
});

test("an open Lead whose record the released version wrote, on a prompt that differs, is reloaded once at the start's look though warm, and a rule recorded after and another restart reload it not while warm", async () => {
  const { supervisor, lead } = await pair("released-moved");
  const leads = reloads(lead);
  await rules(supervisor, "push", "Push through a pull request only.");
  await movedOn(() => released(lead));
  assert.equal(leads(), 1);
  assert.match(lead.prompt, /push: Push through a pull request only\./);
  await rules(supervisor, "tags", "Every release carries a tag.");
  await movedOn(() => {});
  assert.equal(leads(), 1, "reloaded for its decisions alone");
});

test("an open Lead whose record the released version wrote with no mark of its prompt is not reloaded at the start's look", async () => {
  const { supervisor, lead } = await pair("released-unmarked");
  const leads = reloads(lead);
  await rules(supervisor, "logs", "Every failure is logged once.");
  await movedOn(() => released(lead, true));
  assert.equal(leads(), 0);
});

test("an open Lead whose record the released version wrote with no mark of its prompt, holding the mark of the block in force as laid or as told, is owed no note of it after a restart: its next turn opens on no decisions", async () => {
  const folder = projectFolder("released-told");
  const supervisor = await seat("sup-released-told", "claude-supervisor", null, "[Supervisor] released-told", folder);
  const told = await seat("lead-released-told", "claude-lead", supervisor.agent.id, "[Lead] released-told", folder);
  await rules(supervisor, "naming", "Every branch is named for its task.");
  assert.match(await mailed(supervisor, told, "Take the lexer."), /naming: Every branch is named for its task\./);
  await turnEnds(told, "On it.");
  const laid = await seat("lead-released-laid", "claude-lead", supervisor.agent.id, "[Lead] released-laid", folder);
  assert.match(laid.prompt, /naming: Every branch is named for its task\./);
  await movedOn(() => {
    released(told, true);
    released(laid, true);
  });
  assert.doesNotMatch(await mailed(supervisor, told, "Review the parser."), /## Decisions in force/, "as told");
  assert.doesNotMatch(await mailed(supervisor, laid, "Review the printer."), /## Decisions in force/, "as laid");
});
