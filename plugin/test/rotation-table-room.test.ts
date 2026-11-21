import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { allowed, layModels, loadModels, seatsOf } from "../server/orchestration/models";
import { REGISTRY_LOG } from "../server/paths";
import { programNamed } from "./support/acp";
import { ownPath } from "./support/path";
import { pluginRoom } from "./support/plugin";
import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import { projectFolder, type TestSeat } from "./support/seats";
import { BRIEF, prompt } from "./support/timeline";

/** A rotation whose seat's provider the table in force at its folder lists no more for its role: a seat of a role of one model goes on in the seat the table gives the role, a seat of a role of tiers is refused at the call, as is one whose new seat could not start. */

ownPath();

const { agents, seat, startsSeats, turnEnds, history, restart } = pluginRoom(
  [
    "claude-hq",
    "claude-supervisor",
    "claude-lead",
    "codex-lead",
    "agy-lead",
    "claude-peer",
    "codex-peer",
    "codex-scribe",
  ],
  { before: () => registerProject(PROJECT, "demo") },
);

/** The last line the room logged of a seat's record, without its time. */
function recordOf(agentId: string): Record<string, unknown> {
  const lines = readFileSync(REGISTRY_LOG, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const { at: _at, ...record } = lines.filter((line) => line.agentId === agentId).at(-1)!;
  return record;
}

/** Gives the project the table `models` of its own, laid over the room's. */
const tableIn = (folder: string, name: string, models: object) =>
  registerProject(folder, name, { "project.json": JSON.stringify({ models }) });

/** The seat the app has on `provider` and `model`, at rest, archived once the room archives it. */
function runsOn(one: TestSeat, provider: string, model: string, cwd: string, thinking?: string): () => boolean {
  let archived = false;
  Object.assign(agents[one.agent.id], {
    current: () => ({
      status: "idle",
      provider,
      model,
      cwd,
      ...(thinking ? { thinkingOptionId: thinking } : {}),
      ...(archived ? { archivedAt: "x" } : {}),
    }),
    archive: async () => void (archived = true),
  });
  history(one.agent.id).reset([prompt(BRIEF)]);
  return () => archived;
}

const LEAD_ON_CODEX = {
  seats: { lead: { provider: "codex-lead/made-up-model", thinking: "medium", alternatives: [] } },
};
const PEER_ON_CODEX = { peer: { tiers: { light: null, standard: null, deep: null } } };

/** What the table in force says of a Peer on Claude once a project's table is PEER_ON_CODEX, its list taken from that table, as a pattern. */
const peerUnlisted = () =>
  `the table in force lists for peer only ${allowed(layModels(loadModels(), PEER_ON_CODEX, "")).peer.join(", ")}, none on claude-peer`.replace(
    /[.*+?^${}()|[\]\\/]/g,
    "\\$&",
  );

test("a Lead whose provider its project's table lists no more goes on in the table's seat for the Lead: its model and thinking, the brief and the handoff; its seats and mail move, it is archived, and the notice names the new provider", async () => {
  const project = projectFolder("lead-moves");
  const supervisor = await seat("sup-moves", "claude-supervisor", null, "[Supervisor] law", project);
  const lead = await seat("lead-moves", "claude-lead", supervisor.agent.id, "[Lead] stream", project);
  const peer = await seat("peer-moves", "claude-peer", lead.agent.id, "[Peer] store", project);
  const archived = runsOn(lead, "claude-lead", "claude-opus-5-5", project, "high");
  tableIn(project, "lead-moves", LEAD_ON_CODEX);
  const fresh = await seat("lead-fresh", "codex-lead", supervisor.agent.id, "[Lead] stream (2)", project);
  const starts = startsSeats();
  const { sent: noted } = JSON.parse(
    await supervisor.mail({
      to: lead.agent.id,
      subject: "the store's format is settled",
      body: "Offsets stay 32-bit.",
      needs: "nothing",
      priority: "fyi",
    }),
  ) as { sent: number };

  assert.match(await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id }), /^asked lead /);
  assert.match(lead.inbox.at(-1)!, /subject="HANDOFF: /);
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the store\nPROGRESS: half\nBLOCKERS: none");

  assert.equal(starts.length, 1);
  const { request, seat: successor } = starts[0];
  const next = successor!.agent.id;
  assert.deepEqual(request.config, { provider: "codex-lead/made-up-model", thinkingOptionId: "medium" });
  assert.match(
    request.prompt!,
    /## The brief in force\n[\s\S]*Outcome: [\s\S]*## The handoff\nHANDOFF\nCURRENT TASK: the store\n/,
  );
  const record = recordOf(next);
  assert.equal(record.provider, "codex-lead");
  assert.equal(
    record.prompt,
    recordOf(fresh.agent.id).prompt,
    "the successor's record keeps another provider's prompt",
  );
  assert.notEqual(record.prompt, recordOf(lead.agent.id).prompt);
  assert.equal(archived(), true);
  assert.match(
    await supervisor.call("seatwork_inbox", {}),
    new RegExp(
      `ROTATED: lead \\[Lead\\] stream continues[\\s\\S]*\\(${next}\\) on codex-lead/made-up-model, with the brief`,
    ),
  );
  await turnEnds(peer, "Seconds or minutes?");
  assert.match(successor!.inbox.at(-1)!, /subject="reply: peer[\s\S]*Seconds or minutes\?/);
  assert.match(await successor!.call("seatwork_inbox", { id: noted }), /subject="the store's format is settled"/);
});

test("a Lead whose provider the table still lists as an alternative stays on it, though the table's first seat for the Lead is on another", async () => {
  const project = projectFolder("lead-stays");
  const supervisor = await seat("sup-stays", "claude-supervisor", null, "[Supervisor] law", project);
  const lead = await seat("lead-stays", "claude-lead", supervisor.agent.id, "[Lead] stream", project);
  runsOn(lead, "claude-lead", "claude-fable-5-2", project, "high");
  tableIn(project, "lead-stays", {
    seats: {
      lead: {
        ...LEAD_ON_CODEX.seats.lead,
        alternatives: [{ provider: "claude-lead/claude-fable-5-2", thinking: "high" }],
      },
    },
  });
  const starts = startsSeats();
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the store\nBLOCKERS: none");
  assert.deepEqual(starts[0].request.config, { provider: "claude-lead/claude-fable-5-2", thinkingOptionId: "high" });
  assert.match(await supervisor.call("seatwork_inbox", {}), /\) on claude-fable-5-2, with the brief/);
});

