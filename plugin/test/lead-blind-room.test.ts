import { PROJECT, registerProject } from "./support/room";
import mailConfig from "../shared/mail.json";
import { existsSync, readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { roomProjectDir } from "../server/orchestration/registry";
import { above, ROLES, traits } from "../shared/workflow";
import { pluginRoom } from "./support/plugin";
import { turnOf, type TestSeat } from "./support/seats";

/** A seat knows its Owner only as its Owner: what the room hands a seat names no role, label or title of the seat above it. */

const { agents, call, context, seat, startsSeats, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer"],
  { timers: "minute" },
);

const TITLES = ["Watchtower", "Lighthouse"];
const MARKS = [
  ...ROLES.filter((role) => above(role, "lead")).flatMap((role) => [role, traits(role).label, traits(role).profile]),
  ...TITLES,
];

/** The first mark of a seat above the Lead a text shows: a role above it, that role's label or profile, or such a seat's title; null for none. */
const revealsAbove = (text: string): string | null =>
  MARKS.find((mark) => new RegExp(`\\b${mark}\\b`, "i").test(text)) ?? null;

/** What a call answers, or the refusal it throws. */
const answerOf = (who: TestSeat, name: string, args: Record<string, unknown>) =>
  who.call(name, args).catch((error: Error) => error.message);

/** A Lead its Supervisor made, under HQ where `hq` is given, with a Peer under it, in a project of the room. */
async function lead(name: string, hq: string | null = null) {
  registerProject(PROJECT, "lead-blind");
  const owner = await seat(`sup-${name}`, "claude-supervisor", hq, `[Supervisor] ${TITLES[0]} project`, PROJECT);
  const led = await seat(`lead-${name}`, "claude-lead", owner.agent.id, "[Lead] Build the parser", PROJECT);
  const peer = await seat(`peer-${name}`, "claude-peer", led.agent.id, "[Peer] Write the parser", PROJECT);
  return { owner, led, peer };
}

test("a Lead's refused mail names its Owner as its owner, never by the role, label or title of the seat above it", async () => {
  const hq = await seat("top-refusals", "claude-hq", null, `[HQ] ${TITLES[1]}`, roomProjectDir());
  const { led } = await lead("refusals", hq.agent.id);
  const offRoute = await answerOf(led, "seatwork_mail", { to: "owner", signal: "ACCEPT", body: "Taken." });
  assert.match(offRoute, /SIGNAL_OFF_ROUTE/);
  assert.match(offRoute, /owner/);
  assert.equal(revealsAbove(offRoute), null, offRoute);

  const unknown = await answerOf(led, "seatwork_mail", { to: "nobody-by-that-name", body: "Hello." });
  assert.match(unknown, /UNKNOWN_RECIPIENT/);
  assert.ok(JSON.parse(unknown).error.fix.to.includes("owner"), unknown);
  assert.equal(revealsAbove(unknown), null, unknown);

  // the seat above its Owner, named by its id
  const beyond = await answerOf(led, "seatwork_mail", { to: hq.agent.id, body: "Hello." });
  assert.match(beyond, /ROUTE_REFUSED/);
  assert.equal(revealsAbove(beyond), null, beyond);

  // a seat of its Owner's role that is not above it, taken over
  const other = await seat("sup-refusals-other", "claude-supervisor", null, `[Supervisor] ${TITLES[0]} two`, PROJECT);
  const adopted = await answerOf(led, "seatwork_adopt", { agent_id: other.agent.id });
  assert.match(adopted, /refused/);
  assert.equal(revealsAbove(adopted), null, adopted);
});

test("a Lead's mail to its Owner that names its Peer's mail as `reply_to` is refused naming its Owner as its owner and its Peer as it knows it, never the seat above it, and nothing is sent", async () => {
  const { owner, led, peer } = await lead("reply-to");
  await turnEnds(peer, "The parser reads one more constant; npm test passes.");
  const theirs = Number(/<mail id="(\d+)"/.exec(led.inbox.at(-1)!)![1]);
  const before = owner.inbox.length;
  const refused = await answerOf(led, "seatwork_mail", {
    to: "owner",
    reply_to: theirs,
    subject: "status",
    body: "The parser change is in review.",
  });
  assert.match(refused, /INVALID_ARGUMENT/);
  assert.equal(revealsAbove(refused), null, refused);
  assert.ok(!refused.includes(owner.agent.id), refused);
  assert.ok(refused.includes(peer.agent.id.slice(0, 8)), refused);
  assert.match(refused, /\bowner\b/i, refused);
  assert.equal(owner.inbox.length, before, "the refused mail reached the Owner");
});

test("a word a Lead gives a tool that takes any seat of the room, naming several, is refused naming each as the Lead knows it, never a seat above it by its title or role", async () => {
  registerProject(PROJECT, "lead-blind");
  const hq = await seat("3c4d0001-a", "claude-hq", null, `[HQ] ${TITLES[1]}`, roomProjectDir());
  const owner = await seat("3c4d0002-b", "claude-supervisor", hq.agent.id, `[Supervisor] ${TITLES[0]}`, PROJECT);
  const led = await seat("4c4d0003-c", "claude-lead", owner.agent.id, "[Lead] Name the seats", PROJECT);
  const peer = await seat("3c4d0004-d", "claude-peer", led.agent.id, "[Peer] Name the seats", PROJECT);
  for (const [name, args] of [
    ["seatwork_adopt", { agent_id: "3c4d" }],
    ["seatwork_knowledge", { do: "search", q: "parser", agent: "3c4d" }],
  ] as const) {
    const refused = await answerOf(led, name, args);
    assert.equal(revealsAbove(refused), null, refused);
    // the seat above its Owner by its id alone, as every text of the room names it to a Lead
    assert.ok(refused.includes(hq.agent.id), refused);
    assert.ok(!refused.includes(owner.agent.id.slice(0, 8)), refused);
    assert.ok(refused.includes(peer.agent.id.slice(0, 8)), refused);
    assert.match(refused, /\bowner\b/, refused);
  }
});

test("a Lead's search of the record shows its Owner's mail as its owner's, never by the role or title of the seat above it", async () => {
  const { owner, led } = await lead("record");
  await owner.mail({ to: led.agent.id, subject: "parser", body: "Build the parser in TypeScript." });
  await turnEnds(owner, "Started the work.");
  mock.timers.tick(60_000);
  const found = JSON.parse(await led.call("seatwork_knowledge", { do: "search", q: "TypeScript", kinds: ["mail"] }));
  const hit = found.hits.find((one: { text: string }) => one.text.includes("TypeScript"));
  assert.ok(hit, JSON.stringify(found));
  assert.equal(hit.agent, "owner");
  assert.equal(revealsAbove(JSON.stringify(found)), null, JSON.stringify(found));
  const viewed = await led.call("seatwork_knowledge", { do: "view", address: hit.address });
  assert.match(viewed, /TypeScript/);
  assert.equal(revealsAbove(viewed), null, viewed);
});

/** Has the app refuse what is handed to a seat as archived; `listed`: whether it still lists the seat, as when it was archived a moment ago. */
function archived(who: TestSeat, listed = false): void {
  const handle = agents[who.agent.id] as { current(): object };
  const now = handle.current.bind(handle);
  Object.assign(handle, {
    ...(listed ? {} : { current: () => ({ ...now(), archivedAt: new Date().toISOString() }) }),
    deliver: async () => {
      throw Object.assign(new Error(`Agent ${who.agent.id} is archived`), { code: "agent_archived" });
    },
  });
}

test("what the room tells a Lead of its mail up and of work stopped above names its Owner as its owner, never the seat above it", async () => {
  const top = await seat("top-notices", "claude-hq", null, `[HQ] ${TITLES[1]}`, roomProjectDir());
  const { owner, led } = await lead("notices", top.agent.id);

  // a quiet word to its Owner at rest
  const receipt = await led.mail({ to: "owner", signal: "NOTED", body: "Half way through the plan." });
  assert.match(receipt, /owner/);
  assert.equal(revealsAbove(receipt), null, receipt);

  // work stopped above it, while it is at work
  const turn = turnOf("stop-above");
  await call("agent.turn.before", { agent: led.agent, turnId: turn.id, turn }, context);
  await top.mail({ to: owner.agent.id, signal: "STOP", subject: "Lighthouse halts", body: "Stop the project." });
  const stopped = led.inbox.at(-1)!;
  assert.match(stopped, /STOP/);
  assert.match(stopped, /Owner/);
  assert.equal(revealsAbove(stopped), null, stopped);
  await turnEnds(led, "Stopped where I was.");

  // its Owner archived as its question is handed over
  archived(owner, true);
  await led.mail({ to: "owner", subject: "format", body: "Which format do you want?", needs: "reply" });
  const bounced = led.inbox.at(-1)!;
  assert.match(bounced, /UNDELIVERABLE/);
  assert.match(bounced, /owner/);
  assert.equal(revealsAbove(bounced), null, bounced);
});

test("after its Owner is replaced, the old Owner's mail and wake-ups read to a Lead as its owner's, never by the role or title of the seat above it", async () => {
  const { owner, led } = await lead("replaced");
  const { thread, sent } = JSON.parse(
    await owner.mail({ to: led.agent.id, subject: "parser", body: "Build the parser." }),
  );
  await owner.mail({ action: "wake", to: led.agent.id, in_minutes: 30, note: "Check the parser plan." });
  archived(owner);
  const next = await seat("sup-replaced-next", "claude-supervisor", null, "[Supervisor] Watchtower again", PROJECT);
  await next.adopt(led.agent.id);
  for (const view of [{ view: "all" }, { view: "thread", thread, bodies: true }, { id: sent }]) {
    const read = await led.call("seatwork_inbox", view);
    assert.match(read, /parser/);
    assert.match(read, /owner/);
    assert.equal(revealsAbove(read), null, read);
  }
  const wakes = await led.call("seatwork_mail", { action: "wakes" });
  assert.equal(revealsAbove(wakes), null, wakes);
});

/** Every file a text names by its whole path, as a seat would open it. */
const filesNamed = (text: string): string[] =>
  [...text.matchAll(/(\/[^\s"'`)\]]+\.md)\b/g)].map((match) => match[1]).filter((file) => existsSync(file));

test("what the room points a Lead at to read a long mail whole, or its threads after a rotation, names no seat above its Owner", async () => {
  const top = await seat("top-files", "claude-hq", null, `[HQ] ${TITLES[1]}`, roomProjectDir());
  const { owner, led } = await lead("files", top.agent.id);
  // the seats above it write on one thread
  await top.mail({ to: owner.agent.id, subject: "parser", thread: "parser-files", body: "Have the parser built." });
  const long = mailConfig.deliveryChars;
  await owner.mail({ to: led.agent.id, subject: "parser", thread: "parser-files", body: "z".repeat(long) });
  const cut = led.inbox.at(-1)!;
  assert.match(cut, /z{100}/);
  assert.doesNotMatch(cut, new RegExp(`z{${long}}`));
  for (const file of filesNamed(cut)) assert.equal(revealsAbove(readFileSync(file, "utf8")), null, file);
  const whole = await led.call("seatwork_inbox", { id: /<mail id="(\d+)"/.exec(cut)![1] });
  assert.match(whole, new RegExp(`z{${long}}`));
  assert.equal(revealsAbove(whole), null, whole);

  // its successor is told the threads it was in
  const starts = startsSeats();
  Object.assign(agents[led.agent.id], {
    current: () => ({ status: "idle", provider: "claude-lead", model: "claude-opus-5-5", cwd: PROJECT }),
    archive: async () => {},
  });
  await owner.call("seatwork_rotate", { agent_id: led.agent.id });
  await turnEnds(led, "HANDOFF\nCURRENT TASK: the parser\nPROGRESS: planned\nBLOCKERS: none");
  const prompt = starts[0]?.request.prompt ?? "";
  assert.match(prompt, /parser-files/);
  assert.equal(revealsAbove(prompt), null, prompt);
  for (const file of filesNamed(prompt)) assert.equal(revealsAbove(readFileSync(file, "utf8")), null, file);
});

test("a Lead's answer to an ask of an Owner since replaced reaches the Owner it has now, as the ask reads from its owner", async () => {
  const top = await seat("top-answer", "claude-hq", null, `[HQ] ${TITLES[1]}`, roomProjectDir());
  const { owner, led } = await lead("answer", top.agent.id);
  const ask = JSON.parse(await owner.mail({ to: led.agent.id, subject: "q", body: "Which format?", needs: "reply" }));
  await turnEnds(owner, "Asked the Lead.");
  const starts = startsSeats();
  Object.assign(agents[owner.agent.id], {
    current: () => ({ status: "idle", provider: "claude-supervisor", model: "claude-opus-5-5", cwd: PROJECT }),
    archive: async () => {},
  });
  await top.call("seatwork_rotate", { agent_id: owner.agent.id });
  await turnEnds(owner, "HANDOFF\nCURRENT TASK: the project\nPROGRESS: a Lead at work\nBLOCKERS: none");
  const next = starts[0]?.seat;
  assert.ok(next, "the room started no successor");
  assert.match(await led.call("seatwork_inbox", { id: ask.sent }), /from="owner"/);

  const reply = await answerOf(led, "seatwork_mail", { reply_to: ask.sent, body: "JSON." });
  assert.deepEqual(JSON.parse(reply).to, ["owner"], reply);
  assert.match(next.inbox.join("\n"), /JSON\./);
  assert.doesNotMatch(await led.call("seatwork_inbox", { view: "owed" }), new RegExp(`#${ask.sent}\\b`));
});

test("a Lead's search of the record for its owner's words finds them under the name its hits give them", async () => {
  const { owner, led } = await lead("by-owner");
  await owner.mail({ to: led.agent.id, subject: "grammar", body: "Keep the grammar in PEG form." });
  await turnEnds(owner, "Started the work.");
  mock.timers.tick(60_000);
  const all = JSON.parse(await led.call("seatwork_knowledge", { do: "search", q: "PEG", kinds: ["mail"] }));
  const named = all.hits.find((one: { text: string }) => one.text.includes("PEG")).agent;
  const found = JSON.parse(await led.call("seatwork_knowledge", { do: "search", q: "PEG", agent: named }));
  assert.ok(
    found.hits.some((one: { text: string }) => one.text.includes("PEG")),
    JSON.stringify(found),
  );
});
