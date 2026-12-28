import { ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, before, mock, test } from "node:test";
import bounds from "../shared/knowledge.json";
import fork from "../shared/seams.json";
import settings from "../shared/settings.json";
import type { SetupCheck } from "../shared/setup";
import { roomProjectDir } from "../server/orchestration/registry";
import { PACKS_DIR, REGISTRY_LOG } from "../server/paths";
import { ownPath } from "./support/path";
import { decisionsOn, editPolicy, pluginRoom } from "./support/plugin";
import { PLUGIN_DIR } from "./support/room";
import { projectFolder, turnOf, type TestSeat } from "./support/seats";
import { agentCreate, FORK_SEAMS } from "./support/server";

/** An open seat on an agent CLI whose reload lays the new page beside the one it began on, as Antigravity's does: it is reloaded only where the tools it is offered changed, whatever else of its prompt moved, and what it reads of decisions and the model table is told it by notes; but one created where the daemon gives a page on the session's load alone, whose new page takes the old one's place, is laid it as a Claude seat is, for as long as it is open. */

ownPath();

/** A daemon that cannot give a seat its page on the load alone, and one that can. */
const WITHOUT = FORK_SEAMS.filter((id) => id !== fork.acpSystemPromptOnLoad);
const WITH = FORK_SEAMS;

const { seat, restart, endTurn, agents, client, call, context, server, startsSeats } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "agy-lead", "codex-scribe", "claude-peer", "codex-peer"],
  {
    timers: "clock",
    seams: WITHOUT,
    client: { providers: { waitForReady: async () => ({ entries: [] }) } },
    policy: (policy) => {
      decisionsOn(policy);
      policy.acp.agents.agy = { command: "/opt/agy/agy" };
    },
    // a Lead may sit on Antigravity, its home signed in
    before: () => {
      const table = join(ROOM_HOME, "room", "models.json");
      const models = JSON.parse(readFileSync(table, "utf8"));
      models.seats.lead.alternatives = [{ provider: "agy-lead/agy-model", thinking: "default" }];
      writeFileSync(table, JSON.stringify(models));
      const home = join(ROOM_HOME, "acp", "agy", "antigravity-cli");
      mkdirSync(home, { recursive: true });
      writeFileSync(join(home, "antigravity-oauth-token"), "{}");
    },
  },
);

const settle = async () => {
  for (let waited = 0; waited < 10; waited += 1) await new Promise((resolve) => setTimeout(resolve, 5));
};
const RULE = { topic: "merge rule", statement: "Every merge waits for a green run." };
const TOLD_RULE = /merge-rule: Every merge waits for a green run\./;
const TOLD_TIER = /\| light \| `claude-peer\/claude-sonnet-5-5` \|/;
const KNOWLEDGE = "seatwork_knowledge";
const cold = settings.cacheColdMinutes + 1;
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

