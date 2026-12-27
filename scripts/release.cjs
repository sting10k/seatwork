#!/usr/bin/env node
/** A release on main from dev/main, or for a dry run the ref after --from: its tree without the folders DROP names, checked to compile, committed on top of main's history; main moves and is pushed only with --push, from dev/main alone; optional --pack <dir> writes deterministic seatwork-<id>.tar.gz and .sha256. Usage: node scripts/release.cjs [--push | --from <ref>] [--pack <dir>] [--trailer "<line>"]... */

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const pack = require("./hotpatch/pack.cjs");

const SOURCE = "dev/main";
const TARGET = "main";
const DROP = ["plugin/test", "evals", "scripts", "maintainer"];

/** Runs git; what it printed, trimmed. */
const git = (args, env = process.env, cwd = undefined) =>
  execFileSync("git", args, { encoding: "utf8", env, ...(cwd ? { cwd } : {}) }).trim();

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
function trimmed(source, file, drop, cwd = undefined) {
  const text = git(["show", `${source}:${file}`], process.env, cwd);
  const kept = text
    .split("\n")
    .filter((line) => !drop.test(line))
    .join("\n")
    .replace(/,(\s*[\]}])/g, "$1");
  JSON.parse(kept);
  return `${kept}\n`;
}

/** Puts a file's new text into the index the release is built in. */
function stage(env, file, text, cwd = undefined) {
  const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
    input: text,
    encoding: "utf8",
    ...(cwd ? { cwd } : {}),
  }).trim();
  git(["update-index", "--cacheinfo", `100644,${blob},${file}`], env, cwd);
}

/** Stops unless the plugin's `file:` dev dependencies, the Paseo fork's packages cloned beside this clone, are built and are what its node_modules links. */
function forkBuilt(source, root) {
  const plugin = path.join(root, "plugin");
  const linked = Object.entries(
    JSON.parse(git(["show", `${source}:plugin/package.json`], process.env, root)).devDependencies ?? {},
  );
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
  git(["archive", "--format=tar", "-o", tar, tree], process.env, root);
  const out = path.join(dir, "tree");
  fs.mkdirSync(out);
  execFileSync("tar", ["-xf", tar, "-C", out]);
  fs.symlinkSync(path.join(root, "plugin", "node_modules"), path.join(out, "plugin", "node_modules"));
  execFileSync(path.join(root, "plugin", "node_modules", ".bin", "tsc"), ["--noEmit", "-p", "."], {
    cwd: path.join(out, "plugin"),
    stdio: "inherit",
  });
}

/** The folder given after --pack, else null. */
function packDir(argv) {
  const at = argv.indexOf("--pack");
  if (at < 0) return null;
  if (!argv[at + 1] || argv[at + 1].startsWith("--")) throw new Error("--pack takes an output folder");
  return path.resolve(argv[at + 1]);
}

