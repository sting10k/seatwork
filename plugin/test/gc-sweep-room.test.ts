import { PROJECT, ROOM_HOME } from "./support/room";
import { until } from "./support/until";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { KEEP_LOG_DAYS, stamp } from "../server/gc";
import { SEAT_TMP_DIR } from "../server/paths";

/** The room's sweep of closed seats' folders, as the plugin runs it: a seat that opens meanwhile, and a restart in the middle of a delete. */

const OLD = new Date(Date.now() - (KEEP_LOG_DAYS + 1) * 86_400_000);

/** A closed seat's temporary folder of `files` small files, dated before the keep. */
function leftFolder(name: string, files: number): string {
  const dir = join(SEAT_TMP_DIR, name);
  for (let index = 0; index < files; index += 1) {
    const folder = join(dir, `part${Math.floor(index / 50)}`);
    if (index % 50 === 0) mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `file${index}`), "x");
  }
  utimesSync(dir, OLD, OLD);
  return dir;
}

/** How many files lie under `dir`, none when it is gone; counted again where a folder went while they were counted. */
function filesUnder(dir: string): number {
  for (;;)
    try {
      if (!existsSync(dir)) return 0;
      return (readdirSync(dir, { recursive: true }) as string[]).filter((path) =>
        statSync(join(dir, path), { throwIfNoEntry: false })?.isFile(),
      ).length;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
}

const { call, context, restart, stop } = pluginRoom(["claude-lead", "claude-peer"]);

const clean = async () => ((await call("rpc room.clean", {}, context)) as { lines: string[] }).lines;

test("a seat that opens while the room's clean-up deletes another's folder keeps its own temporary folder", async () => {
  const first = leftFolder("a0000000", 2_000);
  const again = leftFolder("b1111111", 1);
  const cleaning = clean();
  await until("the deletion of the first folder", () => !existsSync(first));
  // the app opens the seat again, as it does an archived one for a send
  await call(
    "agent.open.before",
    {
      request: {
        agentId: "b1111111-listed-again",
        workspaceId: null,
        provider: "claude-peer",
        cwd: PROJECT,
        reason: "resume",
        purpose: "interactive",
        env: {},
      },
    },
    context,
  );
  await cleaning;
  assert.equal(filesUnder(again), 1, "the folder of the seat that opened went");
  assert.deepEqual(readdirSync(SEAT_TMP_DIR), ["b1111111"]);
});

test("a restart of the plugin in the middle of a delete ends it, and the restarted room's clean-up deletes what it left", async () => {
  const tree = leftFolder("c2222222", 5_000);
  const cleaning = clean().catch(() => []);
  await until("the deletion of the folder", () => !existsSync(tree));
  await restart();
  const aside = readdirSync(SEAT_TMP_DIR).filter((name) => name !== "b1111111");
  assert.equal(aside.length, 1, `the folder is not set aside: ${aside.join(", ")}`);
  const kept = filesUnder(join(SEAT_TMP_DIR, aside[0]));
  assert.ok(kept > 0, "the delete ran to its end before the restart");
  // no call of the stopped room is under way: its walk would take files on
  await readdir(join(SEAT_TMP_DIR, aside[0]), { recursive: true });
  assert.equal(filesUnder(join(SEAT_TMP_DIR, aside[0])), kept, "a delete went on after the restart");
  await cleaning;
  // what the cut delete left was written to last now, not before the keep
  utimesSync(join(SEAT_TMP_DIR, aside[0]), new Date(), new Date());
  await clean();
  assert.ok(!readdirSync(SEAT_TMP_DIR).includes(aside[0]), "what the cut delete left stayed");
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
  await until("the deletion of the removed room home", () => filesUnder(removed) < 5_000);
  await stop();
  const kept = filesUnder(removed);
  assert.ok(kept > 0, "the delete ran to its end before the stop");
  // no call of the stopped plugin is under way: its walk would take files on
  await readdir(removed, { recursive: true });
  assert.equal(filesUnder(removed), kept, "a delete went on after the stop");
  await cleaning;
});
