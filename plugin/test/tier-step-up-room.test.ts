import { PROJECT, registerProject } from "./support/room";
import assert from "node:assert/strict";
import { test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { projectFolder } from "./support/seats";

const { agents, context, seat, turnEnds } = pluginRoom(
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
    /"note":"Sent back twice: a new peer for the repair starts a tier up, on claude-peer\/claude-sonnet-5-5\. Name that model when you create it\."/,
  );
  const made: { config: { provider: string } }[] = [];
  Object.assign(context.paseo.agents, {
    create: async (options: {
      config: { provider: string };
      title?: string;
      parent?: string;
      labels?: Record<string, string>;
    }) => {
      made.push(options);
      const next = await seat(
        "peer-raise-2",
        "claude-peer",
        options.parent ?? null,
        options.title ?? "",
        project,
        options.labels,
      );
      return { id: next.agent.id };
    },
  });
  Object.assign(agents[peer.agent.id], {
    archive: async () => {},
  });
  await lead.call("seatwork_rotate", { agent_id: peer.agent.id });
  await turnEnds(peer, "HANDOFF\nCURRENT TASK: the store\nPROGRESS: half\nBLOCKERS: none");
  assert.equal(made[0].config.provider, "claude-peer/claude-sonnet-5-5");
  assert.match(
    await lead.call("seatwork_inbox", {}),
    /on claude-sonnet-5-5 \(a tier up: its task was sent back twice\)/,
  );
});
