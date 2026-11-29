import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import CARDS from "../shared/cards.json";
import { cardsOf } from "./support/cards";
import { editPolicy, pluginRoom } from "./support/plugin";
import { git } from "./support/git";
import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import { parserRepo, projectFolder, turnOf, type TestSeat } from "./support/seats";
import { until } from "./support/until";
import { startsNoted, turnHeadNoted } from "./support/start";
import { FORK_SEAMS } from "./support/server";
import { databaseIn } from "../server/acceptance/store";
import { ACCEPTANCE_DIR } from "../server/paths";

/** The run cards a room keeps of each Lead run, read from its operations store, over every path a Lead run takes. */

const {
  call,
  agents,
  context,
  seat,
  endTurn,
  turnEnds,
  startsSeats,
  rotatable,
  stops,
  restart,
  history,
  inBackground,
  dies,
} = pluginRoom(["claude-supervisor", "claude-lead", "claude-peer"]);

/** A Supervisor and its Lead in a project of their own. */
async function chain(name: string): Promise<{ dir: string; sup: TestSeat; lead: TestSeat }> {
  const dir = projectFolder(`cards-${name}`);
  const sup = await seat(`sup-${name}`, "claude-supervisor", null, `[Supervisor] ${name}`, dir);
  const lead = await seat(`lead-${name}`, "claude-lead", sup.agent.id, `[Lead] ${name}`, dir);
  return { dir, sup, lead };
}

const brief = (to: TestSeat, subject: string) => ({ to: to.agent.id, subject, body: "Go.", needs: "reply" });

let turns = 0;
/** A turn of `who` with `steps` that mails its Owner DONE in `text` and ends with the same words. */
async function done(who: TestSeat, text: string, steps: object[] = []): Promise<void> {
  const turn = turnOf(`done-${(turns += 1)}`);
  await call("agent.turn.before", { agent: who.agent, turnId: turn.id, turn }, context);
  await who.mail({ to: "owner", signal: "DONE", body: text });
  await endTurn(who, [...steps, { type: "assistant_message", text }], turn.id.split("@")[0]);
}

/** A person's words to a seat, as the turn they start shows them: under an id the app gave them, none of the room's. */
const person = (text: string) => ({ type: "user_message", text, clientMessageId: randomUUID() });

test("a Lead's run is one card from its create to the DONE that went up, with each seat's turns and mail on it", async () => {
  const { dir, sup, lead } = await chain("run");
  await sup.mail(brief(lead, "the parser"));
  const peer = await seat("peer-run", "claude-peer", lead.agent.id, "[Peer] run", dir);
  await lead.mail(brief(peer, "parse.js"));
  await turnEnds(peer, "DONE: parse.js reads every line.");
  assert.deepEqual(
    cardsOf(lead.agent.id).map((card) => card.closed_by),
    [null],
    "the card closed before its Lead's DONE",
  );

  await done(lead, "the parser reads every line");
  assert.equal(sup.inbox.length, 1, "the Lead's DONE did not go up");
  const [card, ...more] = cardsOf(lead.agent.id);
  assert.deepEqual(more, []);
  assert.deepEqual(
    { seq: card.seq, opened_by: card.opened_by, owner: card.owner, closed_by: card.closed_by },
    { seq: 1, opened_by: "create", owner: "seat", closed_by: "done" },
  );
  // livewin218 F9: the card kept the seams the plugin needs, not those the daemon advertises
  assert.deepEqual(JSON.parse(card.seams), [...FORK_SEAMS].sort());
  assert.deepEqual(card.seats.map((one) => [one.seat, one.role, one.turns]).sort(), [
    [lead.agent.id, "lead", 1],
    [peer.agent.id, "peer", 1],
  ]);
  assert.deepEqual(card.counts.map((one) => `${one.role} ${one.key} ${one.n}`).sort(), [
    // the brief from above and the Lead's own brief down, each where it was delivered
    "lead mail:DONE:to:turn:up 1",
    "lead mail:none:to:turn:down 2",
    "peer mail:REPLY:to:turn:up 1",
  ]);
});

test("work after a DONE opens the Lead's next card: by mail from above, or by a person, whose words count on a Lead a seat owns", async () => {
  const { sup, lead } = await chain("again");
  await done(lead, "the first pass");

  await sup.mail(brief(lead, "one more"));
  await done(lead, "the second pass");
  await done(lead, "the README too", [person("Also the README.")]);

  const cards = cardsOf(lead.agent.id);
  assert.deepEqual(
    cards.map((card) => [card.seq, card.opened_by, card.closed_by]),
    [
      [1, "create", "done"],
      [2, "above", "done"],
      [3, "own", "done"],
    ],
  );
  assert.deepEqual(
    cards[2].counts.filter((one) => one.key === "owner:prompt"),
    [{ role: "lead", key: "owner:prompt", n: 1 }],
  );
});

