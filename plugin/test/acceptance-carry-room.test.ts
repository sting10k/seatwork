import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRequire } from "node:module";
import { test } from "node:test";
import { AcceptanceStore, databaseIn } from "../server/acceptance/store";
import { ACCEPTANCE_DIR } from "../server/paths";
import { pluginRoom } from "./support/plugin";
import { ROOM_HOME } from "./support/room";
import { projectFolder } from "./support/seats";

/** The record of work handed in, kept under the district's earlier name in `<room home>/safety/safety.db`, is carried once to `<room home>/acceptance/acceptance.db` at the room's first start on this release, the old file left as it was. */

const OLD_DIR = join(ROOM_HOME, "safety");
const OLD = join(OLD_DIR, "safety.db");
const NEW = databaseIn(ACCEPTANCE_DIR);
const TABLES = ["seats", "handins", "accepts", "schema_history"];

const { restart, seat, stop } = pluginRoom(["claude-lead", "claude-peer"]);

/** Every row of the record's tables in the store at `file`, as text. */
function record(file: string): string {
  const store = new DatabaseSync(file, { readOnly: true });
  try {
    return JSON.stringify(TABLES.map((table) => store.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()));
  } finally {
    store.close();
  }
}

/** What lies in the old store's folder, each file by the hash of its bytes. */
function oldFolder(): Record<string, string> {
  return Object.fromEntries(
    readdirSync(OLD_DIR).map((name) => [
      name,
      createHash("sha256")
        .update(readFileSync(join(OLD_DIR, name)))
        .digest("hex"),
    ]),
  );
}

const install = createRequire(__filename)("../../scripts/hotpatch/plan.cjs");
const VERSION = JSON.parse(readFileSync(join(__dirname, "..", "package.json"), "utf8")).version;

/** The plugin started again, with what the room writes while it starts, each line on its stream. */
async function restartLogged(): Promise<{ stream: "stdout" | "stderr"; text: string }[]> {
  const said: { stream: "stdout" | "stderr"; text: string }[] = [];
  const quiet = { log: console.log, error: console.error };
  console.log = (...line: unknown[]) => said.push({ stream: "stdout", text: line.join(" ") });
  console.error = (...line: unknown[]) => said.push({ stream: "stderr", text: line.join(" ") });
  try {
    await restart();
  } finally {
    Object.assign(console, quiet);
  }
  return said;
}

/** The seatwork errors an install's log check (the hot patch's and the switch's) counts in what the room wrote, as the daemon's log holds each line. */
const errorsSeen = (said: { stream: string; text: string }[]): string[] =>
  install.readLog(
    said.map(({ stream, text }) => JSON.stringify({ pluginId: "seatwork", stream, level: 30, message: text })),
    { from: null, to: VERSION },
  ).errors;

/** A store of an earlier release's room, under the old name, as a room stopped before its log was folded in leaves it: two seats, a hand-in and an ACCEPT, some of it in its write-ahead log alone; its record, as text. */
function earlierStore(): string {
  const made = join(ROOM_HOME, "earlier-store");
  rmSync(made, { recursive: true, force: true });
  const store = new AcceptanceStore(made, 1000);
  store.noteStart("lead-earlier", "/work/repo", "a1");
  store.noteStart("peer-earlier", "/work/repo-wt", "b1");
  store.noteTurnHead("peer-earlier", "b1");
  store.noteTurnEnd("peer-earlier", "b2", true);
  store.handedUp({ task: "peer-earlier", report: 7, writer: "peer-earlier", owner: "lead-earlier" }, 50);
  store.noteAccept({ accepter: "lead-earlier", task: "peer-earlier", writer: "peer-earlier", base: "b1", head: "b2" });
  rmSync(OLD_DIR, { recursive: true, force: true });
  mkdirSync(OLD_DIR, { recursive: true });
  for (const suffix of ["", "-wal"]) copyFileSync(`${databaseIn(made)}${suffix}`, `${OLD}${suffix}`);
  store.close();
  return record(databaseIn(made));
}

test("a room with no store under the old name starts its record empty, under its own name, and makes no folder of the old name", async () => {
  await seat("lead-fresh", "claude-lead", null, "[Lead] fresh", projectFolder("fresh"));
  assert.ok(existsSync(NEW));
  const store = new DatabaseSync(NEW, { readOnly: true });
  try {
    assert.deepEqual(
      ["handins", "accepts"].map(
        (table) => (store.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n,
      ),
      [0, 0],
    );
  } finally {
    store.close();
  }
  assert.ok(!existsSync(OLD_DIR));
});

test("a store under the old name that cannot be copied keeps the record shut, said with both files as an error an install's log check counts, and is left as it was", async () => {
  // the room is stopped first, as at an install: while it runs it holds its store open, and Windows removes no open file
  await stop();
  rmSync(ACCEPTANCE_DIR, { recursive: true, force: true });
  mkdirSync(OLD_DIR, { recursive: true });
  writeFileSync(OLD, "not a database, as a damaged file is not\n".repeat(200));
  const before = oldFolder();
  const said = await restartLogged();
  const folder = projectFolder("shut");
  const lead = await seat("lead-shut", "claude-lead", null, "[Lead] shut", folder);
  const peer = await seat("peer-shut", "claude-peer", lead.agent.id, "[Peer] shut", folder);
  const copy = await lead.call("seatwork_acceptance", { seat: peer.agent.id });
  assert.ok(!existsSync(NEW), "the record started on an empty store");
  assert.ok(copy.includes(OLD), copy);
  assert.deepEqual(oldFolder(), before);
  assert.ok(
    errorsSeen(said).some((line) => line.includes(OLD) && line.includes(NEW)),
    "no error an install counts names both files",
  );
});

test("a store under the old name is carried whole at the room's first start on the new one: every row of its record and the history of its layout, those in its write-ahead log too, the old file and its folder byte for byte as they were, and no error of it said", async () => {
  await stop();
  rmSync(ACCEPTANCE_DIR, { recursive: true, force: true });
  const kept = earlierStore();
  const before = oldFolder();
  assert.ok(Object.keys(before).includes("safety.db-wal"));
  const said = await restartLogged();
  assert.equal(record(NEW), kept);
  assert.deepEqual(
    errorsSeen(said).filter((line) => line.includes(OLD) || line.includes(NEW)),
    [],
  );
  assert.deepEqual(oldFolder(), before);
});

test("a second start copies nothing: the store under the new name is used, and the old one is not read", async () => {
  const kept = record(NEW);
  writeFileSync(OLD, "not a database any more\n");
  const said = await restartLogged();
  assert.equal(record(NEW), kept);
  assert.ok(!said.some(({ text }) => text.includes(OLD)), "the old store was read again");
});