/** Minutes pass on the room's clock, its minute's pass running each. */
async function passes(minutes: number): Promise<void> {
  for (let minute = 0; minute < minutes; minute += 1) {
    mock.timers.tick(60_000);
    for (let turn = 0; turn < 3; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  }
  await settle();
}

/** The plugin started again after `change`, its start's look at the open seats done. */
async function startedOn(change: () => void = () => {}): Promise<void> {
  await restart(change);
  await passes(1);
}

/** The room started again on a daemon that advertises `seams`, after `change`. */
const movedTo = (seams: readonly string[], change: () => void = () => {}): Promise<void> =>
  startedOn(() => {
    (server as { seams: readonly string[] }).seams = seams;
    change();
  });

/** Runs `work` with the room on the daemon that gives a page on the load alone, and moves it back after. */
async function onLoadAlone(work: () => Promise<void>): Promise<void> {
  await movedTo(WITH);
  try {
    await work();
  } finally {
    await movedTo(WITHOUT);
  }
}

/** A turn a person opens in `who`, left running. */
async function opens(who: TestSeat): Promise<string> {
  const turnId = `opens-${(turns += 1)}`;
  await call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
  return turnId;
}

/** The Supervisor records the rule in a turn of its own. */
async function rules(supervisor: TestSeat): Promise<void> {
  const turnId = await opens(supervisor);
  await supervisor.call("seatwork_decisions", {
    do: "decide",
    whose: bounds.decide.byOwner,
    kind: bounds.decide.ruleKind,
    ...RULE,
  });
  await endTurn(supervisor, [{ type: "assistant_message", text: "Recorded." }], turnId);
  await settle();
}

/** The text `from` mails `to`, as the turn it opens begins, that turn ended with `rows` before its answer. */
async function mailed(from: TestSeat, to: TestSeat, body: string, rows: object[] = []): Promise<string> {
  await from.mail({ to: to.agent.id, subject: body.slice(0, 20), body, needs: "nothing" });
  await settle();
  const text = to.inbox.at(-1)!;
  await endTurn(to, [...rows, { type: "assistant_message", text: "On it." }]);
  await settle();
  return text;
}

/** A project's Supervisor on Claude and its Lead on Antigravity, both at rest. */
async function pair(name: string): Promise<{ folder: string; supervisor: TestSeat; lead: TestSeat }> {
  const folder = projectFolder(name);
  const supervisor = await seat(`sup-${name}`, "claude-supervisor", null, `[Supervisor] ${name}`, folder);
  const lead = await seat(`lead-${name}`, "agy-lead", supervisor.agent.id, `[Lead] ${name}`, folder);
  return { folder, supervisor, lead };
}

/** The screen saves a project's own values. */
const saved = (name: string, values: object) => call("rpc setup.project", { name, models: null, ...values }, context);

/** The room's Peer tiers, the light one on another model. */
function peerTiers(): object {
  const { peer } = JSON.parse(readFileSync(join(ROOM_HOME, "room", "models.json"), "utf8"));
  const light = { ...peer.tiers.light, providers: ["claude-peer/claude-sonnet-5-5"] };
  return { peer: { ...peer, tiers: { ...peer.tiers, light } } };
}

const leadPage = join(ROOM_HOME, "room", "roles", "lead.md");

/** Runs `work` with the Lead's role page holding one more line, which `laid` writes, and puts the page back after. */
async function withNewPage(line: string, work: (laid: () => void) => Promise<void>): Promise<void> {
  const page = readFileSync(leadPage, "utf8");
  try {
    await work(() => writeFileSync(leadPage, `${page.trimEnd()}\n${line}\n`));
  } finally {
    writeFileSync(leadPage, page);
  }
}

/** What the Seatwork screen says of the seats on an older prompt; empty for no such check. */
async function older(): Promise<string> {
  const { get } = client.config;
  client.config.get = async () => {
    const { config } = await get();
    return { config: { ...config, plugins: { seatwork: { path: PLUGIN_DIR } } } };
  };
  try {
    const { checks } = (await call("rpc setup.state", {}, context)) as { checks: SetupCheck[] };
    return checks.find((check) => check.id === "older-seats")?.detail ?? "";
  } finally {
    client.config.get = get;
  }
}

/** The title the app shows of a seat, by which the screen names it. */
const titleOf = (who: TestSeat) => (agents[who.agent.id] as { current(): { title: string } }).current().title;

/** The app fails every reload of a seat from now. */
function failsReload(who: TestSeat): void {
  (agents[who.agent.id] as { reload(): Promise<unknown> }).reload = async () => {
    throw new Error("the provider did not open the session again");
  };
}

/** What the screen says of `who`, the one seat it names, its title taken out; the app has no seat open after. */
async function saidOf(who: TestSeat): Promise<string> {
  const [said, title] = [await older(), titleOf(who)];
  assert.ok(said.includes(title), `${title} is not named: ${said || "nothing said"}`);
  leaves();
  return said.replaceAll(title, "SEAT");
}

/** What the screen says of `who` with no other seat open, its title taken out. */
async function saidAlone(who: TestSeat): Promise<string> {
  const open = { ...agents };
  leaves();
  agents[who.agent.id] = open[who.agent.id];
  try {
    return await saidOf(who);
  } finally {
    Object.assign(agents, open);
  }
}

/** The successor the room starts for `lead` once its Supervisor asks for one and it wrote its handoff. */
async function rotated(supervisor: TestSeat, lead: TestSeat): Promise<TestSeat> {
  const handle = agents[lead.agent.id] as { current(): object; archive?(): Promise<void> };
  const { current } = handle;
  handle.current = () => ({ ...current(), model: "agy-model" });
  handle.archive = async () => {};
  const starts = startsSeats();
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id, why: "fresh context" });
  await endTurn(lead, [{ type: "assistant_message", text: "HANDOFF\nCURRENT TASK: parser\nBLOCKERS: none" }]);
  await settle();
  const next = starts.find((one) => one.request.config.provider.startsWith("agy-lead"))?.seat;
  assert.ok(next, "no successor started");
  return next;
}

