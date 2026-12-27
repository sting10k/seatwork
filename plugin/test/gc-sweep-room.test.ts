import { deferred, PROJECT, ROOM_HOME } from "./support/room";
import { until } from "./support/until";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { editPolicy, pluginRoom } from "./support/plugin";
import { parserRepo, turnOf, type TestSeat } from "./support/seats";
import { startsNoted } from "./support/start";
import { ahead, fill, KEEP_MS } from "./support/scratch";
import { KEEP_LOG_DAYS } from "../server/gc";
import { stamp } from "../server/stamp";
import { SEAT_TMP_DIR } from "../server/paths";

/** The room's sweep of closed seats' folders, as the plugin runs it: a seat that opens meanwhile, and a restart in the middle of a delete. */

const OLD = new Date(Date.now() - (KEEP_LOG_DAYS + 1) * 86_400_000);
const POLL_MS = 10;

/** Waits for a file-system claim with a short pause between checks so polling yields to asynchronous deletes. */
function untilFs(what: string, holds: () => boolean): Promise<void> {
  return until(what, async () => {
    if (holds()) return true;
    await sleep(POLL_MS);
    return false;
  });
}

/** How many entries sit directly in `dir`, none when it is gone. */
function entryCount(dir: string): number {
  try {
    return readdirSync(dir).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

/** The app opens a seat, for the first time or again; the temporary folder the room gives it. */
async function opens(agentId: string): Promise<string> {
  const request = {
    agentId,
    workspaceId: null,
    provider: "claude-peer",
    cwd: PROJECT,
    reason: "resume",
    purpose: "interactive",
    env: {},
  };
  const opened = (await call("agent.open.before", { request }, context)) as { env: Record<string, string> };
  archives.delete(agentId);
  return opened.env.TMPDIR;
}

/** The app archives a seat `ms` ago and tells the room. */
const closes = (agentId: string, ms = KEEP_MS): Promise<unknown> =>
  ahead(-ms, () => {
    const archivedAt = new Date().toISOString();
    archives.set(agentId, archivedAt);
    const agent = { id: agentId, parentAgentId: null, provider: "claude-peer", cwd: PROJECT, title: null };
    return call("agent.archive.after", { agent, archivedAt }, context);
  });

/** The temporary folder of a seat opened and closed for its keep, of `files` small files. */
async function leftFolder(agentId: string, files: number): Promise<string> {
  const dir = await opens(agentId);
  fill(dir, files);
  await closes(agentId);
  return dir;
}

/** How many files lie under `dir`, none when it is gone; counted again where a folder went while they were counted. */
function filesUnder(dir: string): number {
  for (;;)
    try {
      if (!existsSync(dir)) return 0;
      return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).length;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
}

const archives = new Map<string, string>();
const { agents, call, client, context, handsIn, restart, rotatable, seat, stop, turnEnds } = pluginRoom([
  "claude-supervisor",
  "claude-lead",
  "claude-peer",
]);
const handles = client.agents.ref;
client.agents.ref = (id: string) =>
  archives.has(id)
    ? { refresh: async () => {}, current: () => ({ id, status: "closed", archivedAt: archives.get(id) }) }
    : handles(id);

const clean = async () => ((await call("rpc room.clean", {}, context)) as { lines: string[] }).lines;

/** Restarts the plugin and drains its start-up file sweep, so a test intercepts only its own clean-up calls. */
async function ready(): Promise<void> {
  const orig = client.agents.list;
  const listed = deferred();
  client.agents.list = async () => {
    client.agents.list = orig;
    listed.resolve();
    return orig();
  };
  await restart();
  await listed.promise;
  await clean();
}

/** An old archived seat record in `registry-log.jsonl`, written for a clean-up test to leave untouched or trim; its text. */
function oldSeatLog(): string {
  const text =
    JSON.stringify({
      agentId: "old-seat-1",
      role: "peer",
      provider: "claude-peer",
      cwd: PROJECT,
      at: OLD.toISOString(),
      archived: OLD.toISOString(),
    }) +
    "\n" +
    JSON.stringify({
      agentId: "old-seat-2",
      role: "peer",
      provider: "claude-peer",
      cwd: PROJECT,
      at: OLD.toISOString(),
      archived: OLD.toISOString(),
    }) +
    "\n";
  writeFileSync(join(ROOM_HOME, "registry-log.jsonl"), text);
  return text;
}

test("a seat that opens while the room's clean-up deletes another's folder keeps its own temporary folder", async () => {
  const first = await leftFolder("a0000000-1", 2_000);
  const again = await leftFolder("b1111111-1", 1);
  const cleaning = clean();
  const settled = cleaning.catch(() => undefined);
  let ok = false;
  try {
    await untilFs("the deletion of the first folder", () => !existsSync(first));
    // the app opens the seat again, as it does an archived one for a send
    assert.equal(await opens("b1111111-1"), again);
    await cleaning;
    assert.equal(filesUnder(again), 1, "the folder of the seat that opened went");
    assert.deepEqual(readdirSync(SEAT_TMP_DIR), ["b1111111"]);
    ok = true;
  } finally {
    if (!ok) await stop();
    await settled;
  }
});

test("a restart of the plugin in the middle of a delete ends it, and the restarted room's clean-up deletes what it left, not what its seat, open again, made since", async () => {
  const tree = await leftFolder("c2222222-1", 5_000);
  const cleaning = clean().catch(() => []);
  let ok = false;
  try {
    await untilFs("the deletion of the folder", () => !existsSync(tree));
    await restart();
    const aside = readdirSync(SEAT_TMP_DIR).filter((name) => name !== "b1111111");
    assert.equal(aside.length, 1, `the folder is not set aside: ${aside.join(", ")}`);
    const kept = filesUnder(join(SEAT_TMP_DIR, aside[0]));
    assert.ok(kept > 0, "the delete ran to its end before the restart");
    // no call of the stopped room is under way: its walk would take files on
    await readdir(join(SEAT_TMP_DIR, aside[0]), { recursive: true });
    assert.equal(filesUnder(join(SEAT_TMP_DIR, aside[0])), kept, "a delete went on after the restart");
    await cleaning;
    fill(await opens("c2222222-1"), 3);
    await clean();
    assert.ok(!readdirSync(SEAT_TMP_DIR).includes(aside[0]), "what the cut delete left stayed");
    assert.equal(filesUnder(tree), 3, "what the seat made since went");
    ok = true;
  } finally {
    if (!ok) await stop();
    await cleaning;
  }
});

/** A Peer whose hand-in no verdict judged, with a file in its temporary folder, its Lead, and the Lead's Supervisor. */
async function unjudged(name: string, writer: string) {
  const repo = parserRepo(name);
  const sup = await seat(`sup-${name}`, "claude-supervisor", null, `[Supervisor] ${name}`, repo);
  const lead = await seat(`lead-${name}`, "claude-lead", sup.agent.id, `[Lead] ${name}`, repo);
  const peer = await seat(writer, "claude-peer", lead.agent.id, `[Peer] ${name}`, repo);
  await startsNoted(lead.agent.id, peer.agent.id);
  const dir = join(SEAT_TMP_DIR, writer.slice(0, 8));
  fill(dir, 1);
  await handsIn(peer, "abc1: one more constant.", repo);
  return { repo, sup, lead, peer, dir };
}

/** The app archives a seat of the room `ms` ago, and lists it no more. */
async function gone(who: TestSeat, ms?: number): Promise<void> {
  delete agents[who.agent.id];
  await closes(who.agent.id, ms);
}

/** The room replaces `who`, as `asker` asks; the successor, `who` left for the test to archive. */
async function replaced(asker: TestSeat, who: TestSeat, repo: string): Promise<TestSeat> {
  const successor = rotatable(who, repo);
  await asker.call("seatwork_rotate", { agent_id: who.agent.id });
  await turnEnds(who, "HANDOFF\nCURRENT TASK: the parser\nPROGRESS: a hand-in waits\nBLOCKERS: none");
  return successor() ?? assert.fail(`${who.agent.id} was not replaced`);
}

/** Whether a folder still stands after a clean-up of the room. */
async function staysPast(dir: string): Promise<boolean> {
  await clean();
  return existsSync(dir);
}

test("a closed writer's folder stays while its hand-in has no verdict and its Owner is open, at rest or in a turn, and goes once its Owner is archived too", async () => {
  const { lead, peer, dir } = await unjudged("hands", "d3333333-1");
  await gone(peer);
  assert.equal(await staysPast(dir), true, "its Owner at rest may still judge it");
  const turn = turnOf("hands-turn");
  await call("agent.turn.before", { agent: lead.agent, turnId: turn.id, turn }, context);
  assert.equal(await staysPast(dir), true, "its Owner in a turn may still judge it");
  await gone(lead);
  assert.equal(await staysPast(dir), false, "no open seat may judge it");
});

test("a closed writer's folder stays while a successor of its archived Owner is open, though the writer closed before the Owner was replaced", async () => {
  const { repo, sup, lead, peer, dir } = await unjudged("owner-replaced", "f5555555-1");
  await gone(peer);
  const next = await replaced(sup, lead, repo);
  await gone(lead);
  assert.equal(await staysPast(dir), true, "the Owner's successor may still judge it");
  await gone(next);
  assert.equal(await staysPast(dir), false, "no open seat may judge it");
});

test("a closed writer's folder stays while the room could not read whole which task its Owner's successor took over, and goes at the next start that reads it whole, the successor archived", async () => {
  const { repo, sup, lead, peer, dir } = await unjudged("keys-lost", "d9999999-1");
  const next = await replaced(sup, lead, repo);
  const keys = join(ROOM_HOME, "task-keys.json");
  const startsOn = async (text: string | null, ...closed: TestSeat[]) => {
    await restart(() => text !== null && writeFileSync(keys, text));
    // the stand-in app opens each seat again at a restart, the archived ones too
    for (const who of closed) await gone(who);
  };
  await startsOn("{ not json", peer, lead);
  assert.equal(await staysPast(dir), true, "the Owner's successor, its task lost with the file, may still judge it");
  const other = { key: "first", before: ["first"] };
  await startsOn(JSON.stringify({ [next.agent.id]: 1, other }), peer, lead);
  assert.equal(await staysPast(dir), true, "the Owner's successor, its task lost with its entry, may still judge it");
  await startsOn(null, peer, lead, next);
  assert.equal(await staysPast(dir), false, "no open seat may judge it");
});

test("a replaced writer's folder stays while its successor is open under an archived Owner, as the seat that adopts the successor may judge its hand-in", async () => {
  const { repo, lead, peer, dir } = await unjudged("writer-replaced", "a6666666-1");
  const next = await replaced(lead, peer, repo);
  await gone(peer);
  await gone(lead);
  assert.equal(await staysPast(dir), true, "the seat that adopts the successor may still judge it");
  await gone(next);
  assert.equal(await staysPast(dir), false, "no open seat may judge it");
});

test("a closed writer's folder stays while the app lists its Owner, though the room lost its record of seats", async () => {
  const { lead, peer, dir } = await unjudged("record-lost", "b7777777-1");
  const turn = turnOf("record-lost-turn");
  await call("agent.turn.before", { agent: lead.agent, turnId: turn.id, turn }, context);
  await restart(() => rmSync(join(ROOM_HOME, "registry-log.jsonl")));
  await gone(peer);
  assert.equal(await staysPast(dir), true, "the Owner the app lists may still judge it");
  await gone(lead);
  assert.equal(await staysPast(dir), false, "no open seat may judge it");
});

test("the policy's floor of free space takes a closed seat's folder before its keep, an unjudged writer's only once its Owner is archived too", async () => {
  const dir = await opens("e4444444-1");
  fill(dir, 1);
  await closes("e4444444-1", 60_000);
  const writer = await unjudged("floor", "c8888888-1");
  await clean();
  assert.equal(filesUnder(dir), 1);
  const volume = statfsSync(SEAT_TMP_DIR);
  editPolicy((policy) => (policy.gc.scratchFreeFloorGiB = (2 * volume.bavail * volume.bsize) / 2 ** 30));
  await restart();
  await gone(writer.peer, 60_000);
  await clean();
  assert.equal(existsSync(dir), false);
  assert.equal(existsSync(writer.dir), true, "its Owner may still judge it");
  await gone(writer.lead, 60_000);
  assert.equal(await staysPast(writer.dir), false, "no open seat may judge it");
});

test("the plugin's stop ends the file sweep's delete under way, and leaves the rest of the tree for a later sweep", async () => {
  const removed = join(
    ROOM_HOME,
    "..",
    `${basename(ROOM_HOME)}.removed-${stamp(new Date(Date.now() - 400 * 86_400_000))}`,
  );
  for (let index = 0; index < 5_000; index += 1) {
    const folder = join(removed, `part${Math.floor(index / 50)}`);
    if (index % 50 === 0) mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `file${index}`), "x");
  }
  const cleaning = clean().catch(() => []);
  try {
    await untilFs("the deletion of the removed room home", () => entryCount(removed) < 100);
    await stop();
    const kept = filesUnder(removed);
    assert.ok(kept > 0, "the delete ran to its end before the stop");
    // no call of the stopped plugin is under way: its walk would take files on
    await readdir(removed, { recursive: true });
    assert.equal(filesUnder(removed), kept, "a delete went on after the stop");
    await cleaning;
  } finally {
    await stop();
    await cleaning;
    rmSync(removed, { recursive: true, force: true });
  }
});

