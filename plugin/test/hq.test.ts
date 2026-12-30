import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { test } from "node:test";
import { ensureRoomProject, removeRoomProject } from "../server/paseo/room-project";
import { roomProjectDir } from "../server/orchestration/registry";

test("the HQ project is opened once however many ask at the same moment; when the room goes it is taken out of Paseo, alone", async () => {
  let workspaces: { id: string; projectRootPath: string; title?: string }[] = [
    { id: "other", projectRootPath: "/somewhere/else" },
  ];
  const paseo = {
    workspaces: {
      list: async () => ({ entries: workspaces }),
      // a daemon that takes a moment: a second caller that listed before this landed would open another
      open: ({ cwd }: { cwd: string }) =>
        new Promise<{ setTitle: (title: string) => Promise<void> }>((done) =>
          setTimeout(() => {
            const workspace: (typeof workspaces)[number] = { id: `w${workspaces.length}`, projectRootPath: cwd };
            workspaces.push(workspace);
            done({ setTitle: async (title) => void (workspace.title = title) });
          }, 5),
        ),
      archive: async (id: string) => void (workspaces = workspaces.filter((workspace) => workspace.id !== id)),
    },
  };

  await Promise.all([ensureRoomProject(paseo as never, () => {}), ensureRoomProject(paseo as never, () => {})]);
  assert.deepEqual(
    workspaces.map((workspace) => workspace.projectRootPath),
    ["/somewhere/else", roomProjectDir()],
  );
  assert.equal(workspaces[1].title, "HQ", "the room's own workspace is named for the seat that opens there");

  const projects = [
    { projectId: "prj_mine", projectRootPath: "/somewhere/else" },
    { projectId: "prj_hq", projectRootPath: roomProjectDir() },
  ];
  const removed: string[] = [];
  Object.assign(paseo, {
    projects: {
      list: async () => ({ projects }),
      remove: async (projectId: string) => {
        removed.push(projectId);
        return { status: "removed", removedWorkspaceIds: [] };
      },
    },
  });
  assert.equal(await removeRoomProject(paseo as never), null);
  assert.deepEqual(removed, ["prj_hq"], "the room's project alone is taken out of the app's list");
});

test("a room's project Paseo keeps back at its removal is told as still there, with why; it is not taken as gone", async () => {
  mkdirSync(roomProjectDir(), { recursive: true });
  const warnings = (message: string) => [{ message }];
  const paseo = {
    projects: {
      list: async () => ({ projects: [{ projectId: "prj_hq", projectRootPath: roomProjectDir() }] }),
      remove: async () => ({
        status: "blocked",
        blocked: [
          { workspaceId: "ws-1", warnings: warnings("an agent still runs in it") },
          { workspaceId: "ws-2", warnings: warnings("2 files are not committed") },
        ],
        removedWorkspaceIds: [],
      }),
    },
  };
  const note = await removeRoomProject(paseo as never);
  for (const fact of [roomProjectDir(), "2 workspaces", "an agent still runs in it", "2 files are not committed"])
    assert.ok(note?.includes(fact), `${fact}: ${note}`);
});

test("a listed workspace is the room's own by its directory, else by its project's root; one that names neither names no folder, wherever the plugin's process runs, and the room's own is opened", async () => {
  const room = roomProjectDir();
  mkdirSync(room, { recursive: true });
  const opened: string[] = [];
  // as upstream lists a workspace: its project's root may be null, its directory "" where it has neither (protocol messages.ts, the workspace descriptor's schema and its transform), or null where a lean decode leaves it so
  const listing = (entries: { id: string; workspaceDirectory: string | null; projectRootPath: string | null }[]) => ({
    workspaces: {
      list: async () => ({ entries }),
      open: async ({ cwd }: { cwd: string }) => (opened.push(cwd), { setTitle: async () => {} }),
    },
  });
  await ensureRoomProject(listing([{ id: "hq", workspaceDirectory: "", projectRootPath: room }]) as never, () => {});
  assert.deepEqual(opened, [], "the room's own workspace, named by its project's root alone, was opened again");
  const before = process.cwd();
  process.chdir(room);
  try {
    await ensureRoomProject(
      listing([
        { id: "loose", workspaceDirectory: "", projectRootPath: null },
        { id: "bare", workspaceDirectory: null, projectRootPath: null },
      ]) as never,
      () => {},
    );
  } finally {
    process.chdir(before);
  }
  assert.deepEqual(opened, [room], "a workspace with no folder was read as the room's own");
});