/** Every seat is gone from the app. */
function leaves(): void {
  for (const id of Object.keys(agents)) delete agents[id];
}

/** Drops from the room's log of seats the marks `keys` of `who`, as a version before the room kept them wrote it. */
function without(who: TestSeat, ...keys: string[]): void {
  const lines = readFileSync(REGISTRY_LOG, "utf8").trim().split("\n");
  const kept = lines.map((line) => {
    const record = JSON.parse(line) as Record<string, unknown>;
    if (record.agentId === who.agent.id) for (const key of keys) delete record[key];
    return JSON.stringify(record);
  });
  writeFileSync(REGISTRY_LOG, `${kept.join("\n")}\n`);
}

// the room's first minute holds its start's look, a reload of its own
before(() => passes(1));

// a test's seats are gone from the app as it ends, so the screen names the next one's alone
afterEach(leaves);

test("a rule recorded for an open Antigravity Lead is told it where its next turn opens, once, and again after a compaction, and reloads it neither at rest past the cache's time nor at the end of the compacted turn", async () => {
  const { supervisor, lead } = await pair("agy-rule");
  const leads = reloads(lead);
  await rules(supervisor);
  await passes(cold);
  assert.equal(leads(), 0, "reloaded at rest past the cache's time");
  assert.match(await mailed(supervisor, lead, "Take the parser."), TOLD_RULE);
  const again = await mailed(supervisor, lead, "Take the printer.", [{ type: "compaction", status: "completed" }]);
  assert.doesNotMatch(again, TOLD_RULE, "told twice with no compaction between");
  assert.equal(leads(), 0, "reloaded at the end of its compacted turn");
  assert.match(await mailed(supervisor, lead, "Take the docs."), TOLD_RULE);
  await startedOn();
  assert.equal(leads(), 0, "reloaded at the room's start");
  assert.equal(await older(), "", "a Lead told its rules by notes is named as on an older prompt");
});

test("a change of the model table is told an open Antigravity Lead by a note, and reloads it neither at the room's start nor at rest past the cache's time", async () => {
  const { supervisor, lead } = await pair("agy-table");
  const leads = reloads(lead);
  await saved("agy-table", { models: peerTiers() });
  await startedOn();
  await passes(cold);
  assert.equal(leads(), 0);
  assert.equal(await older(), "", "a Lead told its table by a note is named as on an older prompt");
  assert.match(await mailed(supervisor, lead, "Take the parser."), TOLD_TIER);
  assert.equal(leads(), 0);
});

test("an open Antigravity Lead whose role's page changed, the model table with it, is not reloaded at the room's start, at rest past the cache's time or on switches given again as they stand, and is named on the screen", async () => {
  const { folder, supervisor, lead } = await pair("agy-page");
  const hq = await seat("hq-agy-page", "claude-hq", null, "[HQ] room", roomProjectDir());
  client.projects.list = async () => ({ projects: [{ projectDisplayName: "agy-page", projectRootPath: folder }] });
  const leads = reloads(lead);
  await saved("agy-page", { models: peerTiers() });
  await withNewPage("- A Lead names the commit it accepts.", async (laid) => {
    await startedOn(laid);
    await rules(supervisor);
    await passes(cold);
    await hq.call("seatwork_register_project", { path: folder, knowledge: "on", decisions: "on" });
    assert.equal(leads(), 0);
    const named = await older();
    assert.ok(named.includes(titleOf(lead)), named || "not named");
  });
});

