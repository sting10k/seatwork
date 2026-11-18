import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { PASEO_TOOL_NAMES } from "@getpaseo/protocol/paseo-tool-presentation/index";
import { toolNamesOf } from "../server/room/tool-table";
import { ROLES } from "../shared/workflow";
import { pluginRoom } from "./support/plugin";
import { keptRetries, ROOM_HOME } from "./support/room";
import { turnOf } from "./support/seats";
import { until } from "./support/until";

const { call, context, seat, cutTurn, turnEnds, fails, moves } = pluginRoom(
  ["claude-lead", "claude-peer", "codex-peer"],
  {
    // a cut-off turn is resumed at the next minute's sweep
    policy: (policy) => void (policy.room.recovery.delaysSeconds = [0, 0, 0]),
    timers: "clock",
  },
);

/** The room's minute passes `count` times on its clock. */
const minutes = (count: number) => {
  for (let minute = 0; minute < count; minute += 1) mock.timers.tick(60_000);
};
const waiting = async () =>
  ((await call("rpc room.waiting", {}, context)) as { waiting: { agentId: string; what: string }[] }).waiting;

/** What each harness ends a turn with when its plan's limit is spent, as the fork hands it over: a failed turn whose error is the harness's own words, and Claude's kind of error as its code. */
const LIMITS = [
  ["claude-peer", "You've hit your session limit · resets 10:10pm (Asia/Ho_Chi_Minh)", "rate_limit"],
  [
    "codex-peer",
    "You\u2019ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at 11:59 PM.",
    undefined,
  ],
] as const;

for (const [provider, limit, code] of LIMITS)
  test(`a ${provider} seat out of quota takes no mail until a turn of it works: the room knocks alone every few minutes, the person sees it wait, and the mail follows the first turn that works`, async () => {
    const lead = await seat(`lead-quota-${provider}`, "claude-lead", null, "[Lead] stream");
    const peer = await seat(`peer-quota-${provider}`, provider, lead.agent.id, "[Peer] store");

    await fails(peer, limit, code);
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
    minutes(10);
    await until("the room's knock", () => peer.inbox.length > 0);
    assert.equal(peer.inbox.length, 1);
    assert.match(peer.inbox[0], /^Your last turn stopped because the model service was out of quota/);
    assert.doesNotMatch(peer.inbox[0], /Seconds/);
    await fails(peer, limit, code);
    assert.equal(peer.inbox.length, 1);

    // the person restored the quota by hand: the next knock works, and the mail follows that turn
    minutes(10);
    await until("the room's next knock", () => peer.inbox.length > 1);
    assert.equal(peer.inbox.length, 2);
    assert.doesNotMatch(peer.inbox[1], /Seconds/);
    await turnEnds(peer, "Back on it.");
    await until("the mail after the turn that worked", () => peer.inbox.length > 2);
    assert.equal(peer.inbox.length, 3);
    assert.match(peer.inbox[2], /Seconds, please\./);
    // the seat above reads only the turn that worked: a word of the failed ones would have come before its report
    await until("the report of the turn that worked", () => lead.inbox.length > 0);
    assert.equal(lead.inbox.length, 1);
    assert.match(lead.inbox[0], /^<mail [^>]*needs="reply"[^>]*>\nBack on it\.\n<\/mail>/);
  });

