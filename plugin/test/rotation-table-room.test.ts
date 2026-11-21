import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REGISTRY_LOG } from "../server/paths";
import { programNamed } from "./support/acp";
import { ownPath } from "./support/path";
import { pluginRoom } from "./support/plugin";
import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import { projectFolder, type TestSeat } from "./support/seats";
import { BRIEF, prompt } from "./support/timeline";

/** A rotation whose seat's provider the table in force at its folder lists no more for its role: a seat of a role of one model goes on in the seat the table gives the role, a seat of a role of tiers is refused at the call, as is one whose new seat could not start. */

ownPath();

const { agents, seat, startsSeats, turnEnds, history } = pluginRoom(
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

/** Asserts that `asker` was refused the rotation of `one` with `refusal`, and once more when it asks again, as nothing of the first call waits: the seat was asked nothing, no successor started, it is open as it was. */
async function refusedAtTheCall(asker: TestSeat, one: TestSeat, refusal: RegExp, archived: () => boolean) {
  const starts = startsSeats();
  await assert.rejects(asker.call("seatwork_rotate", { agent_id: one.agent.id }), refusal);
  await assert.rejects(asker.call("seatwork_rotate", { agent_id: one.agent.id }), refusal);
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
  await refusedAtTheCall(
    lead,
    peer,
    /^Error: seatwork_rotate refused: the table in force lists for peer only codex-peer\/gpt-6\.1-sol, codex-peer\/gpt-6-astra, none on claude-peer$/,
    archived,
  );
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
    /ROTATION FAILED: peer \[Peer\] store stays as it is[\s\S]*its successor could not be started \(the table in force lists for peer only codex-peer\/gpt-6\.1-sol, codex-peer\/gpt-6-astra, none on claude-peer\)/,
  );
});
