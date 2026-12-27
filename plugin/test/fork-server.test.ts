import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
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

test("SEATWORK_FORK that names no server, one not built or one of another release is refused, though a good one sits beside the protocol package", () => {
  const dir = modules();
  lay(join(dir, "@getpaseo", "server"), "server", PACKED);
  const refused = (why: RegExp, lays: (root: string) => unknown) => {
    const root = folder();
    lays(root);
    assert.throws(() => resolveForkServer({ SEATWORK_FORK: root }, dir), why);
  };
  refused(/holds no @getpaseo\/server/, () => {});
  refused(/holds no @getpaseo\/server/, (root) => lay(root, "cli", PACKED));
  refused(/is not built/, (root) => lay(join(root, "packages", "server"), "server", UPSTREAM, false));
  refused(/is 7\.8\.8, .* 7\.8\.9-sw\.2/, (root) => lay(join(root, "packages", "server"), "server", "7.8.8"));
  const tree = (version: string) => (root: string) =>
    lay(join(root, "node_modules", "@getpaseo", "server"), "server", version);
  refused(/is 7\.8\.9-sw\.1, .* 7\.8\.9-sw\.2/, tree("7.8.9-sw.1"));
  // an installed tree of upstream's own daemon, which is not the fork
  refused(/is 7\.8\.9, .* 7\.8\.9-sw\.2/, tree(UPSTREAM));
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
  assert.throws(() => resolveForkServer({}, tree), /is 7\.8\.9-sw\.3, .* 7\.8\.9-sw\.2/);
});

test("with no SEATWORK_FORK and no built server beside the protocol package there is none", () => {
  const dir = modules();
  assert.equal(resolveForkServer({ SEATWORK_FORK: " " }, dir), null);
  lay(join(dir, "@getpaseo", "server"), "server", PACKED, false);
  assert.equal(resolveForkServer({}, dir), null);
});