test("a seat out of quota reads no mail for now at a tool call in the room's knock: it takes it as any mail once a turn of it works", async () => {
  const lead = await seat("lead-quota-now", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-quota-now", "claude-peer", lead.agent.id, "[Peer] store");
  await fails(peer, LIMITS[0][1], LIMITS[0][2]);
  const sent = JSON.parse(
    await lead.mail({ to: peer.agent.id, now: true, subject: "port", body: "Use port 9876.", needs: "nothing" }),
  );
  assert.equal(sent.state, "held until the recipient can take it");
  minutes(10);
  await until("the room's knock", () => peer.inbox.length > 0);
  assert.equal(peer.inbox.length, 1, "the room's knock");
  assert.equal(await peer.hook("Bash", { command: "ls" }), "", "a seat out of quota read the mail inside the knock");
  await turnEnds(peer, "Back on it.");
  await until("the mail after the turn that worked", () => peer.inbox.length > 1);
  assert.equal(peer.inbox.length, 2);
  assert.match(peer.inbox[1], /Use port 9876\./);
});

test("a Claude seat's failed turn is read by the kind of error Claude Code names, its words only for when a quota lifts: a model it may not use is given up at once", async () => {
  const lead = await seat("lead-code-room", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-code-room", "claude-peer", lead.agent.id, "[Peer] store");
  const words =
    "There's an issue with the selected model (claude-astra). It may not exist or you may not have access to it. Run /model to pick a different model.";
  await fails(peer, words, "model_not_found");
  // a resume rests on a retry the room keeps as it reads the failed turn
  assert.ok(!keptRetries().includes(peer.agent.id), "a seat whose model is refused is kept to be resumed");
  await until("the word to the seat above", () => lead.inbox.length > 0);
  assert.deepEqual(peer.inbox, [], "a seat whose model is refused was resumed into the same refusal");
  assert.equal(lead.inbox.length, 1);
  assert.match(lead.inbox[0], /FAILED: There's an issue with the selected model/);
});

test("a Claude seat's failed turn whose kind Claude Code leaves unknown is read by its words: a quota they name is waited out, not resumed as a passing fault", async () => {
  const lead = await seat("lead-unknown-room", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-unknown-room", "claude-peer", lead.agent.id, "[Peer] store");
  await fails(peer, LIMITS[0][1], "unknown");
  assert.match((await waiting()).find((item) => item.agentId === peer.agent.id)?.what ?? "", /^out of quota/);
});

test("a turn cut off when its seat's session closed is resumed, in words the seat can follow", async () => {
  const lead = await seat("lead-cut-room", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-cut-room", "claude-peer", lead.agent.id, "[Peer] store");
  await call("agent.turn.before", { agent: peer.agent, turnId: "t1", turn: turnOf("t1") }, context);
  await cutTurn(peer, "agent_closed");
  minutes(1);
  await until("the resume", () => peer.inbox.length > 0);
  assert.equal(peer.inbox.length, 1);
  assert.match(peer.inbox[0], /^Your last turn was cut off when its session closed, not by your work\./);
  // a word above is decided as the room reads the cut, before the resume
  assert.deepEqual(lead.inbox, [], "nobody above is told of a turn the room mends");
});

/** A turn of the seat begins now, on the room's clock. */
async function begins(one: { agent: { id: string } }): Promise<void> {
  const startedAt = new Date().toISOString();
  await call(
    "agent.turn.before",
    { agent: one.agent, turnId: "t1", turn: { id: `t1@${startedAt}`, startedAt } },
    context,
  );
}

test("a seat whose turn keeps streaming is never named, however long its turn", async () => {
  const lead = await seat("lead-busy", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-busy", "claude-peer", lead.agent.id, "[Peer] build");
  const still = await seat("still-busy", "claude-peer", lead.agent.id, "[Peer] still");
  await begins(peer);
  for (let step = 0; step < 4; step += 1) {
    minutes(5);
    moves(peer);
  }
  // a seat whose turn began after it, silent from minute 21, is named at the pass of minute 41, after it in that pass
  minutes(1);
  await begins(still);
  minutes(4);
  moves(peer);
  for (let step = 0; step < 3; step += 1) {
    minutes(5);
    moves(peer);
  }
  minutes(1);
  await until("the silent seat named", () => lead.inbox.length > 0);
  assert.equal(lead.inbox.length, 1, "a seat at work for 41 minutes was named");
  assert.match(lead.inbox[0], /subject="QUIET: [^"]*still-bu/, "a seat at work for 41 minutes was named");
});

test("a seat whose turn streams nothing for silentMinutes is named to the seat above once a silence", async () => {
  const lead = await seat("lead-long", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-long", "claude-peer", lead.agent.id, "[Peer] store");
  const still = await seat("still-long", "claude-peer", lead.agent.id, "[Peer] still");
  await begins(peer);
  minutes(8);
  moves(peer);
  minutes(21);
  // named before 20 minutes of silence, the subject would say fewer
  await until("the silent seat named", () => lead.inbox.length > 0);
  assert.match(lead.inbox[0], /subject="QUIET: [^"]*peer-lon[^"]*\b2[01] min/, "named before 20 minutes of silence");
  minutes(10);
  // it moved, then fell silent again: a new silence is named again; a seat whose turn begins as it moves is named after it, at a later pass than any that named one silence twice
  moves(peer);
  await begins(still);
  minutes(21);
  await until("the seat silent since then named", () =>
    lead.inbox.some((one) => /subject="QUIET: [^"]*still-lo/.test(one)),
  );
  const named = lead.inbox.filter((one) => /subject="QUIET: [^"]*peer-lon/.test(one));
  assert.equal(named.length, 2, "named twice for one silence, or not named again for a new one");
  assert.match(named[1], /\b2[01] min/);
  // the way to look it names is one its reader has: the room's tools for its role, and the Paseo tools the policy gives it
  const allow = JSON.parse(readFileSync(join(ROOM_HOME, "policy.json"), "utf8")).paseoTools.allow.lead as string[];
  const tools = [...new Set([...ROLES.flatMap((role) => toolNamesOf(role)), ...PASEO_TOOL_NAMES])];
  const looks = tools.filter((name) => new RegExp(`\\b${name}\\b`).test(lead.inbox[0]));
  assert.ok(looks.length > 0, lead.inbox[0]);
  assert.deepEqual(
    looks.filter((name) => !toolNamesOf("lead").includes(name) && !allow.includes(name)),
    [],
  );
});

/** Claude Code's texts whose words read otherwise than the kind it names with them, one of each group it sends (read from its binary): by the kind, a quota is waited out, a refusal given up at once to the seat above, and a passing fault, the context limit among them, resumed. */
const BY_KIND = [
  ["You're out of usage credits · resets 5:10pm (Asia/Ho_Chi_Minh)", "rate_limit", "quota"],
  ["Your org is out of usage · contact your admin", "rate_limit", "quota"],
  ["Opus is experiencing high load, please use /model to switch to Sonnet", "rate_limit", "quota"],
  ["Opus is currently unavailable.", "rate_limit", "quota"],
  ["API Error: Usage credits required for 1M context · run /usage-credits to turn them on", "rate_limit", "quota"],
  ["Fable 5 requires usage credits.", "rate_limit", "quota"],
  ["Your seat type doesn't include usage credits", "rate_limit", "quota"],
  ["API Error: Request rejected (429) · this may be a temporary capacity issue.", "rate_limit", "quota"],
  [
    "The model claude-astra-5 is not available on your firstParty deployment. Try switching to claude-astra-4, or ask your admin to enable this model.",
    "model_not_found",
    "refusal",
  ],
  ["Login expired · Please run /login", "authentication_failed", "refusal"],
  [
    "Your organization has disabled Claude subscription access for Claude Code · contact your admin",
    "oauth_org_not_allowed",
    "refusal",
  ],
  [
    "Claude Opus is not available with the Claude Pro plan. Run /logout and /login with another account.",
    "invalid_request",
    "refusal",
  ],
  [
    "API Error: 400 due to tool use concurrency issues. Run /rewind to recover the conversation.",
    "invalid_request",
    "refusal",
  ],
  ["PDF too large (max 100 pages). Try a smaller file.", "invalid_request", "refusal"],
  ["Auto mode is unavailable for your plan", "invalid_request", "refusal"],
  ["API Error: organization verification required", "verification_required", "refusal"],
  [
    "API Error: Could not load Google Cloud credentials \u00b7 Could not load the default credentials. Browse to https://cloud.google.com/docs/authentication/getting-started for more information. Check or refresh your Google Cloud credentials and try again.",
    "cloud_credential_error",
    "fault",
  ],
  ["API Error: The model has reached its context window limit.", "max_output_tokens", "fault"],
] as const;

for (const [index, [words, kind, reading]] of BY_KIND.entries())
  test(`a Claude seat's failed turn of kind ${kind} is read as a ${reading}, whatever its words: "${words.slice(0, 40)}…"`, async () => {
    const lead = await seat(`lead-kind-${index}`, "claude-lead", null, "[Lead] stream");
    const peer = await seat(`peer-kind-${index}`, "claude-peer", lead.agent.id, "[Peer] store");
    await fails(peer, words, kind);
    const what = (await waiting()).find((item) => item.agentId === peer.agent.id)?.what ?? "";
    // a word above is decided as the room reads the failed turn, and a resume rests on a retry it keeps then
    const [above, kept] = [lead.inbox.length, keptRetries().includes(peer.agent.id)];
    if (reading === "quota") {
      assert.match(what, /^out of quota/, "a quota by its kind was not waited out");
      assert.equal(above, 0, "a quota by its kind was told above");
    } else if (reading === "refusal") {
      assert.ok(!kept, "a refusal by its kind was kept to be resumed");
      await until("the word to the seat above", () => lead.inbox.length > 0);
      assert.equal(lead.inbox.length, 1, "a refusal by its kind did not reach the seat above at once");
      assert.match(lead.inbox[0], /FAILED: /);
      assert.deepEqual(peer.inbox, [], "a refusal by its kind was resumed");
    } else {
      minutes(1);
      await until("the resume", () => peer.inbox.length > 0);
      assert.equal(peer.inbox.length, 1, "a passing fault by its kind was not resumed");
      assert.match(peer.inbox[0], /^Your last turn stopped on an error of the model service/);
      assert.deepEqual(lead.inbox, [], "a passing fault by its kind was told above");
    }
  });

test("a failed turn's code that is no kind the room knows, as upstream's own (the digits of a code in the words, a JSON-RPC number) or a word no harness names, reads by the words as an absent one does", async () => {
  for (const [index, code] of ["1", "-32603", "unknown", "constructor", "__proto__", "toString"].entries()) {
    const lead = await seat(`lead-foreign-${index}`, "claude-lead", null, "[Lead] stream");
    const peer = await seat(`peer-foreign-${index}`, "claude-peer", lead.agent.id, "[Peer] store");
    await fails(peer, LIMITS[0][1], code);
    assert.match(
      (await waiting()).find((item) => item.agentId === peer.agent.id)?.what ?? "",
      /^out of quota; the room tries it again at \d\d:\d\d, the service names \d\d:\d\d$/,
      `a quota in words with the code ${code} was not read by its words`,
    );
  }
});
