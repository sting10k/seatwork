import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { PROJECT, ROOM_HOME } from "./support/room";
import { roomProjectDir } from "../server/orchestration/registry";
import { until } from "./support/until";

/** The word to the seat above when a seat under it starts to wait on a quota: once for an outage, to the seat that reads its reports, after the turn's own words, taken back unread when the outage ends first. */

const { call, context, seat, turnEnds, fails, restart, agents, cutTurn } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "pi-peer"],
  {
    // a Peer on a CLI whose quota nothing reads, resumed at the time its failure names
    before: () => {
      const table = join(ROOM_HOME, "room", "models.json");
      const models = JSON.parse(readFileSync(table, "utf8"));
      models.peer.tiers.second = { providers: ["pi-peer/pi-small"], thinking: "default", use: "tests", never: "-" };
      writeFileSync(table, JSON.stringify(models));
    },
    timers: "clock",
  },
);

/** A quota whose failure names a time half an hour on, and one that names none, on a CLI whose quota nothing reads. */
const TIMED = "429 Too Many Requests: rate limit reached, try again in 30m";
const UNTIMED = "429 Too Many Requests: rate limit reached";
/** Claude Code's quota, its kind named. */
const CLAUDE = ["You've hit your session limit", "rate_limit"] as const;

/** The room's minute passes `count` times on its clock. */
const minutes = (count: number) => {
  for (let minute = 0; minute < count; minute += 1) mock.timers.tick(60_000);
};
const quotaWords = (inbox: readonly string[]) => inbox.filter((one) => /subject="QUOTA: /.test(one)).length;

/** A turn of the seat begins now, on the room's clock: mail to it waits for that turn's end. */
async function begins(one: { agent: { id: string } }): Promise<void> {
  const startedAt = new Date().toISOString();
  await call(
    "agent.turn.before",
    { agent: one.agent, turnId: "t1", turn: { id: `t1@${startedAt}`, startedAt } },
    context,
  );
}

test("the seat above that reads a seat's reports is told once for an outage: a failed try of it sends no second word, and a new outage after a turn that worked is told again", async () => {
  const lead = await seat("lead-once", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-once", "pi-peer", lead.agent.id, "[Peer] store");
  await fails(peer, TIMED);
  await until("the word to the seat above", () => lead.inbox.length > 0);
  assert.equal(quotaWords(lead.inbox), 1);
  // the app shows no model for it: the word names its provider alone
  assert.match(lead.inbox[0], /quota for `pi-peer`, not on its work\./);
  minutes(30);
  await until("the resume", () => peer.inbox.length > 0);
  await fails(peer, TIMED);
  minutes(30);
  await until("the second resume", () => peer.inbox.length > 1);
  assert.equal(lead.inbox.length, 1, "a failed try of the same outage told the seat above again");
  await turnEnds(peer, "Back on it.");
  await until("the report of the turn that worked", () => lead.inbox.length > 1);
  await fails(peer, TIMED);
  await until("the word of the new outage", () => lead.inbox.length > 2);
  assert.equal(quotaWords(lead.inbox), 2);
});

test("a seat nobody above reads by mail is told to nobody, its line on the person's list as before; its log line wakes the operator, and one whose reader was told is kept for the digest", async () => {
  const hq = await seat("hq-quota", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-quota", "claude-supervisor", hq.agent.id, "[Supervisor] stream");
  const lead = await seat("lead-told", "claude-lead", null, "[Lead] told");
  const peer = await seat("peer-told", "pi-peer", lead.agent.id, "[Peer] told");
  await fails(peer, TIMED);
  await until("the word to the seat above", () => quotaWords(lead.inbox) === 1);
  await fails(supervisor, ...CLAUDE);
  const waiting = (
    (await call("rpc room.waiting", {}, context)) as { waiting: { agentId: string; what: string }[] }
  ).waiting.find((item) => item.agentId === supervisor.agent.id);
  assert.match(
    waiting?.what ?? "",
    /^out of quota; the room looks at its quota again at \d\d:\d\d; no reset time is named$/,
  );
  assert.equal(quotaWords(hq.inbox), 0, "a word went up a route the room keeps closed");
  minutes(16);
  await until("the incident mail", () => hq.inbox.some((one) => /subject="INCIDENT/.test(one)));
  const incidents = hq.inbox.filter((one) => /subject="INCIDENT/.test(one)).join("\n");
  assert.match(incidents, /failed \(limited\); the room starts it again when its quota is back; nobody above it reads/);
  assert.doesNotMatch(incidents, /and mailed/, "a quota whose reader was mailed woke the operator");
  // the one whose reader was told is kept for the operator's own reading
  assert.match(
    await hq.call("seatwork_room", { do: "incidents" }),
    /failed \(limited\); the room starts it again when its quota is back, and mailed /,
  );
});

test("a later failed try of an outage leaves a line by case and no second word: where nobody above reads the seat the same line wakes the operator again, where the seat above was mailed one for the digest says so", async () => {
  const hq = await seat("hq-again", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-again", "claude-supervisor", hq.agent.id, "[Supervisor] again");
  const lead = await seat("lead-again", "claude-lead", null, "[Lead] again");
  const peer = await seat("peer-again", "pi-peer", lead.agent.id, "[Peer] again");
  await fails(peer, TIMED);
  await fails(supervisor, ...CLAUDE);
  await until("the word to the seat above", () => quotaWords(lead.inbox) === 1);
  // a turn of each, the person's, fails on the quota again
  await fails(peer, TIMED);
  await fails(supervisor, ...CLAUDE);
  assert.equal(quotaWords(lead.inbox), 1, "a later failed try sent a second word");
  assert.equal(quotaWords(hq.inbox), 0, "a word went up a route the room keeps closed");
  minutes(16);
  await until("the incident mail", () => hq.inbox.some((one) => /subject="INCIDENT/.test(one)));
  const reading = await hq.call("seatwork_room", { do: "incidents" });
  assert.match(
    reading,
    new RegExp(
      `turn of ${supervisor.agent.id} failed \\(limited\\); the room starts it again when its quota is back; nobody above it reads[^"]*\\(2x`,
    ),
  );
  assert.match(
    reading,
    new RegExp(
      `turn of ${peer.agent.id} failed \\(limited\\) again; the room keeps waiting for its quota, and mailed ${lead.agent.id} when the wait began`,
    ),
  );
  const incidents = hq.inbox.filter((one) => /subject="INCIDENT/.test(one)).join("\n");
  assert.doesNotMatch(
    incidents,
    /failed \(limited\) again/,
    "a later failure whose reader was mailed woke the operator",
  );
});

test("the word goes up after the turn's own words: a Lead's report kept from its failed turn reaches the seat above before it", async () => {
  const supervisor = await seat("sup-kept", "claude-supervisor", null, "[Supervisor] kept");
  const lead = await seat("lead-kept", "claude-lead", supervisor.agent.id, "[Lead] kept");
  await begins(lead);
  await lead.mail({
    to: "owner",
    signal: "DONE",
    subject: "the parser",
    body: "Merged; the parser reads one more constant.",
  });
  await fails(lead, ...CLAUDE);
  await until(
    "both words",
    () => /subject="QUOTA: /.test(supervisor.inbox.join("\n")) && /the parser reads/.test(supervisor.inbox.join("\n")),
  );
  const read = supervisor.inbox.join("\n");
  assert.ok(
    read.indexOf("the parser reads") < read.indexOf('subject="QUOTA: '),
    "the word reached the seat above before the report",
  );
});

/** The room's minutes pass one by one, each let run to its end, `count` in all. */
async function hours(count: number): Promise<void> {
  for (let minute = 0; minute < count * 60; minute += 1) {
    minutes(1);
    await new Promise((settled) => setImmediate(settled));
  }
}

const resumed = async (peer: Seat, count = 1) => {
  minutes(30);
  await until("the resume", () => peer.inbox.length >= count);
};

for (const [end, provider, failure, ending] of [
  [
    "its turn worked",
    "pi-peer",
    [TIMED],
    async (peer: Seat) => (await resumed(peer), await turnEnds(peer, "Back on it.")),
  ],
  [
    "it was archived",
    "pi-peer",
    [TIMED],
    async (peer: Seat) =>
      void (await call("agent.archive.after", { agent: peer.agent, archivedAt: new Date().toISOString() }, context)),
  ],
  [
    "it was given up at a failed try",
    "pi-peer",
    [TIMED],
    async (peer: Seat) => (await resumed(peer), await fails(peer, UNTIMED)),
  ],
  ["it was given up at its outage's end", "claude-peer", CLAUDE, async () => await hours(7)],
  [
    "its session closed under it until the room gave it up",
    "pi-peer",
    [TIMED],
    async (peer: Seat) => {
      await resumed(peer);
      for (let cut = 1; cut <= 4; cut += 1) {
        await begins(peer);
        await cutTurn(peer, "agent_closed");
        if (cut < 4) {
          minutes(3);
          await until(`the resume after cut ${cut}`, () => peer.inbox.length > cut);
        }
      }
    },
  ],
] as const)
  test(`the word still unread when its outage ends is taken back: ${end}`, async () => {
    const tag = end.replace(/\W+/g, "-");
    const lead = await seat(`lead-back-${tag}`, "claude-lead", null, "[Lead] back");
    const peer = await seat(`peer-back-${tag}`, provider, lead.agent.id, "[Peer] back");
    const sibling = await seat(`peer-sib-${tag}`, "claude-peer", lead.agent.id, "[Peer] sibling");
    await begins(lead);
    await fails(peer, ...(failure as readonly [string, string?]));
    await ending(peer);
    await turnEnds(lead, "Waiting on the store.");
    // a word known to come after
    await turnEnds(sibling, "Searched it.");
    await until("the sibling's report", () => /Searched it\./.test(lead.inbox.join("\n")));
    assert.equal(quotaWords(lead.inbox), 0, "the seat above read the word of an outage that had ended");
  });

// the likeliest case: the seat above waits on its own quota, which holds the word, and the plugin starts again meanwhile
test("the word still unread when its outage ends is taken back after the plugin started again: the seat above, itself waiting on a quota, reads the report of the turn that worked and not the word", async () => {
  const lead = await seat("lead-back-restart", "claude-lead", null, "[Lead] back");
  const peer = await seat("peer-back-restart", "pi-peer", lead.agent.id, "[Peer] back");
  await fails(lead, ...CLAUDE);
  await fails(peer, TIMED);
  await restart();
  minutes(30);
  await until("the resume", () => peer.inbox.length > 0);
  await turnEnds(peer, "Back on it.");
  await begins(lead);
  await turnEnds(lead, "Back too.");
  await until("the report of the turn that worked", () => /Back on it\./.test(lead.inbox.join("\n")));
  assert.equal(quotaWords(lead.inbox), 0, "the seat above read the word of an outage that had ended");
});

test("a word whose post fails is told to the operator, the report kept from the failed turn having gone up before it", async () => {
  const hq = await seat("hq-locked", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-locked", "claude-supervisor", null, "[Supervisor] locked");
  const lead = await seat("lead-locked", "claude-lead", supervisor.agent.id, "[Lead] locked");
  await begins(lead);
  await lead.mail({
    to: "owner",
    signal: "DONE",
    subject: "the index",
    body: "Merged; the index reads one more field.",
  });
  // another program holds the project's mail store from the moment the app is next asked of the Lead, once its report reached the seat above
  const lock = new DatabaseSync(storeHolding("the index reads"));
  let reported = false;
  let locked = false;
  const push = supervisor.inbox.push.bind(supervisor.inbox);
  supervisor.inbox.push = (...texts: string[]) => {
    reported ||= texts.some((text) => /the index reads/.test(text));
    return push(...texts);
  };
  const handle = agents[lead.agent.id] as { current: () => object };
  const shown = handle.current;
  handle.current = () => {
    if (reported && !locked) {
      lock.exec("BEGIN EXCLUSIVE");
      locked = true;
    }
    return shown();
  };
  try {
    await fails(lead, ...CLAUDE);
  } finally {
    if (locked) lock.exec("ROLLBACK");
    lock.close();
    handle.current = shown;
  }
  assert.ok(locked, "the store was never held");
  assert.match(supervisor.inbox.join("\n"), /the index reads one more field/);
  assert.equal(quotaWords(supervisor.inbox), 0);
  minutes(16);
  await until("the incident", () =>
    hq.inbox.some((one) => /subject="INCIDENT[^]*the seat above it, [^,]+, was not told/.test(one)),
  );
  // a turn of it, the person's, fails on the quota again, with no word of this wait on record
  await fails(lead, ...CLAUDE);
  assert.equal(quotaWords(supervisor.inbox), 0, "a later failure posted the word");
  minutes(16);
  await until("the incident of the later failure", () =>
    hq.inbox.some((one) => /subject="INCIDENT[^]*was not told: no word of this wait was sent/.test(one)),
  );
});

type Seat = Awaited<ReturnType<typeof seat>>;

/** The mail store, of those the room keeps in its home or the project, that holds a mail whose body says `words`. */
function storeHolding(words: string): string {
  const stores = [ROOM_HOME, PROJECT].flatMap((dir) =>
    readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((one) => one.endsWith("mail.db"))
      .map((one) => join(dir, one)),
  );
  const found = stores.find((file) => {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare("SELECT 1 FROM messages WHERE body LIKE ?").get(`%${words}%`) !== undefined;
    } finally {
      db.close();
    }
  });
  assert.ok(found, `no mail store holds "${words}"`);
  return found;
}

test("a word whose outage ended while it was being posted is taken back unread: the seat was archived as the room read its model for the word", async () => {
  const lead = await seat("lead-race", "claude-lead", null, "[Lead] race");
  const peer = await seat("peer-race", "pi-peer", lead.agent.id, "[Peer] race");
  await begins(lead);
  // the person archives the seat once the room holds its outage, as the room reads the seat's model for the word
  const handle = agents[peer.agent.id] as { current: () => object };
  const shown = handle.current;
  let archived: Promise<unknown> | undefined;
  handle.current = () => {
    if (!archived && readFileSync(join(ROOM_HOME, "recovery.json"), "utf8").includes(peer.agent.id))
      archived = call("agent.archive.after", { agent: peer.agent, archivedAt: new Date().toISOString() }, context);
    return shown();
  };
  try {
    await fails(peer, TIMED);
    await archived;
  } finally {
    handle.current = shown;
  }
  assert.ok(archived, "the seat was never archived during its finish");
  await turnEnds(lead, "Waiting on the store.");
  const sibling = await seat("peer-race-sib", "claude-peer", lead.agent.id, "[Peer] sibling");
  await turnEnds(sibling, "Searched it.");
  await until("the sibling's report", () => /Searched it\./.test(lead.inbox.join("\n")));
  assert.equal(quotaWords(lead.inbox), 0, "the seat above read the word of a seat archived before the word was kept");
});

test("the word does not cut into a turn its reader is in: the turn's end delivers it", async () => {
  const lead = await seat("lead-in-turn", "claude-lead", null, "[Lead] in turn");
  const peer = await seat("peer-in-turn", "pi-peer", lead.agent.id, "[Peer] in turn");
  await begins(lead);
  await fails(peer, TIMED);
  await turnEnds(lead, "Waiting on the store.");
  await until("the word at the turn's end", () => quotaWords(lead.inbox) === 1);
});
