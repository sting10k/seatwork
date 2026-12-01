import { PROJECT, registerProject } from "./support/room";
import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { projectFolder } from "./support/seats";

const { agents, seat, startsSeats, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer"],
  {
    before: () => registerProject(PROJECT, "demo"),
  },
);

test("a task sent back twice: its Lead is told the tier a new Peer starts on, and a successor the room makes starts on it", async () => {
  const project = projectFolder("tier-raise");
  const lead = await seat("lead-raise", "claude-lead", null, "[Lead] stream", project);
  const peer = await seat("peer-raise", "claude-peer", lead.agent.id, "[Peer] store", project);
  Object.assign(agents[peer.agent.id], {
    current: () => ({ status: "idle", provider: "claude-peer", model: "claude-haiku-5-5", cwd: project }),
  });
  const receipts: string[] = [];
  for (const round of ["abc1", "abc2"]) {
    await turnEnds(peer, `CANDIDATE ${round}\ntry`);
    receipts.push(
      await lead.mail({
        to: peer.agent.id,
        signal: "REJECT",
        subject: `${round}: not yet`,
        body: "Repair it.",
        needs: "nothing",
      }),
    );
  }
  assert.doesNotMatch(receipts[0], /tier up/);
  assert.match(
    receipts[1],
    /"note":"Sent back twice on this task: a new peer for the repair starts a tier up: open it with `tier` standard and `provider` claude-peer\/claude-sonnet-5-5\."/,
  );
  const starts = startsSeats();
  Object.assign(agents[peer.agent.id], {
    archive: async () => {},
  });
  await lead.call("seatwork_rotate", { agent_id: peer.agent.id });
  await turnEnds(peer, "HANDOFF\nCURRENT TASK: the store\nPROGRESS: half\nBLOCKERS: none");
  assert.equal(starts[0].request.config.provider, "claude-peer/claude-sonnet-5-5");
  assert.match(
    await lead.call("seatwork_inbox", {}),
    /on claude-sonnet-5-5 \(a tier up: it was sent back twice on its task or 3 times in all\)/,
  );
});

test("a Peer whose task was sent back once, and which was sent back twice over its tasks, is succeeded on its own tier", async () => {
  const project = projectFolder("tier-stay");
  const lead = await seat("lead-stay", "claude-lead", null, "[Lead] stream", project);
  const peer = await seat("peer-stay", "claude-peer", lead.agent.id, "[Peer] store", project);
  Object.assign(agents[peer.agent.id], {
    current: () => ({ status: "idle", provider: "claude-peer", model: "claude-haiku-5-5", cwd: project }),
    archive: async () => {},
  });
  for (const [round, signal] of [
    ["abc1", "REJECT"],
    ["abc2", "ACCEPT"],
    ["def1", "REJECT"],
  ]) {
    await turnEnds(peer, `CANDIDATE ${round}\ntry`);
    await lead.mail({ to: peer.agent.id, signal, subject: `${round}: verdict`, body: "Read.", needs: "nothing" });
  }
  const starts = startsSeats();
  await lead.call("seatwork_rotate", { agent_id: peer.agent.id });
  await turnEnds(peer, "HANDOFF\nCURRENT TASK: the store\nPROGRESS: half\nBLOCKERS: none");
  assert.equal(starts[0].request.config.provider, "claude-peer/claude-haiku-5-5");
});