/** Asserts that `asker` was refused the rotation of `one` (with the call's further `args`) with `refusal`, and once more when it asks again, as nothing of the first call waits: the seat was asked nothing, no successor started, it is open as it was. */
async function refusedAtTheCall(
  asker: TestSeat,
  one: TestSeat,
  refusal: RegExp,
  archived: () => boolean,
  args: Record<string, string> = {},
) {
  const starts = startsSeats();
  await assert.rejects(asker.call("seatwork_rotate", { agent_id: one.agent.id, ...args }), refusal);
  await assert.rejects(asker.call("seatwork_rotate", { agent_id: one.agent.id, ...args }), refusal);
  assert.deepEqual(one.inbox, [], "the seat was asked for a handoff its successor could not use");
  assert.equal(starts.length, 0);
  assert.equal(archived(), false);
}

test("a Peer whose tier the table in force lists only on another provider is refused at the call with the table's sentence", async () => {
  const project = projectFolder("peer-refused");
  const lead = await seat("lead-pr", "claude-lead", null, "[Lead] stream", project);
  const peer = await seat("peer-pr", "claude-peer", lead.agent.id, "[Peer] store", project);
  const archived = runsOn(peer, "claude-peer", "claude-haiku-5-5", project);
  tableIn(project, "peer-refused", PEER_ON_CODEX);
  await refusedAtTheCall(lead, peer, new RegExp(`^Error: seatwork_rotate refused: ${peerUnlisted()}$`), archived);
});

test("a Lead whose new seat is on an ACP agent whose program is not here is refused at the call with its start's own sentence", async (t) => {
  const program = programNamed(t, "made-up-agent");
  const project = projectFolder("lead-cannot");
  const supervisor = await seat("sup-cannot", "claude-supervisor", null, "[Supervisor] law", project);
  const lead = await seat("lead-cannot", "claude-lead", supervisor.agent.id, "[Lead] stream", project);
  const archived = runsOn(lead, "claude-lead", "claude-opus-5-5", project, "high");
  tableIn(project, "lead-cannot", { seats: { lead: { provider: "agy-lead/made-up-model", alternatives: [] } } });
  await refusedAtTheCall(
    supervisor,
    lead,
    new RegExp(
      `^Error: seatwork_rotate refused: seatwork: agy-lead refused: [^,]+'s program, ${program}, is not on the PATH`,
    ),
    archived,
  );
});

