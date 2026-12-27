import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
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

/** The version a package.json names, refused where it names none, so that two without one never match. */
function versionOf(file: string): string {
  const { version } = JSON.parse(readFileSync(file, "utf8"));
  if (typeof version !== "string" || !version.trim()) throw new Error(`${file} names no version`);
  return version;
}

/** Whether the server package is at `dir`. */
function holdsServer(dir: string): boolean {
  const file = join(dir, "package.json");
  return existsSync(file) && JSON.parse(readFileSync(file, "utf8")).name === "@getpaseo/server";
}

const isBuilt = (serverDir: string) => existsSync(join(serverDir, "dist", "server"));

/** The server at `serverDir`, refused unless its version is among `versions`. */
function matching(serverDir: string, versions: string[]): ForkServer {
  const version = versionOf(join(serverDir, "package.json"));
  if (!versions.includes(version))
    throw new Error(`the server at ${serverDir} is ${version}, the installed @getpaseo/protocol ${versions[0]}`);
  return { serverDir, distDir: join(serverDir, "dist", "server"), version };
}

/** The daemon SEATWORK_FORK names, which must be there, built and matching; else the one beside the installed protocol package, as in a daemon's tree or a linked clone; null where neither is. A clone named by its root may be of the upstream version alone, as only packing adds the fork's number. */
export function resolveForkServer(
  env: NodeJS.ProcessEnv = process.env,
  modulesDir = join(PLUGIN_DIR, "node_modules"),
): ForkServer | null {
  const protocolDir = realpathSync(join(modulesDir, "@getpaseo", "protocol"));
  const protocol = versionOf(join(protocolDir, "package.json"));

  const named = env.SEATWORK_FORK?.trim();
  if (named) {
    const root = resolve(named);
    const inClone = join(root, "packages", "server");
    const places = [inClone, join(root, "node_modules", "@getpaseo", "server"), root];
    const serverDir = places.find(holdsServer);
    if (!serverDir) throw new Error(`SEATWORK_FORK=${named} holds no @getpaseo/server: looked in ${places.join(", ")}`);
    if (!isBuilt(serverDir)) throw new Error(`SEATWORK_FORK=${named}: the server at ${serverDir} is not built`);
    const cloned =
      serverDir === inClone && [join(root, "packages"), inClone].every((dir) => lstatSync(dir).isDirectory());
    return matching(serverDir, cloned ? [protocol, protocol.replace(/-sw\.\d+$/, "")] : [protocol]);
  }

  const beside = join(protocolDir, "..", "server");
  return holdsServer(beside) && isBuilt(beside) ? matching(beside, [protocol]) : null;
}
