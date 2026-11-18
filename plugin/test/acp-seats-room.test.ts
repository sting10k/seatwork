import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ACP_AGENTS, type AcpAgent } from "../shared/harness";
import { pluginRoom } from "./support/plugin";
import { keptRetries, PLUGIN_DIR, PROJECT, ROOM_HOME } from "./support/room";
import { type TestSeat, turnOf } from "./support/seats";
import { agentCreate } from "./support/server";
import { git, repoWith } from "./support/git";

/** Seats on ACP agents, each agent a profile of data: Antigravity's as shipped, and a made-up one with other capabilities that no code names. */

// a made-up agent: no hook, mail for now by a carrier the room does not build, else at a turn's end, its role at another path, no seam beyond the room's, its own sign-in file
(ACP_AGENTS as Record<string, AcpAgent>).kite = {
  label: "Kite",
  args: ["acp", "--state={home}"],
  homeEnv: "KITE_HOME",
  role: { channel: "meta", path: "kite.instructions" },
  seams: [],
  hook: null,
  questionTools: [],
  carriers: ["refusal", "turnEnd"],
  failures: {
    codes: { "acp.max_tokens": "service" },
    sentences: [{ starts: "Kite is out of credit", kind: "limited" }],
  },
  signIn: { files: [["auth/kite.json"]], how: "Sign Kite in at {home} yourself." },
  keepOutOfCommits: [],
};

// another, whose program this machine's policy does not name
(ACP_AGENTS as Record<string, AcpAgent>).wren = { ...ACP_AGENTS.kite, label: "Wren", homeEnv: "WREN_HOME" };

const { call, client, context, seat, turnEnds, fails, endTurn } = pluginRoom(
  ["claude-supervisor", "claude-lead", "agy-lead", "kite-lead", "wren-lead", "claude-peer", "agy-peer"],
  {
    policy: (policy) => {
      policy.acp.agents.agy = { command: "/opt/agy/agy-acp" };
      policy.acp.agents.kite = { command: "/opt/kite/kite" };
    },
    // a Lead may sit on either agent, a Peer of the standard tier on Antigravity
    before: () => {
      const table = join(ROOM_HOME, "room", "models.json");
      const models = JSON.parse(readFileSync(table, "utf8"));
      models.seats.lead.alternatives = ["agy-lead/agy-model", "kite-lead/kite-model", "wren-lead/wren-model"];
      models.peer.tiers.standard.providers.push("agy-peer/agy-model");
      writeFileSync(table, JSON.stringify(models));
    },
  },
);

const home = (agent: string) => join(ROOM_HOME, "acp", agent);

/** The owner signs an agent's home in, as its own client leaves it: the files the profile names. */
function signIn(agent: string, files: string[]): void {
  for (const file of files) {
    mkdirSync(dirname(join(home(agent), file)), { recursive: true });
    writeFileSync(join(home(agent), file), "{}");
  }
}
const signInAgy = () => signIn("agy", ["antigravity-acp/settings.json", "antigravity-acp/acp_token.json"]);

/** A turn of the seat begins, as the app reports one. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** The Seatwork screen's checks, on an app whose config names this plugin's folder. */
const screen = async () => {
  client.config = { get: async () => ({ config: { plugins: { seatwork: { path: PLUGIN_DIR } } } }) };
  client.providers = { waitForReady: async () => ({ entries: [] }) };
  return ((await call("rpc setup.state", {}, context)) as { checks: { id: string; ok: boolean; detail?: string }[] })
    .checks;
};

const waiting = async () =>
  ((await call("rpc room.waiting", {}, context)) as { waiting: { agentId: string; what: string }[] }).waiting;

/** What the app asks the room for a seat it creates: refused with the room's words, or the request as the room gives it back. */
const created = (provider: string, id: string) =>
  call(
    "agent.create.before",
    agentCreate({ provider, cwd: PROJECT, title: "[Lead] mesh" }, null, id),
    context,
  ) as Promise<{
    config: { modeId?: string; systemPrompt: string };
  }>;

/** The environment the room gives a seat's session as the app opens it. */
const openedEnv = async (provider: string, id: string) =>
  (
    (await call(
      "agent.open.before",
      {
        request: {
          agentId: id,
          workspaceId: null,
          provider,
          cwd: PROJECT,
          reason: "create",
          purpose: "interactive",
          env: {},
        },
      },
      context,
    )) as { env: Record<string, string> }
  ).env;

