import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { envOf, findProgram, type Machine } from "../server/programs";
import { ownPath, pathAlone } from "./support/path";

/** A test's own PATH: what the room finds on it is what the test lays, and git, which the room runs by name. */

ownPath();

test("the PATH a test's check reads is git's folder alone, whatever case the machine's variable has: Windows' Path is not read beside it", () => {
  const own = "C:\\test\\own";
  const git = "C:\\Program Files\\Git\\cmd";
  const laid = path.win32.join(own, "made-up-agent.cmd");
  const windows = (env: NodeJS.ProcessEnv): Machine => ({ platform: "win32", env, runnable: (file) => file === laid });
  const machine = { Path: own, PATHEXT: ".EXE;.CMD" };
  assert.equal(findProgram("made-up-agent", windows(machine)), laid);
  assert.equal(envOf(windows(pathAlone(machine, git)), "PATH"), git);
  assert.equal(findProgram("made-up-agent", windows(pathAlone(machine, git))), null);
});

test(
  "away from Windows, the folder of git on a test's PATH holds git alone, and git runs by its name",
  { skip: process.platform === "win32" && "Windows keeps git's own folder" },
  () => {
    const folders = String(process.env.PATH).split(path.delimiter);
    assert.equal(folders.length, 2);
    assert.deepEqual(readdirSync(folders[1]), ["git"]);
    assert.equal(findProgram("git"), path.join(folders[1], "git"));
  },
);
