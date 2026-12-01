import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import { roomProjectDir } from "../server/orchestration/registry";
import { projectFolder } from "./support/seats";

/** A task sent back twice since its last ACCEPT is the seat above's call: a Lead under an open seat above sends it back again only once that seat has written to it since; a seat's own rejections, whatever its task, raise its repair a tier. */

const { agents, call, context, seat, turnEnds, rotatable } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer"],
  { before: () => registerProject(PROJECT, "demo"), timers: "clock" },
);

type Seat = Awaited<ReturnType<typeof seat>>;

/** The clock moves on a second, so that what comes next is later than what came before. */
const later = () => mock.timers.tick(1_000);

let chains = 0;
/** A Supervisor, its Lead and the Lead's Peer on the standard tier, in a project of their own. */
async function chain(name: string, above: "supervisor" | "none" = "supervisor") {
  const dir = projectFolder(`gate-${name}-${(chains += 1)}`);
  const supervisor = await seat(`sup-${name}`, "claude-supervisor", null, `[Supervisor] ${name}`, dir);
  const lead = await seat(
    `lead-${name}`,
    "claude-lead",
    above === "supervisor" ? supervisor.agent.id : null,
    `[Lead] ${name}`,
    dir,
  );
  const peer = await seat(`peer-${name}`, "claude-peer", lead.agent.id, `[Peer] ${name}`, dir);
  onSonnet(peer, dir);
  return { dir, supervisor, lead, peer };
}

/** The app shows `who` at rest on the standard tier's model in `dir`. */
const onSonnet = (who: Seat, dir: string) =>
  Object.assign(agents[who.agent.id], {
    current: () => ({ status: "idle", provider: who.agent.provider, model: "claude-sonnet-5-5", cwd: dir }),
  });

/** `writer` hands in a candidate and `judge` answers it with `signal`: the receipt, or the refusal's words. */
async function judged(judge: Seat, writer: Seat, name: string, signal = "REJECT"): Promise<string> {
  later();
  await turnEnds(writer, `CANDIDATE ${name}\ntry`);
  await turnEnds(judge, "Read it.");
  later();
  return judge
    .mail({ to: writer.agent.id, signal, subject: `${name}: verdict`, body: "Repair it.", needs: "nothing" })
    .catch((error: Error) => error.message);
}

/** A mail from `from` that opens `to`'s turn, read by it. */
async function written(from: Seat, to: Seat, body = "Try once more, on the parser.", signal?: string) {
  later();
  await from.mail({ to: to.agent.id, body, ...(signal ? { signal, needs: "nothing" } : {}) });
  await turnEnds(to, "Read it.");
}

const REFUSED = /"code":"ROUNDS_SPENT"/;

test("a Lead under a Supervisor is refused a third REJECT of one task since its last ACCEPT: it is told the Supervisor's call, or a fresh Peer a tier up; the Peer is sent nothing", async () => {
  const { lead, peer } = await chain("third");
  assert.doesNotMatch(await judged(lead, peer, "abc1"), REFUSED);
  assert.doesNotMatch(await judged(lead, peer, "abc2"), REFUSED);
  const sent = peer.inbox.length;
  const refused = await judged(lead, peer, "abc3");
  assert.match(refused, REFUSED);
  assert.match(refused, /was sent back twice on this task since its last ACCEPT/);
  assert.match(refused, /DECISION_NEEDED/);
  assert.match(
    refused,
    /open a fresh Peer for the repair, at tier deep on claude-peer\/claude-opus-5-5, with what failed/,
  );
  assert.equal(peer.inbox.length, sent, "the refused REJECT reached the Peer");
});

