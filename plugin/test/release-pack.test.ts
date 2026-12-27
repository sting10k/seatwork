import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { git, GIT_ENV, repoWith, writeFiles } from "./support/git";

/** What a release holds and what its packed archive proves: the tree the release script builds, the archive it writes, and what the packer and the verifier refuse. */

const load = createRequire(__filename);
const release = load("../../scripts/release.cjs");
const pack = load("../../scripts/lib/pack.cjs");
const lib = load("../../scripts/lib/plugin-lib.mjs");

const PLUGIN = join(__dirname, "..");
const RELEASE_CLI = join(PLUGIN, "..", "scripts", "release.cjs");
const SCRIPTS: Record<string, string> = load("../package.json").scripts;
const VERSION = "9.8.7";
const WINDOWS = process.platform === "win32";

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

let made = 0;
/** A new empty folder of this test's own. */
function folder(): string {
  const dir = join(process.env.SEATWORK_TEST_BASE as string, `release-pack-${(made += 1)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** A small repository laid out as this one, on `dev/main`, with this plugin's own npm scripts and an older release on `main`. */
function devRepo(): string {
  const repo = repoWith(folder(), {
    "README.md": "readme\n",
    "evals/cases.cjs": "module.exports = [];\n",
    "scripts/release.cjs": "// dev only\n",
    "scripts/lib/pack.cjs": "// dev only\n",
    "plugin/package.json": json({ name: "seatwork", version: VERSION, scripts: SCRIPTS }),
    "plugin/tsconfig.json": json({
      compilerOptions: { types: [], skipLibCheck: true },
      include: ["index.server.ts", "server/**/*.ts", "test/**/*.ts"],
    }),
    "plugin/index.server.ts": 'export { a } from "./server/a";\n',
    "plugin/server/a.ts": "export const a: number = 1;\n",
    "plugin/test/a.test.ts": "export {};\n",
  });
  git(repo, "branch", "-M", "dev/main");
  const empty = execFileSync("git", ["mktree"], { cwd: repo, input: "", encoding: "utf8" }).trim();
  git(repo, "branch", "main", git(repo, "commit-tree", empty, "-m", "an older release"));
  return repo;
}

/** The plugin's tree of a release built from `repo`, packed. */
function packed(repo: string) {
  const { pluginTree } = release.buildTree("dev/main", { compile: false, root: repo });
  return pack.packPluginTree({ repo, pluginTree, version: VERSION });
}

/** A folder with an archive unpacked in it by the system's tar, as the README's Install has it. */
function unpacked(archive: string, into = folder()): string {
  mkdirSync(into, { recursive: true });
  execFileSync("tar", ["-xzf", archive, "-C", into]);
  return into;
}

test("a release holds the plugin and the documents, without the tests, the evals and the scripts or a script and an include that need them", () => {
  const repo = devRepo();
  const { tree, version } = release.buildTree("dev/main", { compile: false, root: repo });
  assert.equal(version, VERSION);
  assert.deepEqual(git(repo, "ls-tree", "-r", "--name-only", tree).split("\n"), [
    "README.md",
    "plugin/index.server.ts",
    "plugin/package.json",
    "plugin/server/a.ts",
    "plugin/tsconfig.json",
  ]);
  const { test: _test, posttypecheck: _post, ...kept } = SCRIPTS;
  assert.deepEqual(JSON.parse(git(repo, "show", `${tree}:plugin/package.json`)), {
    name: "seatwork",
    version: VERSION,
    scripts: kept,
  });
  assert.deepEqual(JSON.parse(git(repo, "show", `${tree}:plugin/tsconfig.json`)).include, [
    "index.server.ts",
    "server/**/*.ts",
  ]);
});

test(
  "a dry run compiles the release, moves no ref and packs an archive with its checksum, the same bytes after a commit that changes only what a release drops",
  { skip: WINDOWS && "the release script runs the POSIX tsc link" },
  () => {
    const repo = devRepo();
    symlinkSync(join(PLUGIN, "node_modules"), join(repo, "plugin", "node_modules"));
    const dryRun = () => {
      const out = folder();
      const refs = git(repo, "for-each-ref");
      const ran = spawnSync(process.execPath, [RELEASE_CLI, "--from", "dev/main", "--pack", out], {
        cwd: repo,
        encoding: "utf8",
        env: GIT_ENV,
      });
      assert.equal(git(repo, "for-each-ref"), refs);
      return { out, status: ran.status, said: `${ran.stdout}${ran.stderr}` };
    };

    const first = dryRun();
    assert.equal(first.status, 0, first.said);
    const [archive, sidecar, ...more] = readdirSync(first.out).sort();
    assert.deepEqual(more, []);
    const bytes = readFileSync(join(first.out, archive));
    assert.equal(sidecar, `${archive}.sha256`);
    assert.equal(readFileSync(join(first.out, sidecar), "utf8"), `${sha256(bytes)}  ${archive}\n`);
    const dir = unpacked(join(first.out, archive));
    assert.deepEqual(readdirSync(dir).sort(), [
      "SHA256SUMS",
      "index.server.ts",
      "package.json",
      "seatwork-release.json",
      "server",
      "tsconfig.json",
    ]);
    const listed = readFileSync(join(dir, "SHA256SUMS"), "utf8").trimEnd().split("\n");
    assert.deepEqual(
      listed,
      ["index.server.ts", "package.json", "server/a.ts", "tsconfig.json"].map(
        (name) => `${sha256(readFileSync(join(dir, name)))}  ${name}`,
      ),
    );

    writeFiles(repo, { "plugin/test/b.test.ts": "export {};\n", "evals/b.cjs": "\n", "scripts/b.cjs": "\n" });
    git(repo, "add", "plugin/test", "evals", "scripts");
    git(repo, "commit", "-qm", "dev only");
    const second = dryRun();
    assert.equal(second.status, 0, second.said);
    assert.deepEqual(readdirSync(second.out).sort(), [archive, sidecar]);
    assert.ok(readFileSync(join(second.out, archive)).equals(bytes));

    writeFiles(repo, { "plugin/server/a.ts": 'export const a: number = "one";\n' });
    git(repo, "commit", "-qam", "does not compile");
    const broken = dryRun();
    assert.notEqual(broken.status, 0);
    assert.deepEqual(readdirSync(broken.out), []);
  },
);

test("only regular files under paths inside the plugin are packed: an executable, a symlink, a submodule, a path that climbs out or a name the archive keeps for itself is refused", () => {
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
    [`100644 blob ${blob}\tSHA256SUMS`, /SHA256SUMS/],
    [`100644 blob ${blob}\tseatwork-release.json`, /seatwork-release\.json/],
  ] as const) {
    const pluginTree = execFileSync("git", ["mktree"], {
      cwd: repo,
      input: `${git(repo, "ls-tree", plain)}\n${entry}\n`,
      encoding: "utf8",
    }).trim();
    assert.throws(() => pack.packPluginTree({ repo, pluginTree }), why, entry);
  }
});

test("an archive is read only as the packer writes one: an entry that is a link, has another mode or climbs out, a header changed after its checksum, or a cut end is refused", () => {
  const { gzBuffer } = packed(devRepo());
  const tar = gunzipSync(gzBuffer);
  /** The archive with its first header changed by `edit`, and that header's checksum made right again unless `stale`. */
  const edited = (edit: (header: Buffer) => void, stale = false) => {
    const copy = Buffer.from(tar);
    const header = copy.subarray(0, 512);
    edit(header);
    if (!stale) {
      header.fill(" ", 148, 156);
      const sum = header.reduce((total, byte) => total + byte, 0);
      header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
    }
    return gzipSync(copy);
  };
  const renamed = (name: string) => (header: Buffer) => void header.fill(0, 0, 100).write(name, 0);

  const names = (gz: Buffer) => lib.parseArchiveGz(gz).map((entry: { name: string }) => entry.name);
  assert.deepEqual(names(edited(renamed("inside.ts"))).slice(1), names(gzBuffer).slice(1));

  for (const [gz, why] of [
    [edited((header) => void header.write("2", 156)), /type "2"/],
    [edited((header) => void header.write("0000755", 100)), /mode 755/],
    [edited(renamed("../outside.ts")), /\.\.\/outside\.ts/],
    [edited(renamed("/outside.ts")), /\/outside\.ts/],
    [edited(renamed("inside.ts"), true), /checksum/],
    [gzipSync(tar.subarray(0, tar.length - 1024)), /closing|terminating/],
  ] as const)
    assert.throws(() => lib.parseArchiveGz(gz), why);
});

test("an unpacked release is whole only while every file is the one its checksums list, and the checksums are those its metadata and the archive's word name", () => {
  const release = packed(devRepo());
  const anchor = { id: release.id, version: VERSION, pluginTree: release.pluginTree, sums: release.sums };
  const { archivePath } = pack.writePacked(release, folder());
  /** What the verifier finds of the release unpacked anew and then changed by `change`. */
  const after = (change: (dir: string) => void, expected: typeof anchor | null = anchor) => {
    const root = folder();
    const dir = unpacked(archivePath, join(root, "releases", release.id));
    change(dir);
    return lib.verifyReleaseDir(root, dir, expected);
  };
  const tamper = (dir: string) => writeFileSync(join(dir, "server", "a.ts"), "export const a = 2;\n");
  /** Changes a file and the checksum listed for it. */
  const relist = (dir: string) => {
    const file = join(dir, "SHA256SUMS");
    const was = sha256(readFileSync(join(dir, "server", "a.ts")));
    tamper(dir);
    writeFileSync(file, readFileSync(file, "utf8").replace(was, sha256(readFileSync(join(dir, "server", "a.ts")))));
  };
  /** Changes a file, the checksum listed for it and what the metadata says of the checksums. */
  const reseal = (dir: string) => {
    relist(dir);
    const file = join(dir, "seatwork-release.json");
    const sums = sha256(readFileSync(join(dir, "SHA256SUMS")));
    writeFileSync(file, json({ ...JSON.parse(readFileSync(file, "utf8")), sums }));
  };

  assert.deepEqual(after(() => {}).problems, []);

  const changed = after(tamper);
  assert.deepEqual([changed.ok, changed.badHash], [false, ["server/a.ts"]]);
  const added = after((dir) => writeFileSync(join(dir, "more.ts"), "\n"));
  assert.deepEqual([added.ok, added.extra], [false, ["more.ts"]]);
  const gone = after((dir) => rmSync(join(dir, "server", "a.ts")));
  assert.deepEqual([gone.ok, gone.missing], [false, ["server/a.ts"]]);
  if (!WINDOWS) {
    const linked = after((dir) => symlinkSync("package.json", join(dir, "link.json")));
    assert.deepEqual([linked.ok, linked.links], [false, ["link.json"]]);
  }

  assert.equal(after(relist, null).ok, false);
  assert.equal(after(reseal, null).ok, true, "a release resealed whole is caught by the archive's word alone");
  assert.equal(after(reseal).ok, false);
});
