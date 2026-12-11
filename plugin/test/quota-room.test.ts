import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, mock, test } from "node:test";
import { PASEO_TOOL_NAMES } from "@getpaseo/protocol/paseo-tool-presentation/index";
import type { PaseoApi } from "../server/paseo/api";
import { PaseoQuota } from "../server/paseo/quota";
import { toolNamesOf } from "../server/room/tool-table";
import { ROLES } from "../shared/workflow";
import { roomProjectDir } from "../server/orchestration/registry";
import { pluginRoom } from "./support/plugin";
import { keptRetries, ROOM_HOME } from "./support/room";
import { turnOf } from "./support/seats";
import { until } from "./support/until";

const {
  call,
  context,
  seat: openSeat,
  cutTurn,
  startsSeats,
  restart,
  turnEnds,
  endTurn,
  fails,
  moves,
  client,
  agents,
  shows,
  notified,
} = pluginRoom(["claude-hq", "claude-lead", "claude-peer", "codex-peer", "pi-peer"], {
  // a cut-off turn is resumed at the next minute's sweep; a round waits out any outage here
  policy: (policy) => {
    policy.room.recovery.delaysSeconds = [0, 0, 0];
    policy.room.params.reviewStallMinutes = 24 * 60;
  },
  // a Peer on a CLI whose quota nothing reads, whatever the shipped table holds
  before: () => {
    const table = join(ROOM_HOME, "room", "models.json");
    const models = JSON.parse(readFileSync(table, "utf8"));
    models.peer.tiers.second = { providers: ["pi-peer/pi-small"], thinking: "default", use: "tests", never: "-" };
    writeFileSync(table, JSON.stringify(models));
  },
  client: { providers: { listUsageReports: usageReports } },
  timers: "clock",
});

/** What the app's usage report says of each source, read at each call: a window full, one with room, or the source's report missing. */
const usage: Record<string, "full" | "room" | { full: number }> = {};
let usageReads = 0;
/** The report ids each read by report ids named. */
const idReads: string[][] = [];
/** The agents the app has closed while the room holds their seats: a read of their usage by agent is refused. */
const closed = new Set<string>();
/** What the room asked of the app's usage reports that it must never ask: a call that names neither an agent nor reports by their ids, or both. */
const misused: string[] = [];
/** The seats each test opened, its own to end. */
const opened: Awaited<ReturnType<typeof openSeat>>[] = [];
const seat = async (...args: Parameters<typeof openSeat>) => {
  const one = await openSeat(...args);
  opened.push(one);
  return one;
};

// what a test said of the usage reports, and a seat it left waiting on a quota, end with it, whether it passed or not
afterEach(async () => {
  for (const source of Object.keys(usage)) delete usage[source];
  closed.clear();
  idReads.splice(0);
  const waiting = keptRetries();
  for (const one of opened.splice(0).filter((one) => waiting.includes(one.agent.id)))
    await call("agent.archive.after", { agent: one.agent, archivedAt: new Date().toISOString() }, context);
  assert.deepEqual(
    misused.splice(0),
    [],
    "the room asked usage reports otherwise than by a seat's agent or by report ids",
  );
});

