import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { PASEO_TOOL_NAMES } from "@getpaseo/protocol/paseo-tool-presentation/index";
import { toolNamesOf } from "../server/room/tool-table";
import { ROLES } from "../shared/workflow";
import { pluginRoom } from "./support/plugin";
import { ROOM_HOME } from "./support/room";
import { turnOf } from "./support/seats";

const { call, context, seat, cutTurn, turnEnds, fails, moves } = pluginRoom(
  ["claude-lead", "claude-peer", "codex-peer"],
  {
    // a cut-off turn is resumed at the next minute's sweep
    policy: (policy) => void (policy.room.recovery.delaysSeconds = [0, 0, 0]),
    timers: "clock",
  },
);

const settle = async (until: () => boolean) => {
  for (let waited = 0; !until() && waited < 100; waited += 1) await new Promise((resolve) => setImmediate(resolve));
};
const minutes = async (count: number, until: () => boolean = () => false) => {
  for (let minute = 0; minute < count; minute += 1) mock.timers.tick(60_000);
  await settle(until);
};
const waiting = async () =>
  ((await call("rpc room.waiting", {}, context)) as { waiting: { agentId: string; what: string }[] }).waiting;

/** What each harness ends a turn with when its plan's limit is spent, as the fork hands it over: a failed turn whose error is the harness's own words. */
const LIMITS = [
  ["claude-peer", "You've hit your session limit · resets 10:10pm (Asia/Ho_Chi_Minh)"],
  [
    "codex-peer",
    "You\u2019ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at 11:59 PM.",
  ],
] as const;

for (const [provider, limit] of LIMITS)
  test(`a ${provider} seat out of quota takes no mail until a turn of it works: the room knocks alone every few minutes, the person sees it wait, and the mail follows the first turn that works`, async () => {
    const lead = await seat(`lead-quota-${provider}`, "claude-lead", null, "[Lead] stream");
    const peer = await seat(`peer-quota-${provider}`, provider, lead.agent.id, "[Peer] store");

    await fails(peer, limit);
    assert.match(
      (await waiting()).find((item) => item.agentId === peer.agent.id)?.what ?? "",
      /^out of quota; the room tries it again at \d\d:\d\d, the service names \d\d:\d\d$/,
    );
    await lead.mail({
      to: peer.agent.id,
      subject: "seconds",
      body: "Seconds, please.",
      needs: "nothing",
    });
    assert.deepEqual(peer.inbox, [], "mail went to a seat whose turn would fail and spend it");
    assert.deepEqual(lead.inbox, [], "the seat above was told of a quota the room waits out");

    // still out of quota at the first knock: only the knock is spent
    await minutes(10, () => peer.inbox.length > 0);
    assert.equal(peer.inbox.length, 1);
    assert.match(peer.inbox[0], /^Your last turn stopped because the model service was out of quota/);
    assert.doesNotMatch(peer.inbox[0], /Seconds/);
    await fails(peer, limit);
    assert.equal(peer.inbox.length, 1);

    // the person restored the quota by hand: the next knock works, and the mail follows that turn
    await minutes(10, () => peer.inbox.length > 1);
    assert.equal(peer.inbox.length, 2);
    assert.doesNotMatch(peer.inbox[1], /Seconds/);
    await turnEnds(peer, "Back on it.");
    await settle(() => peer.inbox.length > 2);
    assert.equal(peer.inbox.length, 3);
    assert.match(peer.inbox[2], /Seconds, please\./);
    // the seat above reads only the turn that worked
    assert.equal(lead.inbox.length, 1);
    assert.match(lead.inbox[0], /^<mail [^>]*needs="reply"[^>]*>\nBack on it\.\n<\/mail>/);
  });

test("a seat out of quota reads no mail for now at a tool call in the room's knock: it takes it as any mail once a turn of it works", async () => {
  const lead = await seat("lead-quota-now", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-quota-now", "claude-peer", lead.agent.id, "[Peer] store");
  await fails(peer, LIMITS[0][1]);
  const sent = JSON.parse(
    await lead.mail({ to: peer.agent.id, now: true, subject: "port", body: "Use port 9876.", needs: "nothing" }),
  );
  assert.equal(sent.state, "held until the recipient can take it");
  await minutes(10, () => peer.inbox.length > 0);
  assert.equal(peer.inbox.length, 1, "the room's knock");
  assert.equal(await peer.hook("Bash", { command: "ls" }), "", "a seat out of quota read the mail inside the knock");
  await turnEnds(peer, "Back on it.");
  await settle(() => peer.inbox.length > 1);
  assert.equal(peer.inbox.length, 2);
  assert.match(peer.inbox[1], /Use port 9876\./);
});

/** Every failed turn the room's kept records hold, in its harness's words (a model's name made up), and how the room must read it: a quota with the time it names (UTC hour and minute) or none, a refusal, a passing fault. */
const SEEN = [
  ["claude-peer", "You've reached your Fable limit. Switch to another model to continue.", "quota", null],
  ["claude-peer", "You've hit your 5-hour limit · resets 5:10pm (Asia/Ho_Chi_Minh)", "quota", [10, 10]],
  ["claude-peer", "You've hit your session limit · resets 10:10pm (Asia/Ho_Chi_Minh)", "quota", [15, 10]],
  ["claude-peer", "API Error: Connection lost mid-response. The response above may be incomplete.", "fault", null],
  [
    "claude-peer",
    "Claude stopped unexpectedly (exit code 1). Any background shells, monitors or other work it had running were terminated with it.",
    "fault",
    null,
  ],
  [
    "codex-peer",
    `{"error":{"code":"model_not_found","message":"The 'gpt-made-up' model is not supported when using Codex with a ChatGPT account."}}`,
    "refusal",
    null,
  ],
] as const;

for (const [index, [provider, words, kind, lifts]] of SEEN.entries())
  test(`a failed turn the records hold is read by its words alone: ${provider} "${words.slice(0, 48)}…" is a ${kind}`, async () => {
    const lead = await seat(`lead-seen-${index}`, "claude-lead", null, "[Lead] stream");
    const peer = await seat(`peer-seen-${index}`, provider, lead.agent.id, "[Peer] store");
    const now = new Date();
    const named = lifts
      ? new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), lifts[0], lifts[1]))
      : null;
    await fails(peer, words);
    const what = (await waiting()).find((item) => item.agentId === peer.agent.id)?.what ?? "";
    await minutes(10, () => peer.inbox.length > 0 || lead.inbox.length > 0);
    if (kind === "quota") {
      assert.match(what, /^out of quota; the room tries it again at \d\d:\d\d/);
      if (named) assert.match(what, new RegExp(`, the service names ${named.toTimeString().slice(0, 5)}$`));
      else assert.doesNotMatch(what, /the service names/);
      assert.match(peer.inbox[0] ?? "", /^Your last turn stopped because the model service was out of quota/);
      assert.deepEqual(lead.inbox, [], "the seat above was told of a quota the room waits out");
    } else if (kind === "fault") {
      assert.equal(what, "", "a passing fault was shown as a quota");
      assert.match(peer.inbox[0] ?? "", /^Your last turn stopped on an error of the model service/);
      assert.deepEqual(lead.inbox, [], "the seat above was told of a fault the room mends");
    } else {
      assert.deepEqual(peer.inbox, [], "a refused seat was resumed into the same refusal");
      assert.equal(lead.inbox.length, 1);
      assert.match(lead.inbox[0], /subject="FAILED: [^"]*model_not_found[^"]*"/);
    }
  });

