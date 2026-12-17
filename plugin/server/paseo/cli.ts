import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { launchOf } from "../programs";

/** Paseo's own CLI, of the daemon tree that runs this plugin's worker, run by the Node that runs the worker. */

const WORKER = ["server", "dist", "server", "server", "plugins", "plugin-process.js"];
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const DELETE_MS = 10_000;

/** The CLI's JS entry beside the worker's entry `entry` (the worker's `process.argv[1]`), in a tree whose packages sit in one folder, as a clone's `packages` and a packed tree's `node_modules/@getpaseo` both do; null for a worker in no such tree, or a tree without the CLI. */
export function cliBeside(entry: string | undefined): string | null {
  if (!entry) return null;
  let dir = entry;
  for (const name of [...WORKER].reverse()) {
    if (path.basename(dir) !== name) return null;
    dir = path.dirname(dir);
  }
  const cli = path.join(dir, "cli", "bin", "paseo");
  return existsSync(cli) ? cli : null;
}

/** Deletes the agent `id` from the daemon whose home is `home` by `paseo delete <id> --json` with the CLI `cli`, stopped at DELETE_MS, its output bounded by Node's own: true only where its answer names `id` as deleted. A false is no failure: the CLI may exit 0 having deleted nothing, and one stopped at its bound may have deleted it, so only the daemon's list settles it. */
export function deleteAgent(cli: string, id: string, home: string): Promise<boolean> {
  if (!AGENT_ID.test(id)) return Promise.resolve(false);
  const launch = launchOf(process.execPath, [cli, "delete", id, "--json", "--home", home]);
  return new Promise((resolve) => {
    execFile(
      launch.file,
      launch.args,
      { ...launch.options, timeout: DELETE_MS, encoding: "utf8" },
      (_error, stdout) => {
        try {
          const answer = JSON.parse(stdout) as { agentIds?: unknown };
          resolve(Array.isArray(answer.agentIds) && answer.agentIds.includes(id));
        } catch {
          resolve(false);
        }
      },
    );
  });
}
