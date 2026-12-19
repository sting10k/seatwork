import { installRoom, PROJECT, registerProject, ROOM_HOME } from "./support/room";
import { rmSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";
import { before, test } from "node:test";
import type { SeatRecord } from "../server/coordination/engine";
import type { Host } from "../server/host";
import { allowed, layModels, loadModels, tierUp, type Models } from "../server/orchestration/models";
import { handoffOf, rotate, successorSeat } from "../server/orchestration/rotation";
import { stepUpAt, TABLE_IN_FORCE } from "../server/room/launch";

before(() =>
  installRoom([
    "claude-hq",
    "claude-supervisor",
    "claude-lead",
    "codex-lead",
    "claude-peer",
    "codex-peer",
    "codex-scribe",
  ]),
);

const seat = { provider: "claude-lead/opus", thinking: "high" };
const tier = (providers: string[], use: string | null) => ({ providers, thinking: "high", use, never: "—" });
const TABLE = {
  seats: { hq: seat, supervisor: seat, lead: seat },
  peer: {
    reviewThinking: "high",
    tiers: {
      cheap: tier(["claude-peer/haiku"], "mechanical, fully specified work"),
      default: tier(["claude-peer/sonnet", "pi-peer/mini"], "implementation and debugging"),
      deep: tier(["claude-peer/opus", "pi-peer/maxi"], "hard design"),
      other: tier(["codex-peer/astra"], "a second family"),
    },
  },
  modes: {},
} as unknown as Models;

test("the tier above is the next one the provider lists, in the table's order", () => {
  assert.equal(tierUp(TABLE, "peer", "claude-peer", "haiku")?.model, "sonnet");
  assert.equal(tierUp(TABLE, "peer", "claude-peer", "sonnet-20261001")?.model, "opus", "a dated id is its model");
  assert.equal(tierUp(TABLE, "peer", "claude-peer", "opus")?.model, undefined, "no tier above the last");
  assert.equal(tierUp(TABLE, "peer", "pi-peer", "mini")?.model, "maxi", "another provider climbs its own tiers");
  assert.equal(tierUp(TABLE, "peer", "codex-peer", "astra")?.model, undefined, "one tier of its own has none above");
  assert.equal(tierUp(TABLE, "peer", "claude-peer", "unlisted")?.model, undefined);
  assert.equal(tierUp(TABLE, "lead", "claude-lead", "opus")?.model, undefined, "a role of one model has no tiers");
});

test("a successor raised for its work sent back starts a tier up where the table lists one; one not raised stays on its model", async () => {
  assert.equal(stepUpAt(PROJECT, "peer", "claude-peer", "claude-haiku-5-5"), "claude-sonnet-5-5");
  assert.equal(stepUpAt(PROJECT, "peer", "claude-peer", "claude-sonnet-5-5"), "claude-opus-5-5");
  assert.equal(stepUpAt(PROJECT, "peer", "claude-peer", "claude-opus-5-5"), undefined);

  const made: { model?: string }[] = [];
  const old: SeatRecord = {
    agentId: "peer-old",
    parentAgentId: "lead-1",
    role: "peer",
    provider: "claude-peer",
    title: "[Peer] store",
    project: null,
  };
  const on = (model: string) => ({
    host: {
      seat: async () => ({ cwd: PROJECT, model, thinking: "high" }),
      prompts: async () => ["Brief: build the store."],
      create: async (input: { model?: string }) => {
        made.push(input);
        return "peer-new";
      },
      archive: async () => {},
    } as unknown as Host,
    engine: {
      parentOf: () => "lead-1",
      isOpen: () => true,
      projectOf: () => null,
      storeOf: () => null,
      rememberSeat: () => {},
      allSeats: () => [],
      move: async () => {},
      threadsFor: () => [],
    } as never,
    mark: () => ({}),
    stands: () => {},
    ...TABLE_IN_FORCE,
    handOver: () => {},
  });
  const handoff = handoffOf("HANDOFF\nCURRENT TASK: the store\nPROGRESS: half\nBLOCKERS: none")!;

  const sameTier = await rotate(on("claude-haiku-5-5"), old, handoff, [], false);
  const higher = await rotate(on("claude-haiku-5-5"), old, handoff, [], true);
  const top = await rotate(on("claude-opus-5-5"), old, handoff, [], true);
  assert.deepEqual(
    [sameTier, higher, top].map((one) => [one.model, one.raised]),
    [
      ["claude-haiku-5-5", false],
      ["claude-sonnet-5-5", true],
      ["claude-opus-5-5", false],
    ],
  );
  assert.deepEqual(
    made.map((input) => input.model),
    ["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"],
  );
});

test("a successor that moves to the table's seat for a role of one model starts on that seat as it stands, never a tier up, with no thinking the table does not give; a seat of a role of tiers does not move, whatever seat the table names for its role", () => {
  const folder = join(PROJECT, "..", "stray");
  const models = {
    seats: {
      lead: { provider: "codex-lead/made-up-model", thinking: "default", alternatives: [] },
      peer: { provider: "codex-peer/gpt-6.1-sol", thinking: "high" },
    },
    lead: {
      tiers: { low: { providers: ["codex-lead/made-up-model"] }, high: { providers: ["codex-lead/higher-model"] } },
    },
    peer: { tiers: { light: null, standard: null, deep: null } },
  };
  registerProject(folder, "stray", { "project.json": JSON.stringify({ models }) });
  try {
    assert.deepEqual(
      successorSeat(
        TABLE_IN_FORCE,
        { role: "lead", provider: "claude-lead" },
        { cwd: folder, model: "claude-opus-5-5", thinking: "low" },
        true,
      ),
      { provider: "codex-lead", model: "made-up-model", thinking: undefined, raised: false },
    );
    // a seat of the row named for it starts on that seat as it stands, never a tier up, sent back twice or not
    assert.deepEqual(
      successorSeat(
        TABLE_IN_FORCE,
        { role: "lead", provider: "claude-lead" },
        { cwd: folder, model: "claude-opus-5-5", thinking: "low" },
        true,
        "codex-lead/made-up-model",
      ),
      { provider: "codex-lead", model: "made-up-model", thinking: undefined, raised: false },
    );
    assert.deepEqual(
      successorSeat(
        TABLE_IN_FORCE,
        { role: "peer", provider: "claude-peer" },
        { cwd: folder, model: "claude-haiku-5-5", thinking: null },
        false,
      ),
      {
        refused: `the table in force lists for peer only ${allowed(layModels(loadModels(), models, "")).peer.join(", ")}, none on claude-peer`,
      },
    );
  } finally {
    rmSync(join(ROOM_HOME, "projects.json"));
  }
});
