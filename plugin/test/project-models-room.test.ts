import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { allowed, loadModels, missingSeats, projectModels, seatsOf, tableVars } from "../server/orchestration/models";
import { projectTables } from "../server/orchestration/onboard";
import { rowAt, tableAt } from "../server/room/launch";
import { ownPath } from "./support/path";
import { pluginRoom } from "./support/plugin";
import { registerProject, ROOM_HOME } from "./support/room";
import { agentCreate } from "./support/server";
import { projectFolder } from "./support/seats";
import { BRIEF, prompt } from "./support/timeline";

/** A project's custom row for a role of one model owns its default and alternatives together: omitting `alternatives` leaves none even if the room changes its alternatives later, while an unoverridden role inherits the whole room row and explicit project `alternatives` (including `[]`) stand as written. */

ownPath();

const ROOM_SUPERVISOR_ALT = { provider: "claude-supervisor/claude-fable-5-2", thinking: "high" };
const ROOM_LEAD_ALTS = [
  { provider: "claude-lead/claude-fable-5-2", thinking: "high" },
  { provider: "codex-lead/gpt-6", thinking: "medium" },
];

const ROOM_MODELS_FILE = join(ROOM_HOME, "room", "models.json");

/** Rewrites the room's laid model table with the given seat rows. */
function setRoomSeats(patch: Record<string, object>): void {
  const models = JSON.parse(readFileSync(ROOM_MODELS_FILE, "utf8")) as { seats: Record<string, unknown> };
  models.seats = { ...models.seats, ...patch };
  writeFileSync(ROOM_MODELS_FILE, JSON.stringify(models));
}

const DEFAULT_ROOM_SEATS = {
  supervisor: {
    provider: "claude-supervisor/claude-opus-5-5",
    thinking: "high",
    alternatives: [ROOM_SUPERVISOR_ALT],
  },
  lead: {
    provider: "claude-lead/claude-opus-5-5",
    thinking: "high",
    alternatives: ROOM_LEAD_ALTS,
  },
};

const { agents, call, context, history, seat, startsSeats, turnEnds } = pluginRoom(
  [
    "claude-hq",
    "claude-supervisor",
    "codex-supervisor",
    "claude-lead",
    "codex-lead",
    "claude-peer",
    "codex-peer",
    "codex-scribe",
  ],
  { before: () => setRoomSeats(DEFAULT_ROOM_SEATS) },
);

/** Gives the project the table `models` of its own, laid over the room's. */
const tableIn = (folder: string, name: string, models: object) =>
  registerProject(folder, name, { "project.json": JSON.stringify({ models }) });