test("a Lead whose folder is no longer a registered project is refused at the call with its start's own sentence", async () => {
  const project = projectFolder("lead-unlisted");
  const supervisor = await seat("sup-unlisted", "claude-supervisor", null, "[Supervisor] law", project);
  const lead = await seat("lead-unlisted", "claude-lead", supervisor.agent.id, "[Lead] stream", project);
  const archived = runsOn(lead, "claude-lead", "claude-opus-5-5", project, "high");
  const registry = join(ROOM_HOME, "projects.json");
  const kept = readFileSync(registry, "utf8");
  const { projects } = JSON.parse(kept) as { projects: { name: string }[] };
  writeFileSync(registry, JSON.stringify({ projects: projects.filter((one) => one.name !== "lead-unlisted") }));
  try {
    await refusedAtTheCall(
      supervisor,
      lead,
      /^Error: seatwork_rotate refused: seatwork: claude-lead refused: .*lead-unlisted is not a registered Seatwork project/,
      archived,
    );
  } finally {
    writeFileSync(registry, kept);
  }
});

test("a table changed between the call and the handoff is answered by the start: the seat stays, and whoever asked is told why", async () => {
  const project = projectFolder("peer-late");
  const lead = await seat("lead-late", "claude-lead", null, "[Lead] stream", project);
  const peer = await seat("peer-late", "claude-peer", lead.agent.id, "[Peer] store", project);
  const archived = runsOn(peer, "claude-peer", "claude-haiku-5-5", project);
  const starts = startsSeats();
  await lead.call("seatwork_rotate", { agent_id: peer.agent.id });
  tableIn(project, "peer-late", PEER_ON_CODEX);
  await turnEnds(peer, "HANDOFF\nCURRENT TASK: the store\nBLOCKERS: none");
  assert.equal(starts.length, 0);
  assert.equal(archived(), false);
  assert.match(
    lead.inbox.join("\n"),
    new RegExp(
      `ROTATION FAILED: peer \\[Peer\\] store stays as it is[\\s\\S]*its successor could not be started \\(${peerUnlisted()}\\)`,
    ),
  );
});

/** A Lead's row whose first seat is the room's own, with one other seat on Codex at its own level. */
const LEAD_ROW = {
  seats: {
    lead: {
      provider: "claude-lead/claude-opus-5-5",
      thinking: "high",
      alternatives: [{ provider: "codex-lead/made-up-model", thinking: "medium" }],
    },
  },
};

test("a rotation that names a seat of the row starts the successor on it, at that seat's level, though the old seat's provider is still listed; its seats and mail move, it is archived, and the notice names the new provider", async () => {
  const project = projectFolder("lead-named");
  tableIn(project, "lead-named", LEAD_ROW);
  const supervisor = await seat("sup-named", "claude-supervisor", null, "[Supervisor] law", project);
  const lead = await seat("lead-named", "claude-lead", supervisor.agent.id, "[Lead] stream", project);
  const peer = await seat("peer-named", "claude-peer", lead.agent.id, "[Peer] store", project);
  const archived = runsOn(lead, "claude-lead", "claude-opus-5-5", project, "high");
  const starts = startsSeats();

  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id, provider: "codex-lead/made-up-model" });
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the store\nBLOCKERS: none");

  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].request.config, { provider: "codex-lead/made-up-model", thinkingOptionId: "medium" });
  const next = starts[0].seat!.agent.id;
  assert.equal(recordOf(next).provider, "codex-lead");
  assert.equal(archived(), true);
  assert.match(
    await supervisor.call("seatwork_inbox", {}),
    new RegExp(`\\(${next}\\) on codex-lead/made-up-model, with`),
  );
  await turnEnds(peer, "Seconds or minutes?");
  assert.match(starts[0].seat!.inbox.at(-1)!, /subject="reply: peer[\s\S]*Seconds or minutes\?/);
});

