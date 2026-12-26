import { ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { before, mock, test } from "node:test";
import bounds from "../shared/knowledge.json";
import settings from "../shared/settings.json";
import { decisionsOn, pluginRoom } from "./support/plugin";
import { projectFolder, turnOf, type TestSeat } from "./support/seats";

/** An open seat learns of a change to the decisions it reads where its next turn opens, at the end of its context, and its system prompt is laid again only when its provider's cache of it is cold: past the cache's time at rest, or after its own compaction. */

const { seat, endTurn, agents, call, context, inBackground } = pluginRoom(
  ["claude-supervisor", "claude-lead", "codex-lead", "claude-peer"],
  {
    timers: "clock",
    policy: decisionsOn,
    // a Lead may sit on Codex too
    before: () => {
      const table = join(ROOM_HOME, "room", "models.json");
      const models = JSON.parse(readFileSync(table, "utf8"));
      models.seats.lead.alternatives = [{ provider: "codex-lead/gpt-6", thinking: "default" }];
      writeFileSync(table, JSON.stringify(models));
    },
  },
);

const settle = async () => {
  for (let waited = 0; waited < 10; waited += 1) await new Promise((resolve) => setTimeout(resolve, 10));
};
const HEADER = "## Decisions in force";
const blocks = (text: string) => text.split(HEADER).length - 1;
let turns = 0;

/** How many times the app reloaded a seat on a new prompt, counted from now. */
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

/** A turn a person opens in `who`, in which it makes each knowledge call, a rule's `decide` unless it says otherwise. */
async function records(who: TestSeat, calls: Record<string, unknown>[]): Promise<void> {
  const turnId = `records-${(turns += 1)}`;
  await call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
  for (const args of calls)
    await who.call("seatwork_decisions", {
      do: "decide",
      whose: bounds.decide.byOwner,
      kind: bounds.decide.ruleKind,
      ...args,
    });
  await endTurn(
    who,
    [
      { type: "user_message", text: "the rules" },
      { type: "assistant_message", text: "Recorded." },
    ],
    turnId,
  );
  await settle();
}

/** A turn a person opens in `who`, left running. */
async function opens(who: TestSeat): Promise<string> {
  const turnId = `opens-${(turns += 1)}`;
  await call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
  return turnId;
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
  await settle();
}

// the room's first minute holds its start's look, a reload of its own
before(() => passes(1));

test("after its Supervisor records a rule, an open Lead's prompt and the Supervisor's own are not reloaded while warm, no turn is opened for it, and the Lead's next turn opens with the block in force, once", async () => {
  const folder = projectFolder("follow-warm");
  const supervisor = await seat("sup-warm", "claude-supervisor", null, "[Supervisor] warm", folder);
  const lead = await seat("lead-warm", "claude-lead", supervisor.agent.id, "[Lead] warm", folder);
  const [sups, leads] = [reloads(supervisor), reloads(lead)];
  const [laid, inbox] = [lead.prompt, lead.inbox.length];
  await records(supervisor, [
    { topic: "review depth", statement: "Every change gets one review from another family." },
  ]);
  assert.deepEqual([sups(), leads()], [0, 0]);
  assert.equal(lead.prompt, laid);
  assert.equal(lead.inbox.length, inbox, "no turn is opened for it");
  const opened = await mailed(supervisor, lead, "Take the parser next.");
  assert.match(opened, /review-depth: Every change gets one review from another family\./);
  assert.equal(blocks(opened), 1);
  assert.equal(blocks(await mailed(supervisor, lead, "And the printer after it.")), 0, "it is told once");
});

test("five rules and a withdrawal recorded while a Lead is in its turn reach it in nothing of that turn, and its next turn opens with one block, the last state", async () => {
  const folder = projectFolder("follow-five");
  const supervisor = await seat("sup-five", "claude-supervisor", null, "[Supervisor] five", folder);
  const lead = await seat("lead-five", "claude-lead", supervisor.agent.id, "[Lead] five", folder);
  const leads = reloads(lead);
  const busy = await opens(lead);
  await records(
    supervisor,
    [1, 2, 3, 4, 5].map((step) => ({
      topic: `release step ${step}`,
      statement: `Every release runs step ${step} of the checklist.`,
    })),
  );
  await records(supervisor, [{ do: "withdraw", topic: "release step 3", reason: "The owner dropped step 3." }]);
  assert.equal(await lead.hook("Bash", { command: "ls" }, folder), "", "a turn under way is told nothing");
  await endTurn(lead, [{ type: "assistant_message", text: "on it" }], busy);
  await settle();
  assert.equal(leads(), 0);
  const opened = await mailed(supervisor, lead, "Ship the release.");
  assert.equal(blocks(opened), 1);
  for (const step of [1, 2, 4, 5]) assert.match(opened, new RegExp(`release-step-${step}: Every release runs step`));
  assert.doesNotMatch(opened, /release-step-3/);
});

test("a rule recorded and withdrawn before a Lead's next turn leaves what its prompt holds in force, and it is told nothing", async () => {
  const folder = projectFolder("follow-back");
  const supervisor = await seat("sup-back", "claude-supervisor", null, "[Supervisor] back", folder);
  const lead = await seat("lead-back", "claude-lead", supervisor.agent.id, "[Lead] back", folder);
  const leads = reloads(lead);
  await records(supervisor, [{ topic: "api prefix", statement: "Every endpoint keeps the v1 prefix." }]);
  await records(supervisor, [{ do: "withdraw", topic: "api prefix", reason: "The owner dropped the prefix rule." }]);
  assert.equal(leads(), 0);
  assert.equal(blocks(await mailed(supervisor, lead, "Carry on.")), 0);
});

for (const harness of ["claude", "codex"])
  test(`a ${harness} Lead whose turn a person opens after its Supervisor recorded a rule is given the block on its first shell call of that turn, once`, async () => {
    const folder = projectFolder(`follow-${harness}`);
    const supervisor = await seat(`sup-${harness}`, "claude-supervisor", null, `[Supervisor] ${harness}`, folder);
    const lead = await seat(`lead-${harness}`, `${harness}-lead`, supervisor.agent.id, `[Lead] ${harness}`, folder);
    await records(supervisor, [{ topic: "branch names", statement: "Every branch is named for its task." }]);
    await opens(lead);
    const first = await lead.hook("Bash", { command: "ls" }, folder, harness);
    const context = JSON.parse(first).hookSpecificOutput.additionalContext as string;
    assert.match(context, /branch-names: Every branch is named for its task\./);
    assert.equal(blocks(context), 1);
    assert.equal(await lead.hook("Bash", { command: "ls" }, folder, harness), "");
  });

test("a Lead and the Supervisor that recorded a rule, each at rest past the cache's hour, are reloaded on it then, not before, and the Lead's next turn opens with no note of it, as the reloaded prompt reaches its model at its next request", async () => {
  const folder = projectFolder("follow-cold");
  const supervisor = await seat("sup-cold", "claude-supervisor", null, "[Supervisor] cold", folder);
  const lead = await seat("lead-cold", "claude-lead", supervisor.agent.id, "[Lead] cold", folder);
  const [sups, leads] = [reloads(supervisor), reloads(lead)];
  await records(supervisor, [{ topic: "merge rule", statement: "Every merge waits for a green run." }]);
  await passes(settings.cacheColdMinutes - 2);
  assert.deepEqual([sups(), leads()], [0, 0], "a seat is not reloaded while its cache may be warm");
  await passes(3);
  assert.deepEqual([sups(), leads()], [1, 1]);
  for (const who of [supervisor, lead]) assert.match(who.prompt, /merge-rule: Every merge waits for a green run\./);
  assert.equal(blocks(await mailed(supervisor, lead, "Merge the parser.")), 0);
  await passes(settings.cacheColdMinutes + 1);
  assert.deepEqual([sups(), leads()], [1, 1], "a seat on the prompt in force is not reloaded again");
});

test("a Lead that rested past the cache's hour before its Supervisor recorded a rule is reloaded on it at once, and its next opening carries no note of it; the Supervisor, warm, is not reloaded", async () => {
  const folder = projectFolder("follow-rested");
  const supervisor = await seat("sup-rested", "claude-supervisor", null, "[Supervisor] rested", folder);
  const lead = await seat("lead-rested", "claude-lead", supervisor.agent.id, "[Lead] rested", folder);
  await endTurn(lead, [{ type: "assistant_message", text: "done for now" }]);
  await passes(settings.cacheColdMinutes + 1);
  const [sups, leads] = [reloads(supervisor), reloads(lead)];
  await records(supervisor, [{ topic: "doc rule", statement: "Every public function carries a doc line." }]);
  assert.deepEqual([sups(), leads()], [0, 1]);
  assert.match(lead.prompt, /doc-rule: Every public function carries a doc line\./);
  assert.equal(blocks(await mailed(supervisor, lead, "Document the parser.")), 0);
});

test("a rule and a purpose decided again as they stand owe an open Lead no note, and neither it nor the Supervisor a reload once their caches are cold", async () => {
  const folder = projectFolder("follow-same");
  const supervisor = await seat("sup-same", "claude-supervisor", null, "[Supervisor] same", folder);
  const lead = await seat("lead-same", "claude-lead", supervisor.agent.id, "[Lead] same", folder);
  const said = [
    { topic: "merge rule", statement: "Every merge waits for a green run.", detail: "On both machines." },
    { kind: bounds.decide.purposeKind, statement: "The parser reads every dialect." },
  ];
  await records(supervisor, said);
  await passes(settings.cacheColdMinutes + 1);
  const [sups, leads] = [reloads(supervisor), reloads(lead)];
  await records(supervisor, said);
  assert.equal(blocks(await mailed(supervisor, lead, "Merge the parser.")), 0);
  await endTurn(lead, [{ type: "assistant_message", text: "merged" }]);
  await passes(settings.cacheColdMinutes + 1);
  assert.deepEqual([sups(), leads()], [0, 0]);
});

test("the messages a rule in force comes from, named after it, owe an open Lead no note, and neither it nor the Supervisor a reload once their caches are cold", async () => {
  const folder = projectFolder("follow-named");
  const supervisor = await seat("sup-named", "claude-supervisor", null, "[Supervisor] named", folder);
  const lead = await seat("lead-named", "claude-lead", supervisor.agent.id, "[Lead] named", folder);
  const rule = { topic: "merge rule", statement: "Every merge waits for a green run.", detail: "On both machines." };
  await records(supervisor, [rule]);
  await endTurn(
    supervisor,
    [
      { type: "user_message", text: "Merge on green only.", clientMessageId: "typed-named" },
      { type: "assistant_message", text: "Kept." },
    ],
    "named-1",
  );
  await passes(settings.cacheColdMinutes + 1);
  const [sups, leads] = [reloads(supervisor), reloads(lead)];
  const { hits } = JSON.parse(String(await supervisor.call("seatwork_knowledge", { do: "search", q: "merge green" })));
  await records(supervisor, [{ ...rule, said: [hits[0].address] }]);
  const kept = await supervisor.call("seatwork_decisions", {
    do: "read",
    kind: bounds.decide.ruleKind,
    topic: "merge rule",
  });
  assert.match(JSON.stringify(kept), /Merge on green only\./);
  assert.equal(blocks(await mailed(supervisor, lead, "Merge the parser.")), 0);
  await endTurn(lead, [{ type: "assistant_message", text: "merged" }]);
  await passes(settings.cacheColdMinutes + 1);
  assert.deepEqual([sups(), leads()], [0, 0]);
});

test("a Lead told a rule at its turn's opening, then compacted before any reload, is reloaded on it at that turn's end and told nothing more", async () => {
  const folder = projectFolder("follow-compact");
  const supervisor = await seat("sup-compact", "claude-supervisor", null, "[Supervisor] compact", folder);
  const lead = await seat("lead-compact", "claude-lead", supervisor.agent.id, "[Lead] compact", folder);
  const leads = reloads(lead);
  await records(supervisor, [{ topic: "test runner", statement: "Run the tests with node --test only." }]);
  assert.equal(blocks(await mailed(supervisor, lead, "Fix the parser.")), 1);
  assert.equal(leads(), 0);
  await endTurn(lead, [
    { type: "compaction", status: "completed" },
    { type: "assistant_message", text: "still on the parser" },
  ]);
  await settle();
  assert.equal(leads(), 1);
  assert.match(lead.prompt, /test-runner: Run the tests with node --test only\./);
  assert.equal(blocks(await mailed(supervisor, lead, "And the printer.")), 0);
});

/** A Claude Lead told a rule at its turn's opening, whose next turn is compacted while its background work runs on, so the app holds its run past that turn. */
async function compactedHeld(name: string): Promise<{ supervisor: TestSeat; lead: TestSeat; leads: () => number }> {
  const folder = projectFolder(name);
  const supervisor = await seat(`sup-${name}`, "claude-supervisor", null, `[Supervisor] ${name}`, folder);
  const lead = await seat(`lead-${name}`, "claude-lead", supervisor.agent.id, `[Lead] ${name}`, folder);
  const leads = reloads(lead);
  await records(supervisor, [{ topic: "test runner", statement: "Run the tests with node --test only." }]);
  assert.equal(blocks(await mailed(supervisor, lead, "Fix the parser.")), 1);
  inBackground(lead);
  await endTurn(lead, [
    { type: "compaction", status: "completed" },
    { type: "assistant_message", text: "the parser's tests run in the background" },
  ]);
  await settle();
  assert.equal(leads(), 0, "reloaded with its run held");
  return { supervisor, lead, leads };
}

test("a Claude Lead compacted in a run its background work holds is not reloaded at that run's finish after a later turn, which tells it the block in force once, at its first shell call; a later compacted turn whose finish comes with it reloads it, and nothing is told after", async () => {
  const { supervisor, lead, leads } = await compactedHeld("follow-held");
  inBackground(lead, false);
  const woken = await opens(lead);
  const first = await lead.hook("Bash", { command: "cat parser.log" }, projectFolder("follow-held"));
  const context = JSON.parse(first).hookSpecificOutput.additionalContext as string;
  assert.equal(blocks(context), 1, "the note the compaction may have taken is not told again");
  assert.match(context, /test-runner: Run the tests with node --test only\./);
  assert.equal(await lead.hook("Bash", { command: "ls" }, projectFolder("follow-held")), "", "told twice");
  await endTurn(lead, [{ type: "assistant_message", text: "the parser's tests passed" }], woken);
  await settle();
  assert.equal(leads(), 0, "reloaded at a finish after a turn that began since its compaction");
  assert.equal(blocks(await mailed(supervisor, lead, "Fix the printer.")), 0, "told again at the next opening");
  await endTurn(lead, [
    { type: "compaction", status: "completed" },
    { type: "assistant_message", text: "still on the printer" },
  ]);
  await settle();
  assert.equal(leads(), 1, "not reloaded at the finish of its compacted turn");
  assert.match(lead.prompt, /test-runner: Run the tests with node --test only\./);
  assert.equal(blocks(await mailed(supervisor, lead, "And the docs.")), 0, "told after its reload");
});

test("a Claude Lead compacted in a held run and not reloaded at its finish is reloaded at rest past the cache's hour, once", async () => {
  const { lead, leads } = await compactedHeld("follow-held-cold");
  inBackground(lead, false);
  await endTurn(lead, [{ type: "assistant_message", text: "the parser's tests passed" }]);
  await settle();
  assert.equal(leads(), 0, "reloaded at a finish after a turn that began since its compaction");
  await passes(settings.cacheColdMinutes + 1);
  assert.equal(leads(), 1, "not reloaded at rest past the cache's hour");
  assert.match(lead.prompt, /test-runner: Run the tests with node --test only\./);
});

test("a Lead told a rule at its turn's opening while warm, then reloaded on it at rest past the cache's hour, is told it no second time, and a compaction after that reloads it no more", async () => {
  const folder = projectFolder("follow-after");
  const supervisor = await seat("sup-after", "claude-supervisor", null, "[Supervisor] after", folder);
  const lead = await seat("lead-after", "claude-lead", supervisor.agent.id, "[Lead] after", folder);
  const leads = reloads(lead);
  await records(supervisor, [{ topic: "lint rule", statement: "Every change passes the linter." }]);
  assert.equal(blocks(await mailed(supervisor, lead, "Lint the parser.")), 1);
  await endTurn(lead, [{ type: "assistant_message", text: "linted" }]);
  await passes(settings.cacheColdMinutes + 1);
  assert.equal(leads(), 1);
  assert.match(lead.prompt, /lint-rule: Every change passes the linter\./);
  assert.equal(blocks(await mailed(supervisor, lead, "Lint the printer.")), 0);
  await endTurn(lead, [
    { type: "compaction", status: "completed" },
    { type: "assistant_message", text: "linting" },
  ]);
  await settle();
  assert.equal(leads(), 1, "its prompt was the one in force");
  assert.equal(blocks(await mailed(supervisor, lead, "Lint the docs.")), 0);
});

test("a Lead told a rule by a note, whose rule then changes, and that is reloaded on the change at rest before its next opening, is told the block in force at that opening, once, as the note in its context stands in place of the reloaded prompt's block", async () => {
  const folder = projectFolder("follow-retold");
  const supervisor = await seat("sup-retold", "claude-supervisor", null, "[Supervisor] retold", folder);
  const lead = await seat("lead-retold", "claude-lead", supervisor.agent.id, "[Lead] retold", folder);
  const leads = reloads(lead);
  await records(supervisor, [{ topic: "merge gate", statement: "Every merge waits for one review." }]);
  assert.match(await mailed(supervisor, lead, "Merge the parser."), /merge-gate: Every merge waits for one review\./);
  await endTurn(lead, [{ type: "assistant_message", text: "merged" }]);
  await records(supervisor, [{ topic: "merge gate", statement: "Every merge waits for two reviews." }]);
  await passes(settings.cacheColdMinutes + 1);
  assert.equal(leads(), 1, "reloaded at rest past the hour");
  assert.match(lead.prompt, /merge-gate: Every merge waits for two reviews\./);
  const opened = await mailed(supervisor, lead, "Merge the printer.");
  assert.equal(blocks(opened), 1, "its next opening carries the block in force");
  assert.match(opened, /merge-gate: Every merge waits for two reviews\./);
  assert.equal(blocks(await mailed(supervisor, lead, "Merge the docs.")), 0);
});

test("a Lead told a rule by a note and reloaded on that same rule at rest, whose rule then changes and that is reloaded on the change before its next opening, is told the block in force at that opening, once, as the note stays in its context", async () => {
  const folder = projectFolder("follow-twice");
  const supervisor = await seat("sup-twice", "claude-supervisor", null, "[Supervisor] twice", folder);
  const lead = await seat("lead-twice", "claude-lead", supervisor.agent.id, "[Lead] twice", folder);
  const leads = reloads(lead);
  await records(supervisor, [{ topic: "deploy day", statement: "Deploys go out on Tuesdays." }]);
  assert.match(await mailed(supervisor, lead, "Deploy the parser."), /deploy-day: Deploys go out on Tuesdays\./);
  await endTurn(lead, [{ type: "assistant_message", text: "deployed" }]);
  await passes(settings.cacheColdMinutes + 1);
  assert.equal(leads(), 1, "reloaded at rest on the rule it was told");
  await records(supervisor, [{ topic: "deploy day", statement: "Deploys go out on Thursdays." }]);
  assert.equal(leads(), 2, "reloaded at once on the change, at rest past the hour");
  const opened = await mailed(supervisor, lead, "Deploy the printer.");
  assert.equal(blocks(opened), 1, "its next opening carries the block in force");
  assert.match(opened, /deploy-day: Deploys go out on Thursdays\./);
  assert.equal(blocks(await mailed(supervisor, lead, "Deploy the docs.")), 0);
});

test("a project's record turned off on the screen lays its open Supervisor and Lead at rest the tools in force at once, a Lead on a CLI that keeps the page it began on still told at its next opening the rule it has not read, and its Peer, whose tools and prompt stand, laid nothing", async () => {
  const folder = projectFolder("follow-switch");
  const supervisor = await seat("sup-switch", "claude-supervisor", null, "[Supervisor] switch", folder);
  const lead = await seat("lead-switch", "codex-lead", supervisor.agent.id, "[Lead] switch", folder);
  const peer = await seat("peer-switch", "claude-peer", lead.agent.id, "[Peer] switch", folder);
  const done = [reloads(supervisor), reloads(lead), reloads(peer)];
  await records(supervisor, [
    { topic: "review depth", statement: "Every change gets one review from another family." },
  ]);
  assert.deepEqual(
    done.map((count) => count()),
    [0, 0, 0],
  );
  await call("rpc setup.project", { name: "follow-switch", models: null, switches: { knowledge: "off" } }, context);
  await settle();
  assert.deepEqual(
    done.map((count) => count()),
    [1, 1, 0],
    "the seats whose tools changed were not laid them at once, or one whose tools stand was",
  );
  for (const who of [supervisor, lead]) assert.ok(!(await who.listed()).includes("seatwork_knowledge"), who.agent.id);
  const opened = await mailed(supervisor, lead, "Take the parser next.");
  assert.equal(blocks(opened), 1, "the Lead's page still holds the block it began on, so the note is owed");
  assert.match(opened, /review-depth: Every change gets one review from another family\./);
});

test("a Lead on a CLI that keeps the page it began on, reloaded on a rule at rest past the cache's hour, is still told the rule by a note at its next opening, as the reload lays it no new block, and told it again where a compaction may have taken that note", async () => {
  const folder = projectFolder("follow-page");
  const supervisor = await seat("sup-page", "claude-supervisor", null, "[Supervisor] page", folder);
  const lead = await seat("lead-page", "codex-lead", supervisor.agent.id, "[Lead] page", folder);
  const leads = reloads(lead);
  await records(supervisor, [{ topic: "merge rule", statement: "Every merge waits for a green run." }]);
  await passes(settings.cacheColdMinutes + 1);
  assert.equal(leads(), 1);
  const opened = await mailed(supervisor, lead, "Merge the parser.");
  assert.equal(blocks(opened), 1);
  assert.match(opened, /merge-rule: Every merge waits for a green run\./);
  await endTurn(lead, [
    { type: "compaction", status: "completed" },
    { type: "assistant_message", text: "still merging" },
  ]);
  await settle();
  assert.equal(leads(), 1, "reloaded again after its compaction on the prompt it has");
  const again = await mailed(supervisor, lead, "Merge the printer.");
  assert.equal(blocks(again), 1, "the note the compaction may have taken is told again");
  assert.equal(blocks(await mailed(supervisor, lead, "Merge the docs.")), 0, "and once");
});