test("a seat on an ACP agent whose shared home is not signed in is refused at its create, in the words the Seatwork screen shows", async () => {
  for (const [agent, provider] of [
    ["agy", "agy-lead"],
    ["kite", "kite-lead"],
  ]) {
    const check = (await screen()).find((one) => one.id === `acp-${agent}`);
    assert.equal(check?.ok, false, `the screen shows ${agent}'s home signed in`);
    const words = ACP_AGENTS[agent].signIn.how.replace("{home}", home(agent));
    assert.ok(check?.detail?.includes(words), check?.detail);
    await assert.rejects(created(provider, `unsigned-${agent}`), (error: Error) => {
      assert.ok(error.message.includes("is not signed in"), error.message);
      assert.ok(error.message.includes(words), error.message);
      return true;
    });
  }
  // with no program named either, the program is what its owner is told of first
  await assert.rejects(created("wren-lead", "unnamed-wren"), (error: Error) => {
    assert.ok(error.message.includes("names no program for Wren: set acp.agents.wren.command"), error.message);
    return true;
  });
  // half a sign-in is none: the server would start a login of its own
  signIn("agy", ["antigravity-acp/settings.json"]);
  await assert.rejects(created("agy-lead", "half-signed"), /is not signed in/);
  assert.equal((await screen()).find((one) => one.id === "acp-agy")?.ok, false);
});

