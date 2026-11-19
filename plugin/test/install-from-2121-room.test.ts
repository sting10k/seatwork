import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { AcceptanceStore, databaseIn } from "../server/acceptance/store";
import { claudePlugin } from "../server/hook/hooks";
import { claudeRoleDir } from "../server/orchestration/runtimes";
import { ACCEPTANCE_DIR, HOOK_DIR } from "../server/paths";
import { pluginRoom } from "./support/plugin";
import { PLUGIN_DIR, registerProject, ROOM_HOME } from "./support/room";
import { parserRepo, turnOf, type TestSeat } from "./support/seats";

/** A room home as 2.12.1 left it, started by the plugin at this version: its files and policy brought up before the room reads them, its record of work handed in carried from the district's earlier name, the folder of that name left as it was, and a Claude role's hook link moved to the hook's own folder. */

const EARLIER = "2.12.1";
const OLD_DIR = join(ROOM_HOME, "safety");
const OLD = join(OLD_DIR, "safety.db");
const TABLES = ["seats", "handins", "accepts", "schema_history"];
const SHIPPED = JSON.parse(readFileSync(join(PLUGIN_DIR, "paseo", "policy.json"), "utf8"));
const VERSION = JSON.parse(readFileSync(join(PLUGIN_DIR, "package.json"), "utf8")).version;

let folder = "";
let kept = "";
let before: Record<string, string> = {};

/** The policy as 2.12.1 shipped it, as far as this release's differs from it: a safety block, and neither hook nor acceptance. */
function policyOf2121(policy: Record<string, any>): Record<string, any> {
  const { hook: _hook, acceptance: _acceptance, ...rest } = policy;
  return { ...rest, safety: { $comment: "The room's safety district.", mode: "on" } };
}

/** The version the room home's setup.json says set its files up. */
const filedVersion = (): string => JSON.parse(readFileSync(join(ROOM_HOME, "setup.json"), "utf8")).version;

/** Every row of the record's tables in the store at `file`, as text. */
function record(file: string): string {
  const store = new DatabaseSync(file, { readOnly: true });
  try {
    return JSON.stringify(TABLES.map((table) => store.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()));
  } finally {
    store.close();
  }
}

/** What lies under the old store's folder, each file by the hash of its bytes. */
function oldFolder(): Record<string, string> {
  return Object.fromEntries(
    readdirSync(OLD_DIR, { recursive: true })
      .map(String)
      .filter((name) => statSync(join(OLD_DIR, name)).isFile())
      .map((name) => [
        name,
        createHash("sha256")
          .update(readFileSync(join(OLD_DIR, name)))
          .digest("hex"),
      ]),
  );
}

/** The room home as 2.12.1 left it, in place of what the plugin's first start laid: its setup and policy, its store under the old name with a Lead's and a Peer's starts, the Peer's open hand-in and an earlier ACCEPT, some in the write-ahead log alone, Claude's hook folder under the old name and the Lead role's link to it. */
function as2121(): void {
  for (const laidByThisRelease of [HOOK_DIR, ACCEPTANCE_DIR])
    rmSync(laidByThisRelease, { recursive: true, force: true });
  folder = parserRepo("installed");
  registerProject(folder, "installed");
  writeFileSync(join(ROOM_HOME, "setup.json"), JSON.stringify({ version: EARLIER }));
  const laid = JSON.parse(readFileSync(join(ROOM_HOME, "policy.json"), "utf8"));
  writeFileSync(join(ROOM_HOME, "policy.shipped.json"), JSON.stringify(policyOf2121(SHIPPED)));
  writeFileSync(join(ROOM_HOME, "policy.json"), JSON.stringify(policyOf2121(laid)));

  const made = join(ROOM_HOME, "earlier-store");
  const store = new AcceptanceStore(made, 1000);
  store.noteStart("lead-before", folder, "a1");
  store.noteStart("peer-before", folder, "b1");
  store.noteTurnHead("peer-before", "b1");
  store.noteTurnEnd("peer-before", "b2", true);
  store.handedUp({ task: "peer-before", report: 7, writer: "peer-before", owner: "lead-before" }, 50);
  store.noteAccept({ accepter: "lead-before", task: "peer-gone", writer: "peer-gone", base: "c1", head: "c2" });
  mkdirSync(OLD_DIR, { recursive: true });
  for (const suffix of ["", "-wal"]) copyFileSync(`${databaseIn(made)}${suffix}`, `${OLD}${suffix}`);
  store.close();
  kept = record(databaseIn(made));
  rmSync(made, { recursive: true, force: true });

  for (const [path, text] of Object.entries(claudePlugin())) {
    mkdirSync(dirname(join(OLD_DIR, "claude", path)), { recursive: true });
    writeFileSync(join(OLD_DIR, "claude", path), text);
  }
  const link = join(claudeRoleDir("lead"), "room-guard");
  rmSync(link, { force: true });
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(join(OLD_DIR, "claude"), link, "junction");
  before = oldFolder();
}

