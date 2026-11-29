import { PROJECT, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { roomProjectDir } from "../server/orchestration/registry";
import bounds from "../shared/knowledge.json";
import { decisionsOn, pluginRoom } from "./support/plugin";
import { projectFolder, turnOf, type TestSeat } from "./support/seats";

/** A seat open when the room's files change its role's prompt is given the new one through Paseo's reload, which keeps its session: at the room's start on the new files, or at its turn end where it was at work. */

const { seat, restart, turnEnds, agents, call, context } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer"],
  {
    timers: "minute",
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
  await who.call("seatwork_decisions", { do: "decide", kind: bounds.decide.ruleKind, topic, statement });
}

/** The text `from` mails `to`, as the turn it opens begins. */
async function mailed(from: TestSeat, to: TestSeat, body: string): Promise<string> {
  await from.mail({ to: to.agent.id, subject: body.slice(0, 20), body, needs: "nothing" });
  await settle();
  return to.inbox.at(-1)!;
}

const HEADER = "## Decisions in force";

test("a rule recorded before a restart of the plugin reaches the prompt of the open Lead of its project at the start's look, and the Lead's next turn opens with no note of it, as the reloaded prompt reaches its model at its next request", async () => {
  const folder = projectFolder("reload-rules");
  const supervisor = await seat("sup-rules", "claude-supervisor", null, "[Supervisor] rules", folder);
  const lead = await seat("lead-rules", "claude-lead", supervisor.agent.id, "[Lead] rules", folder);
  await records(supervisor, "review depth", "Every change gets one review from another family.", "rules");
  await turnEnds(supervisor, "Recorded.");
  await settle();
  assert.doesNotMatch(lead.prompt, /review-depth/, "a warm seat is not reloaded");
  await movedOn(() => {});
  assert.match(lead.prompt, /review-depth: Every change gets one review from another family\./);
  assert.ok(!(await mailed(supervisor, lead, "Review the parser.")).includes(HEADER));
});
