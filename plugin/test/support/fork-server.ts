import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { PLUGIN_DIR } from "./room";

/** The fork's daemon the contract tests read their limits and schemas from: a built clone's or a packed tree's, of the release the plugin's @getpaseo packages are. */

export const SKIP_WITHOUT_FORK =
  "requires SEATWORK_FORK (built fork clone or packed daemon tree matching @getpaseo/protocol)";

/** A built server package: its folder, the folder its compiled modules sit in, and its version. */
export interface ForkServer {
  serverDir: string;
  distDir: string;
  version: string;
}

/** The package.json of the server package at `dir`, null where another package or none is. */
function serverAt(dir: string): { version: string } | null {
  const file = join(dir, "package.json");
  if (!existsSync(file)) return null;
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  return pkg.name === "@getpaseo/server" ? pkg : null;
}

/** The server at `serverDir`, refused unless it is of the installed protocol's version; a clone's packages keep the upstream version, to which only packing adds the fork's number. */
function matching(serverDir: string, version: string, protocol: string): ForkServer {
  const cloned = basename(dirname(serverDir)) === "packages";
  if (version !== protocol && !(cloned && version === protocol.replace(/-sw\.\d+$/, "")))
    throw new Error(`the server at ${serverDir} is ${version}, the installed @getpaseo/protocol ${protocol}`);
  return { serverDir, distDir: join(serverDir, "dist", "server"), version };
}

/** The daemon SEATWORK_FORK names, which must be there, built and matching; else the one beside the installed protocol package, as in a daemon's tree or a linked clone; null where neither is. */
export function resolveForkServer(
  env: NodeJS.ProcessEnv = process.env,
  modulesDir = join(PLUGIN_DIR, "node_modules"),
): ForkServer | null {
  const protocolDir = realpathSync(join(modulesDir, "@getpaseo", "protocol"));
  const protocol = JSON.parse(readFileSync(join(protocolDir, "package.json"), "utf8")).version as string;
  const isBuilt = (dir: string) => existsSync(join(dir, "dist", "server"));

  const named = env.SEATWORK_FORK?.trim();
  if (named) {
    const root = resolve(named);
    const places = [join(root, "packages", "server"), join(root, "node_modules", "@getpaseo", "server"), root];
    const found = places.find(serverAt);
    if (!found) throw new Error(`SEATWORK_FORK=${named} holds no @getpaseo/server: looked in ${places.join(", ")}`);
    const serverDir = realpathSync(found);
    if (!isBuilt(serverDir)) throw new Error(`SEATWORK_FORK=${named}: the server at ${serverDir} is not built`);
    return matching(serverDir, serverAt(serverDir)!.version, protocol);
  }

  const beside = join(protocolDir, "..", "server");
  const pkg = serverAt(beside);
  return pkg && isBuilt(beside) ? matching(beside, pkg.version, protocol) : null;
}
