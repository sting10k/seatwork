import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { git, GIT_ENV, repoWith, writeFiles } from "./support/git";

/** What the release script puts on `main` and in its archive, read back with git and the system's tar, and what the packer refuses to pack. */

const load = createRequire(__filename);
const pack = load("../../scripts/lib/pack.cjs");

const PLUGIN = join(__dirname, "..");
const RELEASE_CLI = join(PLUGIN, "..", "scripts", "release.cjs");
const SCRIPTS: Record<string, string> = load("../package.json").scripts;
const VERSION = "9.8.7";
const skip = process.platform === "win32" && "the release script runs the POSIX tsc link";
/** A path past the 100 bytes a tar header's name field holds. */
const DEEP = `server/${"deep-folder/".repeat(8)}module.ts`;
/** The plugin's files a release of `devRepo` holds. */
const SHIPPED = [
  "index.server.ts",
  "package-lock.json",
  "package.json",
  "room/page.md",
  "server/a.ts",
  DEEP,
  "tsconfig.json",
];
/** What the lock of `devRepo` pins, as npm writes it, but the entry of the root. */
const PINNED = {
  "node_modules/@getpaseo/plugin": {
    version: "7.8.9-sw.1",
    resolved: "https://example.invalid/getpaseo-plugin-7.8.9-sw.1.tgz",
    integrity: "sha512-cGx1Z2lu",
    dev: true,
  },
  "node_modules/typescript": {
    version: "5.9.3",
    resolved: "https://example.invalid/typescript-5.9.3.tgz",
    integrity: "sha512-dHlwZXNjcmlwdA==",
    dev: true,
  },
};
const lockOf = (packages: object) => json({ name: "seatwork", version: VERSION, lockfileVersion: 3, packages });

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

