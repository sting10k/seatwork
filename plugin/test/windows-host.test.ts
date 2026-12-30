import { installRoom } from "./support/room";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { addSkill } from "../server/orchestration/local-skills";
import { findProgram, gitShell, launchOf, type Machine } from "../server/programs";
import { codexWindowsCommand } from "../server/hook/hooks";
import { claudeReadRules } from "../server/paseo/setup/plan";
import { exampleCwd, swapIn } from "../server/paseo/setup/room-home";
import { toTrash } from "../server/paseo/setup/trash";
import { HELD, renameRetrying } from "../server/persisted";
import { checkMovable, takeRoomOut } from "../server/paseo/setup/leave";
import type { PaseoApi } from "../server/paseo/api";
import { roomProjectDir } from "../server/orchestration/registry";
import { ACCEPTANCE_DIR, CONTROLS_DIR, ROOM_HOME } from "../server/paths";
import { Acceptance } from "../server/acceptance/index";
import { CONTROLS_BESIDE } from "../server/acceptance/copy";
import { git, repoWith } from "./support/git";
import { closeStoresUnder } from "../server/sqlite";
import { tempEnv } from "../server/room/room";
import { ownerPath } from "../shared/setup";

const base = process.env.SEATWORK_TEST_BASE!;

/** A Windows machine whose disk holds only `files`, with Windows' spelling of PATH. */
const windows = (path: string, files: string[], env: Record<string, string> = {}): Machine => ({
  platform: "win32",
  env: { Path: path, PATHEXT: ".COM;.EXE;.BAT;.CMD;.VBS;.JS", ComSpec: "C:\\Windows\\system32\\cmd.exe", ...env },
  runnable: (file) => files.includes(file),
});

const ON_WINDOWS = { skip: process.platform !== "win32" && "only Windows refuses to move a folder a program holds" };

/** Whether an fs error is Windows refusing a path a program holds. */
const isHeld = (error: NodeJS.ErrnoException) => HELD.has(error.code ?? "");

