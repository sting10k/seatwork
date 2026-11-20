#!/usr/bin/env node
/** A release on main from dev/main, or for a dry run the ref after --from: its tree without the folders DROP names, checked to compile, committed on top of main's history; main moves and is pushed only with --push, from dev/main alone; a run without it prints the commit and leaves every ref. Usage: node scripts/release.cjs [--push | --from <ref>] [--trailer "<line>"]... */

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SOURCE = "dev/main";
const TARGET = "main";
const DROP = ["plugin/test", "evals", "scripts", "maintainer"];

/** Runs git; what it printed, trimmed. */
const git = (args, env = process.env) => execFileSync("git", args, { encoding: "utf8", env }).trim();

/** The ref given after --from, else dev/main. */
function sourceRef(argv) {
  const at = argv.indexOf("--from");
  return at >= 0 && argv[at + 1] ? argv[at + 1] : SOURCE;
}

/** The lines given after each --trailer. */
function trailers(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i += 1) if (argv[i] === "--trailer" && argv[i + 1]) out.push(argv[(i += 1)]);
  return out;
}

/** A JSON file of the release with lines whose text matches `drop` taken out; still valid JSON, or the release stops. */
function trimmed(source, file, drop) {
  const text = git(["show", `${source}:${file}`]);
  const kept = text
    .split("\n")
    .filter((line) => !drop.test(line))
    .join("\n")
    .replace(/,(\s*[\]}])/g, "$1");
  JSON.parse(kept);
  return `${kept}\n`;
}

/** Puts a file's new text into the index the release is built in. */
function stage(env, file, text) {
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { input: text, encoding: "utf8" }).trim();
  git(["update-index", "--cacheinfo", `100644,${blob},${file}`], env);
}

/** Stops unless the plugin's `file:` dev dependencies, the Paseo fork's packages cloned beside this clone, are built and are what its node_modules links. */
function forkBuilt(source, root) {
  const plugin = path.join(root, "plugin");
  const linked = Object.entries(JSON.parse(git(["show", `${source}:plugin/package.json`])).devDependencies ?? {});
  for (const [name, spec] of linked) {
    if (!String(spec).startsWith("file:")) continue;
    const dir = path.resolve(plugin, String(spec).slice("file:".length));
    if (!fs.existsSync(path.join(dir, "dist")))
      throw new Error(
        `${name} is not built at ${dir}: clone the Paseo fork there and build it (README, Working on the room)`,
      );
    const installed = path.join(plugin, "node_modules", name);
    if (!fs.existsSync(installed) || fs.realpathSync(installed) !== fs.realpathSync(dir))
      throw new Error(`${installed} is not the fork's ${dir}: run npm ci in ${plugin}`);
  }
}

/** Unpacks a tree into `dir` and type-checks its plugin with the dev tree's node_modules; throws when it does not compile. */
function compiles(tree, dir, root) {
  const tar = path.join(dir, "tree.tar");
  git(["archive", "--format=tar", "-o", tar, tree]);
  const out = path.join(dir, "tree");
  fs.mkdirSync(out);
  execFileSync("tar", ["-xf", tar, "-C", out]);
  fs.symlinkSync(path.join(root, "plugin", "node_modules"), path.join(out, "plugin", "node_modules"));
  execFileSync(path.join(root, "plugin", "node_modules", ".bin", "tsc"), ["--noEmit", "-p", "."], {
    cwd: path.join(out, "plugin"),
    stdio: "inherit",
  });
}

/** Builds the release of `from` in an index of its own, so the working tree is not touched, checked to compile and committed on top of main, moving no ref; null when main already holds it. */
function build(from, lines = []) {
  const root = git(["rev-parse", "--show-toplevel"]);
  process.chdir(root);
  const checkedOut = git(["worktree", "list", "--porcelain"]).split("\n");
  if (checkedOut.includes(`branch refs/heads/${TARGET}`))
    throw new Error(`${TARGET} is checked out in a worktree: switch it to ${SOURCE} first`);
  const source = git(["rev-parse", `${from}^{commit}`]);
  const parent = git(["rev-parse", `${TARGET}^{commit}`]);
  const version = JSON.parse(git(["show", `${source}:plugin/package.json`])).version;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatwork-release-"));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, "index") };
  try {
    git(["read-tree", source], env);
    git(["rm", "-r", "--cached", "--force", "--quiet", "--ignore-unmatch", "--", ...DROP], env);
    stage(env, "plugin/package.json", trimmed(source, "plugin/package.json", /^\s*"test":/));
    stage(env, "plugin/tsconfig.json", trimmed(source, "plugin/tsconfig.json", /^\s*"test\/\*\*\/\*\.ts",?$/));
    const tree = git(["write-tree"], env);
    if (tree === git(["rev-parse", `${parent}^{tree}`])) return null;
    forkBuilt(source, root);
    compiles(tree, dir, root);
    const message = [`Release ${version}, from ${from} ${source.slice(0, 7)}`, ...lines];
    const commit = git(["commit-tree", tree, "-p", parent, ...message.flatMap((line) => ["-m", line])]);
    return { commit, parent, source, version };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A release from the command line: printed, or with --push moved onto main and pushed. */
function main() {
  const argv = process.argv.slice(2);
  const push = argv.includes("--push");
  if (push && argv.includes("--from"))
    throw new Error(
      `--from builds a release for a look only: ${TARGET} holds releases from ${SOURCE} alone, so --push takes no --from`,
    );
  const from = sourceRef(argv);
  const built = build(from, trailers(argv));
  if (!built) {
    console.log(
      `${TARGET} already holds ${from} ${git(["rev-parse", `${from}^{commit}`]).slice(0, 7)}: nothing to release`,
    );
    return;
  }
  const { commit, parent, source, version } = built;
  if (!push) {
    console.log(
      `release ${version} from ${from} ${source.slice(0, 7)} built as ${commit}; ${TARGET} not moved (--push moves and pushes it)`,
    );
    return;
  }
  git(["update-ref", `refs/heads/${TARGET}`, commit, parent]);
  console.log(`${TARGET} ${commit.slice(0, 7)}: release ${version} from ${from} ${source.slice(0, 7)}`);
  git(["push", "origin", TARGET]);
}

if (require.main === module) main();

module.exports = { DROP, build };
