import { PROJECT } from "./support/room";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { git, repoWith } from "./support/git";
import { pluginRoom } from "./support/plugin";
import { turnOf, type TestSeat } from "./support/seats";
import { startsNoted } from "./support/start";

/** A verdict given while the judged seat said more: what the judge's receipt holds and what reaches it after its turn. */

const { call, context, endTurn, seat, turnEnds } = pluginRoom(["claude-supervisor", "claude-lead", "claude-peer"]);

/** A turn of `who` begins. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

let changes = 0;
/** A Peer's turn that ends with `message` after its work in `dir` changed and was committed: a hand-in. */
async function handsIn(who: TestSeat, message: string, dir: string): Promise<void> {
  const file = join(dir, `work-${(changes += 1)}.js`);
  writeFileSync(file, `export const change = ${changes};\n`);
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", message);
  await endTurn(who, [
    {
      type: "tool_call",
      callId: `edit-${changes}`,
      name: "Edit",
      status: "completed",
      error: null,
      detail: { type: "edit", filePath: file },
    },
    { type: "assistant_message", text: message },
  ]);
}

const mailId = (envelope: string) => Number(/<mail id="(\d+)"/.exec(envelope)![1]);

/** The ids of the asks a seat owes, as its owed view lists them. */
const owedIds = async (who: TestSeat) =>
  [...(await who.call("seatwork_inbox", { view: "owed" })).matchAll(/^you owe: #(\d+) /gm)].map((match) =>
    Number(match[1]),
  );

/** A Lead judging a Peer's hand-in in its turn, the Peer's reply to the Lead's mail that crossed it waiting for the Lead unread, as the real project's #193, #195 and #196. */
async function judging(name: string, reply = "Item 3 of your mail is already done, in the hand-in I just sent.") {
  const repo = repoWith(join(PROJECT, "..", `receipt-${name}`), { "src/look.js": "export const look = 1;\n" });
  const lead = await seat(`lead-receipt-${name}`, "claude-lead", null, "[Lead] prototype", repo);
  const peer = await seat(`peer-receipt-${name}`, "claude-peer", lead.agent.id, "[Peer] client", repo);
  await startsNoted(peer.agent.id);
  await startTurn(peer, `work-${name}`);
  await lead.mail({ to: peer.agent.id, subject: "item 3", body: "The config is on main: merge it for item 3." });
  await handsIn(peer, "7747855: the three review fixes and the uncapped run are in.", repo);
  assert.match(peer.inbox.at(-1)!, /merge it for item 3/);
  const handIn = mailId(lead.inbox.at(-1)!);
  await startTurn(lead, `judge-${name}`);
  await turnEnds(peer, reply);
  return { repo, lead, peer, handIn, seen: lead.inbox.length };
}

for (const signal of ["ACCEPT", "REJECT"])
  test(`${signal === "ACCEPT" ? "an" : "a"} ${signal} carries in its receipt the judged Peer's reply that waited unread for the judge, read, and nothing of that Peer reaches the judge after its turn`, async () => {
    // The real project #196: the reply the ACCEPT #198 answered was delivered after the Lead's DONE, needs="reply"
    const { lead, handIn, seen } = await judging(signal.toLowerCase());
    const receipt = JSON.parse(
      await lead.mail({ reply_to: handIn, signal, subject: "7747855", body: "Judged on a clean copy." }),
    );
    assert.match(receipt.replies_read ?? "", /Item 3 of your mail is already done/);
    assert.match(receipt.replies_read, /^<mail id="\d+" /);
    assert.deepEqual(await owedIds(lead), []);
    await turnEnds(lead, "Judged.");
    assert.deepEqual(lead.inbox.slice(seen), [], "mail reached the judge after its verdict's turn");
  });

/** The owner's bound on a mail's body shown to a seat. */
const mailChars = 32_000;

for (const size of [mailChars, mailChars + 1])
  test(`a reply of ${size} characters read with a verdict is shown in its receipt ${size > mailChars ? "cut at the room's bound, its line naming where it is whole" : "whole"}`, async () => {
    const reply = "r".repeat(size);
    const { lead, handIn } = await judging(`long-${size}`, reply);
    const receipt = JSON.parse(
      await lead.mail({ reply_to: handIn, signal: "ACCEPT", subject: "7747855", body: "Judged on a clean copy." }),
    );
    const read: string = receipt.replies_read;
    if (size === mailChars) assert.ok(read.includes(`>\n${reply}\n</mail>`), "the reply was cut");
    else
      assert.match(
        read,
        new RegExp(
          `\\n${"r".repeat(mailChars)}\\n\\[cut at ${mailChars} of ${size} characters; seatwork_inbox \`id: \\d+\` shows it whole\\]`,
        ),
      );
  });

test("a hand-in of a newer head that waited unread for the judge is not what its verdict judged: the receipt leaves it, and it comes after the turn, owed", async () => {
  const { repo, lead, peer, handIn, seen } = await judging("newer");
  await handsIn(peer, "8a1c2d0: one more fix on top.", repo);
  const receipt = JSON.parse(
    await lead.mail({ reply_to: handIn, signal: "ACCEPT", subject: "7747855", body: "Judged on a clean copy." }),
  );
  assert.doesNotMatch(receipt.replies_read ?? "", /8a1c2d0/);
  await turnEnds(lead, "Judged.");
  const after = lead.inbox.slice(seen).join("\n");
  assert.match(after, /8a1c2d0: one more fix on top/);
  assert.doesNotMatch(after, /Item 3 of your mail is already done/);
  const newer = mailId(lead.inbox.at(-1)!);
  assert.deepEqual(await owedIds(lead), [newer], "the newer hand-in was answered by a verdict on the older one");
});
