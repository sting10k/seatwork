import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, mock, test } from "node:test";
import limits from "../shared/host.json";
import { pluginRoom } from "./support/plugin";
import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import type { TestSeat } from "./support/seats";
import { until } from "./support/until";

/** The check a person's archive of a workspace runs first: a line for each seat of the room the app shows open in that workspace, from the room as it stands, within one deadline, and nothing where the room cannot tell or lets the workspace go itself. */

const { agents, call, context, client, names, seat, restart, stop } = pluginRoom(
  ["claude-supervisor", "claude-lead", "claude-peer"],
  {
    timers: "timeouts",
  },
);

/** A workspace as upstream hands it to the check (packages/plugin/src/server/lifecycle.ts, PluginHookWorkspace). */
const workspace = (id: string) => ({
  id,
  projectId: null,
  cwd: join(PROJECT, id),
  name: null,
  archivedAt: null,
  untrusted: false,
  metadata: {},
});

/** The check's answer for the workspace `id`, as the daemon asks the plugin's hook, called off by `signal` where given. */
const check = async (id: string, signal = new AbortController().signal) =>
  (
    (await call("workspace.archive.before", { workspace: workspace(id) }, { ...context, signal })) as {
      warnings: { message: string; code?: string }[];
    }
  ).warnings.map((warning) => warning.message);

/** The app shows `who` open in the workspace `id`. */
function openIn(who: { agent: { id: string } }, id: string): void {
  const handle = agents[who.agent.id] as { current(): object | null };
  const current = handle.current;
  handle.current = () => {
    const now = current.call(handle);
    return now && { ...now, workspaceId: id };
  };
}

let seats: TestSeat[] = [];

before(() => void registerProject(PROJECT, "warned-project"));
after(() => rmSync(join(ROOM_HOME, "projects.json"), { force: true }));

test("a seat of the room the app shows open in the workspace is named with its role; one open in another workspace, an archived one, and an agent not of the room are not; past the most, how many more", async () => {
  const supervisor = await seat("sup-warn", "claude-supervisor", null, "[Supervisor] warn", PROJECT);
  const lead = await seat("lead-warn", "claude-lead", supervisor.agent.id, "[Lead] warn", PROJECT);
  seats = [supervisor, lead];
  openIn(supervisor, "ws-other");
  openIn(lead, "ws-a");
  // an agent of the person's own, open in the same workspace
  agents["own-agent"] = {
    refresh: async () => {},
    current: () => ({ status: "idle", provider: "claude", cwd: PROJECT, workspaceId: "ws-a" }),
  };
  const only = await check("ws-a");
  assert.equal(only.length, 1, `named: ${only.join(" | ")}`);
  assert.match(only[0], /^.+, the room's Lead, is open in this workspace\.$/);
  const peers: TestSeat[] = [];
  for (let n = 0; n <= limits.archiveWarnedMost; n += 1) {
    const peer = await seat(`peer-warn-${n}`, "claude-peer", lead.agent.id, `[Peer] part ${n}`, PROJECT);
    openIn(peer, "ws-a");
    peers.push(peer);
  }
  const lines = await check("ws-a");
  assert.equal(lines.length, limits.archiveWarnedMost + 1);
  assert.ok(lines.slice(0, -1).every((line) => /, the room's (Lead|Peer), is open in this workspace\.$/.test(line)));
  assert.equal(lines.at(-1), "2 more seats of the room are open in this workspace.");
  for (const peer of peers) {
    (agents[peer.agent.id] as { current(): object | null }).current = () => null;
    await call("agent.archive.after", { agent: peer.agent, archivedAt: "2026-12-20T00:00:00Z" }, context);
  }
  assert.equal((await check("ws-a")).length, 1, "an archived seat was named");
  assert.deepEqual(await check("ws-none"), []);
  delete agents["own-agent"];
});

test("the check names nothing where the app's list of open seats fails or does not answer within its deadline, and answers by then", async () => {
  const list = client.agents.list;
  let asked = false;
  client.agents.list = () => ((asked = true), new Promise(() => {}));
  try {
    const answered = check("ws-a");
    await until("the list asked", () => asked);
    mock.timers.tick(limits.archiveCheckSeconds * 1000);
    assert.deepEqual(await answered, []);
    client.agents.list = () => Promise.reject(new Error("the daemon went away"));
    assert.deepEqual(await check("ws-a"), []);
  } finally {
    client.agents.list = list;
  }
});

test("the check names nothing once the daemon calls it off, before it starts or while the app's list has not answered", async () => {
  const list = client.agents.list;
  let asked = false;
  client.agents.list = () => ((asked = true), new Promise(() => {}));
  try {
    const called = new AbortController();
    called.abort();
    assert.deepEqual(await check("ws-a", called.signal), []);
    const later = new AbortController();
    const answered = check("ws-a", later.signal);
    await until("the list asked", () => asked);
    later.abort();
    assert.deepEqual(await answered, []);
  } finally {
    client.agents.list = list;
  }
});

test("the check names nothing for a workspace the room is letting go itself, until the app answers it", async () => {
  const workspaces = client.workspaces;
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let asked = false;
  client.workspaces = {
    ...workspaces,
    create: async () => ({ id: "ws-a", directory: join(PROJECT, "..", "warn-tree") }),
    archive: async (id: string) => {
      asked = true;
      await held;
      return { requestId: "r", workspaceId: id, archivedAt: "2026-12-20T00:00:00Z", error: null };
    },
  };
  try {
    const lead = seats[1];
    await lead.call("seatwork_worktree", { do: "make", name: "warned" });
    const letting = lead.call("seatwork_worktree", { do: "done", name: "warned", discard: true });
    await until("the room's archive asked", () => asked);
    assert.deepEqual(await check("ws-a"), [], "the room warned of a workspace it lets go itself");
    release();
    await letting;
    assert.equal((await check("ws-a")).length, 1, "the room's own archive answered, a person's is warned again");
  } finally {
    client.workspaces = workspaces;
  }
});

test("the check names nothing while the room stops, nor once it has stopped", async () => {
  const list = client.agents.list;
  let answer: (value: unknown) => void = () => {};
  client.agents.list = () => new Promise((resolve) => (answer = resolve));
  const answered = check("ws-a");
  const listed = list();
  const stopped = stop();
  answer(await listed);
  client.agents.list = list;
  assert.deepEqual(await answered, [], "a room stopping named its seats");
  await stopped;
});

test("the check never waits on the room's start: while a new instance of the plugin brings the room up from files of another version, it names nothing", async () => {
  const file = join(ROOM_HOME, "setup.json");
  const laid = readFileSync(file, "utf8");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(laid), version: "0.0.1" }));
  const providers = client.providers;
  let reached = false;
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  client.providers = {
    ...providers,
    waitForReady: async () => {
      reached = true;
      await held;
      return { entries: [] };
    },
  };
  try {
    const restarted = restart();
    await until("the room's start reads the app's providers", () => reached);
    let named: string[] | null = null;
    void check("ws-a").then((lines) => (named = lines));
    await until("the check answered while the start is held", () => named !== null);
    assert.deepEqual(named, []);
    release();
    await restarted;
  } finally {
    release();
    client.providers = providers;
    writeFileSync(file, laid);
  }
});
