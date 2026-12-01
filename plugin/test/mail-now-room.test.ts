import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { ROOM_HOME } from "./support/room";
import { type TestSeat, turnOf } from "./support/seats";

/** A mail its sender marks for now that the app did not take into the reader's running turn: read inside that turn at its next tool call, else as any mail. */

const {
  agents,
  call,
  context,
  seat: made,
  turnEnds,
  refusesSend,
} = pluginRoom(["claude-supervisor", "claude-lead", "codex-lead", "claude-peer", "codex-peer"], {
  // a Lead may sit on Codex too
  before: () => {
    const table = join(ROOM_HOME, "room", "models.json");
    const models = JSON.parse(readFileSync(table, "utf8"));
    models.seats.lead.alternatives = [{ provider: "codex-lead/gpt-6", thinking: "default" }];
    writeFileSync(table, JSON.stringify(models));
  },
});

/** A seat whose app takes no message into its running turn, so its mail for now goes by the room's hook. */
const seat = async (...args: Parameters<typeof made>): Promise<TestSeat> => {
  const one = await made(...args);
  refusesSend.add(one.agent.id);
  return one;
};

const IN_TURN =
  "the recipient is in a turn: it reads this at its next tool call, or when that turn ends if it makes none";

/** A turn of the seat begins, as the app reports one. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** What a hook's answer adds to the seat's context; empty where it adds nothing. */
const addedBy = (answer: string): string =>
  answer ? (JSON.parse(answer).hookSpecificOutput?.additionalContext ?? "") : "";

const codeOf = (promise: Promise<unknown>) =>
  promise.then(
    () => assert.fail("the mail was sent"),
    (error: Error) => JSON.parse(error.message).error.code as string,
  );

async function lineUp(name: string) {
  const supervisor = await seat(`supervisor-${name}`, "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat(`lead-${name}`, "claude-lead", supervisor.agent.id, "[Lead] mesh");
  return { supervisor, lead };
}

test("a Lead in its turn reads a mail for now with the answer to its next tool call, once, and its turn's end delivers it no second time", async () => {
  const { supervisor, lead } = await lineUp("now-turn");
  await startTurn(lead, "mesh-now");
  const sent = JSON.parse(
    await supervisor.mail({
      to: lead.agent.id,
      now: true,
      subject: "use the MCP",
      body: "Work through the docs MCP tools from here on.",
      needs: "reply",
    }),
  );
  assert.equal(sent.state, IN_TURN);
  assert.deepEqual(lead.inbox, []);

  const added = addedBy(await lead.hook("Bash", { command: "ls" }));
  assert.match(added, new RegExp(`<mail id="${sent.sent}"[^>]*>\\nWork through the docs MCP tools from here on\\.`));
  assert.equal(await lead.hook("Bash", { command: "ls" }), "", "the mail was handed at a second call");

  await turnEnds(lead, "Switched the mesh work to the MCP tools.");
  assert.deepEqual(lead.inbox, [], "the turn's end delivered the mail again");
});

test("a Lead in its turn reads a mail for now at its next call of any kind, a read, a Paseo tool, a room tool or its role server's tool, once, on Claude and on Codex", async () => {
  const kinds = [
    {
      provider: "claude-lead",
      cli: "claude",
      tools: ["Read", "mcp__paseo__create_agent", "mcp__paseo__seatwork_inbox", "mcp__docs__search"],
    },
    {
      provider: "codex-lead",
      cli: "codex",
      tools: ["view_image", "mcp__paseo__create_agent", "mcp__paseo__seatwork_inbox", "mcp__docs__search"],
    },
  ];
  for (const { provider, cli, tools } of kinds) {
    const supervisor = await seat(`supervisor-any-${cli}`, "claude-supervisor", null, "[Supervisor] project");
    const lead = await seat(`lead-any-${cli}`, provider, supervisor.agent.id, "[Lead] mesh");
    await startTurn(lead, `mesh-any-${cli}`);
    for (const tool of tools) {
      const body = `Answer the docs question before the ${tool} result.`;
      const sent = JSON.parse(await supervisor.mail({ to: lead.agent.id, now: true, subject: "order", body }));
      assert.equal(sent.state, IN_TURN);
      const added = addedBy(await lead.hook(tool, {}, undefined, cli));
      assert.ok(added.includes(body), `a ${cli} Lead's ${tool} call was not handed the mail`);
      assert.equal(await lead.hook(tool, {}, undefined, cli), "", `a ${cli} Lead's ${tool} call with nothing waiting`);
    }
    await turnEnds(lead, "Answered the docs question.");
    assert.deepEqual(lead.inbox, [], `a ${cli} Lead's turn end delivered a mail for now again`);
  }
});

test("a Codex Lead's question tool, refused, carries no mail for now: the mail rides on its next call", async () => {
  const supervisor = await seat("supervisor-asks", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-asks", "codex-lead", supervisor.agent.id, "[Lead] mesh");
  await startTurn(lead, "mesh-asks");
  const body = "Keep the docs port at 9876.";
  await supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body });
  const refused = JSON.parse(await lead.hook("request_user_input", {}, undefined, "codex")).hookSpecificOutput;
  assert.equal(refused.permissionDecision, "deny");
  assert.ok(!JSON.stringify(refused).includes(body), "the refusal carried the mail");
  assert.ok(addedBy(await lead.hook("view_image", {}, undefined, "codex")).includes(body), "the mail was lost");
});