/** Builds the release tree of `from` in a temporary index (dropping DROP and trimming package.json/tsconfig.json), optionally running the fork and TypeScript compile check; moves no ref and writes no commit. */
function buildTree(from, { compile = true, root = null } = {}) {
  const repoRoot = root ?? git(["rev-parse", "--show-toplevel"]);
  const source = git(["rev-parse", `${from}^{commit}`], process.env, repoRoot);
  const version = JSON.parse(git(["show", `${source}:plugin/package.json`], process.env, repoRoot)).version;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatwork-release-"));
  const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, "index") };
  try {
    git(["read-tree", source], env, repoRoot);
    git(["rm", "-r", "--cached", "--force", "--quiet", "--ignore-unmatch", "--", ...DROP], env, repoRoot);
    stage(
      env,
      "plugin/package.json",
      trimmed(source, "plugin/package.json", /^\s*"(test|posttypecheck)":/, repoRoot),
      repoRoot,
    );
    stage(
      env,
      "plugin/tsconfig.json",
      trimmed(source, "plugin/tsconfig.json", /^\s*"test\/\*\*\/\*\.ts",?$/, repoRoot),
      repoRoot,
    );
    const tree = git(["write-tree"], env, repoRoot);
    const pluginTree = git(["rev-parse", `${tree}:plugin`], process.env, repoRoot);
    if (compile) {
      forkBuilt(source, repoRoot);
      compiles(tree, dir, repoRoot);
    }
    return { source, version, tree, pluginTree };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Builds the release of `from` in an index of its own, so the working tree is not touched, checked to compile and committed on top of main, moving no ref; null when main already holds it. */
function build(from, lines = []) {
  const root = git(["rev-parse", "--show-toplevel"]);
  process.chdir(root);
  const checkedOut = git(["worktree", "list", "--porcelain"]).split("\n");
  if (checkedOut.includes(`branch refs/heads/${TARGET}`))
    throw new Error(`${TARGET} is checked out in a worktree: switch it to ${SOURCE} first`);
  const parent = git(["rev-parse", `${TARGET}^{commit}`]);
  const built = buildTree(from, { compile: false, root });
  if (built.tree === git(["rev-parse", `${parent}^{tree}`])) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seatwork-release-"));
  try {
    forkBuilt(built.source, root);
    compiles(built.tree, dir, root);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const message = [`Release ${built.version}, from ${from} ${built.source.slice(0, 7)}`, ...lines];
  const commit = git(["commit-tree", built.tree, "-p", parent, ...message.flatMap((line) => ["-m", line])]);
  return {
    commit,
    parent,
    source: built.source,
    version: built.version,
    tree: built.tree,
    pluginTree: built.pluginTree,
  };
}

/** A release from the command line: printed, or with --push moved onto main and pushed; with --pack <dir>, also writes seatwork-<id>.tar.gz and .sha256 there. */
function main() {
  const argv = process.argv.slice(2);
  const push = argv.includes("--push");
  const outDir = packDir(argv);
  if (push && argv.includes("--from"))
    throw new Error(
      `--from builds a release for a look only: ${TARGET} holds releases from ${SOURCE} alone, so --push takes no --from`,
    );
  const from = sourceRef(argv);
  const built = build(from, trailers(argv));
  if (!built) {
    const source = git(["rev-parse", `${from}^{commit}`]);
    console.log(`${TARGET} already holds ${from} ${source.slice(0, 7)}: nothing to release`);
    if (outDir) {
      const root = git(["rev-parse", "--show-toplevel"]);
      const pluginTree = git(["rev-parse", `${TARGET}:plugin`]);
      const version = JSON.parse(git(["show", `${TARGET}:plugin/package.json`])).version;
      const packed = pack.packPluginTree({ repo: root, pluginTree, version });
      const written = pack.writePacked(packed, outDir);
      console.log(
        `packed ${packed.id} (${packed.files} files, sha256 ${packed.archiveSha256}) -> ${written.archivePath}`,
      );
    }
    return;
  }
  const { commit, parent, source, version, pluginTree } = built;
  if (!push) {
    console.log(
      `release ${version} from ${from} ${source.slice(0, 7)} built as ${commit}; ${TARGET} not moved (--push moves and pushes it)`,
    );
  } else {
    git(["update-ref", `refs/heads/${TARGET}`, commit, parent]);
    console.log(`${TARGET} ${commit.slice(0, 7)}: release ${version} from ${from} ${source.slice(0, 7)}`);
    git(["push", "origin", TARGET]);
  }
  if (outDir) {
    const root = git(["rev-parse", "--show-toplevel"]);
    const packed = pack.packPluginTree({ repo: root, pluginTree, version });
    const written = pack.writePacked(packed, outDir);
    console.log(
      `packed ${packed.id} (${packed.files} files, sha256 ${packed.archiveSha256}) -> ${written.archivePath}`,
    );
  }
}

if (require.main === module) main();

module.exports = { DROP, buildTree, build };
