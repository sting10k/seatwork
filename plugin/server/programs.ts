import type { ExecFileOptions } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

/** Where an agent's CLI or another program is and how to start it: by PATHEXT and through cmd.exe on Windows, as the file itself elsewhere. */

const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";
const CMD_SPECIAL = /([()\][%!^"`<>&|;, *?])/g;
const UNPASSABLE = /[\r\n\0]/;
const programFiles = new Map<string, string>();

/** The machine a program is looked up and started on, `runnable` true for a file a program may be (on this one, a regular file its user may run, which on Windows is any regular file, as execute access tells only that it is there); tests stand in Windows for it. */
export interface Machine {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  runnable(file: string): boolean;
}

/** A program as execFile takes it: the file run, its arguments and the options starting it needs. */
export interface Launch {
  file: string;
  args: string[];
  options: ExecFileOptions;
}

export const THIS_MACHINE: Machine = {
  platform: process.platform,
  env: process.env,
  runnable(file) {
    try {
      if (!statSync(file).isFile()) return false;
      accessSync(file, constants.X_OK);
      return true;
    } catch {
      return false;
    }
  },
};

/** A variable of the machine's environment, its name matched without case on Windows as Windows does. */
export function envOf(machine: Machine, name: string): string | undefined {
  if (machine.platform !== "win32") return machine.env[name];
  const key = Object.keys(machine.env).find((one) => one.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : machine.env[key];
}

/** The file names a program may have: the name itself, or on Windows the name with each PATHEXT extension, .exe first, unless it has one already. */
function namesOf(name: string, machine: Machine): string[] {
  if (machine.platform !== "win32") return [name];
  const exts = (envOf(machine, "PATHEXT") || DEFAULT_PATHEXT)
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith("."));
  if (exts.includes(path.win32.extname(name).toLowerCase())) return [name];
  return [".exe", ...exts.filter((ext) => ext !== ".exe")].map((ext) => `${name}${ext}`);
}

/** The first runnable file a program `name` has in a folder of PATH, in PATH's order, else among `fallbacks`; null when there is none. */
export function findProgram(name: string, machine: Machine = THIS_MACHINE, fallbacks: string[] = []): string | null {
  const win = machine.platform === "win32";
  const p = win ? path.win32 : path.posix;
  const dirs = (envOf(machine, "PATH") ?? "")
    .split(p.delimiter)
    .map((dir) => (win ? dir.replace(/^"(.*)"$/, "$1") : dir));
  const fromPath = dirs
    .filter((dir) => !win || dir)
    .flatMap((dir) => namesOf(name, machine).map((n) => p.join(dir, n)));
  return [...fromPath, ...fallbacks.flatMap((file) => namesOf(file, machine))].find(machine.runnable) ?? null;
}

/** An argument as cmd.exe passes it to a batch file that hands it on by %*: quoted as a C program reads it, then each character cmd treats specially escaped twice, once per reading. */
function batchArg(arg: string): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
  return quoted.replace(CMD_SPECIAL, "^^^$1");
}

/** How execFile starts `file` with `args`: a Windows .cmd or .bat through cmd.exe, which Node no longer does by itself, anything else as it is. */
export function launchOf(file: string, args: readonly string[], machine: Machine = THIS_MACHINE): Launch {
  if (machine.platform !== "win32") return { file, args: [...args], options: {} };
  if (!/\.(cmd|bat)$/i.test(file)) return { file, args: [...args], options: { windowsHide: true } };
  const bad = args.find((arg) => UNPASSABLE.test(arg));
  if (bad !== undefined) throw new Error(`cmd.exe cannot pass an argument with a line break or NUL to ${file}`);
  const line = [path.win32.normalize(file).replace(CMD_SPECIAL, "^$1"), ...args.map(batchArg)].join(" ");
  return {
    file: envOf(machine, "COMSPEC") || "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    options: { windowsVerbatimArguments: true, windowsHide: true },
  };
}

/** Git for Windows' sh.exe, in the bin folder of the Git whose git.exe PATH names, from its cmd, bin or mingw64\bin folder; null without one, so never WSL's bash. */
export function gitShell(machine: Machine = THIS_MACHINE): string | null {
  const git = findProgram("git", machine);
  if (!git) return null;
  const p = path.win32;
  for (let dir = p.dirname(git), up = 0; up < 3; dir = p.dirname(dir), up += 1) {
    const sh = p.join(dir, "bin", "sh.exe");
    if (machine.runnable(sh)) return sh;
  }
  return null;
}

/** The file the room runs for a program it starts by name: on Windows its full path on PATH, found once and kept, since Windows runs a program of the working folder before PATH's; elsewhere the name, as PATH alone is searched there. */
export function programFile(name: string, machine: Machine = THIS_MACHINE): string {
  if (machine.platform !== "win32") return name;
  const kept = machine === THIS_MACHINE ? programFiles.get(name) : undefined;
  if (kept) return kept;
  const file = findProgram(name, machine);
  if (!file || !path.win32.isAbsolute(file) || !/^(?:[A-Za-z]:|[\\/]{2})/.test(file))
    throw new Error(
      `${name} is not on PATH as a full path: the room runs it only from there, never from a project's folder`,
    );
  if (machine === THIS_MACHINE) programFiles.set(name, file);
  return file;
}
