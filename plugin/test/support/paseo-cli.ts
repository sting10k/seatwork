import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** A daemon tree as the plugin's worker runs from, in either layout its packages sit in, whose `paseo delete` is a stand-in that plays only what upstream's CLI does (packages/cli/src/commands/agent/delete.ts and output/ of Paseo 0.21.6): an extensionless ESM entry in a module package, as bin/paseo is, run with the worker's Node. */

/** What the stand-in does for an id: `deleted` deletes it and answers it (delete.ts 89-96, 104-106, 116-123; json renders result.data, output/json.ts 34; written to stdout, exit 0, output/with-output.ts 98-103); `nothing` deletes nothing, warns on stderr and answers no id with exit 0 (delete.ts 97-101, 107-123); `cut` deletes it and never answers, as a deleteAgent whose reply does not come back (delete.ts 95). An id it has no play for is not found: the error as JSON on stderr, exit 1 (delete.ts 77-85, output/with-output.ts 104-108, output/render-async.ts 100-101). */
export type Play = "deleted" | "nothing" | "cut";

const ENTRY = `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
const tree = TREE;
const args = process.argv.slice(2);
appendFileSync(join(tree, "calls"), JSON.stringify(args) + "\\n");
const id = args[1];
const { plays, held } = JSON.parse(readFileSync(join(tree, "plays.json"), "utf8"));
const play = Object.hasOwn(plays, id) ? plays[id] : undefined;
const answer = (ids) => process.stdout.write(JSON.stringify({ deletedCount: ids.length, agentIds: ids }, null, 2) + "\\n");
const run = () => {
  if (play === undefined) {
    const error = { code: "AGENT_NOT_FOUND", message: "No agent found matching: " + id, details: "Use \`paseo ls\` to list available agents" };
    process.stderr.write(JSON.stringify({ error }, null, 2) + "\\n");
    process.exit(1);
  }
  if (play === "nothing") {
    console.error("Warning: Failed to delete agent " + id.slice(0, 7) + ": the provider is busy");
    return answer([]);
  }
  appendFileSync(join(tree, "deleted"), id + "\\n");
  if (play === "deleted") answer([id]);
  else setInterval(() => {}, 1000);
};
if (!held) run();
else {
  const wait = setInterval(() => {
    if (!existsSync(join(tree, "released"))) return;
    clearInterval(wait);
    run();
  }, 20);
}
`;

/** A tree at `dir` in `layout`: the worker's entry the plugin is given as its `process.argv[1]`, the stand-in CLI beside it, its plays for the next deletes, and what it was asked and deleted, read from the files it writes. */
export function standInTree(dir: string, layout: "clone" | "packed") {
  const root = layout === "clone" ? join(dir, "packages") : join(dir, "node_modules", "@getpaseo");
  const plugins = join(root, "server", "dist", "server", "server", "plugins");
  mkdirSync(plugins, { recursive: true });
  writeFileSync(join(plugins, "plugin-process.js"), "");
  mkdirSync(join(root, "cli", "bin"), { recursive: true });
  mkdirSync(join(root, "cli", "dist"), { recursive: true });
  writeFileSync(join(root, "cli", "package.json"), JSON.stringify({ name: "@getpaseo/cli", type: "module" }));
  writeFileSync(join(root, "cli", "bin", "paseo"), "#!/usr/bin/env node\nimport '../dist/index.js'\n");
  writeFileSync(join(root, "cli", "dist", "index.js"), ENTRY.replace("TREE", JSON.stringify(dir)));
  const lines = (name: string) =>
    existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean) : [];
  const tree = {
    worker: join(plugins, "plugin-process.js"),
    cli: join(root, "cli", "bin", "paseo"),
    /** Sets what the stand-in does for each id from now on, with nothing asked, deleted or released so far; `held`: each start waits until the test releases it, as a daemon slow to answer (delete.ts 77, 95). */
    plays(plays: Record<string, Play>, held = false) {
      for (const name of ["calls", "deleted", "released"]) rmSync(join(dir, name), { force: true });
      writeFileSync(join(dir, "plays.json"), JSON.stringify({ plays, held }));
    },
    /** Lets every held start, and any started after, go on. */
    release: () => writeFileSync(join(dir, "released"), ""),
    /** The stand-in's starts, in order. */
    calls: () => lines("calls").map((line) => JSON.parse(line) as string[]),
    /** The ids it deleted. */
    deleted: () => lines("deleted"),
  };
  tree.plays({});
  return tree;
}