test("a project overriding Supervisor to the room's alternative without listing alternatives owns no alternatives, even when the room changes its alternatives later, while an unoverridden role still inherits the whole room row", async () => {
  const root = projectFolder("amber");
  const override = {
    seats: {
      supervisor: { provider: "claude-supervisor/claude-fable-5-2", thinking: "high" },
    },
  };
  tableIn(root, "amber", override);

  const table = tableAt(root, "supervisor").models;
  assert.deepEqual(seatsOf(table, "supervisor"), [
    { provider: "claude-supervisor/claude-fable-5-2", thinking: "high" },
  ]);
  assert.deepEqual(rowAt(root, "supervisor"), [
    { provider: "claude-supervisor", model: "claude-fable-5-2", thinking: "high" },
  ]);
  assert.equal(tableVars(table).supervisor_alternatives, "none");
  assert.deepEqual(allowed(table).supervisor, ["claude-supervisor/claude-fable-5-2"]);
  // Lead has no override, so it inherits the whole room row (default + all alternatives)
  assert.deepEqual(seatsOf(table, "lead"), seatsOf(loadModels(), "lead"));

  const project = projectTables().find((one) => one.name === "amber");
  assert.equal(project?.error, null);
  assert.deepEqual(project?.models, override);

  // Room later adds another Supervisor alternative and changes Lead's alternatives
  const laterLeadAlts = [{ provider: "codex-lead/gpt-6", thinking: "low" }];
  setRoomSeats({
    supervisor: {
      provider: "claude-supervisor/claude-opus-5-5",
      thinking: "high",
      alternatives: [ROOM_SUPERVISOR_ALT, { provider: "codex-supervisor/gpt-6", thinking: "medium" }],
    },
    lead: {
      provider: "claude-lead/claude-opus-5-5",
      thinking: "high",
      alternatives: laterLeadAlts,
    },
  });
  try {
    const after = tableAt(root, "supervisor").models;
    assert.deepEqual(seatsOf(after, "supervisor"), [
      { provider: "claude-supervisor/claude-fable-5-2", thinking: "high" },
    ]);
    assert.equal(tableVars(after).supervisor_alternatives, "none");
    // missingSeats does not demand the room's Supervisor alternative provider when the project overrides Supervisor without alternatives
    assert.deepEqual(
      missingSeats(
        override,
        ["claude-hq", "claude-supervisor", "claude-lead", "codex-lead", "claude-peer", "codex-peer", "codex-scribe"],
        "amber",
      ),
      [],
    );
    await assert.rejects(
      call(
        "agent.create.before",
        agentCreate({ provider: "codex-supervisor", model: "gpt-6", cwd: root, title: "[Supervisor] amber" }),
        context,
      ),
      /lists for supervisor only claude-supervisor\/claude-fable-5-2/,
    );
    // Unoverridden Lead picks up the room's updated alternatives
    assert.deepEqual(seatsOf(after, "lead").slice(1), laterLeadAlts);
  } finally {
    setRoomSeats(DEFAULT_ROOM_SEATS);
  }
});

test("a project overriding Lead without alternatives hides room alternatives from prompts, opening, creation and rotation, and moves an old seat off a room alternative", async () => {
  const root = projectFolder("birch");
  const supervisor = await seat("sup-birch", "claude-supervisor", null, "[Supervisor] birch", root);
  // Open a Lead on a room alternative while the project still follows the room table
  const oldLead = await seat("lead-birch", "codex-lead", supervisor.agent.id, "[Lead] stream", root);
  let archived = false;
  Object.assign(agents[oldLead.agent.id], {
    current: () => ({
      status: "idle",
      provider: "codex-lead",
      model: "gpt-6",
      cwd: root,
      thinkingOptionId: "medium",
      ...(archived ? { archivedAt: "x" } : {}),
    }),
    archive: async () => void (archived = true),
  });
  history(oldLead.agent.id).reset([prompt(BRIEF)]);

  tableIn(root, "birch", {
    seats: { lead: { provider: "claude-lead/claude-fable-5-2", thinking: "high" } },
  });

  const freshSupervisor = await seat("sup-birch-2", "claude-supervisor", null, "[Supervisor] birch 2", root);
  assert.match(freshSupervisor.prompt, /alternatives you may name as `provider`: none\./);

  await assert.rejects(
    supervisor.call("seatwork_open", {
      role: "lead",
      provider: "codex-lead/gpt-6",
      title: "Build parser",
      brief: "Build it.",
    }),
    /claude-lead\/claude-fable-5-2/,
  );

  await assert.rejects(
    call(
      "agent.create.before",
      agentCreate({ provider: "codex-lead", model: "gpt-6", cwd: root, title: "[Lead] parser" }, supervisor.agent.id),
      context,
    ),
    /lists for lead only claude-lead\/claude-fable-5-2/,
  );

  // Rotating the old Codex Lead moves it onto the project's default instead of staying on Codex
  const starts = startsSeats();
  await supervisor.call("seatwork_rotate", { agent_id: oldLead.agent.id });
  await turnEnds(oldLead, "HANDOFF\nCURRENT TASK: stream\nBLOCKERS: none");
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].request.config, { provider: "claude-lead/claude-fable-5-2", thinkingOptionId: "high" });
  assert.equal(archived, true);
});