test("the screen says of an open Antigravity Lead whose reload on its changed tools failed what it says of a Claude Lead whose reload failed, that the room gives it the prompt in force, and something else of one whose page alone changed", async () => {
  const folder = projectFolder("claude-failed");
  const claude = await seat("lead-claude-failed", "claude-lead", null, "[Lead] claude-failed", folder);
  failsReload(claude);
  await saved("claude-failed", { switches: { knowledge: "off" } });
  await settle();
  const given = await saidOf(claude);

  const { lead: failed } = await pair("agy-failed");
  failsReload(failed);
  await saved("agy-failed", { switches: { knowledge: "off" } });
  await settle();
  assert.equal(await saidOf(failed), given);

  const { lead: kept } = await pair("agy-kept");
  await withNewPage("- A Lead names the branch it works on.", async (laid) => {
    await startedOn(laid);
    assert.notEqual(await saidOf(kept), given);
  });
});

test("law presets given a project reload its open Lead on Claude and not the one on Antigravity, whose prompt they move too", async () => {
  const { folder, supervisor, lead } = await pair("agy-law");
  const other = await seat("lead-agy-law-claude", "claude-lead", supervisor.agent.id, "[Lead] law", folder);
  const [leads, others] = [reloads(lead), reloads(other)];
  const laws = join(PACKS_DIR, "demo", "laws");
  mkdirSync(laws, { recursive: true });
  writeFileSync(
    join(laws, "one-task.md"),
    '---\nname: One task\ndescription: "One."\n---\n\n- One task, one commit.\n',
  );
  await saved("agy-law", { lawPresets: ["one-task"] });
  await settle();
  assert.deepEqual([leads(), others()], [0, 1]);
});

test("a switch that takes a tool from an open Antigravity Lead reloads it at once at rest, and at its turn's end where it runs, on the tools in force, and its rules are still told it by a note", async () => {
  for (const [name, busy] of [
    ["agy-tool-rest", false],
    ["agy-tool-busy", true],
  ] as const) {
    const { supervisor, lead } = await pair(name);
    const leads = reloads(lead);
    await rules(supervisor);
    const turnId = busy ? await opens(lead) : null;
    await saved(name, { switches: { knowledge: "off" } });
    await settle();
    if (turnId) {
      assert.equal(leads(), 0, "reloaded in its turn");
      await endTurn(lead, [{ type: "assistant_message", text: "Done." }], turnId);
      await settle();
    }
    assert.equal(leads(), 1, name);
    assert.ok(!(await lead.listed()).includes(KNOWLEDGE), name);
    assert.match(await mailed(supervisor, lead, "Take the parser."), TOLD_RULE);
    await startedOn();
    await passes(cold);
    assert.equal(leads(), 1, "reloaded again on the tools it has");
  }
});

test("a tool the room's own policy takes while the plugin is down reloads an open Antigravity Lead at the room's start, once, and a rule recorded after names it on no older prompt", async () => {
  const { supervisor, lead } = await pair("agy-tool-room");
  const leads = reloads(lead);
  const mode = (value: string) => () => editPolicy((policy) => void (policy.knowledge.mode = value));
  try {
    await startedOn(mode("off"));
    assert.equal(leads(), 1);
    assert.ok(!(await lead.listed()).includes(KNOWLEDGE));
    await startedOn();
    assert.equal(leads(), 1);
    await rules(supervisor);
    assert.equal(await older(), "");
  } finally {
    await startedOn(mode("on"));
  }
});

