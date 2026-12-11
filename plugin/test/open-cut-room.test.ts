import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { MailStore } from "../server/coordination/store";
import { PROJECT_FILES, PROJECTS_DIR } from "../server/paths";
import { pluginRoom } from "./support/plugin";
import { ROOM_HOME } from "./support/room";
import { projectFolder, turnOf, type SeatStart, type TestSeat } from "./support/seats";
import { until } from "./support/until";

/** A seatwork_open call its caller's agent CLI gave up on while the room's create went on, as the fork's plugin tool call ends when the seat's request closes: the same call again gets the seat that create made, and a caller no such call reached is told of it once by the room. */

const { agents, call, context, seat, sends, startsSeats, turnEnds } = pluginRoom(
  ["claude-lead", "codex-lead", "claude-peer"],
  {
    // a Lead may sit on Codex too
    before: () => {
      const table = join(ROOM_HOME, "room", "models.json");
      const models = JSON.parse(readFileSync(table, "utf8"));
      models.seats.lead.alternatives = [{ provider: "codex-lead/gpt-6", thinking: "default" }];
      writeFileSync(table, JSON.stringify(models));
    },
  },
);

const LEADS = ["claude-lead", "codex-lead"];

/** What Claude Code's MCP client aborts a tool call's request with when it gives up on it. */
const GAVE_UP = new DOMException("The operation timed out.", "TimeoutError");

/** The words the room adds where a call got the seat an earlier cut-off call opened. */
const AGAIN = /no second seat was made/;

/** The room's notice of a seat a cut-off call opened, in a text a seat was handed. */
const OPENED = /<mail id="\d+"[^>]* subject="OPENED: /;

let names = 0;
/** A Lead on `provider` in a project of its own. */
const leadOn = (provider: string, name: string) =>
  seat(`lead-${name}`, provider, null, `[Lead] ${name}`, projectFolder(`open-cut-${name}-${(names += 1)}`));

/** The words of a Peer `title` opened under round `round` where given. */
const words = (title: string, round?: string) => ({
  role: "peer",
  tier: "standard",
  title,
  brief: `Look at ${title}.`,
  ...(round ? { round } : {}),
});

/** The app starts the seats asked from now on, each start held until `release`. */
function heldStarts(fail: (start: number) => boolean = () => false) {
  let release = () => {};
  const released = new Promise<void>((resolve) => (release = resolve));
  let count = 0;
  const starts: SeatStart[] = startsSeats({
    before: async () => {
      const at = (count += 1);
      await released;
      if (fail(at)) throw new Error("the provider would not start");
    },
  });
  return { starts, release };
}

/** The seat a start made. */
const made = (start: SeatStart | undefined) => {
  assert.ok(start?.seat, start?.error?.message ?? "no start");
  return start.seat;
};

/** A turn of the seat begins, as the app reports one. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** The app archives the seat and tells the room. */
async function archived(who: TestSeat): Promise<void> {
  const handle = agents[who.agent.id] as { current(): object };
  const now = handle.current.bind(handle);
  Object.assign(handle, { current: () => ({ ...now(), archivedAt: new Date().toISOString() }) });
  await call("agent.archive.after", { agent: who.agent, archivedAt: new Date().toISOString() }, context);
}

/** The room's notices of a seat a cut-off call opened mailed to `who`, with `waiting` only those still unread, as the project's mail store reads them. */
function openedNotices(who: TestSeat, waiting = false): number {
  const store = new MailStore(join(PROJECTS_DIR, projectOf(who), PROJECT_FILES.mail), 2000);
  try {
    return store
      .sent("room", 1000)
      .filter((mail) => mail.signal === "OPENED")
      .filter((mail) =>
        store.deliveries(mail.id).some((one) => one.seat === who.agent.id && (!waiting || one.state === "queued")),
      ).length;
  } finally {
    store.close();
  }
}

/** The name of the project a Lead of this file works in. */
const projectOf = (who: TestSeat) => basename(who.agent.cwd);

/** A call `who` makes that its agent CLI gives up on once the create is under way, the create then let go: the starts and the cut-off call. */
async function cutOff(who: TestSeat, args: Record<string, unknown>, fail?: (start: number) => boolean) {
  const held = heldStarts(fail);
  const first = who.cutCall("seatwork_open", args);
  await until("the create under way", () => held.starts.length === 1);
  first.cut(GAVE_UP);
  await assert.rejects(first.answer, /The operation timed out\./);
  return { ...held, first };
}

for (const provider of LEADS)
  test(`a Lead on ${provider} whose agent CLI gave up on its open while the create went on gets that create's seat by the same call again, in the round it was opened in, and no second seat is made, nor is it told of the seat again`, async () => {
    const lead = await leadOn(provider, `again-${provider}`);
    await startTurn(lead, `again-${provider}`);
    const normal = startsSeats();
    await lead.call("seatwork_open", words("the store", "parser"));
    const store = made(normal[0]);

    const { starts, release, first } = await cutOff(lead, words("the parser", "parser"));
    const again = lead.call("seatwork_open", words("the parser", "parser"));
    release();
    const answer = await again;
    await first.ran;
    assert.equal(starts.length, 1, "a second seat was made");
    const peer = made(starts[0]);
    assert.ok(answer.includes(peer.agent.id), answer);
    assert.match(answer, AGAIN);
    assert.ok(!sends.some((one) => one.agentId === lead.agent.id && OPENED.test(one.text)), "told in its turn");

    await turnEnds(lead, "Opened them.");
    await turnEnds(store, "The store holds.");
    assert.equal(lead.inbox.length, 0, "the round went on without the seat the cut-off call opened");
    await turnEnds(peer, "The parser holds.");
    assert.equal(lead.inbox.length, 1);
    assert.equal(lead.inbox[0].match(/^<mail /gm)?.length, 2, lead.inbox[0]);
    assert.doesNotMatch(lead.inbox[0], OPENED);
  });

