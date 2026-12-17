import assert from "node:assert/strict";
import { mkdtempSync, renameSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { test } from "node:test";
import { cliBeside, deleteAgent } from "../server/paseo/cli";
import { PASEO_HOME } from "../server/paths";
import { standInTree } from "./support/paseo-cli";

/** Paseo's own CLI is found beside the worker's entry in either layout of a daemon tree and run by the worker's Node; a delete is taken as done only where the CLI's answer names the id. */

const treeDir = () => mkdtempSync(join(process.env.SEATWORK_TEST_BASE!, "tree-"));

for (const layout of ["clone", "packed"] as const)
  test(`in a ${layout} tree, the CLI beside the worker deletes an agent by its id on the daemon's home, and only an answer naming that id is a delete`, async () => {
    const tree = standInTree(treeDir(), layout);
    tree.plays({ "agent-a1": "deleted", "agent-b2": "nothing" });
    const cli = cliBeside(tree.worker);
    assert.equal(cli, tree.cli);

    assert.equal(await deleteAgent(cli!, "agent-a1", PASEO_HOME), true);
    assert.equal(await deleteAgent(cli!, "agent-b2", PASEO_HOME), false, "exit 0 with nothing deleted");
    assert.equal(await deleteAgent(cli!, "agent-c3", PASEO_HOME), false, "an agent the daemon does not know");
    assert.deepEqual(tree.calls(), [
      ["delete", "agent-a1", "--json", "--home", PASEO_HOME],
      ["delete", "agent-b2", "--json", "--home", PASEO_HOME],
      ["delete", "agent-c3", "--json", "--home", PASEO_HOME],
    ]);
    assert.deepEqual(tree.deleted(), ["agent-a1"]);
  });

test("no CLI is found for a worker outside a daemon tree's layout or in a tree without the CLI", () => {
  const tree = standInTree(treeDir(), "packed");
  assert.equal(cliBeside(join(tree.worker, "..", "other-process.js")), null);
  assert.equal(cliBeside(undefined), null);
  renameSync(join(tree.cli, ".."), join(tree.cli, "..", "..", "moved"));
  assert.equal(cliBeside(tree.worker), null);
});

test("a worker one folder off the layout finds no CLI, though a CLI sits where the layout would put it", () => {
  const tree = standInTree(treeDir(), "packed");
  const root = join(tree.cli, "..", "..", "..");
  const folders = relative(root, tree.worker).split(sep).slice(0, -1);
  for (const [at, folder] of folders.entries()) {
    const moved = folders.map((name, which) => (which === at ? `${folder}-other` : name));
    assert.equal(cliBeside(join(root, ...moved, basename(tree.worker))), null, moved.join("/"));
  }
});

test("an id the CLI would read as an option, or none, is never handed to it", async () => {
  const tree = standInTree(treeDir(), "packed");
  await deleteAgent(tree.cli, "--all", PASEO_HOME);
  await deleteAgent(tree.cli, "", PASEO_HOME);
  assert.deepEqual(tree.calls(), []);
});
