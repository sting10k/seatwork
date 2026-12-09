import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { projectFolder, type SeatStart } from "./support/seats";
import { until } from "./support/until";
import limits from "../shared/open.json";

/** The seat of a seatwork_open call its caller's agent CLI gave up on is given to the same call again for cutKeepMinutes from the end of its create, on the room's clock, and not after. */

const { seat, startsSeats } = pluginRoom(["claude-lead", "claude-peer"], { timers: "clock" });

/** The words of a Peer `title`. */
const words = (title: string) => ({ role: "peer", tier: "standard", title, brief: `Look at ${title}.` });

/** The minutes pass on the room's clock, its minute's work done after each. */
async function minutesPass(minutes: number): Promise<void> {
  for (let minute = 0; minute < minutes; minute += 1) {
    mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

test("the same call again within cutKeepMinutes of the cut-off call's create gets its seat; past them it opens a seat anew", async () => {
  const lead = await seat("lead-keep", "claude-lead", null, "[Lead] keep", projectFolder("open-cut-keep"));
  const starts: SeatStart[] = startsSeats();
  for (const title of ["the kept", "the late"]) {
    let release = () => {};
    const released = new Promise<void>((resolve) => (release = resolve));
    const held: SeatStart[] = startsSeats({ before: () => released });
    const first = lead.cutCall("seatwork_open", words(title));
    await until("the create under way", () => held.length === 1);
    first.cut(new DOMException("The operation timed out.", "TimeoutError"));
    await assert.rejects(first.answer);
    release();
    await first.ran;
    starts.push(...held);
  }
  await minutesPass(limits.cutKeepMinutes);
  const kept = await lead.call("seatwork_open", words("the kept"));
  assert.ok(kept.includes(starts[0].seat!.agent.id), kept);
  mock.timers.tick(60_000);
  const late = await lead.call("seatwork_open", words("the late"));
  assert.ok(!late.includes(starts[1].seat!.agent.id), "a seat was given past cutKeepMinutes");
});
