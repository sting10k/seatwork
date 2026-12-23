import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { roomProjectDir } from "../server/orchestration/registry";
import bounds from "../shared/knowledge.json";
import { capabilitiesOf, hookNoteChars } from "../shared/harness";
import { decisionsOn, pluginRoom } from "./support/plugin";
import { projectFolder, turnOf, type SeatStart, type TestSeat } from "./support/seats";

/** What other districts tell a seat rides its hook's note only as far as it fits behind the mail for now and the decisions parts before it, and only what went is marked told. */

const { call, context, endTurn, refusesSend, seat, startsSeats, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "codex-scribe"],
  {
    policy: (policy) => {
      decisionsOn(policy);
      Object.assign(policy.timeline, { mode: "on", batchSeconds: 0 });
    },
    timers: "clock",
  },
);

/** Turns the event loop until `until` holds or `ms` pass on a clock the mocked Date does not stop. */
const settle = async (until: () => boolean, ms = 5_000) => {
  for (const end = performance.now() + ms; !until() && performance.now() < end;)
    await new Promise((resolve) => setImmediate(resolve));
};

let starts: SeatStart[] | null = null;
let turns = 0;

/** The narrator the room started last, once it stands. */
const scribe = (): TestSeat | null =>
  starts?.findLast((one) => one.request.config.provider.startsWith("codex-scribe/") && one.seat)?.seat ?? null;

/** A turn of `who` begins, as a person types it. */
async function opens(who: TestSeat): Promise<string> {
  const turnId = `${who.agent.id}-${(turns += 1)}`;
  await call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);
  return turnId;
}

/** The note the room's hook gives a Claude seat at a shell call in `folder`, held to that hook's bound; "" for none. */
async function noted(who: TestSeat, folder: string): Promise<string> {
  const answer = await who.hook("Bash", { command: "ls" }, folder);
  if (!answer) return "";
  const note = JSON.parse(answer).hookSpecificOutput.additionalContext as string;
  assert.ok(note.length <= hookNoteChars(capabilitiesOf("claude")), `${note.length} characters on a claude hook`);
  return note;
}

/** A turn of the Lead that says a step and ends, narrated with `lines`, each resting on that step. */
async function narratedTurn(lead: TestSeat, lines: readonly string[]): Promise<void> {
  starts ??= startsSeats();
  const standing = scribe();
  const seen = standing?.inbox.length ?? 0;
  mock.timers.tick(1000);
  await opens(lead);
  await endTurn(lead, [
    { type: "assistant_message", text: "I looked at the work first." },
    { type: "assistant_message", text: "The parser reads every dialect now." },
  ]);
  await settle(() => scribe() !== standing || (scribe()?.inbox.length ?? 0) > seen);
  const narrator = scribe();
  assert.ok(narrator, "the narrator was not started");
  await narrator.call("seatwork_narrate", { lines: lines.map((text) => ({ text, sources: [1] })) });
  await turnEnds(narrator, "Narrated.");
}

test("a watching Supervisor's shell call that carries mail for now and the decisions lines leaves out the digest that would pass the hook's note, and a later call carries it: a digest that did not go is not marked shown", async () => {
  const folder = projectFolder("notices-measure");
  const hq = await seat("hq-measure", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-measure", "claude-supervisor", hq.agent.id, "[Supervisor] measure", folder);
  const lead = await seat("lead-measure", "claude-lead", supervisor.agent.id, "[Lead] measure", folder);
  const lines = Array.from(
    { length: 6 },
    (_, at) => `Line ${at} of the parser's week: ${"the dialect tables were read and checked again ".repeat(5)}`,
  );
  await narratedTurn(lead, lines);
  const recording = await opens(hq);
  for (let at = 0; at < 8; at += 1)
    await hq.call("seatwork_decisions", {
      do: "decide",
      whose: bounds.decide.byOwner,
      kind: bounds.decide.ruleKind,
      scope: "room",
      topic: `room rule ${at}`,
      statement: `${at} ${"r".repeat(bounds.decide.statementChars - 3)}`,
    });
  await endTurn(hq, [{ type: "assistant_message", text: "Recorded." }], recording);
  refusesSend.add(supervisor.agent.id);
  await opens(supervisor);
  await hq.mail({
    to: supervisor.agent.id,
    now: true,
    subject: "order",
    body: "Read the room's rules first. ".repeat(50),
  });
  const first = await noted(supervisor, folder);
  assert.match(first, /Read the room's rules first\./);
  assert.match(first, /## Decisions in force/);
  assert.doesNotMatch(first, /Line 0 of the parser's week/, "the digest rode past what the note had left");
  const later = [await noted(supervisor, folder), await noted(supervisor, folder)].join("\n");
  for (const line of ["Line 0 of the parser's week", "Line 5 of the parser's week"])
    assert.ok(later.includes(line), `${line} was marked shown without going`);
  refusesSend.delete(supervisor.agent.id);
});
