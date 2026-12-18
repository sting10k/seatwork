import { PROJECT, registerProject } from "./support/room";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { existsSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { pluginRoom } from "./support/plugin";
import { projectIdOf, turnOf, type SeatStart, type TestSeat } from "./support/seats";
import { roomProjectDir } from "../server/orchestration/registry";
import { until } from "./support/until";

/** Which seats the room starts as background agents: a project's narrator, on every path that starts one, and no other; and where it starts the narrator: in the one background workspace it makes in the project's own project of the app. */

let home = "";
const { agents, call, client, context, restart, seat, startsSeats, turnEnds, workspacesMade } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "codex-scribe"],
  {
    policy: (policy) => Object.assign(policy.timeline, { mode: "on", batchSeconds: 0, scribeRotateTokens: 5000 }),
    timers: "clock",
    before: () => void (home = registerProject(PROJECT, "demo")),
  },
);

/** The starts the app makes for the file's tests, the narrator one test leaves standing among them. */
let shared: SeatStart[] | null = null;
const startsOnce = (): SeatStart[] => (shared ??= startsSeats());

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
  await until(`the narrator reached by ${turnId}`, () => fresh() || (standing?.inbox.length ?? 0) > seen);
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
  await narrator.call("seatwork_narrate", { lines: [] }).catch(() => undefined);
  await turnEnds(narrator, "Narrated.");
}

test("the room starts a project's narrator as a background agent at its first start, at its rotation and after a restart, and no other seat it starts as one; each in the one background workspace it made on the narrator folder in the project's own project of the app", async () => {
  const starts = startsOnce();
  const hq = await seat("hq-quiet", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-quiet", "claude-supervisor", hq.agent.id, "[Supervisor] demo");
  const lead = await seat("lead-quiet", "claude-lead", supervisor.agent.id, "[Lead] Payments");
  // a background workspace of the project on another folder, as another plugin may make: not the narrator's
  const { id: another } = await client.workspaces.create({
    title: "another plugin's",
    background: true,
    source: { kind: "directory", path: join(PROJECT, "elsewhere"), projectId: projectIdOf(PROJECT) },
  });

  const narratorDir = join(home, "narrator");
  assert.equal(existsSync(narratorDir), false, "the narrator folder existed before the room started a narrator");
  const createWorkspace = client.workspaces.create;
  let folderAtCreate: boolean | null = null;
  client.workspaces.create = async (input: {
    title?: string;
    background?: boolean;
    source: { kind: string; path: string; projectId?: string };
  }) => {
    if (input.source.kind === "directory" && input.source.path === narratorDir)
      folderAtCreate = statSync(narratorDir, { throwIfNoEntry: false })?.isDirectory() ?? false;
    return createWorkspace(input);
  };
  try {
    await narratedTurn(starts, lead, "q1", 6000);
  } finally {
    client.workspaces.create = createWorkspace;
  }
  assert.equal(
    folderAtCreate,
    true,
    "the narrator folder was not on disk when the room asked the app for its workspace",
  );
  assert.equal(
    statSync(narratorDir, { throwIfNoEntry: false })?.isDirectory() ?? false,
    true,
    "the narrator folder is not on disk after the narrator started",
  );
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
  await until("the Lead's successor", () => starts.some((one) => !narrates(one) && one.seat));
  assert.ok(
    starts.some((one) => !narrates(one) && one.seat),
    "the room started no successor",
  );

  assert.deepEqual(
    starts.map((one) => [one.request.config.provider.split("/")[0], one.request.background ?? null]),
    starts.map((one) => [one.request.config.provider.split("/")[0], narrates(one) ? true : null]),
  );

  const narrators = starts.filter(narrates);
  const mine = workspacesMade.filter((one) => one.id !== another);
  assert.deepEqual(mine, [
    { id: mine[0]?.id, title: narrators[0].request.title, background: true, projectId: projectIdOf(PROJECT) },
  ]);
  assert.deepEqual(
    narrators.map((one) => [one.workspaceId, one.cwd]),
    narrators.map(() => [mine[0].id, narratorDir]),
  );
});

test("a narrator standing outside the room's background workspace, in a workspace the person's lists show, is let go at the room's first look after a restart, and the next prompt starts one in the room's background workspace", async () => {
  const starts = startsOnce();
  const hq = await seat("hq-shown", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-shown", "claude-supervisor", hq.agent.id, "[Supervisor] demo");
  const lead = await seat("lead-shown", "claude-lead", supervisor.agent.id, "[Lead] Search");
  await narratedTurn(starts, lead, "s1", 1000);
  const old = starts.findLast((one) => narrates(one) && one.seat)!;
  const { id: shown } = await client.workspaces.open({ cwd: join(home, "narrator") });
  const handle = agents[old.seat!.agent.id] as { current(): object; archive?: () => Promise<void> };
  const now = handle.current.bind(handle);
  const moved: Record<string, unknown> = { workspaceId: shown };
  handle.current = () => ({ ...now(), ...moved });
  let archived = false;
  handle.archive = async () => {
    archived = true;
    moved.archivedAt = new Date().toISOString();
  };
  await restart();
  await narratedTurn(starts, lead, "s2", 1000);
  assert.equal(archived, true, "the narrator in a workspace the person's lists show stands");
  const fresh = starts.findLast((one) => narrates(one) && one.seat)!;
  assert.notEqual(fresh.seat, old.seat, "the narrator in a workspace the person's lists show was taken up");
  assert.equal(fresh.workspaceId, old.workspaceId, "the fresh narrator is not in the room's background workspace");
});

test("where the app holds no project on the project's folder, the narrator is not started and no workspace is made, and the timeline says why", async () => {
  const starts = startsOnce();
  const hq = await seat("hq-none", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-none", "claude-supervisor", hq.agent.id, "[Supervisor] demo");
  const lead = await seat("lead-none", "claude-lead", supervisor.agent.id, "[Lead] Billing");
  for (const one of starts.filter(narrates))
    await (agents[one.seat!.agent.id] as { archive(): Promise<void> }).archive?.();
  await restart();
  const held = client.projects.list;
  client.projects.list = async () => ({ projects: [] });
  const before = { starts: starts.filter(narrates).length, made: workspacesMade.length };
  try {
    mock.timers.tick(1000);
    await call("agent.turn.before", { agent: lead.agent, turnId: "n1", turn: turnOf("n1") }, context);
    await turnEnds(lead, "Report of n1.");
    let read = "";
    let answer: { lines: { text: string }[]; degraded?: string } = { lines: [] };
    await until("the timeline's word that the narrator could not start", async () => {
      read = await supervisor.call("seatwork_timeline", { do: "read" });
      answer = JSON.parse(read) as { lines: { text: string }[]; degraded?: string };
      return answer.lines.some((line) => /holds no project on/.test(line.text));
    });
    assert.ok(
      typeof answer.degraded === "string" && answer.degraded.length > 0,
      `the timeline did not report degraded status:\n${read}`,
    );
    assert.ok(
      answer.lines.some((line) => line.text.includes(`the app holds no project on ${realpathSync(PROJECT)}`)),
      read,
    );
    assert.deepEqual(
      { starts: starts.filter(narrates).length, made: workspacesMade.length },
      before,
      "a narrator was started or a workspace made with no project of the app to hold it",
    );
  } finally {
    client.projects.list = held;
  }
});