test("a Codex Lead's question tool, refused, is not told that mail waits: its next call is", async () => {
  const supervisor = await seat("supervisor-asks-waits", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-asks-waits", "codex-lead", supervisor.agent.id, "[Lead] mesh");
  await startTurn(lead, "mesh-asks-waits");
  const sent = JSON.parse(await supervisor.mail({ to: lead.agent.id, subject: "the parser", body: "Stream it." }));
  const refused = JSON.parse(await lead.hook("request_user_input", {}, undefined, "codex")).hookSpecificOutput;
  assert.equal(refused.permissionDecision, "deny");
  assert.ok(!JSON.stringify(refused).includes("Mail waits"), "the refusal carried the line");
  assert.match(
    addedBy(await lead.hook("view_image", {}, undefined, "codex")),
    new RegExp(`Mail waits for you \\(1\\): #${sent.sent} from owner\\.`),
  );
});

test("a mail for now that the Lead's turn end is delivering is not handed again to a tool call answered meanwhile", async () => {
  const { supervisor, lead } = await lineUp("now-ending");
  await startTurn(lead, "ending-now");
  const sent = JSON.parse(
    await supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body: "Use port 9876." }),
  );
  assert.equal(sent.state, IN_TURN);
  const handle = agents[lead.agent.id] as { deliver(text: string, options: object): Promise<unknown> };
  const deliver = handle.deliver;
  let meanwhile: string | undefined;
  handle.deliver = async (text, options) => {
    meanwhile ??= addedBy(await lead.hook("Bash", { command: "ls" }));
    return deliver(text, options);
  };
  await turnEnds(lead, "Planned the port work.");
  handle.deliver = deliver;
  assert.equal(lead.inbox.length, 1);
  assert.match(lead.inbox[0], /Use port 9876\./);
  assert.equal(typeof meanwhile, "string");
  assert.doesNotMatch(meanwhile!, /Use port 9876/, "a tool call was handed the mail the turn's end was delivering");
});

test("two tool calls of a Lead's turn answered at once hand its mail for now once", async () => {
  const { supervisor, lead } = await lineUp("now-twice");
  await startTurn(lead, "twice-now");
  await supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body: "Use port 9876." });
  const added = await Promise.all([
    lead.hook("Bash", { command: "ls" }).then(addedBy),
    lead.hook("Bash", { command: "pwd" }).then(addedBy),
  ]);
  assert.equal(added.filter((one) => /Use port 9876/.test(one)).length, 1);
  await turnEnds(lead, "Moved to port 9876.");
  assert.deepEqual(lead.inbox, []);
});

test("a mail for now to a Lead whose turn makes no tool call after it opens the Lead's next turn when this one ends", async () => {
  const { supervisor, lead } = await lineUp("now-no-call");
  await startTurn(lead, "long-thought");
  const sent = JSON.parse(
    await supervisor.mail({ to: lead.agent.id, now: true, subject: "Friday", body: "The demo is on Friday." }),
  );
  assert.equal(sent.state, IN_TURN);
  await turnEnds(lead, "Planned the week.");
  assert.equal(lead.inbox.length, 1);
  assert.match(lead.inbox[0], new RegExp(`<mail id="${sent.sent}"[^>]*>\\nThe demo is on Friday\\.`));
});

test("a mail for now to a Lead at rest starts its turn as any mail, and its sender is told so", async () => {
  const { supervisor, lead } = await lineUp("now-rest");
  const sent = JSON.parse(
    await supervisor.mail({ to: lead.agent.id, now: true, subject: "start", body: "Start on the mesh." }),
  );
  assert.equal(sent.state, "delivered: the recipient was at rest, and this mail started its turn");
  assert.equal(lead.inbox.length, 1);
  assert.match(lead.inbox[0], /\nStart on the mesh\./);
});