const room = pluginRoom(["claude-lead", "claude-peer"]);
const { call, context, endTurn, seat } = room;

/** A turn of `who` its Owner opens, in which `work` runs, and its end. */
async function turn(who: TestSeat, work: () => Promise<unknown>): Promise<void> {
  await call("agent.turn.before", { agent: who.agent, turnId: "t1", turn: turnOf("t1") }, context);
  await work();
  await endTurn(who, [{ type: "assistant_message", text: "Accepted." }], "t1");
}

test("a room home 2.12.1 left is started on this release: its policy brought up first, its record carried and judged, the old folder as it was, and a Claude seat's hook link on the hook's own folder", async () => {
  // the plugin stopped, the room home as 2.12.1 left it, and Paseo's config and providers, which bringing its files up reads for the plugin's folder and the agent CLIs ready, and writes the room's providers to
  await room.stop();
  as2121();
  room.client.config = {
    get: async () => ({ config: { plugins: { seatwork: { path: PLUGIN_DIR } }, providers: {}, agentProfiles: [] } }),
    patch: async () => {},
  };
  room.client.providers = { waitForReady: async () => ({ entries: [] }) };
  const said: string[] = [];
  const quiet = { log: console.log, error: console.error };
  console.log = console.error = (...line: unknown[]) => said.push(line.join(" "));
  try {
    await room.restart();
    // the plugin's start brings the files up on its own, before any seat is asked for, as the app asks once it is up
    for (let waited = 0; waited < 200 && filedVersion() !== VERSION; waited += 1)
      await new Promise((resolve) => setTimeout(resolve, 25));
  } finally {
    Object.assign(console, quiet);
  }
  assert.equal(filedVersion(), VERSION, said.join("\n"));
  const lead = await seat("lead-before", "claude-lead", null, "[Lead] installed", folder);
  const peer = await seat("peer-before", "claude-peer", lead.agent.id, "[Peer] installed", folder);

  const policy = JSON.parse(readFileSync(join(ROOM_HOME, "policy.json"), "utf8"));
  assert.deepEqual([policy.hook, policy.acceptance, "safety" in policy], [SHIPPED.hook, SHIPPED.acceptance, false]);

  const NEW = databaseIn(ACCEPTANCE_DIR);
  const carried = JSON.parse(record(NEW));
  const earlier = JSON.parse(kept);
  for (const [at, table] of TABLES.entries()) if (table !== "seats") assert.deepEqual(carried[at], earlier[at], table);
  const starts = (rows: { agent_id: string; start_head: string | null }[]) =>
    rows.map((row) => [row.agent_id, row.start_head]);
  assert.deepEqual(starts(carried[0]), starts(earlier[0]), "the seats' starts");

  await turn(lead, () =>
    lead.mail({ to: peer.agent.id, signal: "ACCEPT", subject: "the parser", body: "Read and ran it." }),
  );
  const store = new DatabaseSync(NEW, { readOnly: true });
  try {
    assert.deepEqual(
      store
        .prepare("SELECT verdict FROM handins WHERE writer = ?")
        .all("peer-before")
        .map((row) => row.verdict),
      ["accepted"],
    );
    assert.deepEqual(
      store
        .prepare("SELECT base, head FROM accepts WHERE writer = ?")
        .all("peer-before")
        .map((row) => [row.base, row.head]),
      [["b1", "b2"]],
    );
  } finally {
    store.close();
  }

  assert.deepEqual(oldFolder(), before);
  assert.equal(realpathSync(join(claudeRoleDir("lead"), "room-guard")), realpathSync(join(HOOK_DIR, "claude")));
});