/** The app's usage reports as the daemon answers them (the fork's usage-sources, listReports): by agent, the report of the source of the agent's own CLI, if any, an agent it does not hold or has closed refused; by report ids, the reports of those ids among the sources the test names, the seats here signing in as the host's default; a call by both refused, as the app refuses it, and one by neither, which the app answers with the reports of the host's sign-ins, refused here as a misuse. */
async function usageReports(ask?: {
  agentId?: string;
  reportIds?: string[];
}): ReturnType<PaseoApi["providers"]["listUsageReports"]> {
  usageReads += 1;
  if ((ask?.agentId === undefined) === (ask?.reportIds === undefined)) {
    misused.push(JSON.stringify(ask ?? null));
    throw new Error("a usage call by neither an agent nor report ids, or by both");
  }
  let wanted: (sourceId: string) => boolean;
  if (ask?.reportIds !== undefined) {
    const ids = ask.reportIds;
    idReads.push(ids);
    wanted = (sourceId) => ids.includes(`${sourceId}:made-up`);
  } else {
    const held = agents[ask!.agentId!] as { current(): { provider: string } } | undefined;
    if (!held || closed.has(ask!.agentId!)) throw new Error(`Unknown agent: ${ask!.agentId}`);
    const cli = held.current().provider.split("-")[0];
    wanted = (sourceId) => sourceId === cli;
  }
  const now = new Date().toISOString();
  return {
    requestId: "r",
    reports: Object.entries(usage)
      .filter(([sourceId]) => wanted(sourceId))
      .map(([sourceId, state]) => ({
        id: `${sourceId}:made-up`,
        account: {},
        fetchedAt: now,
        sourceId,
        sourceLabel: sourceId,
        report: {
          status: "available" as const,
          windows: [
            {
              id: "session",
              label: "Session",
              usedPct: state === "room" ? 40 : 100,
              resetsAt: new Date(Date.now() + (typeof state === "object" ? state.full : 2 * 3_600_000)).toISOString(),
            },
          ],
        },
      })),
  };
}

/** A time as a mail header writes it. */
const UTC = "\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC";

/** The room's minute passes `count` times on its clock. */
const minutes = (count: number) => {
  for (let minute = 0; minute < count; minute += 1) mock.timers.tick(60_000);
};
const waiting = async () =>
  ((await call("rpc room.waiting", {}, context)) as { waiting: { agentId: string; what: string }[] }).waiting;