test("a Lead no seat owns has a card the person owns: their words on it are no stepping in, and it closes when the Lead is archived", async () => {
  const dir = projectFolder("cards-own");
  const lead = await seat("lead-own", "claude-lead", null, "[Lead] own", dir);
  await endTurn(lead, [person("Fix the parser."), { type: "assistant_message", text: "DONE: fixed." }]);
  assert.deepEqual(
    cardsOf(lead.agent.id).map((card) => [card.owner, card.closed_by, card.counts.length]),
    [["person", null, 0]],
    "a DONE nobody reads closed the card, or the person's words counted",
  );
  await call("agent.archive.after", { agent: lead.agent, archivedAt: new Date().toISOString() }, context);
  assert.deepEqual(
    cardsOf(lead.agent.id).map((card) => card.closed_by),
    ["archived"],
  );
});

test("a Lead archived closes its open card archived, and no later work under it opens another, whether its DONE went up before or not", async () => {
  for (const [name, closed] of [
    ["gone", "archived"],
    ["gone-done", "done"],
  ]) {
    const { dir, lead } = await chain(name);
    const peer = await seat(`peer-${name}`, "claude-peer", lead.agent.id, `[Peer] ${name}`, dir);
    if (closed === "done") await done(lead, "all of it");
    await call("agent.archive.after", { agent: lead.agent, archivedAt: new Date().toISOString() }, context);
    await turnEnds(peer, "DONE: late.");
    assert.deepEqual(
      cardsOf(lead.agent.id).map((card) => [card.seq, card.closed_by]),
      [[1, closed]],
    );
  }
});

test("a Lead rotated before its DONE keeps one card: its successor's turns go on it, and its DONE closes it", async () => {
  const { dir, sup, lead } = await chain("rotated");
  const successor = rotatable(lead, dir);
  await sup.call("seatwork_rotate", { agent_id: lead.agent.id });
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the parser\nPROGRESS: done 2ea3368\nBLOCKERS: none");
  const next = successor();
  assert.ok(next, "the room started no successor");
  await done(next, "the parser reads every line");

  const [card, ...more] = cardsOf(lead.agent.id);
  assert.deepEqual(more, []);
  assert.deepEqual(
    { lead: card.lead, rotations: card.rotations, closed_by: card.closed_by },
    { lead: next.agent.id, rotations: 1, closed_by: "done" },
  );
  assert.deepEqual(
    card.seats.map((one) => [one.seat, one.turns]).sort(),
    [
      [lead.agent.id, 1],
      [next.agent.id, 1],
    ].sort(),
  );
});

test("a run the plugin restarts under keeps its card: the turns after count on it, and its DONE closes it once", async (t) => {
  const { dir, lead } = await chain("restart");
  const peer = await seat("peer-restart", "claude-peer", lead.agent.id, "[Peer] restart", dir);
  await turnEnds(peer, "DONE: half of it.");
  // a room listens on its policy's port again after a restart; the test room's is any free one, so the one it holds is set
  const request = { agentId: "opened-restart", workspaceId: null, provider: "claude-lead", cwd: dir, reason: "resume" };
  const opened = (await call("agent.open.before", {
    request: { ...request, purpose: "interactive", env: {} },
  })) as {
    env: Record<string, string>;
  };
  editPolicy((policy) => (policy.mail.port = Number(new URL(opened.env.SEATWORK_GATE_URL).port)));
  t.after(() => editPolicy((policy) => (policy.mail.port = 0)));
  await restart();
  await until("the gate of the room started again", () =>
    lead.held().then(
      () => true,
      () => false,
    ),
  );
  await turnEnds(peer, "DONE: the rest.");
  await done(lead, "all of it");
  const cards = cardsOf(lead.agent.id);
  assert.deepEqual(
    cards.map((card) => [card.seq, card.closed_by, card.seats.map((one) => one.turns).sort()]),
    [[1, "done", [1, 2]]],
  );
});

