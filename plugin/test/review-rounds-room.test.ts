import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock, test } from "node:test";
import { editPolicy, pluginRoom } from "./support/plugin";
import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import { projectFolder, type SeatStart } from "./support/seats";
import { until } from "./support/until";

/** A round is the Peers an Owner opens under one `round` name in one run of it: each first report waits while that run goes on and then for the rest, and a member that will not report ends the round before its FAILED. */

const { agents, call, context, seat, startsSeats, turnEnds, endTurn, fails, cutTurn, restart, rotatable } = pluginRoom(
  ["claude-lead", "claude-peer", "codex-peer", "claude-supervisor"],
  {
    // a cut turn is resumed at the next minute's sweep, which the clock never reaches here
    policy: (policy) => void (policy.room.recovery.delaysSeconds = [0, 0, 0]),
    before: () => registerProject(PROJECT, "demo"),
    timers: "clock",
  },
);

type Seat = Awaited<ReturnType<typeof seat>>;

const STALL: number = JSON.parse(readFileSync(join(__dirname, "..", "paseo", "policy.json"), "utf8")).room.params
  .reviewStallMinutes;

/** The mails a delivery holds. */
const mails = (delivery: string | undefined) => delivery?.match(/^<mail /gm)?.length ?? 0;

let folders = 0;
/** A Lead of a project of its own. */
const leadOf = async (name: string) =>
  seat(`lead-${name}`, "claude-lead", null, `[Lead] ${name}`, projectFolder(`rounds-${name}-${(folders += 1)}`));

/** The Peer `lead` opens by seatwork_open with `args`, its round among them where given. */
async function opens(lead: Seat, title: string, args: Record<string, unknown> = {}): Promise<Seat> {
  const starts: SeatStart[] = startsSeats();
  await lead.call("seatwork_open", { role: "peer", tier: "standard", title, brief: `Look at ${title}.`, ...args });
  assert.ok(starts[0]?.seat, starts[0]?.error?.message ?? "no start");
  return starts[0].seat;
}

/** How many reports wait held for a round for `who`, in every mail store of the room's home. */
function heldIn(who: Seat): number {
  const stores = readdirSync(ROOM_HOME, { recursive: true, encoding: "utf8" }).filter((file) =>
    file.endsWith("mail.db"),
  );
  let held = 0;
  for (const file of stores) {
    const db = new DatabaseSync(join(ROOM_HOME, file), { readOnly: true });
    try {
      const row = db
        .prepare("SELECT count(*) AS n FROM deliveries WHERE seat = ? AND state = 'queued' AND held_until IS NOT NULL")
        .get(who.agent.id) as { n: number };
      held += row.n;
    } finally {
      db.close();
    }
  }
  return held;
}

/** The Lead's run ends: a turn of it ends with nothing left running. */
const runEnds = (lead: Seat) => turnEnds(lead, "Opened them.");

