import assert from "node:assert/strict";
import { test } from "node:test";
import { capabilitiesOf, hookNoteChars } from "../shared/harness";
import { pluginRoom } from "./support/plugin";
import { turnOf, type TestSeat } from "./support/seats";

/** What a seat is told of its open seats where mail opens its turn, and of mail that waits while its turn runs. */

const { agents, call, context, cutTurn, inBackground, refusesSend, seat, turnEnds } = pluginRoom([
  "claude-supervisor",
  "claude-lead",
  "claude-peer",
]);

/** A turn of `who` begins, as the app reports one. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** What a hook's answer adds to the seat's context; empty where it adds nothing. */
const addedBy = (answer: string): string =>
  answer ? (JSON.parse(answer).hookSpecificOutput?.additionalContext ?? "") : "";

/** The room's line that mail waits, in what a hook's answer adds; empty where it holds none. */
const waitLine = (answer: string): string =>
  addedBy(answer)
    .split("\n")
    .find((line) => line.startsWith("[room] Mail waits")) ?? "";

/** The seats a seat's own seatwork_seats call prints, its minute counts left out, as they move with the clock. */
const seatsShown = async (who: TestSeat): Promise<string> =>
  (await who.call("seatwork_seats", {})).replace(/\d+ min/g, "N min");

/** The last text the room handed `who`, from the room's seats text on, its minute counts left out; empty where it holds none. */
const roomSeatsIn = (who: TestSeat): string => {
  const text = who.inbox.at(-1) ?? "";
  const at = text.lastIndexOf("\n[room] ");
  return at < 0 ? "" : text.slice(at + 1).replace(/\d+ min/g, "N min");
};

