import { chmodSync, existsSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { after, afterEach, before, beforeEach } from "node:test";
import { findProgram, THIS_MACHINE } from "../../server/programs";
import { ACP_AGENTS } from "../../shared/harness";

/** PATH as a test sets it: a throwaway folder of its own, so that what the room finds there is only what the test lays, whatever the machine has installed, then a folder of git, which the room runs by name: on Windows git's own, by which the room finds Git's shell, elsewhere a throwaway one holding a link to git alone; `MACHINE_PATH`, the machine's, as a program the room does not look for runs with it. */

export const MACHINE_PATH = process.env.PATH;
const GIT = findProgram("git");

/** `env` with `folder` as its only PATH, under whatever case of the name the machine's variable has, as the room reads the variable (`envOf`). */
export function pathAlone(env: NodeJS.ProcessEnv, folder: string): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== "PATH")), PATH: folder };
}

/** The folder of git a test's PATH ends with: git's own on Windows, elsewhere a throwaway folder holding a link to git alone; null where the machine has no git. */
function gitFolder(): string | null {
  if (!GIT) return null;
  if (process.platform === "win32") return dirname(GIT);
  const folder = mkdtempSync(join(process.env.SEATWORK_TEST_BASE!, "git-"));
  symlinkSync(GIT, join(folder, "git"));
  return folder;
}

/** Runs the file, and each of its tests anew, on a PATH of a throwaway folder of its own and a folder of git, the machine's PATH put back when the file ends; gives the running test's folder. Called before the file's room starts, so that nothing of it reads the machine's. Throws where the folder of git holds an ACP agent's program, as the room would find it there. */
export function ownPath(): () => string {
  let dir = "";
  const gitDir = gitFolder();
  const fresh = () => {
    dir = mkdtempSync(join(process.env.SEATWORK_TEST_BASE!, "path-"));
    const beside = gitDir
      ? Object.values(ACP_AGENTS).find(
          ({ program }) => findProgram(program, { ...THIS_MACHINE, env: pathAlone(process.env, gitDir) }) !== null,
        )
      : undefined;
    if (beside) throw new Error(`${gitDir} holds ${beside.program}: a test's PATH here cannot leave it out`);
    process.env.PATH = gitDir ? `${dir}${delimiter}${gitDir}` : dir;
  };
  before(fresh);
  beforeEach(fresh);
  afterEach(fresh);
  after(() => {
    process.env.PATH = MACHINE_PATH;
  });
  return () => dir;
}

/** A made-up program `name` laid in `dir`, as the room looks for one: on Windows a command script by a PATHEXT extension, elsewhere a file its user may run. Run, it would leave its mark (`ran`); no test runs it. */
export function layProgram(dir: string, name: string): { file: string; ran(): boolean } {
  const mark = join(dir, `${name}.ran`);
  const windows = process.platform === "win32";
  const file = join(dir, windows ? `${name}.cmd` : name);
  writeFileSync(file, windows ? `@echo off\r\necho ran> "${mark}"\r\n` : `#!/bin/sh\necho ran > '${mark}'\n`);
  if (!windows) chmodSync(file, 0o755);
  return { file, ran: () => existsSync(mark) };
}