test("a mail for now goes down to one seat only: up, across, to several, with a copy, to the team or with a wake-up it is refused at the call", async () => {
  const { supervisor, lead } = await lineUp("now-routes");
  const other = await seat("lead-now-routes-2", "claude-lead", supervisor.agent.id, "[Lead] rig");
  const peer = await seat("peer-now-routes", "claude-peer", lead.agent.id, "[Peer] mesh");
  const asked = JSON.parse(await supervisor.mail({ to: lead.agent.id, subject: "plan", body: "Plan it." })).sent;
  const now = { now: true, subject: "now", body: "Now." };
  assert.equal(await codeOf(lead.mail({ to: "owner", ...now })), "NOW_GOES_DOWN");
  assert.equal(await codeOf(lead.mail({ reply_to: asked, ...now })), "NOW_GOES_DOWN");
  assert.equal(await codeOf(lead.mail({ to: other.agent.id, ...now })), "ROUTE_REFUSED");
  assert.equal(await codeOf(supervisor.mail({ to: [lead.agent.id, other.agent.id], ...now })), "NOW_GOES_DOWN");
  assert.equal(await codeOf(supervisor.mail({ to: lead.agent.id, cc: [other.agent.id], ...now })), "NOW_GOES_DOWN");
  assert.equal(await codeOf(lead.mail({ to: "team", ...now, needs: "nothing" })), "NOW_GOES_DOWN");
  assert.equal(await codeOf(lead.mail({ action: "wake", in_minutes: 5, note: "look", now: true })), "NOW_GOES_DOWN");
  assert.deepEqual(peer.inbox, []);
  assert.deepEqual(other.inbox, []);
});

test("a Codex Peer in its turn reads its Lead's mail for now at its next tool call as its owner's plain words", async () => {
  const { lead } = await lineUp("now-peer");
  const peer = await seat("peer-now-codex", "codex-peer", lead.agent.id, "[Peer] mesh");
  await startTurn(peer, "mesh-peer");
  const sent = JSON.parse(
    await lead.mail({ to: peer.agent.id, now: true, subject: "port", body: "The MCP server listens on port 9876." }),
  );
  assert.equal(sent.state, IN_TURN);
  const added = addedBy(await peer.hook("Bash", { command: "ls" }, undefined, "codex"));
  assert.match(added, /The MCP server listens on port 9876\./);
  assert.doesNotMatch(added, /<mail|seatwork|Lead/);
  await turnEnds(peer, "Moved to port 9876.");
  assert.deepEqual(peer.inbox, []);
});

test("a Claude Peer in its turn reads a mail for now sent with no subject as its words alone, and one with a subject under that subject", async () => {
  const { lead } = await lineUp("now-made");
  const peer = await seat("peer-now-made", "claude-peer", lead.agent.id, "[Peer] mesh");
  await startTurn(peer, "made-peer");
  const first = `Correction to my brief: this is a writing task, not a review ${"w".repeat(80)}`;
  const body = `${first}\nEverything else in the brief stands.`;
  assert.equal(JSON.parse(await lead.mail({ to: peer.agent.id, now: true, body })).state, IN_TURN);
  const added = addedBy(await peer.hook("Bash", { command: "ls" }));
  assert.ok(added.endsWith(`\n\n${body}`), added);
  assert.equal(added.split(first.slice(0, 40)).length, 2, added);
  await lead.mail({ to: peer.agent.id, now: true, subject: "scope", body: "Only the two test files." });
  assert.match(addedBy(await peer.hook("Bash", { command: "ls" })), /\n\nscope\n\nOnly the two test files\.$/);
});

test("a Lead that a note asking nothing started, and that read a mail for now in that turn, starts its Supervisor's turn once at rest", async () => {
  const { supervisor, lead } = await lineUp("now-receipt");
  await supervisor.mail({ to: lead.agent.id, subject: "Friday", body: "The demo is on Friday.", needs: "nothing" });
  assert.equal(lead.inbox.length, 1);
  await startTurn(lead, "noted-now");
  await supervisor.mail({
    to: lead.agent.id,
    now: true,
    subject: "no demo",
    body: "The owner called the demo off.",
    needs: "nothing",
  });
  assert.match(addedBy(await lead.hook("Bash", { command: "git status" })), /called the demo off/);
  await turnEnds(lead, "Stopped the demo work; nothing is left.");
  assert.equal(supervisor.inbox.length, 1, "the Lead came to rest and its Supervisor's turn did not start");
  assert.match(supervisor.inbox[0], /Stopped the demo work/);
});
