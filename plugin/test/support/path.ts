import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, afterEach, before, beforeEach } from "node:test";

/** PATH as a test sets it: a throwaway folder of its own, so that what the room finds there is only what the test lays, whatever the machine has installed; `MACHINE_PATH`, the machine's, as a program the room does not look for runs with it. */

export const MACHINE_PATH = process.env.PATH;

/** Runs the file, and each of its tests anew, on a PATH of a throwaway folder of its own, the machine's PATH put back when the file ends; gives the running test's folder. Called before the file's room starts, so that nothing of it reads the machine's. */
export function ownPath(): () => string {
  let dir = "";
  const fresh = () => {
    dir = mkdtempSync(join(process.env.SEATWORK_TEST_BASE!, "path-"));
    process.env.PATH = dir;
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