test("the plugin's stop waits for an in-flight room clean-up pass and starts no file sweep after it", async () => {
  await ready();
  const logBefore = oldSeatLog();
  const origList = client.agents.list;
  const inRoomPass = deferred();
  const releaseRoomPass = deferred();
  let listCalls = 0;
  client.agents.list = async () => {
    listCalls += 1;
    if (listCalls === 1) {
      inRoomPass.resolve();
      await releaseRoomPass.promise;
    }
    return origList();
  };
  try {
    const cleaning = clean().catch(() => []);
    await inRoomPass.promise;

    let stopped = false;
    const stopping = stop().then(() => void (stopped = true));
    await sleep(80);
    assert.equal(stopped, false, "the plugin's stop returned before the room's clean-up pass ended");

    releaseRoomPass.resolve();
    await stopping;
    await cleaning;
    assert.equal(listCalls, 1, "clean started a file sweep after stop began");
    assert.equal(
      readFileSync(join(ROOM_HOME, "registry-log.jsonl"), "utf8"),
      logBefore,
      "a post-stop file sweep rewrote registry-log.jsonl",
    );
    // a clean-up asked after stop starts neither a room pass nor a file sweep
    assert.deepEqual(await clean(), []);
    assert.equal(listCalls, 1, "clean started new work after stop");
  } finally {
    releaseRoomPass.resolve();
    client.agents.list = origList;
  }
});

