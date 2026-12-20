import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { mock, test, type TestContext } from "node:test";
import limits from "../shared/host.json";
import { PASEO_HOME } from "../server/paths";
import { WorkStore } from "../server/work/store";
import { git, repoWith } from "./support/git";
import { pluginRoom } from "./support/plugin";
import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import { until } from "./support/until";

/** A worktree the app refuses to let go, or does not answer for in time: the seat is refused and the worktree kept as it was, its maker's still; the room's pass over those let go asks the app once for each it refused and says so once, walking on past them. */

const { call, context, seat } = pluginRoom(["claude-supervisor", "claude-lead"], { timers: "timeouts" });

/** Another plugin's warning, as upstream's runtime carries it with the plugin's name (plugins/runtime.ts, checkPluginWorkspaceArchive). */
const OTHER = { message: "a deploy runs from this folder", plugin: { id: "deployer", name: "Deployer" } };

/** Upstream's answer to an archive its checks or a plugin warned about: nothing changed, the first warning as its error and all of them (server session.ts, handleArchiveWorkspaceRequest; workspace-archive/internal/checks.ts, formatArchiveWarningsSummary). */
const refusedWith = (
  id: string,
  warnings: { message: string; code?: string; plugin?: { id: string; name: string } }[],
) => ({
  requestId: "r",
  workspaceId: id,
  archivedAt: null,
  error: `${warnings[0].plugin ? `${warnings[0].plugin.name}: ` : ""}${warnings[0].message}${warnings.length > 1 ? ` (+${warnings.length - 1} more)` : ""}`,
  warnings,
});

/** What upstream's own check of a worktree it would remove warns of, before anything changes (workspace-archive/internal/worktree-inspection.ts, inspectWorktreeUncommittedChanges; checks.ts, runCheckGroup): a folder gone, nothing; one with no `.git`, a failed check in its words; one with changes not committed, those. */
function upstreamWarns(folder: string): { message: string; code: string }[] {
  if (!existsSync(folder)) return [];
  if (!existsSync(join(folder, ".git")))
    return [{ code: "check_failed", message: "Git could not check the worktree for uncommitted changes." }];
  const files = git(folder, "status", "--porcelain", "--untracked-files=all").split("\n").filter(Boolean).length;
  return files
    ? [
        {
          code: "worktree.uncommitted_changes",
          message: `${files} files have uncommitted changes that will be deleted.`,
        },
      ]
    : [];
}

/** A registered project, its Lead, and the app's workspaces on the worktrees it makes, as upstream's: an archive is refused where its own check or a plugin in `warns` warns, else archives and removes the folder; `asks` each archive asked, by workspace; `holds` makes the app answer an archive only once released, removing the folder then. */
async function project(t: TestContext, name: string) {
  const dir = repoWith(join(PROJECT, "..", `${name}-project`), { "src/store.js": "export const store = 1;\n" });
  t.after(() => rmSync(join(ROOM_HOME, "projects.json"), { force: true }));
  const home = registerProject(dir, name);
  const trees = new Map<string, string>();
  const asks: string[] = [];
  const warns = new Map<string, { message: string; plugin?: { id: string; name: string } }[]>();
  let held: Promise<void> | null = null;
  Object.assign(context.paseo, {
    workspaces: {
      create: async (options: { source: { cwd: string; branchName: string } }) => {
        const id = `ws-${name}-${trees.size + 1}`;
        const directory = join(PASEO_HOME, "worktrees", `${name}`.padEnd(8, "0").slice(0, 8), `${trees.size + 1}`);
        git(options.source.cwd, "worktree", "add", "-q", "-b", options.source.branchName, directory);
        trees.set(id, directory);
        return { id, directory };
      },
      archive: async (id: string) => {
        asks.push(id);
        const folder = trees.get(id)!;
        const warned = [...(warns.get(id) ?? []), ...upstreamWarns(folder)];
        if (warned.length) return refusedWith(id, warned);
        if (held) await held;
        if (existsSync(folder)) git(dir, "worktree", "remove", "--force", folder);
        return { requestId: "r", workspaceId: id, archivedAt: "2026-12-20T00:00:00Z", error: null };
      },
    },
  });
  const lead = await seat(`lead-${name}`, "claude-lead", null, `[Lead] ${name}`, dir);
  const make = async (tree: string) =>
    JSON.parse(await lead.call("seatwork_worktree", { do: "make", name: tree })) as {
      worktree: string;
      workspaceId: string;
    };
  const done = async (tree: string, discard = false) =>
    JSON.parse(
      await lead.call("seatwork_worktree", { do: "done", name: tree, ...(discard ? { discard } : {}) }),
    ) as Record<string, string>;
  const listed = async () =>
    (
      JSON.parse(await lead.call("seatwork_worktree", { do: "list" })) as {
        worktrees: { name: string; leaving?: true }[];
      }
    ).worktrees;
  const hold = () => {
    let release = () => {};
    held = new Promise<void>((resolve) => (release = resolve));
    return () => {
      held = null;
      release();
    };
  };
  return { dir, home, lead, make, done, listed, asks, warns, hold };
}

/** How many lines of the room's log hold `text`. */
function loggedTimes(text: string): number {
  const db = new DatabaseSync(join(ROOM_HOME, "operations", "operations.db"), { readOnly: true });
  try {
    return (db.prepare("SELECT count(*) AS n FROM log WHERE instr(line, ?) > 0").get(text) as { n: number }).n;
  } finally {
    db.close();
  }
}

