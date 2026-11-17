import { PROJECT, registerProject } from "./support/room";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { turnOf, type SeatStart, type TestSeat } from "./support/seats";
import { roomProjectDir } from "../server/orchestration/registry";

/** Which seats the room starts as background agents: a project's narrator, on every path that starts one, and no other. */

const { agents, call, context, restart, seat, startsSeats, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "codex-scribe"],
  {
    policy: (policy) => Object.assign(policy.timeline, { mode: "on", batchSeconds: 0, scribeRotateTokens: 5000 }),
    timers: "clock",
    before: () => void registerProject(PROJECT, "demo"),
  },
);

/** Turns the event loop until `until` holds, at most `turns` times: the room's work runs in this process, so it needs turns, not time. */
const settle = async (until: () => boolean, turns = 2_000) => {
  for (let turn = 0; turn < turns && !until(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

const narrates = (one: SeatStart) => one.request.config.provider.startsWith("codex-scribe/");

/** A turn of `lead` that ends with `report`, and the narrator that turn reaches answering it: the start it took when the room started one for it. */
async function narratedTurn(starts: SeatStart[], lead: TestSeat, turnId: string, tokens: number): Promise<void> {
  const before = starts.filter(narrates).length;
  const standing = starts.findLast((one) => narrates(one) && one.seat)?.seat;
  const seen = standing?.inbox.length ?? 0;
  mock.timers.tick(1000);
  await call("agent.turn.before", { agent: lead.agent, turnId, turn: turnOf(turnId) }, context);
  await turnEnds(lead, `Report of ${turnId}.`);
  const fresh = () => starts.filter(narrates).length > before && Boolean(starts.findLast(narrates)?.seat);
  await settle(() => fresh() || (standing?.inbox.length ?? 0) > seen);
  const narrator = starts.findLast((one) => narrates(one) && one.seat)!.seat!;
  const handle = agents[narrator.agent.id] as { current(): object; archive?: () => Promise<void> };
  const shown = handle.current.bind(handle);
  // the app reports the narrator's context as it stands after this turn, and lets the room archive it
  Object.assign(handle, {
    current: () => ({ ...shown(), lastUsage: { contextWindowUsedTokens: tokens } }),
    archive: async () => {
      Object.assign(handle, { current: () => ({ ...shown(), archivedAt: new Date().toISOString() }) });
    },
  });
  await narrator.call("seatwork_narrate", { lines: [], courses: [] }).catch(() => undefined);
  await turnEnds(narrator, "Narrated.");
}

test("the room starts a project's narrator as a background agent at its first start, at its rotation and after a restart, and no other seat it starts as one", async () => {
  const starts = startsSeats();
  const hq = await seat("hq-quiet", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-quiet", "claude-supervisor", hq.agent.id, "[Supervisor] demo");
  const lead = await seat("lead-quiet", "claude-lead", supervisor.agent.id, "[Lead] Payments");

  await narratedTurn(starts, lead, "q1", 6000);
  assert.equal(starts.filter(narrates).length, 1, "the room started no narrator");

  // past scribeRotateTokens: the next prompt goes to a fresh narrator
  await narratedTurn(starts, lead, "q2", 1000);
  assert.equal(starts.filter(narrates).length, 2, "the narrator was not rotated");

  // the narrator gone while the room was down: the room started again starts a fresh one
  const last = starts.findLast(narrates)!.seat!;
  await (agents[last.agent.id] as { archive(): Promise<void> }).archive();
  await restart();
  await narratedTurn(starts, lead, "q3", 1000);
  assert.equal(starts.filter(narrates).length, 3, "no narrator was started after the restart");

  // a seat the room starts for another: the Supervisor rotates its Lead, which the app lets the room read and archive
  Object.assign(agents[lead.agent.id], {
    current: () => ({ status: "idle", provider: "claude-lead", model: "claude-sonnet-5-5", cwd: PROJECT }),
    archive: async () => {},
  });
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the parser\nPROGRESS: none\nBLOCKERS: none");
  await settle(() => starts.some((one) => !narrates(one) && one.seat));
  assert.ok(
    starts.some((one) => !narrates(one) && one.seat),
    "the room started no successor",
  );

  assert.deepEqual(
    starts.map((one) => [one.request.config.provider.split("/")[0], one.request.background ?? null]),
    starts.map((one) => [one.request.config.provider.split("/")[0], narrates(one) ? true : null]),
  );
});