test("the plugin's stop waits for an in-flight file sweep, makes no further config read and leaves registry-log untouched", async () => {
  await ready();
  const logBefore = oldSeatLog();
  const origList = client.agents.list;
  const origConfig = client.config.get;
  const inFileSweep = deferred();
  const releaseFileSweep = deferred();
  let listCalls = 0;
  let stopStarted = false;
  let configCallsAfterStop = 0;
  client.agents.list = async () => {
    listCalls += 1;
    if (listCalls === 2) {
      inFileSweep.resolve();
      await releaseFileSweep.promise;
    }
    return origList();
  };
  client.config.get = async () => {
    if (stopStarted) configCallsAfterStop += 1;
    return origConfig();
  };
  try {
    const cleaning = clean().catch(() => []);
    await inFileSweep.promise;

    let stopped = false;
    stopStarted = true;
    const stopping = stop().then(() => void (stopped = true));
    await sleep(80);
    assert.equal(stopped, false, "the plugin's stop returned before the file sweep ended");

    releaseFileSweep.resolve();
    await stopping;
    await cleaning;
    // close() reads config once in leaveIfRemoved(); seatsListed() must not add its post-live config read after abort
    assert.equal(configCallsAfterStop, 1, "seatsListed read config again after stop aborted the file sweep");
    assert.equal(
      readFileSync(join(ROOM_HOME, "registry-log.jsonl"), "utf8"),
      logBefore,
      "the aborted file sweep rewrote registry-log.jsonl",
    );
  } finally {
    releaseFileSweep.resolve();
    client.agents.list = origList;
    client.config.get = origConfig;
  }
});