/** The minutes pass on the room's clock, its minute's work done after each. */
async function minutesPass(minutes: number): Promise<void> {
  for (let minute = 0; minute < minutes; minute += 1) {
    mock.timers.tick(60_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("the Peers a Lead opens under one round reach it together, whatever each ends with: the first waits for the rest, the last opens one turn with all of them and names the model families that answered", async () => {
  const lead = await leadOf("together");
  const review = await opens(lead, "the parser", { round: "parser", spec: "review" });
  const plain = await opens(lead, "the store", { round: "parser" });
  const other = await opens(lead, "the cli", { round: "parser", tier: "outside" });
  await runEnds(lead);
  await turnEnds(review, "REVIEW\nACCEPTABLE: holds");
  await turnEnds(plain, "The store holds.");
  assert.equal(lead.inbox.length, 0, "a member's first report went before the rest of its round");
  await turnEnds(other, "The cli holds.");
  assert.equal(lead.inbox.length, 1);
  assert.equal(mails(lead.inbox[0]), 3);
  assert.match(
    lead.inbox[0],
    /subject="REVIEW from peer [^"]*the parser"[^>]*note="held for the 2 others of its round"/,
  );
  assert.match(lead.inbox[0], /subject="reply: peer [^"]*the store"[^>]*note="held for the 1 other of its round"/);
  assert.match(lead.inbox[0], /this round's 3 answers came from these model families: anthropic 2, openai 1/);
});

test("a Supervisor's view of its Lead counts the reports held for the Lead's round, apart from the mail waiting for it", async () => {
  const dir = projectFolder("rounds-view");
  const supervisor = await seat("sup-held", "claude-supervisor", null, "[Supervisor] held", dir);
  const lead = await seat("lead-held", "claude-lead", supervisor.agent.id, "[Lead] held", dir);
  const first = await opens(lead, "correctness", { round: "abc1", spec: "review" });
  await opens(lead, "compatibility", { round: "abc1", spec: "review" });
  await turnEnds(first, "REVIEW\nACCEPTABLE: holds");
  assert.equal(lead.inbox.length, 0, "held for the other reviewer");
  const line = (await supervisor.call("seatwork_seats", {})).split("\n").find((one) => one.includes("lead-held"))!;
  assert.match(line, / · 1 report held for a round, due in \d+ min$/);
  assert.doesNotMatch(line, /mails? held for it/, "a held report is not mail waiting for the seat");
});

test("a Peer opened with no round reaches its Lead at once, though a round's members were opened beside it", async () => {
  const lead = await leadOf("alone");
  const first = await opens(lead, "first", { round: "pair" });
  const loose = await opens(lead, "loose", { spec: "review" });
  await opens(lead, "second", { round: "pair" });
  await turnEnds(loose, "REVIEW\nNOT YET: one case");
  assert.equal(lead.inbox.length, 1);
  assert.match(lead.inbox[0], /subject="REVIEW from peer [^"]*loose"/);
  assert.doesNotMatch(lead.inbox[0], /held for/);
  await turnEnds(first, "First holds.");
  assert.equal(lead.inbox.length, 1, "the round's first report went though the round waits");
});

test("rounds of two names, and of two Leads under one name, do not meet", async () => {
  const lead = await leadOf("names");
  const other = await leadOf("names-other");
  const x1 = await opens(lead, "x one", { round: "x" });
  const x2 = await opens(lead, "x two", { round: "x" });
  const y1 = await opens(lead, "y one", { round: "y" });
  await opens(lead, "y two", { round: "y" });
  const theirs1 = await opens(other, "their one", { round: "x" });
  const theirs2 = await opens(other, "their two", { round: "x" });
  await runEnds(lead);
  await runEnds(other);
  await turnEnds(x1, "X one holds.");
  await turnEnds(y1, "Y one holds.");
  await turnEnds(theirs1, "Their one holds.");
  await turnEnds(theirs2, "Their two holds.");
  assert.equal(other.inbox.length, 1);
  assert.equal(mails(other.inbox[0]), 2);
  assert.equal(lead.inbox.length, 0, "another Lead's round of the same name let this one go");
  await turnEnds(x2, "X two holds.");
  assert.equal(lead.inbox.length, 1);
  assert.equal(mails(lead.inbox[0]), 2);
  assert.doesNotMatch(lead.inbox[0], /Y one holds/, "a round of another name went with this one");
});

test("a round takes the Peers its Lead opens under its name until the Lead's run ends, each report held meanwhile though the rest are not opened yet; the name in a later run starts a new round", async () => {
  const lead = await leadOf("again");
  const a = await opens(lead, "a", { round: "r" });
  await turnEnds(a, "A holds.");
  const b = await opens(lead, "b", { round: "r" });
  await turnEnds(b, "B holds.");
  assert.equal(lead.inbox.length, 0, "a report went while its Lead's run could still open the rest of its round");
  await runEnds(lead);
  assert.equal(lead.inbox.length, 1, "a round every member reported to did not go at its Lead's run's end");
  assert.equal(mails(lead.inbox[0]), 2);
  await turnEnds(lead, "Read them.");

  const c = await opens(lead, "c", { round: "r" });
  const d = await opens(lead, "d", { round: "r" });
  await runEnds(lead);
  const e = await opens(lead, "e", { round: "r" });
  await runEnds(lead);
  await turnEnds(c, "C holds.");
  await turnEnds(e, "E holds.");
  assert.equal(lead.inbox.length, 2, "a member of a later run's round waited for one of an earlier run");
  assert.match(lead.inbox[1], /E holds\./);
  assert.doesNotMatch(lead.inbox[1], /C holds\./);
  await turnEnds(lead, "Read it.");
  await turnEnds(d, "D holds.");
  assert.equal(lead.inbox.length, 3);
  assert.equal(mails(lead.inbox[2]), 2);
});

test("a round whose first held report's time has passed is over: the reports it held go then, and a member that reports later is held for nothing", async () => {
  const lead = await leadOf("stall");
  const first = await opens(lead, "first", { round: "t" });
  const second = await opens(lead, "second", { round: "t" });
  const third = await opens(lead, "third", { round: "t" });
  await opens(lead, "fourth", { round: "t" });
  await runEnds(lead);
  await turnEnds(first, "First holds.");
  await minutesPass(Math.ceil(STALL / 2));
  await turnEnds(second, "Second holds.");
  assert.equal(lead.inbox.length, 0);
  await minutesPass(Math.floor(STALL / 2) + 1);
  await until("the reports the round's time let go", () => lead.inbox.length > 0);
  assert.equal(mails(lead.inbox[0]), 2);
  await turnEnds(lead, "Read them.");
  await turnEnds(third, "Third holds.");
  assert.equal(lead.inbox.length, 2, "a member was held after its round's time had passed");
  assert.doesNotMatch(lead.inbox[1], /held for/);
});

test("a Lead archived ends the rounds it opened: the reports they held for it wait no longer", async () => {
  const lead = await leadOf("archived-owner");
  const first = await opens(lead, "first", { round: "w" });
  await opens(lead, "second", { round: "w" });
  await runEnds(lead);
  await turnEnds(first, "First holds.");
  assert.equal(heldIn(lead), 1);
  await call("agent.archive.after", { agent: lead.agent, archivedAt: new Date().toISOString() }, context);
  assert.equal(heldIn(lead), 0, "a report stayed held for an archived Lead's round");
});

test("a Lead rotated out ends the rounds it opened: the report one held reaches its successor", async () => {
  const dir = projectFolder("rounds-rotate");
  const supervisor = await seat("sup-rotate", "claude-supervisor", null, "[Supervisor] rotate", dir);
  const lead = await seat("lead-rotate", "claude-lead", supervisor.agent.id, "[Lead] rotate", dir);
  const first = await opens(lead, "first", { round: "o" });
  await opens(lead, "second", { round: "o" });
  await runEnds(lead);
  await turnEnds(first, "First holds.");
  const successor = rotatable(lead, dir);
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the review\nPROGRESS: half\nBLOCKERS: none");
  const next = successor();
  assert.ok(next, "no successor started");
  await turnEnds(next, "Took over.");
  await until("the held report at the successor", () => next.inbox.some((one) => /First holds\./.test(one)));
});

test("a member's report stored after its round ended is held for nothing: one whose turn's end waited on the app while another member failed goes after that FAILED, not at the round's time", async () => {
  const lead = await leadOf("race");
  const slow = await opens(lead, "slow", { round: "q" });
  const failing = await opens(lead, "failing", { round: "q" });
  await runEnds(lead);
  const app = agents[slow.agent.id] as { refresh: () => Promise<unknown> };
  const read = app.refresh;
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  let asked = false;
  app.refresh = async () => {
    asked = true;
    await answered;
    return read();
  };
  const ends = turnEnds(slow, "Slow holds.");
  await until("the room asks the app about the slow member", () => asked);
  await fails(failing, "The model claude-astra is not available", "model_not_found");
  await until("the FAILED to the Lead", () => lead.inbox.length > 0);
  app.refresh = read;
  answer();
  await ends;
  await turnEnds(lead, "Read it.");
  await until("the slow member's report", () => lead.inbox.some((one) => /Slow holds\./.test(one)));
  assert.doesNotMatch(
    lead.inbox.find((one) => /Slow holds\./.test(one))!,
    /held for/,
  );
});

test("a verdict's receipt reads no reply held for its round", async () => {
  const lead = await leadOf("receipt");
  const asking = await opens(lead, "asking", { round: "v" });
  await opens(lead, "other", { round: "v" });
  await runEnds(lead);
  await turnEnds(asking, "Which offsets should the log keep, quillwort or none?");
  const receipt = await lead.mail({
    to: asking.agent.id,
    signal: "REJECT",
    subject: "offsets",
    body: "Keep them all.",
    needs: "nothing",
  });
  assert.doesNotMatch(receipt, /quillwort/);
});

test("a report held for its round is read in no view of its Lead's inbox until the round goes", async () => {
  const lead = await leadOf("views");
  const held = await opens(lead, "held", { round: "seen" });
  const last = await opens(lead, "last", { round: "seen" });
  await runEnds(lead);
  const asked = JSON.parse(
    await lead.mail({ to: held.agent.id, subject: "the offsets", body: "Which offsets does the log keep?" }),
  ) as { sent: number; thread: string };
  await turnEnds(held, "The log keeps quillwort offsets.");
  // the Peer's reply is the next mail of the project's store, in the thread of the ask it answers
  const report = asked.sent + 1;
  assert.equal(
    await lead.call("seatwork_inbox", { id: report }),
    `mail #${report} is held until the rest of its round reports`,
  );
  assert.doesNotMatch(await lead.call("seatwork_inbox", { view: "all" }), new RegExp(`#${report} `));
  assert.match(await lead.call("seatwork_inbox", { view: "search", q: "quillwort" }), /^nothing matches/);
  const thread = await lead.call("seatwork_inbox", { thread: asked.thread, bodies: true, limit: 1 });
  assert.match(thread, /Which offsets does the log keep\?/);
  assert.doesNotMatch(thread, /older mail/, "the thread counted the held report among its older mail");
  await turnEnds(last, "Last holds.");
  assert.match(await lead.call("seatwork_inbox", { id: report }), /quillwort/);
  assert.match(await lead.call("seatwork_inbox", { view: "all" }), new RegExp(`#${report} `));
  assert.match(await lead.call("seatwork_inbox", { view: "search", q: "quillwort" }), new RegExp(`^#${report} `));
  assert.match(await lead.call("seatwork_inbox", { thread: asked.thread, bodies: true, limit: 1 }), /quillwort/);
});

test("a report held for its round is read in every view of its Lead's inbox once its time has passed, before the room's minute lets it go", async () => {
  const lead = await leadOf("past");
  const held = await opens(lead, "held", { round: "p" });
  await opens(lead, "last", { round: "p" });
  await runEnds(lead);
  const asked = JSON.parse(
    await lead.mail({ to: held.agent.id, subject: "the offsets", body: "Which offsets does the log keep?" }),
  ) as { sent: number; thread: string };
  await turnEnds(held, "The log keeps marigold offsets.");
  const report = asked.sent + 1;
  assert.match(await lead.call("seatwork_inbox", { id: report }), /is held until the rest of its round reports/);
  mock.timers.setTime(Date.now() + (STALL + 1) * 60_000);
  assert.match(await lead.call("seatwork_inbox", { view: "search", q: "marigold" }), new RegExp(`^#${report} `));
  assert.match(await lead.call("seatwork_inbox", { thread: asked.thread, bodies: true, limit: 1 }), /marigold/);
  assert.match(await lead.call("seatwork_inbox", { id: report }), /marigold/);
});

test("a member archived, or whose turn is canceled, before its report lets the rest of its round go", async () => {
  const lead = await leadOf("gone");
  const first = await opens(lead, "first", { round: "a" });
  const archived = await opens(lead, "archived", { round: "a" });
  await turnEnds(first, "First holds.");
  assert.equal(lead.inbox.length, 0);
  await call("agent.archive.after", { agent: archived.agent, archivedAt: new Date().toISOString() }, context);
  assert.equal(lead.inbox.length, 1);
  assert.match(lead.inbox[0], /First holds\./);

  const second = await opens(lead, "second", { round: "b" });
  const canceled = await opens(lead, "canceled", { round: "b" });
  await turnEnds(second, "Second holds.");
  assert.equal(lead.inbox.length, 1);
  await endTurn(canceled, [], null, { kind: "canceled", reason: "stopped by the user" });
  assert.equal(lead.inbox.length, 2);
  assert.match(lead.inbox[1], /Second holds\./);
});

test("a member whose turn fails for good, or whose session closes past its tries, is waited for no more: its FAILED and the reports its round held open one turn of the Lead", async () => {
  const lead = await leadOf("failed");
  const first = await opens(lead, "first", { round: "f" });
  const failing = await opens(lead, "failing", { round: "f" });
  await turnEnds(first, "First holds.");
  await fails(failing, "The model claude-astra is not available", "model_not_found");
  await until("the FAILED to the Lead", () => lead.inbox.length > 0);
  assert.equal(lead.inbox.length, 1);
  assert.equal(mails(lead.inbox[0]), 2);
  assert.match(lead.inbox[0], /First holds\./);
  assert.match(lead.inbox[0], /subject="FAILED/);

  const second = await opens(lead, "second", { round: "c" });
  const cut = await opens(lead, "cut", { round: "c" });
  await turnEnds(second, "Second holds.");
  for (let tries = 1; tries <= 4; tries += 1) {
    const startedAt = new Date().toISOString();
    await call(
      "agent.turn.before",
      { agent: cut.agent, turnId: `cut-${tries}`, turn: { id: `cut-${tries}@${startedAt}`, startedAt } },
      context,
    );
    await cutTurn(cut, "agent_closed");
  }
  await until("the FAILED to the Lead", () => lead.inbox.length > 1);
  assert.equal(lead.inbox.length, 2);
  assert.equal(mails(lead.inbox[1]), 2);
  assert.match(lead.inbox[1], /Second holds\./);
  assert.match(lead.inbox[1], /subject="FAILED: [^"]*its session closed in the middle of a turn/);
});

test("a seat whose create the room refused is not waited for", async () => {
  const lead = await leadOf("refused");
  const first = await opens(lead, "first", { round: "z" });
  startsSeats({
    before: () => {
      throw new Error("Agent creation refused: seatwork: claude-peer refused: the budget holds the project");
    },
  });
  await assert.rejects(
    lead.call("seatwork_open", { role: "peer", tier: "standard", title: "never", brief: "Look.", round: "z" }),
  );
  await turnEnds(first, "First holds.");
  assert.equal(lead.inbox.length, 1, "the round waited for a seat that was never made");
});

test("`round` is refused for a seat that knows the room and for a name that is not one, and nothing is opened", async () => {
  const supervisor = await seat("sup-round", "claude-supervisor", null, "[Supervisor] r", projectFolder("rounds-sup"));
  const starts = startsSeats();
  const lead = await leadOf("bad-name");
  for (const [caller, args, refusal] of [
    [supervisor, { role: "lead", title: "x", brief: "Go.", round: "pair" }, /`round` is for a seat told nothing/],
    [lead, { role: "peer", tier: "standard", title: "x", brief: "Go.", round: "two words" }, /`round` is 1 to 64/],
    [lead, { role: "peer", tier: "standard", title: "x", brief: "Go.", round: "r".repeat(65) }, /`round` is 1 to 64/],
  ] as const)
    await assert.rejects(caller.call("seatwork_open", args), refusal);
  assert.equal(starts.length, 0);
  await opens(lead, "fine", { round: "a-b_c.d:1".padEnd(64, "x") });
});

test("a report held for its round goes at the room's next start, which knows no round, and opens its Owner's turn with its open seats; a member that reports after it waits for nobody", async () => {
  const lead = await leadOf("restart");
  const first = await opens(lead, "first", { round: "s" });
  const second = await opens(lead, "second", { round: "s" });
  await opens(lead, "third", { round: "s" });
  await turnEnds(first, "First holds.");
  assert.equal(lead.inbox.length, 0);
  await restart();
  await until("the report the round held", () => lead.inbox.length > 0);
  assert.equal(lead.inbox.length, 1);
  assert.match(lead.inbox[0], /First holds\./);
  assert.match(
    lead.inbox[0],
    /\n\[room\] 3 open seats under you/,
    "the report released at the start opened its turn without its seats",
  );
  await turnEnds(second, "Second holds.");
  assert.equal(lead.inbox.length, 2);
  assert.doesNotMatch(lead.inbox[1], /held for/);
});

test("with gatherReviews off, a round holds nothing", async () => {
  editPolicy((policy) => void (policy.mail.gatherReviews = false));
  await restart();
  try {
    const lead = await leadOf("off");
    const first = await opens(lead, "first", { round: "o" });
    await opens(lead, "second", { round: "o" });
    await turnEnds(first, "First holds.");
    assert.equal(lead.inbox.length, 1);
  } finally {
    editPolicy((policy) => void (policy.mail.gatherReviews = true));
    await restart();
  }
});