test("a seat on Antigravity, signed in, is created in the home its seats share, its role given to the provider, in the profile's mode, with the room's hook laid there; a seat of the made-up agent gets its own home and no hook", async () => {
  signInAgy();
  signIn("kite", ["auth/kite.json"]);
  assert.equal((await screen()).find((one) => one.id === "acp-agy")?.ok, true);
  const lead = await created("agy-lead", "agy-lead-made");
  await created("agy-peer", "agy-peer-made");
  assert.equal((await openedEnv("agy-lead", "agy-lead-made")).GEMINI_HOME, home("agy"));
  assert.equal(
    (await openedEnv("agy-peer", "agy-peer-made")).GEMINI_HOME,
    home("agy"),
    "two seats of one agent do not share its home",
  );
  assert.equal(lead.config.modeId, "yolo");
  assert.match(lead.config.systemPrompt, /## This runtime: an ACP agent/);
  const hooks = JSON.parse(readFileSync(join(home("agy"), "config", "hooks.json"), "utf8"));
  assert.match(hooks["room-guard"].PreToolUse[0].hooks[0].command, /room-guard.* agy$/);

  const kite = await created("kite-lead", "kite-lead-made");
  assert.equal((await openedEnv("kite-lead", "kite-lead-made")).KITE_HOME, home("kite"));
  assert.equal(kite.config.modeId, undefined);
  assert.match(kite.config.systemPrompt, /## This runtime: an ACP agent/);
  assert.ok(!existsSync(join(home("kite"), "config")), "a hook was laid for an agent that runs none");
});

test("the room's hook on Antigravity refuses a question tool with a reason, in the shape its server reads, lets any other call go with an empty answer, and hands no mail for now", async () => {
  signInAgy();
  const supervisor = await seat("supervisor-agy-hook", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-agy-hook", "agy-lead", supervisor.agent.id, "[Lead] mesh");
  await startTurn(lead, "agy-hook");
  const body = "Keep the docs port at 9876.";
  await supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body });
  for (const tool of ["ask_question", "request_user_input"]) {
    const refused = JSON.parse(await lead.hook(tool, {}, undefined, "agy"));
    assert.equal(refused.decision, "deny", tool);
    assert.equal(typeof refused.reason, "string");
    assert.ok(!refused.reason.includes(body), "the refusal carried the mail");
  }
  assert.equal(await lead.hook("run_command", { CommandLine: "ls" }, undefined, "agy"), "");
  assert.ok((await lead.call("seatwork_seats", {})).includes(body), "the mail did not wait for the room tool");
});

test("a Lead on Antigravity in its turn reads a mail for now at the end of the answer to its next room tool, once, and its sender is told so; with no such call the turn's end brings it", async () => {
  signInAgy();
  const supervisor = await seat("supervisor-agy-now", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-agy-now", "agy-lead", supervisor.agent.id, "[Lead] mesh");
  await startTurn(lead, "agy-now");
  const body = "Work through the docs MCP tools from here on.";
  const sent = JSON.parse(await supervisor.mail({ to: lead.agent.id, now: true, subject: "use the MCP", body }));
  assert.equal(
    sent.state,
    "the recipient is in a turn: it reads this at its next call to one of the room's tools, or when that turn ends if it makes none",
  );
  assert.equal(
    await lead.hook("view_file", {}, undefined, "agy"),
    "",
    "a call that is no room tool was handed the mail",
  );
  const answer = await lead.call("seatwork_seats", {});
  assert.ok(answer.includes(body), answer);
  assert.ok(!(await lead.call("seatwork_seats", {})).includes(body), "the mail was handed twice");
  await turnEnds(lead, "Switched to the MCP tools.");
  assert.equal(lead.inbox.length, 0, "the turn's end delivered the mail again");

  await startTurn(lead, "agy-now-2");
  const later = "Stop at the docs port.";
  await supervisor.mail({ to: lead.agent.id, now: true, subject: "stop", body: later });
  assert.equal(lead.inbox.length, 0);
  await turnEnds(lead, "Kept to the docs port.");
  assert.equal(lead.inbox.length, 1);
  assert.ok(lead.inbox[0].includes(later), lead.inbox[0]);
});

test("a Lead on an agent whose profile names no carrier the room builds but the turn's end reads a mail for now there, its sender told so, and a room tool's answer carries none", async () => {
  signIn("kite", ["auth/kite.json"]);
  const supervisor = await seat("supervisor-kite-now", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-kite-now", "kite-lead", supervisor.agent.id, "[Lead] mesh");
  await startTurn(lead, "kite-now");
  const body = "Answer the docs question first.";
  const sent = JSON.parse(await supervisor.mail({ to: lead.agent.id, now: true, subject: "order", body }));
  assert.equal(sent.state, "the recipient is in a turn: it reads this when that turn ends");
  assert.ok(!(await lead.call("seatwork_seats", {})).includes(body), "a room tool's answer carried the mail");
  assert.equal(await lead.hook("Read", {}, undefined, "kite"), "", "an agent with no hook was asked");
  await turnEnds(lead, "Answered.");
  assert.ok(
    lead.inbox.some((text) => text.includes(body)),
    "the turn's end did not deliver the mail",
  );
});

test("a seat on Antigravity is read by its profile's failures: its stop reason or its sentence of a spent plan waits as a quota with no lift time its words do not name, an execution error or an unknown code is tried again; a Claude seat's same text is a turn that worked", async () => {
  signInAgy();
  const lead = await seat("lead-agy-fail", "claude-lead", null, "[Lead] stream");
  const peerOf = (name: string, provider = "agy-peer") => seat(`peer-${name}`, provider, lead.agent.id, "[Peer] store");
  const quota = /^out of quota; the room tries it again at \d\d:\d\d$/;

  const spent = await peerOf("agy-spent");
  await turnEnds(spent, "Usage Limit Reached. Your quota resets in 3 days, 5 hours.");
  assert.match((await waiting()).find((item) => item.agentId === spent.agent.id)?.what ?? "", quota);

  const refused = await peerOf("agy-refusal");
  // its code is read before its words, which here start as a passing fault's
  await fails(refused, "Agent execution error: the model refused", "acp.refusal");
  assert.match((await waiting()).find((item) => item.agentId === refused.agent.id)?.what ?? "", quota);

  for (const [name, message, code] of [
    ["agy-execution", "Agent execution error: stream closed", undefined],
    ["agy-internal", "Internal error", "-32603"],
    ["agy-lost", "Agent connection was lost", undefined],
  ] as const) {
    const peer = await peerOf(name);
    await fails(peer, message, code);
    assert.ok(keptRetries().includes(peer.agent.id), `${name} was not tried again`);
    assert.doesNotMatch((await waiting()).find((item) => item.agentId === peer.agent.id)?.what ?? "", /out of quota/);
  }

  const stopped = await peerOf("agy-stopped");
  await endTurn(stopped, [{ type: "assistant_message", text: "Usage Limit Reached." }], null, { kind: "canceled" });
  assert.equal(
    (await waiting()).find((item) => item.agentId === stopped.agent.id),
    undefined,
    "a person's Stop waits as a quota",
  );
  assert.ok(!keptRetries().includes(stopped.agent.id), "a person's Stop is tried again");

  const claude = await peerOf("claude-same-words", "claude-peer");
  await turnEnds(claude, "Usage Limit Reached. Your quota resets in 3 days, 5 hours.");
  assert.ok(!keptRetries().includes(claude.agent.id), "a Claude seat's words were read as an Antigravity failure");
  assert.equal(
    (await waiting()).find((item) => item.agentId === claude.agent.id),
    undefined,
  );
});

test("what Antigravity writes into a seat's folder stays out of its commits, by the clone's own exclude, written once however often the seat opens", async () => {
  signInAgy();
  const repo = repoWith(join(PROJECT, "..", "agy-clone"), { "src/a.js": "const a = 1;\n" });
  const tree = join(PROJECT, "..", "agy-tree");
  git(repo, "worktree", "add", "-q", tree);
  const lead = await seat("lead-agy-clone", "claude-lead", null, "[Lead] clone");
  await seat("peer-agy-clone", "agy-peer", lead.agent.id, "[Peer] clone", tree);
  await seat("peer-agy-clone-2", "agy-peer", lead.agent.id, "[Peer] clone", tree);
  mkdirSync(join(tree, "skills", "system"), { recursive: true });
  writeFileSync(join(tree, "skills", "system", "SKILL.md"), "a skill the server wrote\n");
  assert.equal(git(tree, "status", "--porcelain"), "");
  const exclude = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
  assert.equal(exclude.split("\n").filter((line) => line === "/skills/system/").length, 1, exclude);
});