let made = 0;
/** A new empty folder of this test's own. */
function folder(): string {
  const dir = join(process.env.SEATWORK_TEST_BASE as string, `release-pack-${(made += 1)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A small repository laid out as this one, on `dev/main`, with this plugin's own npm scripts and compiler, an older release on `main` and an origin that holds it. */
function devRepo(): string {
  const repo = repoWith(folder(), {
    ".gitignore": "node_modules\n",
    ".github/workflows/ci.yml": "name: ci\n",
    "README.md": "readme\n",
    "evals/cases.cjs": "module.exports = [];\n",
    "scripts/release.cjs": "// dev only\n",
    "scripts/lib/pack.cjs": "// dev only\n",
    "plugin/package.json": json({ name: "seatwork", version: VERSION, scripts: SCRIPTS }),
    "plugin/package-lock.json": lockOf({ "": { name: "seatwork", version: VERSION }, ...PINNED }),
    "plugin/tsconfig.json": json({
      compilerOptions: { types: [], skipLibCheck: true },
      include: ["index.server.ts", "server/**/*.ts", "test/**/*.ts"],
    }),
    "plugin/index.server.ts": 'export { a } from "./server/a";\n',
    "plugin/server/a.ts": "export const a: number = 1;\n",
    [`plugin/${DEEP}`]: "export {};\n",
    "plugin/room/page.md": "\n a page whose blanks count \r\n\n\t",
    "plugin/test/a.test.ts": "export {};\n",
  });
  git(repo, "branch", "-M", "dev/main");
  const empty = execFileSync("git", ["mktree"], { cwd: repo, input: "", encoding: "utf8" }).trim();
  git(repo, "branch", "main", git(repo, "commit-tree", empty, "-m", "an older release"));
  const origin = folder();
  git(origin, "init", "-q", "--bare");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-q", "origin", "main");
  return repo;
}

/** `devRepo` with what its lock pins installed, the compiler this plugin's own. */
function installedRepo(): string {
  const repo = devRepo();
  const modules = join(repo, "plugin", "node_modules");
  writeFiles(modules, {
    ".package-lock.json": lockOf(PINNED),
    "@getpaseo/plugin/package.json": json({ name: "@getpaseo/plugin", version: "7.8.9-sw.1" }),
  });
  symlinkSync(join(PLUGIN, "node_modules", ".bin"), join(modules, ".bin"));
  return repo;
}

/** The bytes git holds of a file at `rev`. */
const blobOf = (repo: string, rev: string) => execFileSync("git", ["cat-file", "blob", rev], { cwd: repo });

/** The tree `base` of `repo` with one more entry, or one put in place of another of its name. */
function treeWith(repo: string, base: string, entry: string): string {
  const name = entry.slice(entry.indexOf("\t"));
  const others = git(repo, "ls-tree", base)
    .split("\n")
    .filter((line) => !line.endsWith(name));
  return execFileSync("git", ["mktree"], {
    cwd: repo,
    input: `${[...others, entry].join("\n")}\n`,
    encoding: "utf8",
  }).trim();
}

/** The mode and type fields of each header in a gzipped tar. */
function headersOf(archive: Buffer): string[][] {
  const tar = gunzipSync(archive);
  const headers: string[][] = [];
  for (let at = 0; tar[at] !== 0;) {
    const field = (from: number, to: number) => tar.toString("latin1", at + from, at + to);
    headers.push([field(100, 108), field(156, 157)]);
    at += 512 + Math.ceil(parseInt(field(124, 136), 8) / 512) * 512;
  }
  return headers;
}

/** Runs the release script in `repo`, packing into a new folder: how it ended, what it printed and what it packed. */
function run(repo: string, ...args: string[]) {
  const out = folder();
  const ran = spawnSync(process.execPath, [RELEASE_CLI, ...args, "--pack", out], {
    cwd: repo,
    encoding: "utf8",
    env: GIT_ENV,
  });
  const files = Object.fromEntries(readdirSync(out).map((name) => [name, readFileSync(join(out, name))]));
  return { out, status: ran.status, said: `${ran.stdout}${ran.stderr}`, files };
}

test(
  "a release goes on top of main, here and at origin, with the plugin and the documents and nothing of the tests, the evals or the scripts, nor an npm script or an include that needs them",
  { skip },
  () => {
    const repo = installedRepo();
    const before = git(repo, "rev-parse", "main");
    const ran = run(repo, "--push");
    assert.equal(ran.status, 0, ran.said);
    assert.equal(git(repo, "rev-parse", "main^"), before);
    assert.equal(git(repo, "ls-remote", "origin", "refs/heads/main").split("\t")[0], git(repo, "rev-parse", "main"));
    assert.deepEqual(
      git(repo, "ls-tree", "-r", "--name-only", "main").split("\n"),
      [".gitignore", "README.md", ...SHIPPED.map((name) => `plugin/${name}`)].sort(),
    );
    const { test: _test, posttypecheck: _post, ...kept } = SCRIPTS;
    assert.deepEqual(JSON.parse(git(repo, "show", "main:plugin/package.json")), {
      name: "seatwork",
      version: VERSION,
      scripts: kept,
    });
    assert.deepEqual(JSON.parse(git(repo, "show", "main:plugin/tsconfig.json")).include, [
      "index.server.ts",
      "server/**/*.ts",
    ]);
  },
);

test(
  "an archive holds the release's plugin byte for byte, each file a regular one of mode 0644, with the checksum of each file, the release's name and a checksum of its own beside it",
  { skip },
  () => {
    const repo = installedRepo();
    const ran = run(repo, "--push");
    assert.equal(ran.status, 0, ran.said);
    const pluginTree = git(repo, "rev-parse", "main:plugin");
    const id = `${VERSION}-${pluginTree.slice(0, 8)}`;
    const archive = `seatwork-${id}.tar.gz`;
    assert.deepEqual(Object.keys(ran.files).sort(), [archive, `${archive}.sha256`]);
    assert.equal(ran.files[`${archive}.sha256`].toString(), `${sha256(ran.files[archive])}  ${archive}\n`);

    const dir = folder();
    execFileSync("tar", ["-xzf", join(ran.out, archive), "-C", dir]);
    const unpacked = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1));
    assert.deepEqual(unpacked.sort(), [...SHIPPED, "SHA256SUMS", "seatwork-release.json"].sort());
    for (const name of SHIPPED)
      assert.ok(readFileSync(join(dir, name)).equals(blobOf(repo, `main:plugin/${name}`)), name);
    assert.deepEqual(
      headersOf(ran.files[archive]),
      unpacked.map(() => ["0000644\0", "0"]),
    );
    const sums = readFileSync(join(dir, "SHA256SUMS"), "utf8");
    assert.deepEqual(
      sums.trimEnd().split("\n").sort(),
      SHIPPED.map((name) => `${sha256(readFileSync(join(dir, name)))}  ${name}`).sort(),
    );
    const { schema: _schema, ...named } = JSON.parse(readFileSync(join(dir, "seatwork-release.json"), "utf8"));
    assert.deepEqual(named, { id, version: VERSION, pluginTree, files: SHIPPED.length, sums: sha256(sums) });
  },
);

test(
  "a dry run moves no ref, packs the same bytes after a commit that changes only what a release drops, and packs nothing that does not compile",
  { skip },
  () => {
    const repo = installedRepo();
    const dryRun = () => {
      const refs = git(repo, "for-each-ref");
      const ran = run(repo, "--from", "dev/main");
      assert.equal(git(repo, "for-each-ref"), refs);
      return ran;
    };
    const first = dryRun();
    assert.equal(first.status, 0, first.said);
    assert.equal(Object.keys(first.files).length, 2);

    writeFiles(repo, { "plugin/test/b.test.ts": "export {};\n", "evals/b.cjs": "\n", "scripts/b.cjs": "\n" });
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "dev only");
    const second = dryRun();
    assert.equal(second.status, 0, second.said);
    assert.deepEqual(second.files, first.files);

    writeFiles(repo, { "plugin/server/a.ts": 'export const a: number = "one";\n' });
    git(repo, "commit", "-qam", "does not compile");
    const broken = dryRun();
    assert.notEqual(broken.status, 0);
    assert.deepEqual(broken.files, {});
  },
);

test(
  "a push from a node_modules that is not what the lock of the released commit pins fails, moves main neither here nor at origin and packs nothing",
  { skip },
  () => {
    const repo = installedRepo();
    const modules = join(repo, "plugin", "node_modules");
    const pristine = join(folder(), "node_modules");
    renameSync(modules, pristine);
    const plugin = PINNED["node_modules/@getpaseo/plugin"];
    const installs = (packages: object) => () => writeFiles(modules, { ".package-lock.json": lockOf(packages) });
    const scope = join(modules, "@getpaseo");
    const linkAway = (dir: string) => () => {
      const elsewhere = join(folder(), "real");
      renameSync(dir, elsewhere);
      symlinkSync(elsewhere, dir);
    };
    const mains = () => [git(repo, "rev-parse", "main"), git(repo, "ls-remote", "origin", "refs/heads/main")];
    const pushed = (change: () => void) => {
      rmSync(modules, { recursive: true, force: true });
      cpSync(pristine, modules, { recursive: true, verbatimSymlinks: true });
      change();
      return run(repo, "--push");
    };
    const before = mains();
    for (const [what, change] of [
      ["no lock npm installed", () => rmSync(join(modules, ".package-lock.json"))],
      ["a package the lock npm installed lacks", installs({ "node_modules/@getpaseo/plugin": plugin })],
      ...Object.entries({
        version: "7.8.9-sw.2",
        resolved: "https://example.invalid/other.tgz",
        integrity: "sha512-b3RoZXI=",
        link: true,
      }).map(
        ([field, other]) =>
          [
            `another ${field}`,
            installs({ ...PINNED, "node_modules/@getpaseo/plugin": { ...plugin, [field]: other } }),
          ] as const,
      ),
      ["a fork package linked, untold by the lock npm installed", linkAway(join(scope, "plugin"))],
      ["the fork packages' scope folder linked, untold by it", linkAway(scope)],
      ["a fork package gone", () => rmSync(join(scope, "plugin"), { recursive: true })],
    ] as const) {
      const ran = pushed(change);
      assert.notEqual(ran.status, 0, what);
      assert.deepEqual(mains(), before, what);
      assert.deepEqual(ran.files, {}, what);
    }
    const ran = pushed(() => {});
    assert.equal(ran.status, 0, ran.said);
    assert.notEqual(mains()[0], before[0]);
    assert.notEqual(mains()[1], before[1]);
    assert.equal(Object.keys(ran.files).length, 2);
  },
);

test("only regular files that unpack inside the plugin on every system are packed: an executable, a symlink, a submodule, a path that climbs out, a name Windows cannot hold or cannot tell apart, or one the archive keeps for itself is refused", () => {
  const repo = devRepo();
  const plain = git(repo, "rev-parse", "dev/main:plugin");
  assert.doesNotThrow(() => pack.packPluginTree({ repo, pluginTree: plain }));
  const blob = git(repo, "rev-parse", "dev/main:README.md");
  const inner = git(repo, "rev-parse", "dev/main:evals");
  const commit = git(repo, "rev-parse", "dev/main");
  for (const [entry, why] of [
    [`100755 blob ${blob}\trun.sh`, /run\.sh.*100755/],
    [`120000 blob ${blob}\tlink`, /link.*120000/],
    [`160000 commit ${commit}\tsub`, /sub.*160000/],
    [`040000 tree ${inner}\t..`, /\.\.\/cases\.cjs/],
    [`100644 blob ${blob}\tnul.ts`, /nul\.ts/],
    [`100644 blob ${blob}\tPackage.json`, /Package\.json/],
    [`100644 blob ${blob}\tSHA256SUMS`, /SHA256SUMS/],
    [`100644 blob ${blob}\tseatwork-release.json`, /seatwork-release\.json/],
  ] as const) {
    const pluginTree = treeWith(repo, plain, entry);
    assert.throws(() => pack.packPluginTree({ repo, pluginTree }), why, entry);
  }
});

test("a release is named only by a version that stays one file name, so no archive is written outside the folder it is asked into", () => {
  const repo = devRepo();
  const packerOf = (version: string) => {
    const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: repo,
      input: json({ name: "seatwork", version }),
      encoding: "utf8",
    }).trim();
    const pluginTree = treeWith(repo, "dev/main:plugin", `100644 blob ${blob}\tpackage.json`);
    return () => pack.packPluginTree({ repo, pluginTree, version });
  };
  for (const version of ["9.8.7", "9.8.7-rc.1+build.5"]) assert.doesNotThrow(packerOf(version), version);
  for (const version of [
    "..",
    "../../escape",
    "x/../../../escape",
    "/escape",
    "9.8.7/escape",
    "9.8.7\\escape",
    "9..8",
    ".9",
    "",
  ]) {
    const packs = packerOf(version);
    assert.throws(packs, `${JSON.stringify(version)} named a release`);
  }
});