test("a rotation that names a provider outside the row is refused at the call with the row's seats, as is one that names a provider for a role of tiers: nothing is asked of the seat or kept", async () => {
  const project = projectFolder("lead-outside");
  tableIn(project, "lead-outside", LEAD_ROW);
  const supervisor = await seat("sup-outside", "claude-supervisor", null, "[Supervisor] law", project);
  const lead = await seat("lead-outside", "claude-lead", supervisor.agent.id, "[Lead] stream", project);
  const peer = await seat("peer-outside", "claude-peer", lead.agent.id, "[Peer] store", project);
  const archived = runsOn(lead, "claude-lead", "claude-opus-5-5", project, "high");
  const row = seatsOf(layModels(loadModels(), LEAD_ROW, ""), "lead").map((one) => one.provider);
  await refusedAtTheCall(
    supervisor,
    lead,
    new RegExp(`^Error: seatwork_rotate refused: \`provider\` is one of ${row.join(", ")}$`),
    archived,
    { provider: "claude-lead/claude-fable-5-2" },
  );
  await refusedAtTheCall(
    lead,
    peer,
    /^Error: seatwork_rotate refused: .*leave `provider` out$/,
    runsOn(peer, "claude-peer", "claude-haiku-5-5", project),
    {
      provider: "claude-peer/claude-haiku-5-5",
    },
  );
  const kept = join(ROOM_HOME, "rotations.json");
  const asked = existsSync(kept) ? (JSON.parse(readFileSync(kept, "utf8")) as Record<string, unknown>) : {};
  assert.deepEqual([lead.agent.id in asked, peer.agent.id in asked], [false, false]);
});

test("the provider a rotation names is kept on disk with it: the room started again between the call and the handoff starts the successor on that seat", async () => {
  const project = projectFolder("lead-kept");
  tableIn(project, "lead-kept", LEAD_ROW);
  const supervisor = await seat("sup-kept", "claude-supervisor", null, "[Supervisor] law", project);
  const lead = await seat("lead-kept", "claude-lead", supervisor.agent.id, "[Lead] stream", project);
  runsOn(lead, "claude-lead", "claude-opus-5-5", project, "high");
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id, provider: "codex-lead/made-up-model" });
  await restart();
  const starts = startsSeats();
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the store\nBLOCKERS: none");
  assert.deepEqual(starts[0]?.request.config, { provider: "codex-lead/made-up-model", thinkingOptionId: "medium" });
});

test("a rotation that names a seat of the row whose start the room refuses, on an ACP agent whose program is not here, is refused at the call with that start's own sentence, though the seat's own would start", async (t) => {
  const program = programNamed(t, "made-up-agent");
  const project = projectFolder("lead-named-cannot");
  tableIn(project, "lead-named-cannot", {
    seats: {
      lead: {
        ...LEAD_ROW.seats.lead,
        alternatives: [{ provider: "agy-lead/made-up-model", thinking: "default" }],
      },
    },
  });
  const supervisor = await seat("sup-named-cannot", "claude-supervisor", null, "[Supervisor] law", project);
  const lead = await seat("lead-named-cannot", "claude-lead", supervisor.agent.id, "[Lead] stream", project);
  const archived = runsOn(lead, "claude-lead", "claude-opus-5-5", project, "high");
  await refusedAtTheCall(
    supervisor,
    lead,
    new RegExp(
      `^Error: seatwork_rotate refused: seatwork: agy-lead refused: [^,]+'s program, ${program}, is not on the PATH`,
    ),
    archived,
    { provider: "agy-lead/made-up-model" },
  );
});

test("a seat named at the call that the table no longer lists at the handoff is answered by the start: no successor starts on another seat, the seat stays, and whoever asked is told the row's seats", async () => {
  const project = projectFolder("lead-named-late");
  tableIn(project, "lead-named-late", LEAD_ROW);
  const supervisor = await seat("sup-named-late", "claude-supervisor", null, "[Supervisor] law", project);
  const lead = await seat("lead-named-late", "claude-lead", supervisor.agent.id, "[Lead] stream", project);
  const archived = runsOn(lead, "claude-lead", "claude-opus-5-5", project, "high");
  const starts = startsSeats();
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id, provider: "codex-lead/made-up-model" });
  const later = { seats: { lead: { ...LEAD_ROW.seats.lead, alternatives: [] } } };
  tableIn(project, "lead-named-late", later);
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the store\nBLOCKERS: none");
  assert.equal(starts.length, 0);
  assert.equal(archived(), false);
  const row = seatsOf(layModels(loadModels(), later, ""), "lead")
    .map((one) => one.provider)
    .join(", ")
    .replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  assert.match(
    supervisor.inbox.join("\n"),
    new RegExp(
      `ROTATION FAILED: lead \\[Lead\\] stream stays as it is[\\s\\S]*its successor could not be started \\(\`provider\` is one of ${row}\\)`,
    ),
  );
});