test("explicit project alternatives (including empty []) and supported legacy partial seat shapes are handled consistently", async () => {
  const providers = [
    "claude-hq",
    "claude-supervisor",
    "codex-supervisor",
    "claude-lead",
    "codex-lead",
    "claude-peer",
    "codex-peer",
    "codex-scribe",
  ];

  // Explicit non-empty alternatives preserved
  const explicit = projectModels(
    {
      seats: {
        supervisor: {
          provider: "claude-supervisor/claude-fable-5-2",
          thinking: "high",
          alternatives: [{ provider: "codex-supervisor/gpt-6", thinking: "medium" }],
        },
      },
    },
    providers,
    "explicit",
  );
  assert.deepEqual(seatsOf(explicit, "supervisor"), [
    { provider: "claude-supervisor/claude-fable-5-2", thinking: "high" },
    { provider: "codex-supervisor/gpt-6", thinking: "medium" },
  ]);

  // Explicit empty [] preserved on disk via setup.project and yields no alternatives
  const root = projectFolder("cedar");
  const withEmpty = {
    seats: {
      supervisor: { provider: "claude-supervisor/claude-fable-5-2", thinking: "high", alternatives: [] },
    },
  };
  await call("rpc setup.project", { name: "cedar", models: withEmpty }, context);
  const saved = JSON.parse(readFileSync(join(ROOM_HOME, "projects", "cedar", "project.json"), "utf8")) as {
    models: unknown;
  };
  assert.deepEqual(saved.models, withEmpty);
  assert.deepEqual(seatsOf(tableAt(root, "supervisor").models, "supervisor"), [
    { provider: "claude-supervisor/claude-fable-5-2", thinking: "high" },
  ]);

  // Legacy partial: provider only (omits thinking and alternatives) -> inherits thinking, no alternatives
  const providerOnly = projectModels(
    { seats: { supervisor: { provider: "claude-supervisor/claude-fable-5-2" } } },
    providers,
    "provider-only",
  );
  assert.deepEqual(seatsOf(providerOnly, "supervisor"), [
    { provider: "claude-supervisor/claude-fable-5-2", thinking: "high" },
  ]);

  // Legacy partial: thinking only (omits provider and alternatives) -> inherits provider, no alternatives
  const thinkingOnly = projectModels({ seats: { supervisor: { thinking: "medium" } } }, providers, "thinking-only");
  assert.deepEqual(seatsOf(thinkingOnly, "supervisor"), [
    { provider: "claude-supervisor/claude-opus-5-5", thinking: "medium" },
  ]);

  // Legacy partial: alternatives only -> inherits room default + thinking, uses project alternatives
  const altsOnly = projectModels(
    { seats: { supervisor: { alternatives: [{ provider: "codex-supervisor/gpt-6", thinking: "medium" }] } } },
    providers,
    "alts-only",
  );
  assert.deepEqual(seatsOf(altsOnly, "supervisor"), [
    { provider: "claude-supervisor/claude-opus-5-5", thinking: "high" },
    { provider: "codex-supervisor/gpt-6", thinking: "medium" },
  ]);

  // Empty row object {} acts as no override -> inherits whole room row
  const emptyRow = projectModels({ seats: { supervisor: {} } }, providers, "empty-row");
  assert.deepEqual(seatsOf(emptyRow, "supervisor"), seatsOf(loadModels(), "supervisor"));

  // Explicit alternatives: null -> no alternatives
  const nullAlts = projectModels(
    { seats: { supervisor: { provider: "claude-supervisor/claude-fable-5-2", thinking: "high", alternatives: null } } },
    providers,
    "null-alts",
  );
  assert.deepEqual(seatsOf(nullAlts, "supervisor"), [
    { provider: "claude-supervisor/claude-fable-5-2", thinking: "high" },
  ]);
});