test("an open Antigravity Lead recorded before the room kept the marks of its tools and page is not reloaded at the room's start though its page changed, is named on the screen then, and is reloaded at the next switch of its tools", async () => {
  const { lead } = await pair("agy-before");
  const table = await pair("agy-table-before");
  const [leads, tables] = [reloads(lead), reloads(table.lead)];
  await saved("agy-table-before", { models: peerTiers() });
  await startedOn(() => {
    without(lead, "tools", "page");
    without(table.lead, "tools", "page");
  });
  assert.deepEqual([leads(), tables()], [0, 0]);
  assert.equal(await older(), "", "named for its table alone, or for nothing");
  await withNewPage("- A Lead reads the timeline before it plans.", async (laid) => {
    await startedOn(() => {
      laid();
      without(lead, "tools", "page");
    });
    assert.equal(leads(), 0);
    assert.ok((await older()).includes(titleOf(lead)), "not named");
    await saved("agy-before", { switches: { knowledge: "off" } });
    await settle();
    assert.equal(leads(), 1);
    assert.ok(!(await lead.listed()).includes(KNOWLEDGE));
    assert.ok(!(await older()).includes(titleOf(lead)), "named on the prompt it was just laid");
  });
});

test("a new Antigravity seat is created with its page on the load alone only where the daemon can give it so, its creator's own options kept, and a Claude or Codex seat never is", async () => {
  const folder = projectFolder("agy-create");
  const lead = await seat("lead-agy-create", "claude-lead", null, "[Lead] create", folder);
  const optionsOf = async (provider: string, parent: string | null, given: object = {}) => {
    const config = { provider, cwd: folder, title: "[Seat] create", ...given };
    const made = (await call("agent.create.before", agentCreate(config, parent), context)) as {
      config: { providerOptions?: Record<string, unknown> };
    };
    return made.config.providerOptions ?? {};
  };
  const OPTION = "systemPromptMetaOnLoadOnly";
  assert.ok(!Object.hasOwn(await optionsOf("agy-lead", null), OPTION), "asked of a daemon that does not know it");
  await onLoadAlone(async () => {
    assert.deepEqual(await optionsOf("agy-lead", null, { providerOptions: { own: "kept" } }), {
      own: "kept",
      [OPTION]: true,
    });
    assert.ok(!Object.hasOwn(await optionsOf("claude-lead", null), OPTION));
    assert.ok(!Object.hasOwn(await optionsOf("codex-peer", lead.agent.id), OPTION));
  });
});

test("a rule recorded for an open Antigravity Lead given its page on the load alone reloads it, at rest past the cache's time or at the end of its compacted turn, and no note tells it what its page then says, after a compaction neither", async () => {
  await onLoadAlone(async () => {
    const { supervisor, lead } = await pair("load-rule");
    const leads = reloads(lead);
    await rules(supervisor);
    await passes(cold);
    assert.equal(leads(), 1, "not reloaded at rest past the cache's time");
    assert.match(lead.prompt, TOLD_RULE);
    const compaction = [{ type: "compaction", status: "completed" }];
    assert.doesNotMatch(await mailed(supervisor, lead, "Take the parser.", compaction), TOLD_RULE);
    assert.doesNotMatch(await mailed(supervisor, lead, "Take the printer."), TOLD_RULE, "told after a compaction");
    assert.equal(leads(), 1, "reloaded again on the prompt it has");

    const other = await pair("load-rule-told");
    const others = reloads(other.lead);
    await rules(other.supervisor);
    assert.match(await mailed(other.supervisor, other.lead, "Take the parser.", compaction), TOLD_RULE);
    assert.equal(others(), 1, "not reloaded at the end of its compacted turn");
    assert.match(other.lead.prompt, TOLD_RULE);
    assert.doesNotMatch(await mailed(other.supervisor, other.lead, "Take the printer."), TOLD_RULE);
  });
});

