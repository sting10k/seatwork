import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { resolveForkServer } from "./support/fork-server";
import { writeFiles } from "./support/git";

/** Where the contract tests find the fork's daemon, and when they refuse one rather than read another release's limits. */

const PACKED = "7.8.9-sw.2";
const UPSTREAM = "7.8.9";

let made = 0;
/** A new empty folder of this test's own. */
function folder(): string {
  const dir = join(realpathSync(process.env.SEATWORK_TEST_BASE as string), `fork-server-${(made += 1)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** Lays a package at `dir`, a server's built unless `built` says not; its folder. */
function lay(dir: string, name: string, version: string, built = true): string {
  writeFiles(dir, {
    "package.json": JSON.stringify({ name: `@getpaseo/${name}`, version }),
    ...(name === "server" && built ? { "dist/server/index.js": "" } : {}),
  });
  return dir;
}

/** A plugin's node_modules with the protocol package unpacked in it. */
function modules(version = PACKED): string {
  const dir = folder();
  lay(join(dir, "@getpaseo", "protocol"), "protocol", version);
  return dir;
}

const found = (serverDir: string, version: string) => ({
  serverDir,
  distDir: join(serverDir, "dist", "server"),
  version,
});

for (const [layout, at, version] of [
  ["a clone, whose packages keep the upstream version", ["packages", "server"], UPSTREAM],
  ["a packed daemon's tree", ["node_modules", "@getpaseo", "server"], PACKED],
  ["the server's own folder", [], PACKED],
] as const)
  test(`SEATWORK_FORK may name ${layout}`, () => {
    const root = folder();
    const server = lay(join(root, ...at), "server", version);
    assert.deepEqual(resolveForkServer({ SEATWORK_FORK: ` ${root} ` }, modules()), found(server, version));
  });

/** Rewrites fields of a package's package.json; one set to undefined goes. */
function change(dir: string, fields: Record<string, unknown>): void {
  const file = join(dir, "package.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), ...fields }));
}

/** Puts `dir` elsewhere, at `to`, and a link to it in its place. */
function linkAway(dir: string, to: string): void {
  mkdirSync(dirname(to), { recursive: true });
  renameSync(dir, to);
  symlinkSync(to, dir, "junction");
}

/** A fork SEATWORK_FORK may name, taken as it is laid: what names it, its server's folder and the plugin's node_modules, which hold a good server of their own beside the protocol package. */
function taken(layout: "clone" | "tree" | "direct") {
  const root = folder();
  const at = {
    clone: ["packages", "server"],
    tree: ["node_modules", "@getpaseo", "server"],
    direct: ["packages", "it"],
  };
  const server = lay(join(root, ...at[layout]), "server", layout === "clone" ? UPSTREAM : PACKED);
  const dir = modules();
  lay(join(dir, "@getpaseo", "server"), "server", PACKED);
  const resolved = () => resolveForkServer({ SEATWORK_FORK: layout === "direct" ? server : root }, dir);
  assert.deepEqual(resolved(), found(server, layout === "clone" ? UPSTREAM : PACKED));
  return { root, server, protocol: join(dir, "@getpaseo", "protocol"), resolved };
}
type Taken = ReturnType<typeof taken>;

for (const [what, layout, breaks] of [
  ["no server", "clone", ({ server }) => rmSync(server, { recursive: true })],
  ["another package where the server goes", "clone", ({ server }) => change(server, { name: "@getpaseo/cli" })],
  ["a server not built", "clone", ({ server }) => rmSync(join(server, "dist"), { recursive: true })],
  ["a clone of another upstream version", "clone", ({ server }) => change(server, { version: "7.8.8" })],
  [
    "a clone whose server is a link to a package of the upstream version",
    "clone",
    ({ server }) => linkAway(server, join(folder(), "server")),
  ],
  [
    "a clone whose packages folder is a link to one that holds a server of the upstream version",
    "clone",
    ({ root }) => linkAway(join(root, "packages"), join(folder(), "packages")),
  ],
  ["a tree of another fork release", "tree", ({ server }) => change(server, { version: "7.8.9-sw.1" })],
  ["a tree of upstream's own daemon", "tree", ({ server }) => change(server, { version: UPSTREAM })],
  [
    "a tree whose server is a link into a packages folder, of the upstream version",
    "tree",
    ({ server }) => {
      change(server, { version: UPSTREAM });
      linkAway(server, join(folder(), "packages", "server"));
    },
  ],
  [
    "a server's own folder under a packages folder, of the upstream version",
    "direct",
    ({ server }) => change(server, { version: UPSTREAM }),
  ],
  ...[undefined, "", " "].map(
    (version) =>
      [
        `a server and a protocol package whose version is ${JSON.stringify(version) ?? "missing"}`,
        "tree",
        ({ server, protocol }: Taken) => [server, protocol].forEach((dir) => change(dir, { version })),
      ] as const,
  ),
] as [string, "clone" | "tree" | "direct", (fork: Taken) => void][])
  test(`SEATWORK_FORK that names ${what} is refused, though a good server sits beside the protocol package`, () => {
    const fork = taken(layout);
    breaks(fork);
    assert.throws(fork.resolved);
  });

test("with no SEATWORK_FORK the server beside the protocol package is taken, in a daemon's tree or a linked clone, and refused when of another release", () => {
  const tree = modules();
  const packed = lay(join(tree, "@getpaseo", "server"), "server", PACKED);
  assert.deepEqual(resolveForkServer({}, tree), found(packed, PACKED));

  const clone = folder();
  const server = lay(join(clone, "packages", "server"), "server", UPSTREAM);
  const linked = folder();
  mkdirSync(join(linked, "@getpaseo"));
  symlinkSync(
    lay(join(clone, "packages", "protocol"), "protocol", UPSTREAM),
    join(linked, "@getpaseo", "protocol"),
    "junction",
  );
  assert.deepEqual(resolveForkServer({}, linked), found(server, UPSTREAM));

  lay(packed, "server", "7.8.9-sw.3");
  assert.throws(() => resolveForkServer({}, tree));
});

test("with no SEATWORK_FORK and no built server beside the protocol package there is none", () => {
  const dir = modules();
  assert.equal(resolveForkServer({ SEATWORK_FORK: " " }, dir), null);
  lay(join(dir, "@getpaseo", "server"), "server", PACKED, false);
  assert.equal(resolveForkServer({}, dir), null);
});