test("a Lead whose turn mail opens is handed, last, its open seats directly under it as seatwork_seats shows them, marked as the room's, once two are open", async () => {
  const supervisor = await seat("sup-seats", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-seats", "claude-lead", supervisor.agent.id, "[Lead] mesh");
  const parser = await seat("peer-seats-a", "claude-peer", lead.agent.id, "[Peer] parser");
  await supervisor.mail({ to: lead.agent.id, subject: "the parser", body: "Look at the parser first." });
  assert.match(lead.inbox.at(-1) ?? "", /Look at the parser first/);
  assert.equal(roomSeatsIn(lead), "", "a Lead with one open seat was handed its seats");
  await turnEnds(lead, "Looked at it.");

  await seat("peer-seats-b", "claude-peer", lead.agent.id, "[Peer] lexer");
  // a seat sent back shows its rejections in its row
  await lead.mail({ to: parser.agent.id, signal: "REJECT", subject: "the parser fails its test", body: "Repair it." });
  await turnEnds(parser, "Repaired.");
  await supervisor.mail({ to: lead.agent.id, subject: "the lexer", body: "Now the lexer." });
  const got = lead.inbox.at(-1) ?? "";
  assert.match(got, /Now the lexer/);
  assert.equal(
    roomSeatsIn(lead),
    `[room] ${await seatsShown(lead)}`,
    "the Lead was not handed its seats as it lists them",
  );
  assert.match(roomSeatsIn(lead), /sent back once/, "the row of a seat sent back does not say so");
  assert.ok(got.lastIndexOf("</mail>") < got.lastIndexOf("\n[room] "), "the seats went before the mail");
  await turnEnds(lead, "Looked at the lexer.");
});

test("a Supervisor whose turn mail opens is handed no seats text, however many Leads are open under it", async () => {
  const supervisor = await seat("sup-watch", "claude-supervisor", null, "[Supervisor] project");
  const first = await seat("lead-watch-a", "claude-lead", supervisor.agent.id, "[Lead] mesh");
  await seat("lead-watch-b", "claude-lead", supervisor.agent.id, "[Lead] docs");
  await first.mail({
    to: supervisor.agent.id,
    signal: "DECISION_NEEDED",
    subject: "which parser",
    body: "Stream or two passes?",
  });
  assert.match(supervisor.inbox.at(-1) ?? "", /Stream or two passes/);
  assert.equal(roomSeatsIn(supervisor), "", "a Supervisor was handed its seats");
});

test("a Lead in a turn that opened its work is told at its next tool call, once, that mail waits which opens its next turn, but not on a call of seatwork_inbox; newer mail tells it again", async () => {
  const supervisor = await seat("sup-waits", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-waits", "claude-lead", supervisor.agent.id, "[Lead] mesh");
  await startTurn(lead, "waits-1");
  const sent = JSON.parse(await supervisor.mail({ to: lead.agent.id, subject: "the parser", body: "Stream it." }));
  assert.equal(waitLine(await lead.hook("mcp__paseo__seatwork_inbox", {})), "", "a call of seatwork_inbox was told");
  assert.equal(
    waitLine(await lead.hook("Bash", { command: "ls" })),
    `[room] Mail waits for you (1): #${sent.sent} from owner. It opens your next turn; read it now with seatwork_inbox if it bears on what you are doing.`,
  );
  assert.equal(waitLine(await lead.hook("Bash", { command: "ls" })), "", "the same mail was told twice");
  const next = JSON.parse(await supervisor.mail({ to: lead.agent.id, subject: "the lexer", body: "Then the lexer." }));
  assert.match(
    waitLine(await lead.hook("Read", {})),
    new RegExp(`^\\[room\\] Mail waits for you \\(1\\): #${next.sent} from owner\\. `),
  );
  await turnEnds(lead, "Streamed it.");
});

test("a Lead's tool call whose note is full with mail for now is not told that mail waits, and its next call is", async () => {
  const supervisor = await seat("sup-full", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-full", "claude-lead", supervisor.agent.id, "[Lead] mesh");
  // its app takes no message into the running turn, so its mail for now goes by the room's hook
  refusesSend.add(lead.agent.id);
  await startTurn(lead, "full-1");
  const sent = JSON.parse(await supervisor.mail({ to: lead.agent.id, subject: "the parser", body: "Stream it." }));
  const body = `Keep to the docs port. ${"p".repeat(hookNoteChars(capabilitiesOf("claude")) - 120)}`;
  await supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body });
  const full = await lead.hook("Bash", { command: "ls" });
  assert.ok(addedBy(full).includes("Keep to the docs port."), "the mail for now did not ride");
  assert.equal(waitLine(full), "", "a note past what the hook carries was told");
  assert.match(
    waitLine(await lead.hook("Bash", { command: "ls" })),
    new RegExp(`\\(1\\): #${sent.sent} from owner\\.`),
  );
  await turnEnds(lead, "Streamed it.");
});

test("a turn a Lead's background work wakes is told of mail that came after its last was told, as the mark its opening turn set stands, a turn of it cut since among them", async () => {
  const supervisor = await seat("sup-woken", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-woken", "claude-lead", supervisor.agent.id, "[Lead] mesh");
  inBackground(lead);
  await startTurn(lead, "woken-1");
  await turnEnds(lead, "The build runs in the background.");
  const sent = JSON.parse(await supervisor.mail({ to: lead.agent.id, subject: "the lexer", body: "Then the lexer." }));
  inBackground(lead, false);
  await startTurn(lead, "woken-2");
  assert.match(
    waitLine(await lead.hook("Bash", { command: "ls" })),
    new RegExp(`\\(1\\): #${sent.sent} from owner\\.`),
  );
  await turnEnds(lead, "The build passed.");

  // in the next run, a new turn of the app supersedes one its background work wakes, and the work goes on
  inBackground(lead);
  await startTurn(lead, "woken-3");
  await turnEnds(lead, "The docs build runs in the background.");
  await startTurn(lead, "woken-4");
  await cutTurn(lead, "turn_superseded");
  await startTurn(lead, "woken-5");
  const after = JSON.parse(await supervisor.mail({ to: lead.agent.id, subject: "the docs", body: "Then the docs." }));
  assert.match(
    waitLine(await lead.hook("Bash", { command: "ls" })),
    new RegExp(`\\(1\\): #${after.sent} from owner\\.`),
    "a turn after a cut was told nothing of mail that waits",
  );
  inBackground(lead, false);
  await turnEnds(lead, "The docs are next.");
});

test("a Lead answering a rotation's handoff is not told of mail waiting, which goes to its successor", async () => {
  const supervisor = await seat("sup-handoff", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-handoff", "claude-lead", supervisor.agent.id, "[Lead] mesh");
  Object.assign(agents[lead.agent.id], {
    current: () => ({ status: "idle", provider: "claude-lead", model: "claude-opus-5-5", cwd: lead.agent.cwd }),
    archive: async () => {},
  });
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  await startTurn(lead, "handoff-1");
  await supervisor.mail({ to: lead.agent.id, subject: "the parser", body: "Stream it." });
  assert.equal(
    waitLine(await lead.hook("Bash", { command: "ls" })),
    "",
    "a seat in its handoff was told of mail waiting",
  );
});