test("a mail from the Supervisor that opens the Lead's turn after the last rejection opens one more round, with no note that it was the Owner's call; a quiet one, one from before it, or one from another seat opens none", async () => {
  const { supervisor, lead, peer } = await chain("unlock");
  await judged(lead, peer, "abc1");
  await written(supervisor, lead, "Keep at it.");
  await judged(lead, peer, "abc2");
  assert.match(await judged(lead, peer, "abc3"), REFUSED, "a mail from before the last rejection opened a round");
  await written(supervisor, lead, "Noted.", "NOTED");
  // each hand-in the Lead judges reaches it after the last rejection, opening its turn, from the Peer
  assert.match(await judged(lead, peer, "abc4"), REFUSED, "a quiet mail, or one from another seat, opened a round");
  await written(supervisor, lead);
  const third = await judged(lead, peer, "abc5");
  assert.doesNotMatch(third, REFUSED);
  assert.doesNotMatch(third, /Owner's call/, "the round the Supervisor opened was told to be asked of it");
  assert.match(await judged(lead, peer, "abc6"), REFUSED, "one mail opened two rounds");
});

test("a REJECT sent again as a repeat is answered as the first was, and a verdict on the work of a seat already archived is not refused", async () => {
  const { lead, peer } = await chain("repeat");
  await judged(lead, peer, "abc1");
  const second = await judged(lead, peer, "abc2");
  const again = await lead
    .mail({ to: peer.agent.id, signal: "REJECT", subject: "abc2: verdict", body: "Repair it.", needs: "nothing" })
    .catch((error: Error) => error.message);
  assert.doesNotMatch(again, REFUSED);
  assert.equal(JSON.parse(again).sent, JSON.parse(second).sent, "the repeat was not answered as the first");
  later();
  await turnEnds(peer, "CANDIDATE abc3\ntry");
  await turnEnds(lead, "Read it.");
  await call("agent.archive.after", { agent: peer.agent, archivedAt: new Date().toISOString() }, context);
  later();
  assert.doesNotMatch(
    await lead
      .mail({ to: peer.agent.id, signal: "REJECT", subject: "abc3: verdict", body: "Wrong.", needs: "nothing" })
      .catch((error: Error) => error.message),
    REFUSED,
  );
});

test("a Lead with no seat above it, or whose Supervisor is archived, and a Supervisor, which briefs no work, are not refused: the Lead is told a round past the second is its Owner's call", async () => {
  const alone = await chain("alone", "none");
  await judged(alone.lead, alone.peer, "abc1");
  await judged(alone.lead, alone.peer, "abc2");
  assert.match(await judged(alone.lead, alone.peer, "abc3"), /"note":"Rejection 3 of this task since its last ACCEPT/);

  const orphan = await chain("orphan");
  await judged(orphan.lead, orphan.peer, "abc1");
  await judged(orphan.lead, orphan.peer, "abc2");
  await call("agent.archive.after", { agent: orphan.supervisor.agent, archivedAt: new Date().toISOString() }, context);
  assert.doesNotMatch(await judged(orphan.lead, orphan.peer, "abc3"), REFUSED);

  const hq = await seat("hq-gate", "claude-hq", null, "[HQ] room", roomProjectDir());
  const dir = projectFolder("gate-sup");
  const supervisor = await seat("sup-gate-judge", "claude-supervisor", hq.agent.id, "[Supervisor] judge", dir);
  const peer = await seat("peer-gate-judge", "claude-peer", supervisor.agent.id, "[Peer] judged", dir);
  onSonnet(peer, dir);
  for (const name of ["abc1", "abc2", "abc3"])
    assert.doesNotMatch(await judged(supervisor, peer, name), REFUSED, `the Supervisor was refused ${name}`);
});

test("a seat sent back three times over tasks it finished tells its Lead once of a Peer a tier up, the ACCEPTs between not clearing its count; seatwork_seats shows that count beside its task's", async () => {
  const { lead, peer } = await chain("seat");
  const receipts: string[] = [];
  for (const task of ["one", "two", "three", "four"]) {
    receipts.push(await judged(lead, peer, `${task}1`));
    receipts.push(await judged(lead, peer, `${task}2`, "ACCEPT"));
  }
  const notes = receipts.filter((receipt) => /tier up/.test(receipt));
  assert.equal(notes.length, 1, receipts.join("\n"));
  assert.equal(notes[0], receipts[4]);
  assert.match(
    notes[0],
    /"note":"Sent back 3 times on this seat: a new peer for the repair starts a tier up: open it with `tier` deep and `provider` claude-peer\/claude-opus-5-5\."/,
  );
  const line = (await lead.call("seatwork_seats", {})).split("\n").find((one) => one.includes(peer.agent.id))!;
  assert.match(line, /sent back 4 times in all, over its tasks/);
});

test("a Peer rotated after its task was sent back twice starts a tier up, its task's rounds afresh: its Lead may send it back again; one sent back three times over its tasks starts a tier up too", async () => {
  const { lead, peer, dir } = await chain("rotated");
  await judged(lead, peer, "abc1");
  await judged(lead, peer, "abc2");
  const next = await rotated(lead, peer, dir);
  assert.match(
    await lead.call("seatwork_inbox", {}),
    /on claude-opus-5-5 \(a tier up: it was sent back twice on its task or 3 times in all\)/,
  );
  onSonnet(next, dir);
  assert.doesNotMatch(await judged(lead, next, "abc3"), REFUSED);
  const line = (await lead.call("seatwork_seats", {})).split("\n").find((one) => one.includes(next.agent.id))!;
  assert.match(line, /1 rejection since its last ACCEPT/);
  assert.doesNotMatch(line, /in all/, "the successor took its predecessor's count");

  const other = await chain("rotated-seat");
  for (const task of ["one", "two", "three"]) {
    await judged(other.lead, other.peer, `${task}1`);
    await judged(other.lead, other.peer, `${task}2`, "ACCEPT");
  }
  await rotated(other.lead, other.peer, other.dir);
  assert.match(await other.lead.call("seatwork_inbox", {}), /on claude-opus-5-5 \(a tier up/);
});

test("a mail from the Supervisor to the Lead its Lead replaced, or from the Supervisor its Supervisor replaced, opens a round as the seat's own would", async () => {
  const sender = await chain("replaced-lead");
  await judged(sender.lead, sender.peer, "abc1");
  await judged(sender.lead, sender.peer, "abc2");
  await written(sender.supervisor, sender.lead);
  const lead = await rotated(sender.supervisor, sender.lead, sender.dir);
  assert.doesNotMatch(
    await judged(lead, sender.peer, "abc3"),
    REFUSED,
    "a mail to the Lead it replaced opened no round",
  );

  const hq = await seat("hq-replaced", "claude-hq", null, "[HQ] room", roomProjectDir());
  const dir = projectFolder("gate-replaced-sup-2");
  const first = await seat("sup-replaced-first", "claude-supervisor", hq.agent.id, "[Supervisor] first", dir);
  const lead2 = await seat("lead-replaced-sup", "claude-lead", first.agent.id, "[Lead] under", dir);
  const peer = await seat("peer-replaced-sup", "claude-peer", lead2.agent.id, "[Peer] under", dir);
  onSonnet(peer, dir);
  await judged(lead2, peer, "abc1");
  await judged(lead2, peer, "abc2");
  await written(first, lead2);
  await rotated(hq, first, dir);
  assert.doesNotMatch(
    await judged(lead2, peer, "abc3"),
    REFUSED,
    "a mail from the Supervisor its own replaced opened no round",
  );
});

test("a seat's count of rejections goes with it when it is archived", async () => {
  const { lead, peer } = await chain("archived");
  await judged(lead, peer, "abc1");
  const counts = () => JSON.parse(readFileSync(join(ROOM_HOME, "seat-rounds.json"), "utf8")) as Record<string, unknown>;
  assert.ok(existsSync(join(ROOM_HOME, "seat-rounds.json")) && peer.agent.id in counts());
  await call("agent.archive.after", { agent: peer.agent, archivedAt: new Date().toISOString() }, context);
  assert.ok(!(peer.agent.id in counts()), "the archived seat's count stayed");
});

/** `lead` rotates `peer`, which writes its handoff: the successor, started. */
async function rotated(lead: Seat, peer: Seat, dir: string): Promise<Seat> {
  const successor = rotatable(peer, dir);
  await lead.call("seatwork_rotate", { agent_id: peer.agent.id });
  await turnEnds(peer, "HANDOFF\nCURRENT TASK: the parser\nPROGRESS: half\nBLOCKERS: none");
  const next = successor();
  assert.ok(next, "no successor started");
  return next;
}