test("a Lead's verdicts count on its own run's card, under the Peer they went to, its second return as such; another Lead's card has none of them", async () => {
  const one = await chain("verdicts");
  const other = await chain("verdicts-other");
  const peer = await seat("peer-verdicts", "claude-peer", one.lead.agent.id, "[Peer] verdicts", one.dir);
  const otherPeer = await seat("peer-verdicts-other", "claude-peer", other.lead.agent.id, "[Peer] other", other.dir);
  for (const round of [1, 2])
    await one.lead.mail({ to: peer.agent.id, signal: "REJECT", subject: `round ${round}`, body: "Repair it." });

  const [card] = cardsOf(one.lead.agent.id);
  assert.deepEqual(
    card.seats.filter((row) => row.seat === peer.agent.id).map((row) => [row.rounds, row.rejects]),
    [[2, 2]],
  );
  assert.deepEqual(
    card.counts.filter((row) => row.key === "reject:2+"),
    [{ role: "peer", key: "reject:2+", n: 1 }],
  );
  const [untouched] = cardsOf(other.lead.agent.id);
  assert.deepEqual(untouched.seats.map((row) => [row.seat, row.rounds, row.rejects]).sort(), [
    [other.lead.agent.id, 0, 0],
    [otherPeer.agent.id, 0, 0],
  ]);
});

test("a seat its background work held, whose Claude process dies, counts on its run's card the turns it ran, not the death as one", async () => {
  const { dir, lead } = await chain("died");
  const peer = await seat("peer-died", "claude-peer", lead.agent.id, "[Peer] died", dir);
  inBackground(peer);
  await turnEnds(peer, "Started the build in the background.");
  await dies(peer);
  assert.equal(
    cardsOf(lead.agent.id)[0].seats.find((one) => one.seat === peer.agent.id)?.turns,
    1,
    "a process that died between turns counted as a turn of the seat",
  );
});

test("a seat stopped counts on its run's card under its role and not as the owner's, as the app reports a person's Stop and a seat's cancel alike; the owner's words to a Lead a seat owns count as the owner's", async () => {
  const { dir, lead } = await chain("stepped");
  const peer = await seat("peer-stepped", "claude-peer", lead.agent.id, "[Peer] stepped", dir);
  for (const who of [lead, peer]) {
    const turn = turnOf(`stepped-${who.agent.id}`);
    await call("agent.turn.before", { agent: who.agent, turnId: turn.id, turn }, context);
    await stops(who);
  }
  const owners = () =>
    cardsOf(lead.agent.id)[0]
      .counts.filter((one) => one.key.startsWith("owner:"))
      .map((one) => [one.role, one.key, one.n]);
  assert.deepEqual(owners(), [], "a stop the room cannot tell from a seat's cancel counted as the owner's");
  assert.deepEqual(
    cardsOf(lead.agent.id)[0]
      .counts.filter((one) => one.key === "stopped")
      .map((one) => [one.role, one.n])
      .sort(),
    [
      ["lead", 1],
      ["peer", 1],
    ],
  );
  assert.deepEqual(
    cardsOf(lead.agent.id)[0]
      .seats.map((one) => [one.role, one.turns])
      .sort(),
    [
      ["lead", 1],
      ["peer", 1],
    ],
    "a stopped turn was not kept as a turn its seat ran",
  );

  await endTurn(lead, [person("Use the other parser."), { type: "assistant_message", text: "Switched." }]);
  assert.deepEqual(owners(), [["lead", "owner:prompt", 1]]);
});

test("a text the app refuses counts once on its run's card by its code, however often the room hands the same delivery again: a full queue retried, a batch too long sent again alone", async () => {
  const { dir, lead } = await chain("refused");
  const asked = new Map<string, number>();
  /** A Peer whose texts the app refuses with `code` while `refusing` holds; how often it was asked. */
  const refusing = async (name: string, code: string, holds: (text: string) => boolean) => {
    const peer = await seat(`peer-${name}`, "claude-peer", lead.agent.id, `[Peer] ${name}`, dir);
    const handle = agents[peer.agent.id] as { deliver: (text: string, options: object) => Promise<unknown> };
    const deliver = handle.deliver;
    handle.deliver = async (text, options) => {
      asked.set(name, (asked.get(name) ?? 0) + 1);
      if (holds(text)) throw Object.assign(new Error(`Plugin delivery refused: ${code}`), { code });
      return deliver(text, options);
    };
    return peer;
  };
  let full = true;
  const busy = await refusing("full", "queue_full", () => full);
  await lead.mail(brief(busy, "parse.js"));
  await turnEnds(busy, "Still on the last one.");
  await turnEnds(busy, "Still on it.");
  full = false;
  await turnEnds(busy, "Done with it.");

  const long = await refusing("long", "text_too_long", () => true);
  const turn = turnOf("long");
  await call("agent.turn.before", { agent: long.agent, turnId: turn.id, turn }, context);
  await lead.mail(brief(long, "the first file"));
  await lead.mail(brief(long, "the second file"));
  await endTurn(long, [{ type: "assistant_message", text: "Ready." }], turn.id.split("@")[0]);

  assert.ok((asked.get("full") ?? 0) >= 3 && (asked.get("long") ?? 0) >= 2, "the room handed no delivery again");
  assert.deepEqual(
    cardsOf(lead.agent.id)[0]
      .counts.filter((one) => one.key.startsWith("refusal:"))
      .map((one) => [one.role, one.key, one.n])
      .sort(),
    [
      ["peer", "refusal:full", 1],
      ["peer", "refusal:long", 1],
    ],
  );
});