test("a worktree the app refuses to let go is kept as it was, its maker's still: the seat is told what blocks it, in the room's words for changes not committed, in the plugin's for another's, and its discard gets no further than the app lets it", async (t) => {
  const { make, done, listed, asks, warns } = await project(t, "blocked");
  const tree = await make("store");
  warns.set(tree.workspaceId, [OTHER]);
  await assert.rejects(
    done("store"),
    /the app refused to let .* go and changed nothing: Deployer: a deploy runs from this folder; ask again once that is settled/,
  );
  assert.deepEqual(asks, [tree.workspaceId]);
  assert.equal((await make("store")).workspaceId, tree.workspaceId, "a refused worktree was taken from its maker");
  assert.deepEqual(
    (await listed()).map((one) => [one.name, one.leaving ?? false]),
    [["store", false]],
  );
  warns.delete(tree.workspaceId);
  writeFileSync(join(tree.worktree, "draft.txt"), "a draft\n");
  await assert.rejects(
    done("store", true),
    /the app refused to let .* go and changed nothing: it holds changes not committed, which the app does not delete: commit them, so they stay on its branch; ask again/,
  );
  assert.equal((await make("store")).workspaceId, tree.workspaceId, "a refused discard took it from its maker");
  git(tree.worktree, "add", "draft.txt");
  git(tree.worktree, "commit", "-qm", "the draft");
  assert.equal(
    (await done("store", true)).removed,
    tree.worktree,
    "discard lets a worktree go with its commits not merged",
  );
  assert.ok(!existsSync(tree.worktree));
});

test("an archive the app does not answer in time is no letting go: the seat is told so and the worktree stays its maker's, and asked again the room reads it as it then is", async (t) => {
  const { make, done, asks, hold } = await project(t, "unknown");
  const tree = await make("store");
  const release = hold();
  const answering = done("store", true);
  await until("the archive asked", () => asks.length === 1);
  mock.timers.tick(limits.writeSeconds * 1000);
  await assert.rejects(
    answering,
    /the app did not say in time whether it let .* go, so the room keeps the worktree as it was: ask again in a moment/,
  );
  assert.equal(
    (await make("store")).workspaceId,
    tree.workspaceId,
    "a worktree whose archive is not known was taken from its maker",
  );
  release();
  await until("the app's late archive done", () => !existsSync(tree.worktree));
  assert.equal((await done("store")).removed, tree.worktree, "asked again, the worktree the app removed meanwhile");
  assert.deepEqual(asks, [tree.workspaceId, tree.workspaceId]);
});

/** More worktrees let go than one pass of the room looks at. */
const MANY = 120;

test("the room's pass asks the app once for each worktree let go it refused, says so once, walks on past any number of those to the ones behind them, and forgets one whose folder went by other hands", async (t) => {
  const { home, asks, warns } = await project(t, "pass");
  // the app archives what no plugin warns about and removes its folder, a checkout clean to its own check
  Object.assign((context.paseo as { workspaces: object }).workspaces, {
    archive: async (id: string) => {
      asks.push(id);
      const warned = warns.get(id);
      if (warned) return refusedWith(id, warned);
      rmSync(folders[Number(id.slice("ws-t".length))], { recursive: true, force: true });
      return { requestId: "r", workspaceId: id, archivedAt: "2026-12-20T00:00:00Z", error: null };
    },
  });
  // rows the room let go after the app archived their workspace and left their folder, put in the project's store as the room keeps them
  const folders = Array.from({ length: MANY + 2 }, (_, n) =>
    join(PASEO_HOME, "left", `t-${String(n).padStart(4, "0")}`),
  );
  const leave = (n: number) => {
    const store = new WorkStore(join(home, "work"), { busyTimeoutMs: 5000 });
    mkdirSync(join(folders[n], ".git"), { recursive: true });
    store.placeWorktree({
      folder: folders[n],
      name: `t${n}`,
      branch: `seatwork/t${n}`,
      workspace: `ws-t${n}`,
      madeBy: "lead-gone",
    });
    store.leaveWorktree(folders[n]);
    store.close();
  };
  for (let n = 0; n <= MANY; n += 1) {
    leave(n);
    if (n < MANY) warns.set(`ws-t${n}`, [OTHER]);
  }
  const last = folders[MANY];
  const rowOf = (folder: string) => {
    const db = new DatabaseSync(join(home, "work", "work.db"), { readOnly: true });
    try {
      return db.prepare("SELECT 1 FROM worktrees WHERE folder = ?").get(folder) !== undefined;
    } finally {
      db.close();
    }
  };
  const clean = () => call("rpc room.clean", {}, context);
  let marking = 0;
  for (; rowOf(last) && marking < MANY; marking += 1) await clean();
  assert.ok(!rowOf(last), "the pass never reached the worktree behind those the app refused");
  const told = () => folders.slice(0, MANY).map((folder) => loggedTimes(`work: ${folder}, the worktree`));
  // one more let go behind all those refused: the pass reaches it only by walking round past each of them again
  leave(MANY + 1);
  let round = 0;
  for (; rowOf(folders[MANY + 1]) && round < MANY; round += 1) await clean();
  assert.ok(!rowOf(folders[MANY + 1]), "the pass never came round to the worktree let go behind those refused");
  assert.ok(
    round * 2 < marking,
    `walking past those refused took ${round} passes, as many as asking them (${marking})`,
  );
  const asked = new Map<string, number>();
  for (const id of asks) asked.set(id, (asked.get(id) ?? 0) + 1);
  assert.deepEqual(
    [...new Set(folders.slice(0, MANY).map((_, n) => asked.get(`ws-t${n}`)))],
    [1],
    "a refused worktree was asked again",
  );
  assert.deepEqual([...new Set(told())], [1], "a refusal was told more than once, or not at all");
  rmSync(folders[7], { recursive: true });
  for (let pass = 0; rowOf(folders[7]) && pass < MANY; pass += 1) await clean();
  assert.ok(!rowOf(folders[7]), "a refused worktree whose folder went stays the room's");
});
