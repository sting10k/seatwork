import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import type { TestSeat } from "./support/seats";
import { MailStore } from "../server/coordination/store";
import { Rounds } from "../server/orchestration/rounds";
import { AcceptanceStore } from "../server/acceptance/store";
import { PROJECT_FILES, ACCEPTANCE_DIR } from "../server/paths";

/** The room's own clean-up keeps finished mail on the mail's days, while what it holds of seats and tasks keeps the logs' days. */

const DAY_MS = 86_400_000;
const ROUNDS = join(ROOM_HOME, "rounds.json");
let home = "";
let finished = 0;

/** A finished mail in the project's store, a start of a writer the room no longer sees, and a task's round, all written now. */
function seedNow(): void {
  home = registerProject(PROJECT, "keep");
  const mail = new MailStore(join(home, PROJECT_FILES.mail), 2000);
  const done = mail.insert(
    {
      sender: "lead-k",
      senderRole: "lead",
      signal: "",
      subject: "done",
      body: "done",
      needs: "nothing",
      fingerprint: "k",
    },
    [{ seat: "peer-k", kind: "to", priority: "action" }],
  );
  mail.mark("peer-k", [done.id], "delivered", "idle");
  finished = done.id;
  mail.close();
  const acceptance = new AcceptanceStore(ACCEPTANCE_DIR, 5000);
  acceptance.noteStart("gone-writer", PROJECT, null);
  acceptance.close();
  new Rounds(ROUNDS).handedIn("gone-task");
}

const { seat, call, context, agents } = pluginRoom(["claude-supervisor", "claude-lead"], { before: seedNow });

/** The room's clean-up run with the clock `days` on. */
async function cleanAfter(days: number): Promise<void> {
  mock.timers.enable({ apis: ["Date"], now: Date.now() + days * DAY_MS });
  try {
    await call("rpc room.clean", {}, context);
  } finally {
    mock.timers.reset();
  }
}

/** The code of the refusal `from` gets for a mail to `to` by its whole id. */
async function refusal(from: TestSeat, to: TestSeat): Promise<string> {
  const error = await from.mail({ to: to.agent.id, subject: "s", body: "s", needs: "nothing" }).then(
    () => assert.fail("a mail to an archived seat was sent"),
    (error: Error) => error,
  );
  return JSON.parse(error.message).error.code;
}

/** Whether the project's mail store still holds the finished mail. */
function mailKept(): boolean {
  const mail = new MailStore(join(home, PROJECT_FILES.mail), 2000);
  try {
    return mail.get(finished) !== null;
  } finally {
    mail.close();
  }
}

test("finished mail ten days old stays while a seat start, a task round and an archived seat of that age go as before; past thirty days the mail goes too", async () => {
  const sup = await seat("sup-keep", "claude-supervisor", null, "[Supervisor] keep");
  const lead = await seat("lead-keep", "claude-lead", sup.agent.id, "[Lead] keep");
  // a newer seat in the project, so the archived Lead is not the one the room keeps for it, under an id that does not start with the Lead's, which would name it once the Lead is forgotten
  await seat("lead-after", "claude-lead", sup.agent.id, "[Lead] after");
  Object.assign(agents[lead.agent.id], { current: () => ({ status: "closed", archivedAt: new Date().toISOString() }) });
  await cleanAfter(0);
  assert.equal(await refusal(sup, lead), "RECIPIENT_GONE", "an archived seat just gone was forgotten");

  await cleanAfter(10);
  assert.equal(mailKept(), true, "finished mail ten days old was swept");
  const acceptance = new AcceptanceStore(ACCEPTANCE_DIR, 5000);
  const start = acceptance.startOf("gone-writer");
  acceptance.close();
  assert.equal(start, null, "a seat start ten days old was kept");
  assert.equal(new Rounds(ROUNDS).open("gone-task"), false, "a task round ten days old was kept");
  assert.equal(await refusal(sup, lead), "UNKNOWN_RECIPIENT", "an archived seat gone ten days is still remembered");

  await cleanAfter(31);
  assert.equal(mailKept(), false, "finished mail past thirty days is still kept");
});
