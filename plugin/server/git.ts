import { execFile } from "node:child_process";
import { join } from "node:path";
import { launchOf, programFile, THIS_MACHINE, type Launch, type Machine } from "./programs";

/** Flags and environment for git in a seat's work tree: no monitor, hook, external diff, user config but its line endings, or filter and diff driver the repository names may run here. */

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MOST_DRIVERS = 100;
const DRIVERS_KEPT = 64;
const DRIVERS_FOR_MS = 5000;
const DRIVER_KEY = /^(filter|diff)\.(.+)\.(clean|smudge|process|required|textconv|command)$/;
const LINE_ENDING_KEYS = "^core\\.(autocrlf|eol)$";
const LINE_ENDING_VALUE = /^[a-z0-9]{1,8}$/i;
const LINE_ENDINGS_MS = 5000;
const NO_REPOSITORY = join("/", "nonexistent", "seatwork-no-repository");

export const GIT_SAFE_ARGS: readonly string[] = [
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "diff.external=",
  "-c",
  "core.longpaths=true",
];

export const GIT_SAFE_ENV: NodeJS.ProcessEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_CONFIG_"))),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ATTR_SOURCE: EMPTY_TREE,
};

const drivers = new Map<string, { at: number; env: Promise<NodeJS.ProcessEnv | null> }>();
let lineEndings: Promise<[string, string][]> | null = null;

/** How git starts with `args` on `machine`: the full path PATH names on Windows, a git.cmd through cmd.exe, and with no console window; throws when it cannot start. */
export function gitLaunch(args: readonly string[], machine: Machine = THIS_MACHINE): Launch {
  return launchOf(programFile("git", machine), args, machine);
}

function execGit(
  cwd: string | null,
  args: readonly string[],
  limits: { timeoutMs: number; maxBytes: number },
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; out: string }> {
  let launch: Launch;
  try {
    launch = gitLaunch([...GIT_SAFE_ARGS, ...args]);
  } catch {
    return Promise.resolve({ code: -1, out: "" });
  }
  return new Promise((resolve) =>
    execFile(
      launch.file,
      launch.args,
      {
        ...launch.options,
        cwd: cwd ?? undefined,
        timeout: limits.timeoutMs,
        maxBuffer: limits.maxBytes,
        encoding: "utf8",
        env,
      },
      (error, stdout) => {
        const code = (error as { code?: unknown } | null)?.code;
        resolve({ code: !error ? 0 : typeof code === "number" ? code : -1, out: stdout ?? "" });
      },
    ),
  );
}

/** The user's own core.autocrlf and core.eol, as git reads them outside any repository, read once it succeeds: the room's git leaves the user's config out, and with it how a Windows work tree's line endings were written. */
function userLineEndings(): Promise<[string, string][]> {
  let launch: Launch;
  try {
    launch = gitLaunch(["config", "-z", "--get-regexp", LINE_ENDING_KEYS]);
  } catch {
    return Promise.resolve([]);
  }
  lineEndings ??= new Promise((done) =>
    execFile(
      launch.file,
      launch.args,
      {
        ...launch.options,
        timeout: LINE_ENDINGS_MS,
        maxBuffer: 1 << 16,
        encoding: "utf8",
        env: { ...process.env, GIT_DIR: NO_REPOSITORY },
      },
      (error, stdout) => {
        // a read that failed for another reason than no setting is tried again at the next call
        if (error && (error as { code?: unknown }).code !== 1) lineEndings = null;
        const found = new Map<string, string>();
        for (const entry of (stdout ?? "").split("\0")) {
          const [key, value] = entry.split("\n", 2);
          if (value && LINE_ENDING_VALUE.test(value)) found.set(key, value);
        }
        done([...found]);
      },
    ),
  );
  return lineEndings;
}

/** The environment that gives git the user's line endings where the repository sets none of its own, and empties every program the repository's config gives a filter or a diff driver, which any attribute file may name; null when they cannot be listed or are too many. */
async function driverEnv(cwd: string | null, timeoutMs: number): Promise<NodeJS.ProcessEnv | null> {
  const [listed, user] = await Promise.all([
    execGit(cwd, ["config", "--list", "-z"], { timeoutMs, maxBytes: 1 << 20 }, GIT_SAFE_ENV),
    userLineEndings(),
  ]);
  if (listed.code !== 0) return null;
  const names = new Set<string>();
  const keys = new Set<string>();
  for (const entry of listed.out.split("\0")) {
    const key = entry.split("\n", 1)[0];
    keys.add(key);
    const found = DRIVER_KEY.exec(key);
    if (found) names.add(`${found[1]}\0${found[2]}`);
  }
  if (names.size > MOST_DRIVERS) return null;
  const set: [string, string][] = user.filter(([key]) => !keys.has(key));
  for (const name of names) {
    const [kind, driver] = name.split("\0");
    if (kind === "filter")
      set.push(
        [`filter.${driver}.clean`, ""],
        [`filter.${driver}.smudge`, ""],
        [`filter.${driver}.process`, ""],
        [`filter.${driver}.required`, "false"],
      );
    else set.push([`diff.${driver}.textconv`, ""], [`diff.${driver}.command`, ""]);
  }
  const env: NodeJS.ProcessEnv = { ...GIT_SAFE_ENV, GIT_CONFIG_COUNT: String(set.length) };
  set.forEach(([key, value], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = key;
    env[`GIT_CONFIG_VALUE_${i}`] = value;
  });
  return env;
}

/** The environment for a folder, listed once for a few seconds; a listing that failed is tried again by the next call. */
function envFor(cwd: string | null, timeoutMs: number): Promise<NodeJS.ProcessEnv | null> {
  const key = cwd ?? "";
  const kept = drivers.get(key);
  if (kept && Date.now() - kept.at < DRIVERS_FOR_MS) return kept.env;
  drivers.delete(key);
  if (drivers.size >= DRIVERS_KEPT) drivers.delete(drivers.keys().next().value!);
  const env = driverEnv(cwd, timeoutMs);
  const entry = { at: Date.now(), env };
  drivers.set(key, entry);
  void env.then((found) => {
    if (!found && drivers.get(key) === entry) drivers.delete(key);
  });
  return env;
}

/** One git command in a work tree with the safe flags and env: its exit code, -1 when it could not run or ran out of time, and what it printed; with `worktreeAttrs` the tree's own attribute files are read, as a checkout needs for its line endings and binary files, which is safe once every filter and diff driver is emptied. */
export async function runGit(
  cwd: string | null,
  args: readonly string[],
  limits: { timeoutMs: number; maxBytes: number; worktreeAttrs?: boolean },
): Promise<{ code: number; out: string }> {
  const env = await envFor(cwd, limits.timeoutMs);
  if (!env) return { code: -1, out: "" };
  if (!limits.worktreeAttrs) return execGit(cwd, args, limits, env);
  const { GIT_ATTR_SOURCE: _masked, ...own } = env;
  return execGit(cwd, args, limits, own);
}
