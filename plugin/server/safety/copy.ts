import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { linkTo } from "../files";
import { GIT_SAFE_ARGS, GIT_SAFE_ENV, gitLaunch, runGit } from "../git";
import { launchOf, programFile } from "../programs";

/** Copies of a handed-in commit, to check it in apart. */

const ARCHIVE_MS = 60_000;
const SHARED = ["node_modules", ".venv", "venv"];

/** Writes the tree of `head` into `to` with git's own archive, so the project's index and work tree are left alone. */
async function archive(cwd: string, head: string, to: string): Promise<void> {
  const gitRun = gitLaunch([...GIT_SAFE_ARGS, "-C", cwd, "archive", "--format=tar", head]);
  const tarRun = launchOf(programFile("tar"), ["-x", "-C", to]);
  const git = spawn(gitRun.file, gitRun.args, {
    ...gitRun.options,
    stdio: ["ignore", "pipe", "pipe"],
    env: GIT_SAFE_ENV,
  });
  const tar = spawn(tarRun.file, tarRun.args, { ...tarRun.options, stdio: ["pipe", "ignore", "pipe"] });
  git.stdout.pipe(tar.stdin);
  let said = "";
  for (const child of [git, tar]) child.stderr.on("data", (chunk) => (said += chunk));
  const timer = setTimeout(() => {
    git.kill("SIGKILL");
    tar.kill("SIGKILL");
  }, ARCHIVE_MS);
  const exit = (child: typeof git | typeof tar) =>
    new Promise<number | null>((done) => {
      child.on("error", () => done(null));
      child.on("close", (code) => done(code));
    });
  const [gitCode, tarCode] = await Promise.all([exit(git), exit(tar)]).finally(() => clearTimeout(timer));
  if (gitCode !== 0 || tarCode !== 0)
    throw new Error(
      `the copy of ${head.slice(0, 8)} failed: ${said.trim().slice(0, 300) || `exit ${gitCode}/${tarCode}`}`,
    );
}

/** The top of `cwd`'s repository, and `cwd`'s place in a copy at `to`. */
async function placeIn(cwd: string, to: string): Promise<{ root: string; here: string } | string> {
  const up = await runGit(cwd, ["rev-parse", "--show-cdup"], { timeoutMs: ARCHIVE_MS, maxBytes: 1 << 16 });
  if (up.code !== 0) return "git rev-parse failed";
  const root = resolve(cwd, up.out.trim());
  return { root, here: join(to, relative(root, cwd)) };
}

/** Links the project's installed dependency folders into a copy. */
function linkShared(cwd: string, here: string): void {
  for (const name of SHARED)
    if (existsSync(join(cwd, name)) && !existsSync(join(here, name))) linkTo(join(cwd, name), join(here, name));
}

/** Builds in `to` the commit `head` of `cwd`'s repository, dependencies linked. */
export async function buildCopy(cwd: string, head: string, to: string): Promise<{ path: string } | string> {
  const place = await placeIn(cwd, to);
  if (typeof place === "string") return place;
  const known = await runGit(cwd, ["cat-file", "-e", `${head}^{commit}`], { timeoutMs: ARCHIVE_MS, maxBytes: 1 << 16 });
  if (known.code !== 0) return `the repository holds no commit ${head.slice(0, 8)}`;
  mkdirSync(to, { recursive: true });
  try {
    await archive(place.root, head, to);
    linkShared(cwd, place.here);
  } catch (error) {
    rmSync(to, { recursive: true, force: true });
    throw error;
  }
  return { path: place.here };
}

/** Deletes a writer's acceptance copies from the dated folders of `dir`, by the first part of its id as they are named, and each folder that leaves empty; the copies it deleted. */
export function releaseCopies(dir: string, writer: string): string[] {
  if (!existsSync(dir)) return [];
  const gone: string[] = [];
  for (const at of readdirSync(dir)) {
    const folder = join(dir, at);
    if (!lstatSync(folder).isDirectory()) continue;
    const own = [join(folder, `${writer}-head`)].filter((path) => existsSync(path));
    for (const path of own) rmSync(path, { recursive: true, force: true });
    if (own.length && readdirSync(folder).length === 0) rmSync(folder, { recursive: true, force: true });
    gone.push(...own);
  }
  return gone;
}