test("a Claude seat whose model Claude Code says may not exist or be open to it is given up at once, by those words", async () => {
  const lead = await seat("lead-model-room", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-model-room", "claude-peer", lead.agent.id, "[Peer] store");
  await fails(
    peer,
    "There's an issue with the selected model (claude-astra). It may not exist or you may not have access to it. Run /model to pick a different model.",
  );
  await minutes(10, () => peer.inbox.length > 0);
  assert.deepEqual(peer.inbox, [], "a seat whose model is refused was resumed into the same refusal");
  assert.equal(lead.inbox.length, 1);
  assert.match(lead.inbox[0], /FAILED: There's an issue with the selected model/);
});

test("a turn cut off when its seat's session closed is resumed, in words the seat can follow", async () => {
  const lead = await seat("lead-cut-room", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-cut-room", "claude-peer", lead.agent.id, "[Peer] store");
  await call("agent.turn.before", { agent: peer.agent, turnId: "t1", turn: turnOf("t1") }, context);
  await cutTurn(peer, "agent_closed");
  await minutes(1, () => peer.inbox.length > 0);
  assert.equal(peer.inbox.length, 1);
  assert.match(peer.inbox[0], /^Your last turn was cut off when its session closed, not by your work\./);
  assert.deepEqual(lead.inbox, [], "nobody above is told of a turn the room mends");
});

test("a seat whose turn keeps streaming is never named, however long its turn", async () => {
  const lead = await seat("lead-busy", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-busy", "claude-peer", lead.agent.id, "[Peer] build");
  const startedAt = new Date().toISOString();
  const turn = { id: `t1@${startedAt}`, startedAt };
  await call("agent.turn.before", { agent: peer.agent, turnId: "t1", turn }, context);
  for (let step = 0; step < 8; step += 1) {
    await minutes(5);
    moves(peer);
  }
  await minutes(1);
  assert.deepEqual(lead.inbox, [], "a seat at work for 40 minutes was named");
});

test("a seat whose turn streams nothing for silentMinutes is named to the seat above once a silence", async () => {
  const lead = await seat("lead-long", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-long", "claude-peer", lead.agent.id, "[Peer] store");
  const startedAt = new Date().toISOString();
  const turn = { id: `t1@${startedAt}`, startedAt };
  await call("agent.turn.before", { agent: peer.agent, turnId: "t1", turn }, context);
  await minutes(8);
  moves(peer);
  await minutes(19);
  assert.deepEqual(lead.inbox, [], "named before 20 minutes of silence");
  await minutes(2, () => lead.inbox.length > 0);
  assert.equal(lead.inbox.length, 1);
  assert.match(lead.inbox[0], /subject="QUIET: [^"]*peer-lon[^"]*\b2[01] min/);
  await minutes(10);
  assert.equal(lead.inbox.length, 1, "named twice for one silence");
  // it moved, then fell silent again: a new silence is named again
  moves(peer);
  await minutes(19);
  assert.equal(lead.inbox.length, 1);
  await minutes(2, () => lead.inbox.length > 1);
  assert.equal(lead.inbox.length, 2);
  // the way to look it names is one its reader has: the room's tools for its role, and the Paseo tools the policy gives it
  const allow = JSON.parse(readFileSync(join(ROOM_HOME, "policy.json"), "utf8")).paseoTools.allow.lead as string[];
  const tools = [...new Set([...ROLES.flatMap((role) => toolNamesOf(role)), ...PASEO_TOOL_NAMES])];
  const named = tools.filter((name) => new RegExp(`\\b${name}\\b`).test(lead.inbox[0]));
  assert.ok(named.length > 0, lead.inbox[0]);
  assert.deepEqual(
    named.filter((name) => !toolNamesOf("lead").includes(name) && !allow.includes(name)),
    [],
  );
});
