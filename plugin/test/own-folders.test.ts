import { ROOM_HOME, USER_HOME } from "./support/room";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { roomHomeOf } from "../server/paths";
import { programFile } from "../server/programs";
import { sweepRuntimes } from "../server/gc";
import { moveSession } from "../server/paseo/setup/leave";
import { removeRoomProject } from "../server/paseo/room-project";

/** The room deletes and moves only inside its own folders, whatever a setting, a file or a commit names, on Windows as elsewhere. */

const base = join(ROOM_HOME, "..");

test("a room home that is relative, a drive or share root, the user's home or above it stops the plugin as it loads", () => {
  const winHome = "C:\\Users\\ann";
  const onWin = (dir: string) => roomHomeOf({ SEATWORK_ROOM_HOME: dir }, winHome, "win32");
  for (const dir of [
    "D:\\",
    "D:",
    "D:/",
    "d:\\.",
    "D:foo",
    "seatwork",
    ".\\room",
    "\\seatwork",
    "\\\\nas\\share",
    "\\\\nas\\share\\",
  ])
    assert.throws(() => onWin(dir), /seatwork: .*room home/, dir);
  for (const dir of ["C:\\Users\\ann", "c:\\users\\ANN\\", "C:\\Users", "C:\\Users\\ann\\..", "C:\\"])
    assert.throws(() => onWin(dir), /seatwork: .*room home/, dir);
  assert.equal(onWin("D:\\seatwork"), "D:\\seatwork");
  assert.equal(onWin("\\\\nas\\share\\seatwork\\"), "\\\\nas\\share\\seatwork");
  assert.equal(roomHomeOf({}, winHome, "win32"), "C:\\Users\\ann\\.config\\seatwork");

  const onLinux = (dir: string) => roomHomeOf({ SEATWORK_ROOM_HOME: dir }, "/home/ann", "linux");
  for (const dir of ["/", "/home", "/home/ann", "/home/ann/", "/home/ann/x/..", "seatwork", "./room", "~/seatwork"])
    assert.throws(() => onLinux(dir), /seatwork: .*room home/, dir);
  assert.equal(onLinux("/srv/seatwork/"), "/srv/seatwork");
  assert.equal(onLinux("  "), "/home/ann/.config/seatwork");
  assert.equal(roomHomeOf({}, "/home/ann", "darwin"), "/home/ann/.config/seatwork");

  // the throwaway homes the tests run in pass, so the suite is the room as it loads
  assert.equal(roomHomeOf(process.env, homedir(), process.platform), ROOM_HOME);
  assert.equal(homedir(), USER_HOME);
});

test("on Windows the room runs git and tar by their path on PATH, never a program of the folder it runs in", () => {
  const tools = "C:\\Program Files\\Git\\cmd";
  const project = "C:\\work\\shop";
  const there = new Set([`${tools}\\git.exe`, `${project}\\git.exe`, `${project}\\tar.exe`, "git.exe"]);
  const machine = (PATH: string) => ({
    platform: "win32" as const,
    env: { Path: PATH },
    runnable: (file: string) => there.has(file),
  });
  assert.equal(programFile("git", machine(`${tools};C:\\Windows\\System32`)), `${tools}\\git.exe`);
  assert.throws(() => programFile("tar", machine(tools)), /tar is not on PATH/);
  assert.throws(() => programFile("git", machine(`.;${tools}`)), /git is not on PATH/);
  assert.equal(programFile("git", { ...machine(""), platform: "linux" }), "git");
});

test("GC clears a seat's home by names of the home itself, not a name through a folder that links elsewhere", async () => {
  const runtimes = join(ROOM_HOME, "runtimes-linked");
  const shared = join(base, "shared-rules");
  mkdirSync(join(shared, "x"), { recursive: true });
  writeFileSync(join(shared, "x", "kept.md"), "mine");
  mkdirSync(join(runtimes, "codex", "lens"), { recursive: true });
  symlinkSync(shared, join(runtimes, "codex", "lens", "rules"));
  const done = await sweepRuntimes(
    runtimes,
    () => new Set(),
    { codex: { rebuilt: ["rules/x", "rules\\x"], sessions: ["rules/x"] } },
    new AbortController().signal,
  );
  assert.deepEqual(done, []);
  assert.ok(existsSync(join(shared, "x", "kept.md")));
});

test("leaving moves only a Claude session by an id of its own shape, never a folder its id climbs to", () => {
  const claude = process.env.CLAUDE_CONFIG_DIR!;
  const cwd = join(base, "project");
  const from = join(claude, "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(from, { recursive: true });
  writeFileSync(join(from, "keep.jsonl"), "{}");
  mkdirSync(join(claude, "victim"), { recursive: true });
  writeFileSync(join(claude, "victim.jsonl"), "{}");
  const into = join(ROOM_HOME, "claude-sessions");
  for (const session of ["../../victim", "..", "a/b", "a\\b", "x".repeat(129)])
    assert.equal(moveSession(cwd, session, into), false, session);
  assert.ok(existsSync(join(claude, "victim")) && existsSync(join(claude, "victim.jsonl")));

  const id = "0f3c2a1e-9d4b-4c5e-8f7a-1b2c3d4e5f60";
  writeFileSync(join(from, `${id}.jsonl`), "{}");
  assert.equal(moveSession(cwd, id, into), true);
  assert.ok(!existsSync(join(from, `${id}.jsonl`)));
});

test("Remove deletes from Paseo only a room project that lies in the room home, whatever projects.json names", async () => {
  const mine = join(base, "project");
  writeFileSync(join(ROOM_HOME, "projects.json"), JSON.stringify({ roomProject: mine, projects: [] }));
  const removed: string[] = [];
  const paseo = {
    projects: {
      list: async () => ({ projects: [{ projectId: "prj_mine", projectRootPath: mine }] }),
      remove: async (id: string) => void removed.push(id),
    },
  };
  try {
    assert.match(String(await removeRoomProject(paseo as never)), /outside the room home/);
    assert.deepEqual(removed, [], "the owner's project was deleted from Paseo");
  } finally {
    rmSync(join(ROOM_HOME, "projects.json"));
  }
});