for (const provider of LEADS)
  test(`a Lead on ${provider} in its turn whose open was cut off, and which calls it no more, is told of the seat it opened once, inside that turn; the same call after gets that seat, and once only`, async () => {
    const lead = await leadOn(provider, `told-${provider}`);
    await startTurn(lead, `told-${provider}`);
    const { starts, release, first } = await cutOff(lead, words("the lexer"));
    release();
    await first.ran;
    const peer = made(starts[0]);
    const told = sends.filter((one) => one.agentId === lead.agent.id && OPENED.test(one.text));
    assert.equal(told.length, 1, "the Lead was not told once in its turn");
    assert.ok(told[0].text.includes(peer.agent.id), told[0].text);
    assert.match(told[0].text, /cut off before this answer reached you/);

    const answer = await lead.call("seatwork_open", words("the lexer"));
    assert.equal(starts.length, 1, "a second seat was made");
    assert.ok(answer.includes(peer.agent.id), answer);
    assert.match(answer, AGAIN);
    await turnEnds(lead, "Opened it.");
    assert.equal(sends.filter((one) => one.agentId === lead.agent.id && OPENED.test(one.text)).length, 1);
    assert.ok(!lead.inbox.some((text) => OPENED.test(text)), "the turn's end told it again");

    const third = await lead.call("seatwork_open", words("the lexer"));
    assert.equal(starts.length, 2, "a call Paseo answered was given a seat already given");
    assert.doesNotMatch(third, AGAIN);
  });

test("a Lead at rest whose open was cut off is told of the seat with its next turn's mail, which the notice does not start; the same call before that turn takes the notice back unread", async () => {
  const lead = await leadOn("claude-lead", "rest");
  const { starts, release, first } = await cutOff(lead, words("the cache"));
  release();
  await first.ran;
  const peer = made(starts[0]);
  assert.deepEqual(lead.inbox, [], "the notice started a turn");
  assert.equal(openedNotices(lead, true), 1);
  await turnEnds(peer, "The cache holds.");
  assert.match(lead.inbox.at(-1) ?? "", OPENED);

  const second = await cutOff(lead, words("the index"));
  second.release();
  await second.first.ran;
  const other = made(second.starts[0]);
  assert.equal(openedNotices(lead, true), 1, "the second notice is not waiting");
  const answer = await lead.call("seatwork_open", words("the index"));
  assert.ok(answer.includes(other.agent.id), answer);
  assert.equal(openedNotices(lead, true), 0, "the notice the same call made moot still waits");
  assert.equal(openedNotices(lead), 2);
  await turnEnds(other, "The index holds.");
  assert.doesNotMatch(lead.inbox.at(-1) ?? "", OPENED);
});

test("two calls of the same words that Paseo answered make two seats, one after the other and both at once; a cut-off call is joined by its own seat's call of the same words only", async () => {
  const lead = await leadOn("claude-lead", "twice");
  const after = startsSeats();
  await lead.call("seatwork_open", words("the docs"));
  await lead.call("seatwork_open", words("the docs"));
  assert.equal(after.length, 2);

  const together = heldStarts();
  const both = [lead.call("seatwork_open", words("the tests")), lead.call("seatwork_open", words("the tests"))];
  await until("both creates under way", () => together.starts.length === 2);
  together.release();
  await Promise.all(both);
  assert.equal(together.starts.length, 2);

  const other = await leadOn("claude-lead", "other");
  const cut = await cutOff(lead, words("the build"));
  const elsewhere = other.call("seatwork_open", words("the build"));
  const changed = lead.call("seatwork_open", { ...words("the build"), brief: "Look at the build again." });
  cut.release();
  await Promise.all([elsewhere, changed, cut.first.ran]);
  assert.equal(cut.starts.length, 3, "another seat, or other words, joined a cut-off call");
});

test("a cut-off call whose create failed leaves the same call again a fresh open, whether it came after the failure or while the create ran", async () => {
  const lead = await leadOn("claude-lead", "failed");
  const late = await cutOff(lead, words("the plugin"), (start) => start === 1);
  late.release();
  await late.first.ran;
  const after = await lead.call("seatwork_open", words("the plugin"));
  assert.equal(late.starts.length, 2);
  assert.ok(after.includes(made(late.starts[1]).agent.id), after);
  assert.doesNotMatch(after, AGAIN);

  const early = await cutOff(lead, words("the loader"), (start) => start === 1);
  const meanwhile = lead.call("seatwork_open", words("the loader"));
  early.release();
  const answer = await meanwhile;
  assert.equal(early.starts.length, 2);
  assert.ok(answer.includes(made(early.starts[1]).agent.id), answer);
  assert.doesNotMatch(answer, AGAIN);
  assert.equal(openedNotices(lead), 0);
});

test("a cut-off call's seat archived since is not given to the same call again, which opens anew", async () => {
  const lead = await leadOn("claude-lead", "gone");
  const { starts, release, first } = await cutOff(lead, words("the shell"));
  release();
  await first.ran;
  await archived(made(starts[0]));
  const answer = await lead.call("seatwork_open", words("the shell"));
  assert.equal(starts.length, 2);
  assert.ok(answer.includes(made(starts[1]).agent.id), answer);
});

test("a Lead archived while its cut-off call's create ran is told nothing of the seat it made", async () => {
  const lead = await leadOn("claude-lead", "closed");
  const { starts, release, first } = await cutOff(lead, words("the queue"));
  await archived(lead);
  release();
  await first.ran;
  made(starts[0]);
  assert.equal(openedNotices(lead), 0);
});