test("a notice the room sends about a Lead counts on its card", async () => {
  const { dir, sup, lead } = await chain("stuck");
  startsSeats({
    before: () => {
      throw new Error("no capacity");
    },
  });
  Object.assign(agents[lead.agent.id], {
    current: () => ({ status: "idle", provider: "claude-lead", model: "claude-opus-5-5", cwd: dir }),
  });
  await sup.call("seatwork_rotate", { agent_id: lead.agent.id });
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the parser\nPROGRESS: none\nBLOCKERS: none");
  assert.match(sup.inbox.join("\n"), /ROTATION FAILED/);
  assert.deepEqual(
    cardsOf(lead.agent.id)[0].counts.filter((one) => one.key.startsWith("mail:ROTATION FAILED:")),
    [{ role: "lead", key: "mail:ROTATION FAILED:to:turn:up", n: 1 }],
  );
});

test("the owner's words a seat above a Lead relays down count once a turn on the Lead's card open before that turn; the brief that opens a card is no stepping in", async () => {
  const dir = projectFolder("cards-relayed");
  const sup = await seat("sup-relayed", "claude-supervisor", null, "[Supervisor] relayed", dir);
  const asked = turnOf("relayed-asked");
  await call("agent.turn.before", { agent: sup.agent, turnId: asked.id, turn: asked }, context);
  const lead = await seat("lead-relayed", "claude-lead", sup.agent.id, "[Lead] relayed", dir);
  await sup.mail(brief(lead, "the parser"));
  await endTurn(
    sup,
    [person("Fix the parser."), { type: "assistant_message", text: "A Lead has it." }],
    "relayed-asked",
  );

  // study C card 9: the person's directive mid-run reaches the Lead only as the Supervisor's mail
  const relayed = turnOf("relayed-mid");
  await call("agent.turn.before", { agent: sup.agent, turnId: relayed.id, turn: relayed }, context);
  await sup.mail({ to: lead.agent.id, subject: "deep Peer", body: "Write it with a deep Peer." });
  await sup.mail({ to: lead.agent.id, subject: "tests", body: "And keep the tests." });
  await endTurn(sup, [person("Have it use a deep Peer."), { type: "assistant_message", text: "Told." }], "relayed-mid");
  const own = turnOf("relayed-own");
  await call("agent.turn.before", { agent: sup.agent, turnId: own.id, turn: own }, context);
  await sup.mail({ to: lead.agent.id, subject: "pace", body: "Report when the parser reads." });
  await endTurn(sup, [{ type: "assistant_message", text: "Asked." }], "relayed-own");

  const cards = cardsOf(lead.agent.id);
  assert.deepEqual(
    cards.map((card) => card.counts.filter((one) => one.key.startsWith("owner:"))),
    [[{ role: "lead", key: "owner:relayed", n: 1 }]],
  );
});

test("the person writing to a seat of a project within the hours after a card of it closed done marks that card once, at their first words; a card closed otherwise, or longer ago, stays unmarked", async (t) => {
  const { dir, sup, lead } = await chain("back");
  const gone = await seat("lead-back-gone", "claude-lead", sup.agent.id, "[Lead] back gone", dir);
  const late = await chain("back-late");
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  await done(lead, "the parser");
  await done(late.lead, "the lexer");
  await call("agent.archive.after", { agent: gone.agent, archivedAt: new Date().toISOString() }, context);
  const hours = (n: number) => start + n * 3_600_000;
  const words = async (who: TestSeat, at: number, text: string) => {
    t.mock.timers.setTime(at);
    await endTurn(who, [person(text), { type: "assistant_message", text: "Noted." }]);
  };
  await words(sup, hours(3), "One more thing.");
  await words(sup, hours(5), "And another.");
  await words(late.sup, hours(CARDS.measure.ownerBackHours + 1), "Back again.");

  const marks = (first: string) => cardsOf(first).map((card) => [card.closed_by, card.person_after_at]);
  assert.deepEqual(marks(lead.agent.id), [["done", new Date(hours(3)).toISOString()]]);
  assert.deepEqual(marks(gone.agent.id), [["archived", null]]);
  assert.deepEqual(marks(late.lead.agent.id), [["done", null]]);
});