/** A program that holds `dir` until it ends: its working folder there, or with `watch` a watch on it, as Paseo watches a project; it ends after `forMs`, once `until` exists, or at `release`. */
async function hold(
  dir: string,
  how: { watch?: boolean; forMs?: number; until?: string } = {},
): Promise<{ ended: Promise<void>; release(): Promise<void> }> {
  const script = [
    "const fs = require('node:fs');",
    how.watch ? `fs.watch(${JSON.stringify(dir)});` : "",
    how.forMs === undefined ? "" : `setTimeout(() => process.exit(0), ${how.forMs});`,
    `setInterval(() => ${how.until ? `fs.existsSync(${JSON.stringify(how.until)}) && process.exit(0)` : "{}"}, 50);`,
    "process.stdout.write('held');",
  ].join("\n");
  const child = spawn(process.execPath, ["-e", script], {
    cwd: how.watch ? base : dir,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  await new Promise<void>((resolve, reject) => {
    child.stdout.once("data", () => resolve());
    child.once("exit", () => reject(new Error(`the program holding ${dir} ended before it held it`)));
  });
  return { ended, release: async () => void (child.kill(), await ended) };
}

test("on Windows the pi CLI is found by PATHEXT, an .exe before a .cmd in the same folder, never the bare sh shim npm leaves", () => {
  const npm = "C:\\Users\\x\\AppData\\Roaming\\npm";
  const shims = [`${npm}\\paseo`, `${npm}\\paseo.cmd`, `${npm}\\pi`, `${npm}\\pi.cmd`];
  assert.equal(findProgram("pi", windows(`C:\\Windows;${npm}`, shims)), `${npm}\\pi.cmd`);
  assert.equal(findProgram("pi", windows(`"${npm}";C:\\Windows`, shims)), `${npm}\\pi.cmd`);
  assert.equal(findProgram("pi", windows(`${npm}`, [...shims, `${npm}\\pi.exe`])), `${npm}\\pi.exe`);
  assert.equal(findProgram("pi", windows("C:\\Windows", shims)), null);
  const posix: Machine = { platform: "linux", env: { PATH: "/a:/b" }, runnable: (f) => f === "/b/pi" };
  assert.equal(findProgram("pi", posix), "/b/pi");
});

test("a Windows .cmd starts through cmd.exe with every word quoted for cmd and for the shim's %*; elsewhere a program starts as it is", () => {
  const machine = windows("", []);
  const launch = launchOf("C:\\Program Files\\nodejs\\paseo.cmd", ["agent", "a b&c", 'say "hi"\\'], machine);
  assert.equal(launch.file, "C:\\Windows\\system32\\cmd.exe");
  assert.deepEqual(launch.args, [
    "/d",
    "/s",
    "/c",
    '"C:\\Program^ Files\\nodejs\\paseo.cmd ^^^"agent^^^" ^^^"a^^^ b^^^&c^^^" ^^^"say^^^ \\^^^"hi\\^^^"\\\\^^^""',
  ]);
  assert.equal(launch.options.windowsVerbatimArguments, true);
  assert.throws(() => launchOf("C:\\npm\\pi.cmd", ["two\nlines"], machine), /cannot pass/);
  assert.deepEqual(launchOf("C:\\npm\\pi.exe", ["--version"], machine), {
    file: "C:\\npm\\pi.exe",
    args: ["--version"],
    options: { windowsHide: true },
  });
  const linux: Machine = { platform: "linux", env: {}, runnable: () => true };
  assert.deepEqual(launchOf("/usr/bin/pi", ["--version"], linux), {
    file: "/usr/bin/pi",
    args: ["--version"],
    options: {},
  });
});

test("on Windows Claude's secret deny rules name each path in Claude's POSIX form, //c/Users/…, and again in lower case", () => {
  assert.deepEqual(claudeReadRules("C:\\Users\\X\\.paseo/config.json", "win32"), [
    "Read(//c/Users/X/.paseo/config.json)",
    "Read(//c/users/x/.paseo/config.json)",
  ]);
  assert.deepEqual(claudeReadRules("/home/X/.paseo/config.json", "linux"), ["Read(//home/X/.paseo/config.json)"]);
});

test(
  "on Windows a folder a program holds for a moment is renamed once it is let go; one held for good, or held on another system, fails",
  ON_WINDOWS,
  async () => {
    const dir = join(base, "retry");
    mkdirSync(join(dir, "held"), { recursive: true });
    const brief = await hold(join(dir, "held"), { forMs: 100 });
    renameRetrying(join(dir, "held"), join(dir, "moved"));
    await brief.ended;
    assert.ok(existsSync(join(dir, "moved")) && !existsSync(join(dir, "held")));
    const forGood = await hold(join(dir, "moved"));
    try {
      assert.throws(() => renameRetrying(join(dir, "moved"), join(dir, "again")), isHeld);
      assert.throws(() => renameRetrying(join(dir, "moved"), join(dir, "again"), "linux"), isHeld);
    } finally {
      await forGood.release();
    }
    assert.ok(existsSync(join(dir, "moved")) && !existsSync(join(dir, "again")));
  },
);

test(
  "on Windows a room home a program holds for a while moves once it is let go; one held for good names what holds it, its other files left in place",
  ON_WINDOWS,
  async () => {
    const home = join(base, "held", "seatwork");
    for (const child of ["room", "hq-seatwork"]) mkdirSync(join(home, child), { recursive: true });
    const brief = await hold(join(home, "room"), { forMs: 1500 });
    await checkMovable(home);
    await brief.ended;
    assert.ok(existsSync(join(home, "room")) && !existsSync(`${home}.move-check`));
    const forGood = await hold(join(home, "hq-seatwork"));
    try {
      await assert.rejects(
        checkMovable(home),
        (error: Error) =>
          error.message.includes(join(home, "hq-seatwork")) && !error.message.includes(join(home, "room")),
      );
    } finally {
      await forGood.release();
    }
    assert.deepEqual(
      ["room", "hq-seatwork", "room.held-check"].map((child) => existsSync(join(home, child))),
      [true, true, false],
    );
  },
);

test(
  "on Windows a room tree whose new copy a program holds keeps its old one in place, and takes the new one once it is let go",
  ON_WINDOWS,
  async () => {
    const place = join(base, "swap", "room");
    mkdirSync(place, { recursive: true });
    writeFileSync(join(place, "old.md"), "old");
    mkdirSync(`${place}.next`);
    writeFileSync(join(`${place}.next`, "new.md"), "new");
    const held = await hold(`${place}.next`);
    try {
      assert.throws(() => swapIn(`${place}.next`, place), isHeld);
    } finally {
      await held.release();
    }
    assert.equal(readFileSync(join(place, "old.md"), "utf8"), "old");
    swapIn(`${place}.next`, place);
    assert.equal(readFileSync(join(place, "new.md"), "utf8"), "new");
    assert.ok(!existsSync(join(place, "old.md")) && !existsSync(`${place}.previous`));
  },
);

test("on Windows a seat's temporary folder is also its TEMP and TMP; elsewhere its TMPDIR alone", () => {
  assert.deepEqual(tempEnv("C:\\room\\tmp\\abc", "win32"), {
    TMPDIR: "C:\\room\\tmp\\abc",
    TEMP: "C:\\room\\tmp\\abc",
    TMP: "C:\\room\\tmp\\abc",
  });
  assert.deepEqual(tempEnv("/room/tmp/abc", "linux"), { TMPDIR: "/room/tmp/abc" });
});

test("on Windows the room's Trash is a rename into its own Trash folder, never the Recycle Bin, which deletes what it cannot hold", () => {
  const kept = join(base, "kept-aside");
  mkdirSync(kept);
  assert.equal(toTrash(kept, "win32"), true);
  assert.ok(existsSync(join(process.env.XDG_DATA_HOME!, "Trash", "files", "kept-aside")));
});

test("a SKILL.md written on Windows, with CRLF line ends, opens with front matter the room reads", () => {
  installRoom([]);
  const files = { "SKILL.md": "---\r\nname: crlf-skill\r\ndescription: Lines end in CRLF.\r\n---\r\nBody.\r\n" };
  assert.deepEqual(
    addSkill({
      role: "peer",
      name: "crlf-skill",
      files,
      source: { license: "own" },
      why: "A Windows editor",
      by: "hq-1",
    }),
    {
      added: "peer/crlf-skill",
      files: ["SKILL.md"],
    },
  );
});

test("the setup screen writes a Windows home as ~, and the example project sits in this machine's form of a path", () => {
  assert.equal(ownerPath("C:\\Users\\x\\.config\\seatwork"), "~\\.config\\seatwork");
  assert.equal(ownerPath("/home/x/.config/seatwork"), "~/.config/seatwork");
  assert.equal(ownerPath("/Users/x/code"), "~/code");
  assert.equal(exampleCwd("win32"), "C:\\Users\\you\\code\\example");
  assert.equal(exampleCwd("darwin"), "/Users/you/code/example");
});

test("on Windows Codex runs a hook's line in PowerShell, so the line calls Git's sh.exe on the room's script file", () => {
  assert.equal(
    codexWindowsCommand(
      "D:\\Program Files\\Git\\bin\\sh.exe",
      "C:/Users/O'Neil/.config/seatwork/runtimes/codex/peer/room-guard.sh",
    ),
    "& 'D:\\Program Files\\Git\\bin\\sh.exe' 'C:/Users/O''Neil/.config/seatwork/runtimes/codex/peer/room-guard.sh' codex",
  );
  // PowerShell reads the curly quotes as single quotes too
  assert.equal(
    codexWindowsCommand("C:\\Git\\bin\\sh.exe", "C:/Users/O\u2019Brien/room-guard.sh"),
    "& 'C:\\Git\\bin\\sh.exe' 'C:/Users/O\u2019\u2019Brien/room-guard.sh' codex",
  );
});

test("Git's sh.exe is found beside the git on PATH, whichever of Git's folders PATH names, and never WSL's bash", () => {
  const sh = "D:\\Program Files\\Git\\bin\\sh.exe";
  for (const dir of [
    "D:\\Program Files\\Git\\cmd",
    "D:\\Program Files\\Git\\mingw64\\bin",
    "D:\\Program Files\\Git\\bin",
  ])
    assert.equal(
      gitShell(windows(`C:\\Windows\\System32;${dir}`, [`${dir}\\git.exe`, sh, "C:\\Windows\\System32\\bash.exe"])),
      sh,
      dir,
    );
  assert.equal(gitShell(windows("C:\\Windows\\System32", ["C:\\Windows\\System32\\bash.exe"])), null);
});

/** A Paseo that lists the room's project, leaves `deleted` behind as it removes it, and notes each project opened. */
function roomPaseo(): { paseo: PaseoApi; opened: string[]; deleted: string; restore(): void } {
  closeStoresUnder(ROOM_HOME);
  mkdirSync(roomProjectDir(), { recursive: true });
  const marks = join(base, `project-marks-${Date.now()}`);
  mkdirSync(marks);
  const deleted = join(marks, "deleted");
  const opened: string[] = [];
  const paseo = {
    config: { get: async () => ({ config: { providers: {} } }), patch: async () => {} },
    agents: { list: async () => ({ entries: [] }) },
    projects: {
      list: async () => ({ projects: [{ projectId: "prj_room", projectRootPath: roomProjectDir() }] }),
      remove: async (projectId: string) => {
        if (projectId === "prj_room") writeFileSync(deleted, "");
        return { status: "removed", removedWorkspaceIds: [] };
      },
    },
    workspaces: {
      list: async () => ({ entries: [] }),
      open: async ({ cwd }: { cwd: string }) => (opened.push(cwd), { setTitle: async () => {} }),
      archive: async () => {},
    },
  } as unknown as PaseoApi;
  return { paseo, opened, deleted, restore: () => {} };
}

test("a room home that cannot move stops the room's removal with its project opened again; once it can, the room leaves with its project", async () => {
  const room = roomPaseo();
  const inTheWay = `${ROOM_HOME}.move-check`;
  mkdirSync(inTheWay);
  try {
    await assert.rejects(takeRoomOut(room.paseo, true), /in the way of the room's removal/);
    assert.deepEqual([existsSync(ROOM_HOME), room.opened], [true, [roomProjectDir()]]);
    rmSync(inTheWay, { recursive: true });
    rmSync(room.deleted);
    await takeRoomOut(room.paseo, true);
    assert.deepEqual([existsSync(ROOM_HOME), existsSync(room.deleted)], [false, true]);
  } finally {
    room.restore();
  }
});

test("a room home that cannot move, its project kept back by Paseo, stops the removal with both reasons", async () => {
  const room = roomPaseo();
  const inTheWay = `${ROOM_HOME}.move-check`;
  mkdirSync(inTheWay);
  const blocked = [{ workspaceId: "ws-1", warnings: [{ message: "an agent still runs in it" }] }];
  room.paseo.projects.remove = async () => ({ status: "blocked", blocked, removedWorkspaceIds: [] });
  try {
    await assert.rejects(takeRoomOut(room.paseo, true), (error: Error) => {
      for (const reason of ["in the way of the room's removal", "an agent still runs in it"])
        assert.ok(error.message.includes(reason), error.message);
      return true;
    });
  } finally {
    rmSync(inTheWay, { recursive: true });
    room.restore();
  }
});

test(
  "on Windows the room home moves once Paseo lets go of the room's project in it; watched for good, it stays with its project opened again",
  ON_WINDOWS,
  async () => {
    const room = roomPaseo();
    try {
      // Paseo watches a project's folder, and Windows refuses to move a folder above one watched
      const forGood = await hold(roomProjectDir(), { watch: true });
      try {
        await assert.rejects(takeRoomOut(room.paseo, true), /the room home cannot move/);
      } finally {
        await forGood.release();
      }
      assert.deepEqual([existsSync(ROOM_HOME), room.opened], [true, [roomProjectDir()]]);
      rmSync(room.deleted);
      const untilDeleted = await hold(roomProjectDir(), { watch: true, until: room.deleted });
      await takeRoomOut(room.paseo, true);
      await untilDeleted.ended;
      assert.deepEqual([existsSync(ROOM_HOME), existsSync(room.deleted)], [false, true]);
    } finally {
      room.restore();
    }
  },
);

test("the room's removal takes its acceptance control worktrees out: their links to installed dependencies first, one beside a repository on another volume put in the Trash, and each repository's worktree list pruned once the room home moved", async (t) => {
  let shm: number | null = null;
  try {
    shm = process.getuid?.() === 0 ? null : statSync("/dev/shm").dev;
  } catch {
    // no second volume here
  }
  if (process.platform === "win32" || shm === null || shm === statSync(base).dev)
    return t.skip("needs a second volume a test may write, /dev/shm on Linux");
  installRoom([]);
  const top = mkdtempSync(join("/dev/shm", "seatwork-test-leave-"));
  const trash = join(top, "share");
  const data = process.env.XDG_DATA_HOME;
  process.env.XDG_DATA_HOME = trash;
  t.after(() => {
    process.env.XDG_DATA_HOME = data;
    rmSync(top, { recursive: true, force: true });
  });
  const acceptance = new Acceptance({
    dir: ACCEPTANCE_DIR,
    modeOf: () => "on",
    seat: () => null,
    log: () => {},
    projectOf: () => null,
    ownWorktree: async () => null,
  });
  const store = acceptance.store();
  const checked = async (writer: string, repo: string) => {
    mkdirSync(join(repo, "node_modules"));
    store.noteStart(writer, repo, git(repo, "rev-parse", "HEAD"));
    writeFileSync(join(repo, "a.txt"), "1\n");
    git(repo, "commit", "-qam", "work");
    store.noteTurnEnd(writer, git(repo, "rev-parse", "HEAD"), true);
    return /at (.+?): the commit/.exec(await acceptance.copy(writer))![1];
  };
  const near = repoWith(join(base, "leave-near"), { "a.txt": "0\n", ".gitignore": "node_modules\n" });
  const far = repoWith(join(top, "far"), { "a.txt": "0\n", ".gitignore": "node_modules\n" });
  const gone = repoWith(join(top, "gone"), { "a.txt": "0\n", ".gitignore": "node_modules\n" });
  const inHome = await checked("near", near);
  const beside = await checked("far", far);
  // a control worktree whose folder went by other hands leaves nothing to take out
  rmSync(dirname(await checked("gone", gone)), { recursive: true });
  // one no Trash takes is named, to be deleted by hand
  const held = dirname(await checked("held", repoWith(join(top, "other", "held"), { "a.txt": "0\n" })));
  chmodSync(dirname(held), 0o555);
  assert.ok(inHome.startsWith(CONTROLS_DIR) && beside.startsWith(join(top, CONTROLS_BESIDE)));
  acceptance.close();
  const room = roomPaseo();
  try {
    const { movedTo, notes } = await takeRoomOut(room.paseo, true);
    assert.deepEqual(notes, [
      `The acceptance worktree ${held} stays: no Trash took it; delete it, then run git worktree prune in ${join(top, "other", "held", ".git")}.`,
    ]);
    assert.equal(existsSync(join(top, CONTROLS_BESIDE)), false, "the control worktree beside the repository stayed");
    const trashed = readdirSync(join(trash, "Trash", "files"));
    assert.deepEqual(trashed, [dirname(beside).slice(dirname(dirname(beside)).length + 1)]);
    assert.equal(existsSync(join(trash, "Trash", "files", trashed[0], "tree", "node_modules")), false);
    const moved = join(movedTo, inHome.slice(ROOM_HOME.length));
    assert.ok(existsSync(join(moved, "a.txt")), moved);
    assert.equal(lstatSync(join(moved, "node_modules"), { throwIfNoEntry: false }), undefined);
    for (const repo of [near, far, gone]) {
      assert.deepEqual(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1, repo);
      assert.ok(existsSync(join(repo, "node_modules")));
    }
  } finally {
    chmodSync(dirname(held), 0o755);
    room.restore();
  }
});
