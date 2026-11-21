import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { acpCommand, acpProgramHere } from "../server/orchestration/runtimes";
import { programNamed } from "./support/acp";
import { layProgram, ownPath } from "./support/path";

/** Whether an ACP agent's program is here, as the room tells it from the files in the folders of its PATH, running nothing; and which program its seats run. */

const path = ownPath();
const WINDOWS = process.platform === "win32";
const policy = (command: string) => ({ acp: { agents: { agy: { command } } } });
const unnamed = policy("");

test("the path this machine's policy names stands before the program's name: taken as here unchecked, and the program the seats run, whatever the PATH holds", (t) => {
  const program = programNamed(t, "made-up-agent");
  const laid = layProgram(path(), program);
  const at = join(path(), "no-such-folder", program);
  assert.equal(acpProgramHere("agy", policy(at)), true);
  assert.equal(acpCommand("agy", policy(at))[0], at);
  assert.equal(acpCommand("agy", unnamed)[0], program);
  assert.equal(laid.ran(), false);
});

test("with no path named, the program is here once a file by its name stands in a folder of the PATH, past one that does not exist, looked for anew at each call, and nothing found is run", (t) => {
  const program = programNamed(t, "made-up-agent");
  const bin = join(path(), "bin");
  mkdirSync(bin);
  process.env.PATH = [join(path(), "no-such-folder"), bin].join(delimiter);
  assert.equal(acpProgramHere("agy", unnamed), false);
  const laid = layProgram(bin, program);
  assert.equal(acpProgramHere("agy", unnamed), true, "a program laid after a look was not found");
  assert.equal(laid.ran(), false, "the room ran the program it looked for");
});

test("a folder by the program's name is not the program", (t) => {
  const program = programNamed(t, "made-up-agent");
  mkdirSync(join(path(), WINDOWS ? `${program}.exe` : program));
  assert.equal(acpProgramHere("agy", unnamed), false);
});

test(
  "a file by the program's name that its user may not run is not the program",
  { skip: WINDOWS && "Windows runs a file by its extension" },
  (t) => {
    const program = programNamed(t, "made-up-agent");
    const file = join(path(), program);
    writeFileSync(file, "");
    chmodSync(file, 0o644);
    assert.equal(acpProgramHere("agy", unnamed), false);
    chmodSync(file, 0o755);
    assert.equal(acpProgramHere("agy", unnamed), true);
  },
);

test(
  "on Windows the program is found by the extensions of PATHEXT, an .exe or a .cmd, in a PATH entry in quotes and past an empty one; a file by the bare name is not it",
  { skip: !WINDOWS && "a Windows lookup" },
  (t) => {
    const program = programNamed(t, "made-up-agent");
    for (const ext of [".exe", ".cmd"]) {
      const dir = join(path(), ext.slice(1));
      mkdirSync(dir);
      writeFileSync(join(dir, program), "");
      process.env.PATH = `;"${dir}";`;
      assert.equal(acpProgramHere("agy", unnamed), false, `the bare name was taken for ${ext}`);
      writeFileSync(join(dir, `${program}${ext}`), "");
      assert.equal(acpProgramHere("agy", unnamed), true, ext);
    }
  },
);