test("an open Antigravity Lead given its page on the load alone is still reloaded after the room starts again: on the model table, with no note of it then or after a compaction, on its role's page and on its project's law presets", async () => {
  await onLoadAlone(async () => {
    const { supervisor, lead } = await pair("load-restart");
    const leads = reloads(lead);
    await startedOn();
    assert.equal(leads(), 0, "reloaded with nothing changed");
    await saved("load-restart", { models: peerTiers() });
    await startedOn();
    await passes(cold);
    assert.equal(leads(), 1);
    assert.match(lead.prompt, TOLD_TIER);
    const compacted = await mailed(supervisor, lead, "Take the parser.", [{ type: "compaction", status: "completed" }]);
    assert.doesNotMatch(compacted, TOLD_TIER);
    assert.doesNotMatch(await mailed(supervisor, lead, "Take the printer."), TOLD_TIER, "told after a compaction");

    const laws = join(PACKS_DIR, "load", "laws");
    mkdirSync(laws, { recursive: true });
    writeFileSync(join(laws, "one-push.md"), '---\nname: One push\ndescription: "One."\n---\n\n- One push a day.\n');
    await saved("load-restart", { models: peerTiers(), lawPresets: ["one-push"] });
    await settle();
    assert.equal(leads(), 2);
    assert.match(lead.prompt, /One push a day\./);

    await withNewPage("- A Lead names the store it changes.", async (laid) => {
      await startedOn(laid);
      assert.equal(leads(), 3);
      assert.match(lead.prompt, /A Lead names the store it changes\./);
      assert.equal(await older(), "");
    });
  });
});

test("of two open Antigravity Leads on a daemon that gives a page on the load alone, the one created before it could is told a rule by a note and keeps its older page until archived, and the one created after is reloaded, and is said of as a Claude Lead is where its reload failed", async () => {
  const { folder, supervisor, lead: before } = await pair("load-mixed");
  await onLoadAlone(async () => {
    const lead = (id: string, provider: string) => seat(id, provider, supervisor.agent.id, `[Lead] ${id}`, folder);
    const after = await lead("load-mixed-after", "agy-lead");
    const claude = await lead("load-mixed-claude", "claude-lead");
    const [befores, afters] = [reloads(before), reloads(after)];
    await rules(supervisor);
    await passes(cold);
    assert.deepEqual([befores(), afters()], [0, 1]);
    assert.match(await mailed(supervisor, before, "Take the parser."), TOLD_RULE);
    assert.doesNotMatch(await mailed(supervisor, after, "Take the printer."), TOLD_RULE);

    failsReload(after);
    failsReload(claude);
    await withNewPage("- A Lead names the test it runs.", async (laid) => {
      await startedOn(laid);
      assert.equal(befores(), 0);
      const failed = await saidAlone(claude);
      assert.equal(await saidAlone(after), failed);
      assert.notEqual(await saidAlone(before), failed);
    });
  });
});

test("an Antigravity Lead given its page on the load alone is still reloaded once its daemon no longer gives one so, and one created there after is told by notes", async () => {
  let made!: Awaited<ReturnType<typeof pair>>;
  await onLoadAlone(async () => void (made = await pair("load-back")));
  const { folder, supervisor, lead } = made;
  const after = await seat("load-back-after", "agy-lead", supervisor.agent.id, "[Lead] after", folder);
  const [leads, afters] = [reloads(lead), reloads(after)];
  await rules(supervisor);
  await passes(cold);
  assert.deepEqual([leads(), afters()], [1, 0]);
  assert.doesNotMatch(await mailed(supervisor, lead, "Take the parser."), TOLD_RULE);
  assert.match(await mailed(supervisor, after, "Take the printer."), TOLD_RULE);
});

test("the successor of an Antigravity Lead given its page on the load alone is reloaded on a rule where its own daemon gave it its page so, and is told the rule by a note where it did not", async () => {
  const ruled = async (supervisor: TestSeat, lead: TestSeat) => {
    const next = await rotated(supervisor, lead);
    const nexts = reloads(next);
    await rules(supervisor);
    await passes(cold);
    return { reloads: nexts(), told: TOLD_RULE.test(await mailed(supervisor, next, "Take the parser.")) };
  };
  let back!: Awaited<ReturnType<typeof pair>>;
  await onLoadAlone(async () => {
    back = await pair("load-rotated-back");
    const { supervisor, lead } = await pair("load-rotated");
    assert.deepEqual(await ruled(supervisor, lead), { reloads: 1, told: false });
  });
  assert.deepEqual(await ruled(back.supervisor, back.lead), { reloads: 0, told: true });
});
