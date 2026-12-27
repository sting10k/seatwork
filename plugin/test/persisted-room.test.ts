import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { OperationsStore } from "../server/operations/store";
import { OPERATIONS_DIR } from "../server/paths";
import { pluginRoom } from "./support/plugin";

/** Every file the room keeps across restarts, damaged while no room ran: the next start sets each aside and its operator hears of each, those read before the room's operations stand among them. */

const FILES = [
  "finishes.json",
  "finishes-at-work.json",
  "finishes-left.json",
  "heard-turns.json",
  "recovery.json",
  "owed.json",
  "task-keys.json",
  "rounds.json",
  "seat-rounds.json",
  "rotations.json",
  "acceptance/controls.json",
  "mail/tasks.json",
  "mail/wakes.json",
  "mail/adoptions.json",
  "projects/torn/mail/wakeups.json",
].map((name) => join(ROOM_HOME, name));

/** Damages every file, and loses the project's mail store, so its wake-ups are read back from their copy. */
function damage(text: string): void {
  for (const file of FILES) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  const mail = dirname(FILES.at(-1)!);
  for (const name of readdirSync(mail)) if (name.startsWith("mail.db")) rmSync(join(mail, name));
  writeFileSync(join(mail, ".gitignore"), "*\n");
}

const { call, context, restart } = pluginRoom(["claude-supervisor", "claude-lead", "claude-peer"], {
  before: () => {
    registerProject(join(PROJECT, "..", "torn"), "torn");
    damage("{ not json");
  },
});

/** The texts set aside beside a file. */
const asideOf = (file: string): string[] =>
  readdirSync(dirname(file))
    .filter((name) => name.startsWith(`${basename(file)}.corrupt-`))
    .map((name) => readFileSync(join(dirname(file), name), "utf8"));

/** How often each file's damage came to the room's operator, by the file. */
function told(): Record<string, number> {
  const store = new OperationsStore(OPERATIONS_DIR, 5000);
  try {
    const incidents = store.incidents("", 100).filter((one) => one.line.includes(" was damaged "));
    for (const { line } of incidents) assert.ok(!line.includes(ROOM_HOME), line);
    return Object.fromEntries(incidents.map((one) => [/[\w-]+\.json/.exec(one.line)![0], one.count]));
  } finally {
    store.close();
  }
}

test("a start sets every damaged file aside and raises an incident for each", async () => {
  const each = (count: number) => Object.fromEntries(FILES.map((file) => [basename(file), count]));
  await call("rpc room.clean", {}, context);
  for (const file of FILES) assert.deepEqual(asideOf(file), ["{ not json"], file);
  assert.deepEqual(told(), each(1));
  await restart(() => damage("null"));
  await call("rpc room.clean", {}, context);
  for (const file of FILES) assert.ok(asideOf(file).includes("null"), file);
  assert.deepEqual(told(), each(2));
});