test("a card closed done keeps the writers its ACCEPTs took, the base their work began at and whether one started outside the project, so it is measured the same once the room has swept those ACCEPTs", async () => {
  const dir = parserRepo("cards-swept");
  registerProject(dir, "cards-swept");
  const sup = await seat("sup-swept", "claude-supervisor", null, "[Supervisor] swept", dir);
  const lead = await seat("lead-swept", "claude-lead", sup.agent.id, "[Lead] swept", dir);
  const peer = await seat("peer-swept", "claude-peer", lead.agent.id, "[Peer] swept", dir);
  history(peer.agent.id).reset([
    { item: { type: "user_message", text: "Outcome: the parser reads one more constant" } },
  ]);
  await startsNoted(sup.agent.id, lead.agent.id, peer.agent.id);
  const handIn = turnOf("swept-hand-in");
  await call("agent.turn.before", { agent: peer.agent, turnId: handIn.id, turn: handIn }, context);
  await turnHeadNoted(peer.agent.id);
  appendFileSync(join(dir, "src", "parse.js"), "const n9 = 9;\n");
  git(dir, "commit", "-qam", "one more constant");
  await endTurn(
    peer,
    [
      {
        type: "tool_call",
        callId: "swept-edit",
        name: "Edit",
        status: "completed",
        error: null,
        detail: { type: "edit", filePath: join(dir, "src", "parse.js") },
      },
      { type: "assistant_message", text: "The parser reads one more constant." },
    ],
    "swept-hand-in",
  );
  await lead.mail({ to: peer.agent.id, signal: "ACCEPT", subject: "one more constant", body: "Read and run." });
  const acceptance = new DatabaseSync(databaseIn(ACCEPTANCE_DIR));
  const accepted = acceptance.prepare("SELECT base FROM accepts WHERE accepter = ?").get(lead.agent.id)!.base;
  await done(lead, "the parser reads one more constant");
  const kept = () => cardsOf(lead.agent.id).map((card) => [card.closed_by, card.writers, card.base, card.worktree]);
  assert.deepEqual(kept(), [["done", 1, accepted, 0]], "the card did not keep its ACCEPT's writer and base");
  const open = acceptance.prepare("SELECT count(*) AS n FROM accepts WHERE accepter = ? AND done_at IS NULL");
  assert.equal(open.get(lead.agent.id)!.n, 0, "the DONE left its ACCEPT open");

  // what the room's sweep does once the covered ACCEPTs are past their keep
  acceptance.prepare("DELETE FROM accepts WHERE accepter = ?").run(lead.agent.id);
  acceptance.close();
  assert.deepEqual(kept(), [["done", 1, accepted, 0]]);
});

test("a Lead's mark of what the room ships of its prompt, on its run's card, follows its project's own knowledge switch: alike where two projects turn the record off, apart from one that follows the room's", async () => {
  const markOf = async (name: string, settings: object): Promise<string | null> => {
    const dir = join(PROJECT, "..", `cards-${name}`);
    registerProject(dir, name, { "project.json": JSON.stringify(settings) });
    const sup = await seat(`sup-${name}`, "claude-supervisor", null, `[Supervisor] ${name}`, dir);
    const lead = await seat(`lead-${name}`, "claude-lead", sup.agent.id, `[Lead] ${name}`, dir);
    await sup.mail(brief(lead, "the parser"));
    await done(lead, "the parser reads every line");
    const [card] = cardsOf(lead.agent.id);
    const db = new DatabaseSync(join(ROOM_HOME, "operations", "operations.db"), { readOnly: true });
    try {
      const row = db
        .prepare("SELECT room_mark FROM run_card_seats WHERE card = ? AND seat = ?")
        .get(card.id, lead.agent.id) as { room_mark: string | null };
      return row.room_mark;
    } finally {
      db.close();
    }
  };
  const off = await markOf("mark-off", { knowledge: { mode: "off" } });
  assert.ok(off, "the Lead's row carries no mark");
  assert.equal(await markOf("mark-off-too", { knowledge: { mode: "off" } }), off);
  assert.notEqual(
    await markOf("mark-room", {}),
    off,
    "a project with the record off was marked as one that follows the room's",
  );
});