const lineOf = async (id: string) => (await waiting()).find((item) => item.agentId === id)?.what ?? "";
/** The incident mails the room's operator `hq` got that name the seat `id`. */
const incidentsOf = (hq: { inbox: string[] }, id: string) =>
  hq.inbox.filter((one) => /subject="INCIDENT/.test(one) && one.includes(id));
/** A seat nobody above reads fails for good now: its line wakes the operator, and the incident mail that tells it tells every line then waking, so a line missing from that mail woke nobody. */
async function witnessTold(hq: Awaited<ReturnType<typeof openSeat>>, id: string): Promise<string> {
  const witness = await seat(id, "claude-lead", null, "[Lead] witness");
  await fails(witness, "Invalid API key · Please run /login");
  minutes(16);
  // mail waits for the end of the turn an earlier mail started: each such turn ends as the operator reads
  let read = -1;
  await until("the witness's incident", async () => {
    if (incidentsOf(hq, id).length > 0) return true;
    if (hq.inbox.length !== read) await turnEnds(hq, "read the incidents");
    read = hq.inbox.length;
    return false;
  });
  return incidentsOf(hq, id).join("\n");
}

/** A clock time two hours ahead of the room's clock, as Claude Code prints it in the zone it names (`5:10pm`, in UTC) or Codex in the host's own (`5:10 PM`), so that no mark of the failure meets it, whatever the hour. */
function later(utc: boolean): string {
  const at = new Date(Date.now() + 2 * 3_600_000);
  const hour = utc ? at.getUTCHours() : at.getHours();
  const minute = String(utc ? at.getUTCMinutes() : at.getMinutes()).padStart(2, "0");
  const half = hour < 12 ? "am" : "pm";
  return `${hour % 12 || 12}:${minute}${utc ? half : ` ${half.toUpperCase()}`}`;
}

/** What each harness ends a turn with when its plan's limit is spent, as the fork hands it over: a failed turn whose error is the harness's own words, and Claude's kind of error as its code; the id of its usage source. */
const LIMITS = [
  ["claude-peer", () => `You've hit your session limit · resets ${later(true)} (UTC)`, "rate_limit", "claude"],
  [
    "codex-peer",
    () =>
      `You\u2019ve hit your usage limit. Visit https://chatgpt.com/settings/usage to purchase more credits or try again at ${later(false)}.`,
    undefined,
    "codex",
  ],
] as const;

for (const [provider, limit, code, source] of LIMITS)
  test(`a ${provider} seat out of quota is sent nothing until the app's usage report says its quota is back, then one resume; the person sees it wait, and the mail follows the first turn that works`, async () => {
    const lead = await seat(`lead-quota-${provider}`, "claude-lead", null, "[Lead] stream");
    const peer = await seat(`peer-quota-${provider}`, provider, lead.agent.id, "[Peer] store");
    const handle = agents[peer.agent.id] as { current: () => object };
    const shown = handle.current;
    handle.current = () => ({ ...shown(), model: "model-quota-a" });
    shows(peer.agent.id);
    usage[source] = "full";

    await fails(peer, limit(), code);
    assert.match(
      await lineOf(peer.agent.id),
      /^out of quota; the room looks at its quota again at \d\d:\d\d; its failure named (?:\w{3} \d\d )?\d\d:\d\d$/,
    );
    await lead.mail({
      to: peer.agent.id,
      subject: "seconds",
      body: "Seconds, please.",
      needs: "nothing",
    });
    assert.deepEqual(peer.inbox, [], "mail went to a seat whose turn would fail and spend it");
    // the seat above is told once, by the seat, its provider and model, and the times in its mail header's form
    await until("the word to the seat above", () => lead.inbox.length > 0);
    assert.equal(lead.inbox.length, 1);
    assert.match(
      lead.inbox[0],
      new RegExp(
        `subject="QUOTA: [^"]*peer ${peer.agent.id.slice(0, 8)}: store: out of quota, the room waits for it" needs="nothing"[^>]*>\\nIts last turn stopped on the model service's quota for \`${provider}/model-quota-a\`, not on its work\\. Its failure named ${UTC} for the quota's return: until you archive it, the room starts it again by itself at that time, or sooner if it learns the quota is back; its report then comes to you as any turn's does\\. The room waits for it until ${UTC} at the longest; if it gives the seat up, it tells you\\.\\n</mail>`,
      ),
    );

    // the report says the quota is still out: nothing is sent, and the person reads who named its reset
    const before = usageReads;
    minutes(3);
    await until("the first read of the quota", async () =>
      /the service's usage report names/.test(await lineOf(peer.agent.id)),
    );
    assert.ok(usageReads > before);
    assert.deepEqual(peer.inbox, [], "the room sent the seat a prompt while its quota read as out");

    // the quota is back at the next mark: one resume, and the mail follows the turn that works
    usage[source] = "room";
    minutes(10);
    await until("the resume", () => peer.inbox.length > 0);
    assert.equal(peer.inbox.length, 1);
    assert.match(peer.inbox[0], /^Your last turn stopped because the model service was out of quota/);
    assert.doesNotMatch(peer.inbox[0], /Seconds/);
    await turnEnds(peer, "Back on it.");
    await until("the mail after the turn that worked", () => peer.inbox.length > 1);
    assert.equal(peer.inbox.length, 2);
    assert.match(peer.inbox[1], /Seconds, please\./);
    // the seat above reads the turn that worked, and no second word of the outage
    await until("the report of the turn that worked", () => lead.inbox.length > 1);
    assert.equal(lead.inbox.length, 2);
    assert.match(lead.inbox[1], /^<mail [^>]*needs="reply"[^>]*>\nBack on it\.\n<\/mail>/);
  });

test("a seat out of quota reads no mail for now at a tool call in the room's resume: it takes it as any mail once a turn of it works", async () => {
  const lead = await seat("lead-quota-now", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-quota-now", "codex-peer", lead.agent.id, "[Peer] store");
  usage.codex = "room";
  await fails(peer, LIMITS[1][1]());
  const sent = JSON.parse(
    await lead.mail({ to: peer.agent.id, now: true, subject: "port", body: "Use port 9876.", needs: "nothing" }),
  );
  assert.equal(sent.state, "held until the recipient can take it");
  minutes(3);
  await until("the room's resume", () => peer.inbox.length > 0);
  assert.equal(peer.inbox.length, 1, "the room's resume");
  assert.equal(await peer.hook("Bash", { command: "ls" }), "", "a seat out of quota read the mail inside the resume");
  await turnEnds(peer, "Back on it.");
  await until("the mail after the turn that worked", () => peer.inbox.length > 1);
  assert.equal(peer.inbox.length, 2);
  assert.match(peer.inbox[1], /Use port 9876\./);
});

test("a seat whose failure names a reset days ahead, and whose report names one past the outage's end, is read at its marks and resumed once a read says its sign-in serves", async () => {
  const lead = await seat("lead-quota-far", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-quota-far", "claude-peer", lead.agent.id, "[Peer] store");
  const far = new Date(Date.now() + 3 * 86_400_000);
  const month = far.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  usage.claude = { full: 30 * 3_600_000 };
  await fails(peer, `You've hit your weekly limit · resets ${month} ${far.getUTCDate()}, 10pm (UTC)`, "rate_limit");
  // the time its failure named is past the outage's end: the word does not promise a try at it
  await until("the word to the seat above", () => lead.inbox.length > 0);
  assert.match(
    lead.inbox[0],
    new RegExp(
      `Its failure named ${UTC} for the quota's return, later than the room waits: until you archive it, the room starts it again by itself if it learns sooner that the quota is back;`,
    ),
  );
  assert.doesNotMatch(lead.inbox[0], /at that time/);
  assert.match(await lineOf(peer.agent.id), /^out of quota; the room looks at its quota again at /);
  const reads = usageReads;
  minutes(3);
  await until("the read at the first mark", async () => /usage report/.test(await lineOf(peer.agent.id)));
  assert.equal(usageReads, reads + 1);
  assert.match(
    await lineOf(peer.agent.id),
    /^out of quota; the room looks at its quota again at \d\d:\d\d; the service's usage report names .+ for its reset$/,
  );
  usage.claude = "room";
  minutes(10);
  await until("the resume", () => peer.inbox.length > 0);
  assert.equal(peer.inbox.length, 1);
  assert.ok(!lead.inbox.some((one) => /subject="FAILED/.test(one)), "the seat was given up");
});

test("a seat whose agent the app closed while it waits on its quota is read by the id of the report its last read by agent answered, and resumed once that says its sign-in serves; its archive lets the id go", async () => {
  const lead = await seat("lead-quota-closed", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-quota-closed", "codex-peer", lead.agent.id, "[Peer] store");
  usage.codex = "full";
  await fails(peer, "You\u2019ve hit your usage limit. Try again later.");
  minutes(3);
  await until("the read at the first mark", async () => /usage report/.test(await lineOf(peer.agent.id)));
  assert.deepEqual(idReads, []);
  closed.add(peer.agent.id);
  usage.codex = "room";
  minutes(10);
  await until("the resume", () => peer.inbox.length > 0);
  assert.deepEqual(idReads, [["codex:made-up"]]);
  const forget = mock.method(PaseoQuota.prototype, "forget");
  try {
    await call("agent.archive.after", { agent: peer.agent, archivedAt: new Date().toISOString() }, context);
    assert.deepEqual(
      forget.mock.calls.map((one) => one.arguments[0]),
      [peer.agent.id],
    );
  } finally {
    forget.mock.restore();
  }
});

test("a seat whose quota is read as not back at every mark is given up at the outage's end: FAILED to the seat above, its line gone from the person's list, the person notified only as its wait began, the operator left to its digest", async () => {
  const hq = await seat("hq-quota-end", "claude-hq", null, "[HQ] room", roomProjectDir());
  const lead = await seat("lead-quota-end", "claude-lead", null, "[Lead] stream");
  const peer = await seat("peer-quota-end", "codex-peer", lead.agent.id, "[Peer] store");
  usage.codex = "full";
  await fails(peer, "You\u2019ve hit your usage limit. Try again later.");
  await until("the word to the seat above", () => lead.inbox.length > 0);
  assert.match(
    lead.inbox[0],
    /Its failure named no time for the quota's return: until you archive it, the room starts it again by itself when it learns the quota is back;/,
  );
  const ends = new Date(Date.now() + 6 * 3_600_000).toTimeString().slice(0, 5);
  const reads = usageReads;
  const marks = [3, 13, 33, 63, 123, 183, 243, 303];
  for (let minute = 1; minute < 6 * 60; minute += 1) {
    minutes(1);
    const due = marks.indexOf(minute) + 1;
    if (due > 0) await until(`the read at minute ${minute}`, () => usageReads === reads + due);
  }
  assert.equal(lead.inbox.length, 1, "more than the one word of the outage reached the seat above");
  // after its last read, the next thing due is the outage's end, where no read is made
  await until("the line of the last read", async () => (await lineOf(peer.agent.id)).includes(ends));
  assert.match(
    await lineOf(peer.agent.id),
    new RegExp(`^out of quota; the room waits for its quota until ${ends}; the service's usage report names `),
  );
  minutes(1);
  await until("the word to the seat above", () => lead.inbox.length > 1);
  assert.equal(lead.inbox.length, 2);
  assert.match(
    lead.inbox[1],
    /subject="FAILED: [^"]*out of quota, its quota comes back only at \d{4}-\d\d-\d\d \d\d:\d\d UTC, past the 6 h the room waits"/,
  );
  assert.equal(usageReads, reads + marks.length, "a read at the outage's end");
  assert.equal(await lineOf(peer.agent.id), "", "the person's line of a seat given up stayed");
  assert.deepEqual(peer.inbox, []);
  assert.deepEqual(
    (notified as { title: string; open?: { agentId: string } }[])
      .filter((one) => one.open?.agentId === peer.agent.id)
      .map((one) => one.title.split(" · ").at(-1)),
    ["Quota limit"],
  );
  assert.doesNotMatch(
    await witnessTold(hq, "lead-quota-end-witness"),
    /peer-quota-end/,
    "a give-up the seat above was mailed woke the operator",
  );
  assert.match(
    await hq.call("seatwork_room", { do: "incidents" }),
    /turn of peer-quota-end \(peer\) failed \(limited\): \\"given up on its quota, its quota comes back only at /,
  );
});

test("a member of a round given up on its quota at the outage's end is waited for no more: its FAILED and the report its round held open one turn of the seat above", async () => {
  const lead = await seat("lead-quota-round", "claude-lead", null, "[Lead] stream");
  const starts = startsSeats();
  for (const [title, tier] of [
    ["first", "standard"],
    ["waits", "outside"],
  ])
    await lead.call("seatwork_open", { role: "peer", tier, title, brief: `Look at ${title}.`, round: "q" });
  const [first, waits] = starts.map((one) => one.seat!);
  opened.push(waits);
  usage.codex = "full";
  await turnEnds(first, "First holds.");
  await fails(waits, "You\u2019ve hit your usage limit. Try again later.");
  await until("the word to the seat above", () => lead.inbox.length > 0);
  assert.doesNotMatch(lead.inbox.join("\n"), /First holds/, "the round went before its member was given up");
  const reads = usageReads;
  const marks = [3, 13, 33, 63, 123, 183, 243, 303];
  for (let minute = 1; minute <= 6 * 60; minute += 1) {
    minutes(1);
    const due = marks.indexOf(minute) + 1;
    if (due > 0) await until(`the read at minute ${minute}`, () => usageReads === reads + due);
  }
  await until("the FAILED", () => lead.inbox.some((one) => /subject="FAILED/.test(one)));
  const failed = lead.inbox.find((one) => /subject="FAILED/.test(one))!;
  assert.match(failed, /First holds\./);
  assert.equal(failed.match(/^<mail /gm)?.length, 2);
});

test("a seat whose reports nobody above reads, given up on its quota at the outage's end, is left FAILED on the person's list, the person notified as its wait begins and as it is given up, and the operator woken", async () => {
  const hq = await seat("hq-quota-alone", "claude-hq", null, "[HQ] room", roomProjectDir());
  const lead = await seat("lead-quota-alone", "claude-lead", null, "[Lead] stream");
  usage.claude = "full";
  const told = notified.length;
  await fails(lead, "You've hit your session limit", "rate_limit");
  const reads = usageReads;
  const marks = [3, 13, 33, 63, 123, 183, 243, 303];
  for (let minute = 1; minute < 6 * 60; minute += 1) {
    minutes(1);
    const due = marks.indexOf(minute) + 1;
    if (due > 0) await until(`the read at minute ${minute}`, () => usageReads === reads + due);
  }
  minutes(1);
  await until("the person's FAILED line", async () => (await lineOf(lead.agent.id)) === "FAILED");
  assert.deepEqual(lead.inbox, []);
  const sent = (notified.slice(told) as { title: string; body: string; open?: { agentId: string } }[]).map((one) => [
    one.title.split(" · ").at(-1),
    one.open?.agentId,
  ]);
  assert.deepEqual(sent, [
    ["Quota limit", lead.agent.id],
    ["Turn failed", lead.agent.id],
  ]);
  assert.match((notified.at(-1) as { body: string }).body, /^Out of quota \(.+\); work is stopped\.$/);
  const mailed = incidentsOf(hq, "lead-quota-alone").length;
  minutes(16);
  await until("the incident of the give-up", () => incidentsOf(hq, "lead-quota-alone").length > mailed);
  assert.match(
    incidentsOf(hq, "lead-quota-alone").slice(mailed).join("\n"),
    /turn of lead-quota-alone \(lead\) failed \(limited\): "given up on its quota, its quota /,
  );
});

test("the operator's own seat given up on its quota at the outage's end is left FAILED on the person's list, its line kept for the readings, and wakes nobody by mail", async () => {
  const hq = await seat("hq-quota-own", "claude-hq", null, "[HQ] room", roomProjectDir());
  const before = notified.length;
  usage.claude = { full: 30 * 3_600_000 };
  await fails(hq, "You've hit your weekly limit", "rate_limit");
  const reads = usageReads;
  const marks = [3, 13, 33, 63, 123, 183, 243, 303];
  for (let minute = 1; minute < 6 * 60; minute += 1) {
    minutes(1);
    const due = marks.indexOf(minute) + 1;
    if (due > 0) await until(`the read at minute ${minute}`, () => usageReads === reads + due);
  }
  minutes(1);
  await until("the person's FAILED line", async () => (await lineOf(hq.agent.id)) === "FAILED");
  assert.deepEqual(
    (notified.slice(before) as { title: string }[]).map((n) => n.title.split(" · ").at(-1)),
    ["Quota limit"],
  );
  const backlog = await seat("lead-quota-own-mail", "claude-lead", null, "[Lead] sender");
  await fails(backlog, "Invalid API key · Please run /login");
  for (let period = 1; period <= 3; period++) {
    mock.timers.setTime(Date.now() + 6 * 3_600_000);
    minutes(1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(hq.inbox.length, 0, "queued mail woke HQ while its sign-in was still limited");
  }
  const row = (
    (await call("rpc room.waiting", {}, context)) as { waiting: { agentId: string; quotaResetsAt?: number }[] }
  ).waiting.find((item) => item.agentId === hq.agent.id);
  assert.ok(row?.quotaResetsAt && row.quotaResetsAt > Date.now(), "the stopped task lost its expected reset time");
  usage.claude = "room";
  mock.timers.setTime(Date.now() + 3_600_000);
  minutes(1);
  await until("the independent incident after quota recovery", () =>
    hq.inbox.some((m) => m.includes(backlog.agent.id)),
  );
  assert.equal(hq.inbox.filter((m) => m.includes(backlog.agent.id)).length, 1);
  assert.doesNotMatch(hq.inbox.join("\n"), /Your last turn stopped/);
  assert.doesNotMatch(hq.inbox.join("\n"), /subject="INCIDENT[^<]*turn of hq-quota-own failed/);
  await turnEnds(hq, "Read the incidents.");
  assert.doesNotMatch(
    await witnessTold(hq, "lead-quota-own-witness"),
    /hq-quota-own \(hq\) failed \(limited\): "given up/,
    "the operator's own give-up woke it",
  );
  assert.match(
    await hq.call("seatwork_room", { do: "incidents" }),
    /turn of hq-quota-own \(hq\) failed \(limited\): \\"given up on its quota, its quota /,
  );
});

test("a seat on a CLI whose quota nothing reads is resumed at the time its failure names; with none named, or one past the outage's end, it is given up at once, its mail no longer held", async () => {
  const lead = await seat("lead-quota-pi", "claude-lead", null, "[Lead] stream");
  const timed = await seat("peer-quota-pi", "pi-peer", lead.agent.id, "[Peer] store");
  const untimed = await seat("peer-quota-pi-2", "pi-peer", lead.agent.id, "[Peer] search");
  await fails(timed, "429 Too Many Requests: rate limit reached, try again in 30m");
  assert.match(await lineOf(timed.agent.id), /^out of quota; the room resumes it at \d\d:\d\d; its failure named /);
  await until("the word of the outage", () => lead.inbox.length > 0);
  assert.match(lead.inbox[0], /subject="QUOTA: /);
  minutes(30);
  await until("the resume at the time named", () => timed.inbox.length > 0);
  assert.equal(timed.inbox.length, 1);

  // a seat given up at once: its turn's FAILED goes up alone
  await fails(untimed, "429 Too Many Requests: rate limit reached");
  await until("the word to the seat above", () => lead.inbox.length > 1);
  assert.match(lead.inbox[1], /FAILED: 429 Too Many Requests/);
  await lead.mail({ to: untimed.agent.id, subject: "again", body: "Go on, please.", needs: "nothing" });
  await until("the mail to the seat given up", () => untimed.inbox.length > 0);

  const far = await seat("peer-quota-pi-3", "pi-peer", lead.agent.id, "[Peer] index");
  await fails(far, "429 Too Many Requests: rate limit reached, try again in 30h");
  await until("the word to the seat above", () => lead.inbox.length > 2);
  assert.match(lead.inbox[2], /FAILED: 429 Too Many Requests: rate limit reached, try again in 30h/);
  assert.equal(
    lead.inbox.filter((one) => /subject="QUOTA: /.test(one)).length,
    1,
    "a seat given up at once was told as waiting",
  );
});

test("a seat's completed turn resumes the seats waiting on a quota of the same CLI and model whose turn failed before it began; not one of another model or CLI, and not on a canceled turn or one whose model the app does not show", async () => {
  const lead = await seat("lead-quota-like", "claude-lead", null, "[Lead] stream");
  const waits = await seat("peer-quota-like", "claude-peer", lead.agent.id, "[Peer] store");
  const works = await seat("peer-quota-like-2", "claude-peer", lead.agent.id, "[Peer] search");
  const other = await seat("peer-quota-like-3", "claude-peer", lead.agent.id, "[Peer] other");
  const late = await seat("peer-quota-like-4", "claude-peer", lead.agent.id, "[Peer] late");
  const foreign = await seat("peer-quota-like-5", "codex-peer", lead.agent.id, "[Peer] foreign");
  await fails(waits, LIMITS[0][1](), LIMITS[0][2]);
  await fails(other, LIMITS[0][1](), LIMITS[0][2]);
  await fails(foreign, LIMITS[1][1]());
  minutes(1);
  await turnEnds(works, "First.");
  assert.deepEqual(waits.inbox, [], "a turn of a seat whose model the app does not show woke the waiting seat");
  // the app shows each agent's model: the codex seat's alike, the one other Claude seat's another
  for (const [one, model] of [
    [waits, "claude-sonnet-5-5"],
    [works, "claude-sonnet-5-5"],
    [late, "claude-sonnet-5-5"],
    [foreign, "claude-sonnet-5-5"],
    [other, "claude-opus-5-5"],
  ] as const) {
    const handle = agents[one.agent.id] as { current: () => object };
    const shown = handle.current;
    handle.current = () => ({ ...shown(), model });
    shows(one.agent.id);
  }
  await endTurn(works, [{ type: "assistant_message", text: "Stopped." }], null, {
    kind: "canceled",
    reason: "interrupted",
  });
  assert.deepEqual(waits.inbox, [], "a canceled turn woke the waiting seat");

  // a turn of it begins, then a like seat's turn fails: the turn that completes tells nothing of that one
  await begins(works);
  minutes(1);
  await fails(late, LIMITS[0][1](), LIMITS[0][2]);
  await turnEnds(works, "Done here.");
  await until("the resume of the like seat", () => waits.inbox.length > 0);
  assert.equal(waits.inbox.length, 1);
  assert.match(waits.inbox[0], /^Your last turn stopped because the model service was out of quota/);
  assert.deepEqual([late.inbox, other.inbox, foreign.inbox], [[], [], []]);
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
  await fails(peer, LIMITS[0][1](), "unknown");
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
      assert.equal(above, 1, "a quota by its kind was not told above once");
      assert.match(lead.inbox[0], /subject="QUOTA: /, "a quota by its kind was told above as stopped");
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
    await fails(peer, LIMITS[0][1](), code);
    assert.match(
      (await waiting()).find((item) => item.agentId === peer.agent.id)?.what ?? "",
      /^out of quota; the room looks at its quota again at \d\d:\d\d; its failure named (?:\w{3} \d\d )?\d\d:\d\d$/,
      `a quota in words with the code ${code} was not read by its words`,
    );
  }
});

test("an expired quota wait survives restart and admits one new piece of work on unknown usage; a failed trial keeps the quota push quiet", async () => {
  const lead = await seat("lead-quota-trial", "claude-lead", null, "[Lead] waits");
  const peer = await seat("peer-quota-trial", "codex-peer", lead.agent.id, "[Peer] trial");
  const initial = notified.length;
  const quotaPushes = () =>
    (notified.slice(initial) as { title: string }[]).filter((n) => n.title.endsWith("Quota limit")).length;
  usage.codex = { full: 30 * 3_600_000 };
  await fails(peer, "The weekly quota is full", "rate_limit");
  for (const body of ["First new job", "Second new job"])
    await lead.mail({ to: peer.agent.id, subject: body, body, needs: "reply" });
  mock.timers.setTime(Date.now() + 6 * 3_600_000);
  minutes(1);
  await until("the stopped task's FAILED", () => lead.inbox.some((m) => m.includes('subject="FAILED')));
  await restart();
  assert.equal(peer.inbox.length, 0);
  delete usage.codex;
  mock.timers.setTime(Date.now() + 3_600_000);
  minutes(1);
  await until("the new task admitted alone", () => peer.inbox.length > 0);
  assert.match(peer.inbox[0], /First new job/);
  assert.doesNotMatch(peer.inbox[0], /Second new job|Your last turn stopped/);
  await restart();
  minutes(1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(peer.inbox.length, 1, "another mail started while the trial was outstanding");
  await fails(peer, "The weekly quota is still full", "rate_limit");
  assert.equal(quotaPushes(), 1);
  usage.codex = "room";
  minutes(3);
  await until("resume the new job", () => peer.inbox.length === 2);
  await turnEnds(peer, "Finished the first new job.");
  await until("the second job", () => peer.inbox.some((m) => m.includes("Second new job")));
  await fails(peer, "Another quota limit", "rate_limit");
  assert.equal(quotaPushes(), 2, "a separate outage was silenced");
});
