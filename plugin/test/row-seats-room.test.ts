import assert from "node:assert/strict";
import { test } from "node:test";
import { projectTables } from "../server/orchestration/onboard";
import { ownPath } from "./support/path";
import { pluginRoom } from "./support/plugin";
import { registerProject } from "./support/room";
import { agentCreate } from "./support/server";
import { projectFolder } from "./support/seats";

/** A role of one model's row lists its seats, the first then the others, each at its own thinking level: a seat opened, or created by the app, on one of them is created at that seat's level. */

ownPath();
const { call, context, seat, startsSeats } = pluginRoom([
  "claude-hq",
  "claude-supervisor",
  "claude-lead",
  "codex-lead",
  "agy-lead",
  "claude-peer",
  "codex-peer",
  "codex-scribe",
]);

/** Gives the project the table `models` of its own, laid over the room's. */
const tableIn = (folder: string, name: string, models: object) =>
  registerProject(folder, name, { "project.json": JSON.stringify({ models }) });

/** A Lead's row whose first seat is on an ACP agent, which has no thinking level, and whose others each have their own. */
const LEAD_ROW = {
  seats: {
    lead: {
      provider: "agy-lead/agy-model",
      thinking: "default",
      alternatives: [
        { provider: "claude-lead/claude-fable-5-2", thinking: "high" },
        { provider: "codex-lead/made-up-model", thinking: "default" },
        { provider: "codex-lead/other-model", thinking: "low" },
      ],
    },
  },
};

test("a Lead opened on a later seat of its row is created on that seat's model at that seat's own level, a Claude seat after an ACP agent's at its own high; one whose level is default is created with none", async () => {
  const root = projectFolder("row-open");
  tableIn(root, "row-open", LEAD_ROW);
  const supervisor = await seat("sup-row-open", "claude-supervisor", null, "[Supervisor] row", root);
  const starts = startsSeats();
  const open = (provider: string) =>
    supervisor.call("seatwork_open", { role: "lead", provider, title: "Build the parser", brief: "Build it." });

  await open("claude-lead/claude-fable-5-2");
  assert.deepEqual(starts[0].request.config, { provider: "claude-lead/claude-fable-5-2", thinkingOptionId: "high" });
  assert.equal(starts[0].config?.thinkingOptionId, "high", "the seat was not created at its own level");

  await open("codex-lead/made-up-model");
  assert.deepEqual(starts[1].request.config, { provider: "codex-lead/made-up-model" });
  assert.equal(starts[1].config?.thinkingOptionId, undefined);

  await open("codex-lead/other-model");
  assert.deepEqual(starts[2].request.config, { provider: "codex-lead/other-model", thinkingOptionId: "low" });
});

test("a Lead the app creates on a later seat's provider, with no model asked or one its row does not list, starts on that seat's model at that seat's level; a model its row lists keeps the level asked", async () => {
  const root = projectFolder("row-create");
  tableIn(root, "row-create", LEAD_ROW);
  const supervisor = await seat("sup-row-create", "claude-supervisor", null, "[Supervisor] row", root);
  const create = async (config: Record<string, unknown>) =>
    (
      (await call(
        "agent.create.before",
        agentCreate({ cwd: root, title: "[Lead] mesh", ...config }, supervisor.agent.id),
        context,
      )) as { config: Record<string, unknown> }
    ).config;

  for (const asked of [{}, { model: "unlisted-model", thinkingOptionId: "medium" }]) {
    const made = await create({ provider: "claude-lead", ...asked });
    assert.deepEqual([made.model, made.thinkingOptionId], ["claude-fable-5-2", "high"], JSON.stringify(asked));
  }
  const codex = await create({ provider: "codex-lead" });
  assert.deepEqual([codex.model, codex.thinkingOptionId], ["made-up-model", undefined], "a level of default is none");
  const listed = await create({ provider: "codex-lead", model: "other-model", thinkingOptionId: "medium" });
  assert.deepEqual([listed.model, listed.thinkingOptionId], ["other-model", "medium"]);
});

test("a project whose own table gives a role's alternatives as anything but a list of seats, each a provider and a level, is unusable, its seats refused with a sentence that names the entry and the shape; a project on the room's table is untouched", async () => {
  const plain = projectFolder("row-plain");
  const supervisor = await seat("sup-row-plain", "claude-supervisor", null, "[Supervisor] row", plain);
  const seatOf = { provider: "codex-lead/made-up-model", thinking: "low" };
  for (const [name, alternatives, named] of [
    ["row-bare", [seatOf.provider], JSON.stringify(seatOf.provider)],
    ["row-levelless", [{ provider: seatOf.provider }], JSON.stringify({ provider: seatOf.provider })],
    ["row-providerless", [{ thinking: seatOf.thinking }], JSON.stringify({ thinking: seatOf.thinking })],
    ["row-unlisted", seatOf, '"alternatives" must be a list'],
  ] as const) {
    const root = projectFolder(name);
    tableIn(root, name, { seats: { lead: { alternatives } } });
    const told = (sentence: string | null | undefined) =>
      !!sentence && [named, '"provider"', '"thinking"', "lead"].every((word) => sentence.includes(word));
    const table = projectTables().find((one) => one.name === name)!;
    assert.ok(told(table.error), `${name}: ${table.error}`);
    await assert.rejects(
      call("agent.create.before", agentCreate({ provider: "claude-lead", cwd: root, title: "[Lead] x" }), context),
      (error: Error) => told(error.message),
    );
  }
  assert.equal(projectTables().find((one) => one.name === "row-plain")!.error, null);
  const starts = startsSeats();
  await supervisor.call("seatwork_open", { role: "lead", title: "Build the parser", brief: "Build it." });
  assert.ok(starts[0]?.seat, starts[0]?.error?.message ?? "no start");
});
