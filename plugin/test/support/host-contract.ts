import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import limits from "../../shared/host.json";
import { dirname, join } from "node:path";
import { HandRefused, MaybeTaken, type Host, type LiveSeat } from "../../server/host";
import type { AgentStream } from "../../server/screens";
import { PASEO_HOME } from "../../server/paths";
import { deliveryId, openingId } from "../../server/paseo/timeline";
import { SPEC_LABEL } from "../../shared/workflow";
import { agentMessage } from "./history";
import { deliveredRow, PAGE_MOST, type StandInApp } from "./stand-in-app";
import { until } from "./until";

/** What every Host owes the room, one clause per promise of its contract, by method; each runs on a Host over a fresh stand-in app. */

/** A Host under test and the app it runs on. */
export interface Subject {
  host: Host;
  app: StandInApp;
}

/** One promise of the contract: what it says, and how to see it kept. */
export interface Clause {
  says: string;
  run(subject: Subject): Promise<void>;
}

const LATE = 80;

const EARLIER = "2026-10-16T09:00:00.000Z";
const LATER = "2026-10-16T10:00:00.000Z";

const said = (text: string) => ({ type: "assistant_message", text });

/** A seat's history: a prompt typed, the room's text and another plugin's, Paseo's word that a seat it started finished, then a brief its parent sent through Paseo and the turn it ran. */
const turnOf = (id: string) => [
  { item: { type: "user_message", text: "an old prompt", clientMessageId: "c-1" }, timestamp: EARLIER },
  { item: deliveredRow(deliveryId("p-1"), "RESUME: continue"), timestamp: EARLIER },
  { item: deliveredRow("p-2", "another plugin's"), timestamp: EARLIER },
  { item: agentMessage({ id: "child-1" }, "the child's last words", "n-1", "finished"), timestamp: EARLIER },
  { item: { type: "assistant_message", text: "old" }, timestamp: EARLIER },
  { item: agentMessage({ id: "lead-1", title: "[Lead] store" }, `the brief of ${id}`), timestamp: LATER },
  {
    item: { type: "tool_call", status: "completed", detail: { type: "shell", command: "npm test", exitCode: 0 } },
    timestamp: LATER,
  },
  { item: { type: "assistant_message", text: "DONE" }, timestamp: LATER },
];

export const HOST_CONTRACT: { [M in keyof Host]: Clause[] } = {
  state: [
    {
      says: "an agent at rest, closed, or after a failed turn starts a turn from a message: idle",
      async run({ host, app }) {
        for (const status of ["idle", "closed", "error"] as const) app.put({ id: `a-${status}`, status });
        for (const status of ["idle", "closed", "error"]) assert.equal(await host.state(`a-${status}`), "idle", status);
      },
    },
    {
      says: "an agent in a turn is running, and one waiting on a permission is permission whatever its status",
      async run({ host, app }) {
        app
          .put({ id: "busy", status: "running" })
          .put({ id: "asks", status: "running", pendingPermissions: [{}] as never });
        assert.equal(await host.state("busy"), "running");
        assert.equal(await host.state("asks"), "permission");
      },
    },
    {
      says: "an archived agent, or one the app does not have, is gone; one still opening is not known",
      async run({ host, app }) {
        app
          .put({ id: "old", status: "idle", archivedAt: "2026-10-14T00:00:00Z" })
          .put({ id: "new", status: "initializing" });
        assert.equal(await host.state("old"), "gone");
        assert.equal(await host.state("missing"), "gone");
        assert.equal(await host.state("new"), "unknown");
      },
    },
    {
      says: "an app that does not answer in time proves nothing about the seat",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle" }).hang.add("refresh");
        assert.equal(await host.state("a"), "unknown");
      },
    },
  ],
  steer: [
    {
      says: "a text goes into a seat's running turn by the app's own send, asked to steer and naming no source agent, under the room's mark on its id, and the turn goes on",
      async run({ host, app }) {
        app.put({ id: "a", status: "running" });
        await host.steer("a", "Use the docs port.", "s-1");
        assert.deepEqual(app.sends, [
          {
            agentId: "a",
            text: "Use the docs port.",
            options: { activeTurnBehavior: "steer", messageId: deliveryId("s-1") },
          },
        ]);
        assert.equal(app.agent("a")?.status, "running");
        assert.deepEqual(app.received(), []);
      },
    },
    {
      says: "a send the app refuses, or one that fails once its text reached the agent, fails as one the app did not take; one it does not answer in time, or one under an id whose earlier send failed so, fails as one it may have taken",
      async run({ host, app }) {
        const notTaken = (error: unknown) => error instanceof Error && !(error instanceof MaybeTaken);
        app.put({ id: "a", status: "running" }).refuse.add("send");
        await assert.rejects(host.steer("a", "hello", "s-1"), notTaken);
        app.refuse.delete("send");
        app.sendFailsLate = true;
        await assert.rejects(host.steer("a", "hello", "s-2"), notTaken);
        app.sendFailsLate = false;
        await assert.rejects(host.steer("a", "hello", "s-2"), MaybeTaken);
        app.hang.add("send");
        await assert.rejects(host.steer("a", "hello", "s-3"), MaybeTaken);
      },
    },
  ],
  deliver: [
    {
      says: "an archived seat, or one the app does not have, is refused as gone, a stop order too, and stays archived",
      async run({ host, app }) {
        app.put({ id: "old", status: "idle", archivedAt: "2026-10-14T00:00:00Z" });
        for (const [id, when] of [
          ["old", "now"],
          ["old", "idle"],
          ["missing", "now"],
        ] as const)
          await assert.rejects(
            host.deliver(id, "STOP: halt", when, "m-1"),
            (error) => error instanceof HandRefused && error.reason === "gone",
          );
        assert.equal(app.agent("old")?.archivedAt, "2026-10-14T00:00:00Z");
        assert.deepEqual(app.received(), []);
      },
    },
    {
      says: "a text past what the app holds is refused as long, and one past the texts it keeps for a seat as full",
      async run({ host, app }) {
        app.put({ id: "a", status: "running" });
        await assert.rejects(
          host.deliver("a", "x".repeat(32_001), "idle", "m-long"),
          (error) => error instanceof HandRefused && error.reason === "long",
        );
        for (let n = 0; n < 50; n += 1) await host.deliver("a", `note ${n}`, "idle", `m-${n}`);
        await assert.rejects(
          host.deliver("a", "one more note", "idle", "m-50"),
          (error) => error instanceof HandRefused && error.reason === "full",
        );
      },
    },
    {
      says: "a text the app does not answer in time fails, and is no refusal",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle" }).hang.add("deliver");
        await assert.rejects(
          host.deliver("a", "hello", "idle", "m-1"),
          (error) => !(error instanceof HandRefused) && /did not answer the text for a/.test(String(error)),
        );
      },
    },
  ],
  reparent: [
    {
      says: "the app's record of a seat's parent moves to the one given",
      async run({ host, app }) {
        app.put({ id: "child", status: "idle", labels: { "paseo.parent-agent-id": "old" } });
        await host.reparent("child", "parent");
        assert.deepEqual(app.agent("child")?.labels, { "paseo.parent-agent-id": "parent" });
      },
    },
  ],
  renameSeat: [
    {
      says: "the app shows the seat under the title given, with the labels set beside its own",
      async run({ host, app }) {
        app.put({ id: "seat", status: "idle", title: "[Peer:review] the store", labels: { own: "kept" } });
        app.put({ id: "lead", status: "idle", title: "[Lead] the store" });
        await host.renameSeat("seat", "Curie - Review the store", { "seatwork.spec": "review" });
        await host.renameSeat("lead", "Bohr", {});
        assert.deepEqual(
          [app.agent("seat")?.title, app.agent("seat")?.labels],
          ["Curie - Review the store", { own: "kept", "seatwork.spec": "review" }],
        );
        assert.equal(app.agent("lead")?.title, "Bohr");
      },
    },
    {
      says: "a title and labels from any text are taken on one line, as the app shows them",
      async run({ host, app }) {
        app.put({ id: "seat", status: "idle", title: "[Peer] old" });
        await host.renameSeat("seat", "Curie - parse hours,\nthen  minutes", { "seatwork.task": " hours, minutes\n" });
        assert.deepEqual(
          [app.agent("seat")?.title, app.agent("seat")?.labels],
          ["Curie - parse hours, then minutes", { "seatwork.task": "hours, minutes" }],
        );
      },
    },
    {
      says: "a blank title leaves the app's own, and the labels are still set; with no labels nothing changes",
      async run({ host, app }) {
        app.put({ id: "seat", status: "idle", title: "[Peer] old" });
        app.put({ id: "lead", status: "idle", title: "[Lead] old" });
        await host.renameSeat("seat", " \n ", { "seatwork.spec": "review" });
        await host.renameSeat("lead", "", {});
        assert.deepEqual(
          [app.agent("seat")?.title, app.agent("seat")?.labels],
          ["[Peer] old", { "seatwork.spec": "review" }],
        );
        assert.equal(app.agent("lead")?.title, "[Lead] old");
      },
    },
  ],
  openWorkspace: [
    {
      says: "a workspace is opened on the folder, named as asked, and its id is what comes back",
      async run({ host, app }) {
        const id = await host.openWorkspace("/work/tree", "parse hours");
        assert.deepEqual(app.workspaces.get(id), { directory: "/work/tree", title: "parse hours" });
      },
    },
    {
      says: "a workspace the app does not open in time fails",
      async run({ host, app }) {
        app.hang.add("workspace");
        await assert.rejects(
          host.openWorkspace("/work/tree", "parse hours"),
          /did not answer the workspace on \/work\/tree/,
        );
      },
    },
  ],
  backgroundWorkspaces: [
    {
      says: "the app's background workspaces in its project on the folder, each one's id and folder, past the list's first page; none the person's lists show, none of another project, none archived",
      async run({ host, app }) {
        app.projects([
          { name: "alpha", path: "/work/alpha" },
          { name: "beta", path: "/work/beta" },
        ]);
        const alpha = app.projectIdOf("/work/alpha");
        const put = (id: string, one: Parameters<typeof app.workspaces.set>[1]) => void app.workspaces.set(id, one);
        for (let n = 0; n < PAGE_MOST + 1; n += 1)
          put(`ws-bg-${n}`, { directory: `/rooms/alpha/${n}`, title: null, projectId: alpha, background: true });
        put("ws-public", { directory: "/work/alpha", title: null, projectId: alpha });
        put("ws-other", {
          directory: "/rooms/beta",
          title: null,
          projectId: app.projectIdOf("/work/beta"),
          background: true,
        });
        put("ws-gone", {
          directory: "/rooms/alpha/gone",
          title: null,
          projectId: alpha,
          background: true,
          archived: true,
        });
        const found = await host.backgroundWorkspaces("/work/alpha");
        assert.deepEqual(
          found.sort((a, b) => a.id.localeCompare(b.id)),
          Array.from({ length: PAGE_MOST + 1 }, (_, n) => ({ id: `ws-bg-${n}`, directory: `/rooms/alpha/${n}` })).sort(
            (a, b) => a.id.localeCompare(b.id),
          ),
        );
      },
    },
    {
      says: "a folder the app holds no project on fails, naming it",
      async run({ host, app }) {
        app.projects([{ name: "alpha", path: "/work/alpha" }]);
        await assert.rejects(host.backgroundWorkspaces("/work/beta"), /holds no project on \/work\/beta/);
      },
    },
    {
      says: "a list that never ends fails, rather than read as none",
      async run({ host, app }) {
        app.projects([{ name: "alpha", path: "/work/alpha" }]);
        app.endless = true;
        await assert.rejects(host.backgroundWorkspaces("/work/alpha"), /lists more than/);
      },
    },
  ],
  makeBackgroundWorkspace: [
    {
      says: "a background workspace is made on the folder, named as asked, in the app's project on the root; its id comes back",
      async run({ host, app }) {
        app.projects([{ name: "alpha", path: "/work/alpha" }]);
        const id = await host.makeBackgroundWorkspace("/work/alpha", "/rooms/alpha/narrator", "narrator of alpha");
        assert.deepEqual(app.workspaces.get(id), {
          directory: "/rooms/alpha/narrator",
          title: "narrator of alpha",
          projectId: app.projectIdOf("/work/alpha"),
          background: true,
        });
      },
    },
    {
      says: "a folder the app holds no project on fails, and nothing is made",
      async run({ host, app }) {
        app.projects([{ name: "alpha", path: "/work/alpha" }]);
        await assert.rejects(
          host.makeBackgroundWorkspace("/work/beta", "/rooms/beta/narrator", "narrator of beta"),
          /holds no project on \/work\/beta/,
        );
        assert.equal(app.workspaces.size, 0);
      },
    },
    {
      says: "a workspace the app does not make in time fails",
      async run({ host, app }) {
        app.projects([{ name: "alpha", path: "/work/alpha" }]);
        app.hang.add("workspace");
        await assert.rejects(
          host.makeBackgroundWorkspace("/work/alpha", "/rooms/alpha/narrator", "narrator of alpha"),
          /did not answer the background workspace on \/rooms\/alpha\/narrator/,
        );
      },
    },
  ],
  makeWorktree: [
    {
      says: "a worktree is made from the project on a new branch, with a workspace on it named as asked; its id and folder come back",
      async run({ host, app }) {
        const project = join(app.dir, "proj");
        const made = await host.makeWorktree(project, "seatwork/ab12", "parse hours");
        assert.deepEqual(app.workspaces.get(made.workspaceId), {
          directory: made.directory,
          title: "parse hours",
          worktree: { project, branch: "seatwork/ab12" },
        });
      },
    },
  ],
  dropWorktree: [
    {
      says: "a worktree's workspace is archived and its folder gone; one the app does not find fails with its reason",
      async run({ host, app }) {
        const project = join(app.dir, "proj");
        const made = await host.makeWorktree(project, "seatwork/ab12", "parse hours");
        assert.equal(await host.dropWorktree(made.workspaceId, made.directory, project), "gone");
        assert.equal(app.workspaces.get(made.workspaceId)?.archived, true);
        assert.ok(!existsSync(dirname(made.directory)), "the app's emptied folder for the project goes too");
        await assert.rejects(
          host.dropWorktree("ws-none", join(PASEO_HOME, "worktrees", "00000000", "none"), project),
          /did not archive workspace ws-none: Workspace not found: ws-none/,
        );
      },
    },
    {
      says: "an archive the app does not answer in time is one whose outcome is unknown: the call says so and does not fail",
      async run({ host, app }) {
        const project = join(app.dir, "proj");
        const made = await host.makeWorktree(project, "seatwork/ab12", "parse hours");
        app.hang.add("workspace");
        assert.equal(await host.dropWorktree(made.workspaceId, made.directory, project), "unknown");
      },
    },
    {
      says: "an archive the app refuses with warnings changes nothing and says what blocks it: changes not committed and running agents by the app's codes, any other warning on one line, a plugin's named by the plugin, the first few cut short, with how many more",
      async run({ host, app }) {
        const project = join(app.dir, "proj");
        const made = await host.makeWorktree(project, "seatwork/ab12", "parse hours");
        const plugin = { id: "other", name: "Other plugin" };
        const long = "x".repeat(limits.archiveBlockChars * 2);
        // the codes and words of upstream's own checks (workspace-archive/internal: worktree-inspection.ts, checks.ts) and a plugin's warning as its runtime carries it (plugins/runtime.ts, checkPluginWorkspaceArchive)
        app.archiveWarnings.set(made.workspaceId, [
          { code: "worktree.uncommitted_changes", message: "1 file has uncommitted changes that will be deleted." },
          { code: "agents.running", message: "1 agent is still running and will be stopped." },
          { code: "agents.running", message: "a plugin's own words", plugin },
          { message: "first\nline" },
          { code: "check_failed", message: long, plugin },
          { message: "fourth" },
          { message: "fifth" },
        ]);
        const dropped = await host.dropWorktree(made.workspaceId, made.directory, project);
        assert.deepEqual(dropped, {
          blocked: {
            uncommitted: true,
            running: true,
            other: [
              "Other plugin: a plugin's own words",
              "first line",
              `Other plugin: ${long}`.slice(0, limits.archiveBlockChars) + "…",
            ],
            more: 2,
          },
        });
        assert.equal(
          app.workspaces.get(made.workspaceId)?.archived,
          undefined,
          "a refused archive changed the workspace",
        );
        assert.ok(existsSync(made.directory), "a refused archive removed the folder");
        app.archiveWarnings.delete(made.workspaceId);
        assert.equal(await host.dropWorktree(made.workspaceId, made.directory, project), "gone");
      },
    },
  ],
  archiving: [
    {
      says: "the room's own archive of a workspace is under way from its call to its answer, whatever the answer, and of no other workspace",
      async run({ host, app }) {
        const project = join(app.dir, "proj");
        const made = await host.makeWorktree(project, "seatwork/ab12", "parse hours");
        assert.equal(host.archiving(made.workspaceId), false);
        app.hang.add("workspace");
        const unknown = host.dropWorktree(made.workspaceId, made.directory, project);
        assert.equal(host.archiving(made.workspaceId), true);
        assert.equal(host.archiving("ws-other"), false);
        assert.equal(await unknown, "unknown");
        assert.equal(host.archiving(made.workspaceId), false, "an archive with no answer stayed under way");
        app.hang.delete("workspace");
        app.archiveWarnings.set(made.workspaceId, [{ message: "held" }]);
        const blocked = host.dropWorktree(made.workspaceId, made.directory, project);
        assert.equal(host.archiving(made.workspaceId), true);
        await blocked;
        assert.equal(host.archiving(made.workspaceId), false, "a refused archive stayed under way");
        app.refuse.add("workspace");
        const failed = host.dropWorktree(made.workspaceId, made.directory, project);
        assert.equal(host.archiving(made.workspaceId), true);
        await assert.rejects(failed);
        assert.equal(host.archiving(made.workspaceId), false, "a failed archive stayed under way");
      },
    },
  ],
  live: [
    {
      says: "every open agent is listed, page after page, its state read as one seat's is",
      async run({ host, app }) {
        const statuses = ["idle", "running", "closed", "initializing"] as const;
        for (let i = 0; i < 450; i += 1) app.put({ id: `a-${i}`, status: statuses[i % 4], provider: "claude-peer" });
        app.put({ id: "asks", status: "running", pendingPermissions: [{}] as never });
        const live = await host.live();
        assert.equal(live.size, 451);
        for (const id of ["a-0", "a-1", "a-2", "a-3", "a-449", "asks"])
          assert.equal(live.get(id)?.state, await host.state(id), id);
      },
    },
    {
      says: "an agent in a background workspace is listed with the rest",
      async run({ host, app }) {
        app.workspaces.set("ws-bg", { directory: "/work/bg", title: "bg", background: true });
        app.put({ id: "open", status: "idle" }).put({ id: "behind", status: "idle", workspaceId: "ws-bg" });
        assert.deepEqual([...(await host.live()).keys()].sort(), ["behind", "open"]);
      },
    },
    {
      says: "a background agent is listed with the rest",
      async run({ host, app }) {
        app.put({ id: "open", status: "idle" }).put({ id: "hidden", status: "idle", background: true });
        assert.deepEqual([...(await host.live()).keys()].sort(), ["hidden", "open"]);
      },
    },
    {
      says: "an archived agent is not listed",
      async run({ host, app }) {
        app.put({ id: "open", status: "idle" }).put({ id: "old", status: "idle", archivedAt: "2026-10-14T00:00:00Z" });
        assert.deepEqual([...(await host.live()).keys()], ["open"]);
      },
    },
    {
      says: "a list that never ends is refused, not read as the whole list",
      async run({ host, app }) {
        app.endless = true;
        await assert.rejects(host.live(), /more than \d+ open agents/);
      },
    },
    {
      says: "a list the app does not give in time fails",
      async run({ host, app }) {
        app.hang.add("list");
        await assert.rejects(host.live(), /did not answer the list of open seats/);
      },
    },
  ],
  configuredProviders: [
    {
      says: "the providers the app's config holds are given, one taken out is not",
      async run({ host, app }) {
        app
          .put({ id: "a", status: "idle", provider: "claude-peer" })
          .put({ id: "b", status: "closed", provider: "codex-peer" });
        assert.deepEqual([...((await host.configuredProviders()) ?? [])].sort(), ["claude-peer", "codex-peer"]);
        app.unconfigured.add("codex-peer");
        assert.deepEqual([...((await host.configuredProviders()) ?? [])], ["claude-peer"]);
      },
    },
    {
      says: "a config the app does not give in time is null, not an empty one",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle", provider: "claude-peer" }).hang.add("config");
        assert.equal(await host.configuredProviders(), null);
      },
    },
  ],
  archivedAt: [
    {
      says: "an archived agent is dated as the app dates it; one open, or one the app does not have, is not",
      async run({ host, app }) {
        app.put({ id: "old", status: "idle", archivedAt: EARLIER }).put({ id: "a", status: "idle" });
        assert.equal(await host.archivedAt("old"), EARLIER);
        assert.equal(await host.archivedAt("a"), null);
        assert.equal(await host.archivedAt("missing"), null);
      },
    },
    {
      says: "an archived agent whose provider is out of the app's config is not dated, and an app that does not answer in time is a failure",
      async run({ host, app }) {
        app.put({ id: "out", status: "idle", archivedAt: EARLIER, providerUnavailable: true });
        assert.equal(await host.archivedAt("out"), null);
        app.hang.add("refresh");
        await assert.rejects(host.archivedAt("out"), /did not answer/);
      },
    },
  ],
  seat: [
    {
      says: "an open agent is read whole: its provider, title, folder, workspace, status, turn, the usage the room reads (output tokens and context held) and model",
      async run({ host, app }) {
        app.put({
          id: "a",
          provider: "claude-peer",
          title: "[Peer] store",
          cwd: "/work/p",
          workspaceId: "wks-p",
          status: "running",
          updatedAt: "2026-10-16T10:00:00.000Z",
          activeTurn: { startedAt: "2026-10-16T09:59:00.000Z" } as never,
          lastUsage: { inputTokens: 4000, outputTokens: 900, contextWindowUsedTokens: 30_000 } as never,
          model: "opus",
        });
        const seat = await host.seat("a");
        assert.deepEqual(
          seat && [
            seat.provider,
            seat.title,
            seat.cwd,
            seat.workspaceId,
            seat.state,
            seat.turnStartedAt,
            seat.usage,
            seat.model,
          ],
          [
            "claude-peer",
            "[Peer] store",
            "/work/p",
            "wks-p",
            "running",
            "2026-10-16T09:59:00.000Z",
            { outputTokens: 900, contextWindowUsedTokens: 30_000 },
            "opus",
          ],
        );
      },
    },
    {
      says: "an archived agent is no seat, and an app that does not answer in time is a failure",
      async run({ host, app }) {
        app.put({ id: "old", status: "idle", archivedAt: "2026-10-14T00:00:00Z" });
        assert.equal(await host.seat("old"), null);
        app.hang.add("refresh");
        await assert.rejects(host.seat("old"), /did not answer the seat request for old/);
      },
    },
  ],
  create: [
    {
      says: "a seat starts under its key with the provider, model, thinking, folder, title and brief asked, its parent named by Paseo's parent label beside its spec's and not as the create's caller, its brief under an id of the room's",
      async run({ host, app }) {
        const id = await host.create({
          key: "start-1",
          provider: "claude-peer",
          model: "opus",
          thinking: "high",
          cwd: "/work/p",
          parent: "lead-1",
          title: "[Peer] store",
          spec: "review",
          prompt: "Outcome: one store",
        });
        const [start] = app.started();
        assert.equal(start.id, id);
        assert.equal(start.key, "start-1");
        assert.deepEqual(start.request.config, {
          provider: "claude-peer/opus",
          thinkingOptionId: "high",
        });
        assert.deepEqual(
          [start.request.cwd, start.request.title, start.request.prompt],
          ["/work/p", "[Peer] store", "Outcome: one store"],
        );
        assert.deepEqual(start.request.labels, { "paseo.parent-agent-id": "lead-1", [SPEC_LABEL]: "review" });
        assert.ok(!("parent" in start.request), "the parent was named as the create's caller");
        assert.equal(start.request.clientMessageId, openingId("start-1"), "the brief bears no id of the room's");
      },
    },
    {
      says: "a brief reaches the app as written, but for the opening bracket of Paseo's two tags, each written as an entity",
      async run({ host, app }) {
        const briefs = [
          "  Keep <mail> as it is, `a < b`, &lt;b&gt;, <Paseo-Message/> and <paseo-messages>.\n",
          'Quote <paseo-message kind="x"/> whole.',
          "Quote <paseo-system>\nit\n</paseo-system> whole.",
        ];
        for (const [index, prompt] of briefs.entries())
          await host.create({
            key: `brief-${index}`,
            provider: "claude-peer",
            model: "opus",
            cwd: "/work/p",
            title: "t",
            prompt,
          });
        assert.deepEqual(
          app.started().map((start) => start.request.prompt),
          [
            briefs[0],
            'Quote &lt;paseo-message kind="x"/> whole.',
            "Quote &lt;paseo-system>\nit\n</paseo-system> whole.",
          ],
        );
      },
    },
    {
      says: "a seat started in a workspace is created in it with no folder of its own, and no other workspace is made",
      async run({ host, app }) {
        const workspaceId = await host.openWorkspace("/work/room", "HQ");
        await host.create({
          key: "start-in",
          provider: "claude-hq",
          model: "opus",
          cwd: "/work/elsewhere",
          workspaceId,
          title: "[HQ] room",
          prompt: "p",
        });
        const [start] = app.started();
        assert.deepEqual([start.workspaceId, start.request.cwd], [workspaceId, undefined]);
        assert.equal(app.workspaces.size, 1);
      },
    },
    {
      says: "a seat asked as background starts as one of the app's background agents, in its workspace, and stays in the room's list; a seat not asked so is no background agent",
      async run({ host, app }) {
        const workspaceId = await host.openWorkspace("/work/timeline", "Scribe");
        const quiet = await host.create({
          key: "start-quiet",
          provider: "codex-scribe",
          model: "m",
          cwd: "/work/timeline",
          workspaceId,
          title: "Scribe",
          prompt: "p",
          background: true,
        });
        const shown = await host.create({
          key: "start-shown",
          provider: "claude-lead",
          model: "m",
          cwd: "/work/p",
          title: "[Lead] p",
          prompt: "p",
        });
        assert.equal(app.agent(quiet)?.background, true);
        assert.equal(app.agent(shown)?.background, undefined);
        assert.deepEqual([...(await host.live()).keys()].sort(), [quiet, shown].sort());
      },
    },
    {
      says: "a start the app answers late is asked once more under its key, the same request, and the app hands back the one seat",
      async run({ host, app }) {
        const workspaceId = await host.openWorkspace("/work/p", "p");
        app.late.set("create", [LATE]);
        const id = await host.create({
          key: "start-2",
          provider: "claude-peer",
          model: "opus",
          cwd: "/work/p",
          workspaceId,
          parent: "lead-1",
          title: "t",
          spec: "review",
          prompt: "Quote <paseo-message/>.",
        });
        assert.deepEqual(
          app.started().map((one) => one.id),
          [id],
        );
      },
    },
    {
      says: "a start the app never answers fails",
      async run({ host, app }) {
        app.hang.add("create");
        await assert.rejects(
          host.create({
            key: "start-3",
            provider: "claude-peer",
            model: "opus",
            cwd: "/work/p",
            title: "t",
            prompt: "p",
          }),
          /did not answer the start of "t"/,
        );
      },
    },
  ],
  idOf: [
    {
      says: "the id a seat started under a key gets is known before the start",
      async run({ host }) {
        const known = host.idOf("start-known");
        const id = await host.create({
          key: "start-known",
          provider: "claude-peer",
          model: "opus",
          cwd: "/work/p",
          title: "[Peer] store",
          prompt: "p",
        });
        assert.equal(id, known);
      },
    },
  ],
  archive: [
    {
      says: "the agent is archived",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle" });
        await host.archive("a");
        assert.ok(app.agent("a")?.archivedAt);
      },
    },
    {
      says: "an archive the app does not answer in time fails",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle" }).hang.add("archive");
        await assert.rejects(host.archive("a"), /did not answer the archive of a/);
      },
    },
  ],
  prompts: [
    {
      says: "the prompts a seat was given among its last entries, oldest first: typed, the room's own, or sent by another agent through the app, never the app's word that one finished; a history names no plugin, so another plugin's text reads as typed",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle" }).timeline("a", turnOf("a"));
        assert.deepEqual(await host.prompts("a", 50), [
          "an old prompt",
          "RESUME: continue",
          "another plugin's",
          "the brief of a",
        ]);
        assert.deepEqual(await host.prompts("a", 3), ["the brief of a"]);
      },
    },
    {
      says: "a history the app does not give in time is unread",
      async run({ host, app }) {
        app.hang.add("timeline");
        assert.equal(await host.prompts("a", 50), null);
      },
    },
    {
      says: "an archived seat's history is unread: the app's read of it would open the seat again",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle", archivedAt: "2026-10-19T10:08:00Z" }).timeline("a", turnOf("a"));
        assert.equal(await host.prompts("a", 50), null);
      },
    },
  ],
  past: [
    {
      says: "each turn that ended past the last one heard, oldest first, as its rows hold it: its prompts by who gave them, its steps, its final words, its times and where it ends; a late row of the turn heard is no turn",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle" });
        const history = app
          .historyOf("a")
          .append([said("heard")], "t-0", EARLIER)
          .completed("t-0");
        const { epoch } = history.read();
        const heard = { epoch, seq: 1, turn: "t-0", earlier: [] };
        history.append([said("a late word of it")], "t-0", EARLIER);
        history.append(
          [
            { type: "user_message", text: "Round the hours.", clientMessageId: "c-1" },
            deliveredRow(deliveryId("d-1"), "MAIL: the plan"),
            { type: "tool_call", status: "completed", detail: { type: "shell", command: "npm test", exitCode: 0 } },
          ],
          "t-1",
          EARLIER,
        );
        history.append([said("Rounded.")], "t-1", LATER).completed("t-1");
        history.append([said("And checked.")], "t-2", LATER).completed("t-2");
        const past = await host.past("a", heard, null);
        assert.deepEqual([past.unread, past.open, past.seat?.id], [false, true, "a"]);
        assert.deepEqual(past.turns, [
          {
            id: `t-1@${EARLIER}`,
            startedAt: EARLIER,
            endedAt: LATER,
            outcome: { kind: "completed" },
            text: "Rounded.",
            events: [
              { kind: "prompt", text: "Round the hours.", from: "person" },
              { kind: "prompt", text: "MAIL: the plan", from: "room", id: "d-1", chars: 14 },
              { kind: "shell", command: "npm test", exitCode: 0, output: "", status: "completed" },
              { kind: "say", text: "Rounded." },
            ],
            prompts: [{ id: "d-1", chars: 14 }],
            latest: false,
            place: { epoch, seq: 6, turn: "t-1" },
          },
          {
            id: `t-2@${LATER}`,
            startedAt: LATER,
            endedAt: LATER,
            outcome: { kind: "completed" },
            text: "And checked.",
            events: [{ kind: "say", text: "And checked." }],
            prompts: [],
            latest: true,
            place: { epoch, seq: 7, turn: "t-2" },
          },
        ]);
      },
    },
    {
      says: "a turn with no stamp of its completion failed where the app shows its error, on the seat for its last or after its rows for an earlier one, else was canceled",
      async run({ host, app }) {
        app.put({ id: "a", status: "error", lastError: "Invalid API key" });
        app
          .historyOf("a")
          .append([said("one")], "t-1")
          .failed("Overloaded")
          .append([said("two")], "t-2")
          .append([said("three")], "t-3")
          .failed("Invalid API key");
        const outcomes = async () => (await host.past("a", null, null)).turns.map((turn) => turn.outcome);
        const earlier = [{ kind: "failed", error: "Overloaded" }, { kind: "canceled" }];
        assert.deepEqual(await outcomes(), [...earlier, { kind: "failed", error: "Invalid API key" }]);
        app.historyOf("a").append([said("four")], "t-4");
        app.put({ id: "a", status: "idle", lastError: undefined });
        assert.deepEqual((await outcomes()).at(-1), { kind: "canceled" });
      },
    },
    {
      says: "a notice written while the seat rests is no turn, whatever the seat shows or the app writes after it: the turn before it stays the latest, as it ended; one written in a turn is that turn's",
      async run({ host, app }) {
        const history = app
          .historyOf("a")
          .append([said("one")], "t-1")
          .completed("t-1");
        const heard = { epoch: history.read().epoch, seq: 1, turn: "t-1", earlier: [] };
        const of = async (at: typeof heard | null) =>
          (await host.past("a", at, null)).turns.map(({ outcome, latest, place }) => [
            place.turn,
            outcome.kind,
            latest,
            place.seq,
          ]);
        history.notice("A feature did not start");
        for (const status of ["idle", "error"] as const) {
          app.put({ id: "a", status, lastError: status === "error" ? "Invalid API key" : undefined });
          assert.deepEqual([await of(heard), await of(null)], [[], [["t-1", "completed", true, 1]]]);
        }
        history.failed("Invalid API key");
        assert.deepEqual(await of(heard), []);
        history
          .append([said("two")], "t-2")
          .notice("A model is missing", "t-2")
          .completed("t-2");
        assert.deepEqual(await of(heard), [["t-2", "completed", true, 5]]);
      },
    },
    {
      says: "a compaction under an id of its own is no turn, at rest or inside one, which ends as it would without it; a turn that only compacted and completed is one",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle" });
        const history = app
          .historyOf("a")
          .append([said("one")], "t-1")
          .completed("t-1")
          .compaction()
          .append([said("two")], "t-2")
          .compaction()
          .failed("Overloaded")
          .append([said("three")], "t-3")
          .compaction()
          .append([said("four")], "t-3")
          .completed("t-3")
          .compaction("t-4")
          .completed("t-4")
          .compaction();
        const { turns } = await host.past("a", null, null);
        assert.deepEqual(
          turns.map(({ outcome, latest, place }) => [place.turn, outcome, latest]),
          [
            ["t-1", { kind: "completed" }, false],
            ["t-2", { kind: "failed", error: "Overloaded" }, false],
            ["t-3", { kind: "completed" }, false],
            ["t-4", { kind: "completed" }, true],
          ],
        );
        assert.equal(turns[2].text, "four");
        const heard = { epoch: history.read().epoch, seq: 10, turn: "t-4", earlier: [] };
        app.put({ id: "a", status: "error", lastError: "Invalid API key" });
        assert.deepEqual((await host.past("a", heard, null)).turns, []);
      },
    },
    {
      says: "the card of background work that ended is no turn where the turn it should wake did nothing, its id given up for another's; it is where that turn completed, or failed before it did anything",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle" });
        const history = app
          .historyOf("a")
          .append([said("one")], "t-1")
          .completed("t-1");
        const of = async () =>
          (await host.past("a", null, null)).turns.map(({ outcome, latest, place }) => [
            place.turn,
            outcome.kind,
            latest,
          ]);
        history.card("The build ended", "w-1");
        assert.deepEqual(await of(), [["t-1", "completed", true]]);
        history
          .card("The tests ended", "w-2")
          .append([said("Both passed.")], "w-2")
          .completed("w-2");
        history.card("The lint ended", "w-3").completed("w-3");
        history.card("The copy ended", "w-4").failed("Overloaded");
        app.put({ id: "a", status: "error", lastError: "Overloaded" });
        const woken = [
          ["t-1", "completed", false],
          ["w-2", "completed", false],
          ["w-3", "completed", false],
        ];
        assert.deepEqual(await of(), [...woken, ["w-4", "failed", true]]);
      },
    },
    {
      says: "a row the app writes late of a turn heard before the last one is no turn",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle" });
        const history = app.historyOf("a");
        for (const turn of ["t-1", "t-2"]) history.append([said(turn)], turn).completed(turn);
        const heard = { epoch: history.read().epoch, seq: 2, turn: "t-2", earlier: ["t-1"] };
        history.append([{ type: "tool_call", callId: "p-1", name: "plan_approval", status: "completed" }], "t-1");
        assert.deepEqual((await host.past("a", heard, null)).turns, []);
      },
    },
    {
      says: "what a command that runs in no turn answers is no error of the turn before it",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle" });
        const history = app.historyOf("a").append([said("one")], "t-1");
        history.append([said("The context is compacted.")]).append([said("two")], "t-2");
        assert.deepEqual((await host.past("a", null, null)).turns[0].outcome, { kind: "canceled" });
      },
    },
    {
      says: "a turn that runs is none, nor is the last one of a seat the app shows at work with no turn, whose end the app has yet to tell; one that completed is, though its work holds the seat",
      async run({ host, app }) {
        const history = app
          .historyOf("a")
          .append([said("one")], "t-1")
          .completed("t-1")
          .append([said("two")], "t-2");
        const ids = async () => (await host.past("a", null, null)).turns.map((turn) => turn.place.turn);
        app.put({ id: "a", status: "running", activeTurn: { turnId: "t-2", startedAt: LATER } });
        assert.deepEqual(await ids(), ["t-1"]);
        app.put({ id: "a", status: "running", activeTurn: null });
        assert.deepEqual(await ids(), ["t-1"]);
        history.completed("t-2");
        assert.deepEqual(await ids(), ["t-1", "t-2"]);
      },
    },
    {
      says: "a turn another follows, one that runs or the one asked up to, is not the seat's latest: with no stamp it was canceled, whatever the seat does now",
      async run({ host, app }) {
        const history = app
          .historyOf("a")
          .append([said("one")], "t-1")
          .append([said("two")], "t-2");
        const of = async (until: string | null) =>
          (await host.past("a", null, until)).turns.map(({ outcome, latest, place }) => [
            place.turn,
            outcome.kind,
            latest,
          ]);
        app.put({ id: "a", status: "running", activeTurn: { turnId: "t-2", startedAt: LATER } });
        assert.deepEqual(await of(null), [["t-1", "canceled", false]]);
        history.completed("t-2");
        app.put({ id: "a", status: "idle", activeTurn: null });
        assert.deepEqual(await of("t-2"), [["t-1", "canceled", false]]);
        assert.deepEqual(await of(null), [
          ["t-1", "canceled", false],
          ["t-2", "completed", true],
        ]);
      },
    },
    {
      says: "a row written again after its turn ended is no new turn, nor does it move that turn's end past the start of the next",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle" });
        const history = app.historyOf("a");
        for (const turn of ["t-1", "t-2", "t-3"]) history.append([said(turn)], turn).completed(turn);
        const { epoch } = history.updated(1).updated(2).read();
        const past = await host.past("a", { epoch, seq: 2, turn: "t-2", earlier: [] }, null);
        assert.deepEqual(
          past.turns.map((turn) => turn.place.turn),
          ["t-3"],
        );
        const all = await host.past("a", null, null);
        assert.deepEqual(
          all.turns.map((turn) => turn.place.seq),
          [1, 2, 3],
        );
      },
    },
    {
      says: "asked up to a turn, those before it only, and where that one ends",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle" });
        const history = app.historyOf("a");
        for (const turn of ["t-1", "t-2", "t-3"]) history.append([said(turn)], turn).completed(turn);
        const past = await host.past("a", null, "t-2");
        assert.deepEqual(
          past.turns.map((turn) => turn.place.turn),
          ["t-1"],
        );
        assert.deepEqual(past.through, { epoch: history.read().epoch, seq: 2, turn: "t-2" });
      },
    },
    {
      says: "a history with nothing past the place is one page asked from there, however long it is",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle" });
        const history = app.historyOf("a").append(
          Array.from({ length: 1500 }, () => said("step")),
          "t-1",
        );
        const at = { epoch: history.read().epoch, seq: 1500, turn: "t-1", earlier: [] };
        assert.deepEqual((await host.past("a", at, null)).turns, []);
        assert.deepEqual(
          app.reads.map(({ direction, cursor }) => ({ direction, seq: cursor?.seq })),
          [{ direction: "after", seq: 1500 }],
        );
      },
    },
    {
      says: "a long turn's steps are its first 400 and its last 100, with its final words; a turn whose end lies past what is read is none, and the read says it left some out",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle" });
        const steps = (turn: string, count: number) =>
          app
            .historyOf("a")
            .append(
              Array.from({ length: count }, (_, n) => said(`${turn} step ${n}`)),
              turn,
            )
            .completed(turn);
        steps("t-1", 700);
        const long = await host.past("a", null, null);
        const words = long.turns[0].events.map((event) => (event.kind === "say" ? event.text : ""));
        assert.deepEqual([words.length, words[399], words[400]], [500, "t-1 step 399", "t-1 step 600"]);
        assert.deepEqual([long.turns[0].text, long.unread], ["t-1 step 699", false]);
        steps("t-2", 1500);
        steps("t-3", 1000);
        const past = await host.past("a", null, null);
        assert.deepEqual(
          [past.turns.map((turn) => turn.place.turn), past.turns.at(-1)?.text, past.unread],
          [["t-1", "t-3"], "t-3 step 999", true],
        );
      },
    },
    {
      says: "a history the app replaced holds no turn past a place in the old one: the read says so, and where the new one ends",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle" });
        const history = app.historyOf("a").append([said("one")], "t-1");
        const at = { epoch: history.read().epoch, seq: 1, turn: "t-1", earlier: [] };
        history.reset([{ item: said("one") }, { item: said("two") }]);
        const past = await host.past("a", at, null);
        assert.deepEqual([past.turns, past.unread], [[], true]);
        assert.deepEqual([past.through?.epoch, past.through?.seq], [history.read().epoch, 2]);
      },
    },
    {
      says: "an archived seat's turns are read past one heard of it, never from its start, which would open it again; of an agent the app does not have there is nothing",
      async run({ host, app }) {
        app.put({ id: "a", status: "closed", archivedAt: LATER });
        const history = app
          .historyOf("a")
          .append([said("one")], "t-1")
          .append([said("two")], "t-2")
          .completed("t-2");
        const past = await host.past("a", { epoch: history.read().epoch, seq: 1, turn: "t-1", earlier: [] }, null);
        assert.deepEqual([past.open, past.turns.map((turn) => turn.text)], [false, ["two"]]);
        app.reads.length = 0;
        assert.deepEqual([(await host.past("a", null, null)).turns, app.reads], [[], []]);
        assert.equal((await host.past("missing", null, null)).seat, null);
      },
    },
    {
      says: "a turn that begins, or one that begins and ends, while the history is read is not taken for one that ended: the read is made again, and fails where the seat's turns go on changing",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle", updatedAt: EARLIER });
        const history = app
          .historyOf("a")
          .append([said("one")], "t-1")
          .completed("t-1");
        history.append([said("begun")], "t-2");
        const ids = async () => (await host.past("a", null, null)).turns.map((turn) => turn.place.turn);
        app.duringRead = () => {
          app.duringRead = null;
          app.put({ id: "a", status: "running", activeTurn: { turnId: "t-2", startedAt: LATER } });
        };
        assert.deepEqual(await ids(), ["t-1"]);
        app.put({ id: "a", status: "idle", activeTurn: null });
        app.duringRead = () => {
          app.duringRead = null;
          history.completed("t-2");
          app.put({ id: "a", updatedAt: LATER });
        };
        assert.deepEqual((await host.past("a", null, null)).turns.at(-1)?.outcome, { kind: "completed" });
        app.put({ id: "a", status: "running", activeTurn: { turnId: "t-3", startedAt: LATER } });
        history.append([said("three")], "t-3");
        app.duringRead = () => {
          app.duringRead = null;
          history.completed("t-3");
          app.put({ id: "a", activeTurn: { turnId: "t-4", startedAt: LATER } });
        };
        assert.deepEqual((await host.past("a", null, null)).turns.at(-1)?.outcome, { kind: "completed" });
        app.put({ id: "a", status: "idle", activeTurn: null });
        let touched = 0;
        app.duringRead = () => void app.put({ id: "a", updatedAt: `2026-10-16T11:00:0${(touched += 1)}.000Z` });
        await assert.rejects(ids(), /changed while its history was read/);
      },
    },
    {
      says: "an app that does not answer in time fails",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle" }).hang.add("timeline");
        await assert.rejects(host.past("a", null, null), /did not answer the history request for a/);
      },
    },
  ],
  projects: [
    {
      says: "the projects the app knows, by name and folder",
      async run({ host, app }) {
        app.projects([
          { name: "alpha", path: "/work/alpha" },
          { name: "beta", path: "/work/beta" },
        ]);
        assert.deepEqual(await host.projects(), [
          { name: "alpha", path: "/work/alpha" },
          { name: "beta", path: "/work/beta" },
        ]);
      },
    },
    {
      says: "a list the app does not give in time fails",
      async run({ host, app }) {
        app.hang.add("projects");
        await assert.rejects(host.projects(), /did not answer the list of projects/);
      },
    },
  ],
  address: [
    {
      says: "the app's listen address as the app settles it: PASEO_LISTEN, then its config, then PORT on 127.0.0.1",
      async run({ host }) {
        const config = join(PASEO_HOME, "config.json");
        const env = { listen: process.env.PASEO_LISTEN, port: process.env.PORT };
        try {
          delete process.env.PASEO_LISTEN;
          process.env.PORT = "7001";
          assert.equal(host.address(), "127.0.0.1:7001");
          writeFileSync(config, JSON.stringify({ daemon: { listen: "unix:///tmp/paseo.sock" } }));
          assert.equal(host.address(), "unix:///tmp/paseo.sock");
          process.env.PASEO_LISTEN = "0.0.0.0:7002";
          assert.equal(host.address(), "0.0.0.0:7002");
        } finally {
          rmSync(config, { force: true });
          for (const [name, value] of [
            ["PASEO_LISTEN", env.listen],
            ["PORT", env.port],
          ] as const)
            if (value === undefined) delete process.env[name];
            else process.env[name] = value;
        }
      },
    },
  ],
  notify: [
    {
      says: "a notification reaches the app as the app takes it: title and body each on one line and cut to the app's length, the seat it opens, and its key",
      async run({ host, app }) {
        await host.notify({
          title: `alpha · Decision needed\n${"t".repeat(400)}`,
          body: `line one\n\tline two ${"b".repeat(2000)}`,
          key: " seat-1:q1 ",
          agentId: "seat-1",
        });
        const [sent] = app.notified;
        assert.ok(sent.title.startsWith("alpha · Decision needed t") && sent.title.length === 160, sent.title);
        assert.ok(sent.body.startsWith("line one line two b") && sent.body.length === 500, sent.body);
        assert.deepEqual([sent.key, sent.open], ["seat-1:q1", { type: "agent", agentId: "seat-1" }]);
      },
    },
    {
      says: "two keys past the app's length that share their head reach it as two keys, each within its length",
      async run({ host, app }) {
        const head = "k".repeat(200);
        for (const key of [`${head}:one`, `${head}:two`])
          await host.notify({ title: "t", body: "b", key, agentId: "a" });
        const keys = app.notified.map((one) => one.key!);
        assert.equal(new Set(keys).size, 2, "two keys became one");
        assert.ok(keys.every((key) => key.length <= 128));
      },
    },
    {
      says: "a blank key goes as none, a seat the app would not take opens nothing, and a blank title is named Seatwork: nothing is refused",
      async run({ host, app }) {
        await host.notify({ title: " \n ", body: "b", key: "  ", agentId: " " });
        await host.notify({ title: "t", body: "b", key: "k", agentId: "a".repeat(257) });
        assert.deepEqual(
          app.notified.map((one) => [one.title, one.key, one.open]),
          [
            ["Seatwork", undefined, undefined],
            ["t", "k", undefined],
          ],
        );
      },
    },
    {
      says: "a notification the app does not answer in time fails",
      async run({ host, app }) {
        app.hang.add("notify");
        await assert.rejects(
          host.notify({ title: "t", body: "b", key: "k", agentId: "a" }),
          /did not answer the notification/,
        );
      },
    },
  ],
  reload: [
    {
      says: "a seat at rest, or closed, is given the prompt and keeps its id",
      async run({ host, app }) {
        app.put({ id: "rest", status: "idle" }).put({ id: "shut", status: "closed" });
        assert.equal(await host.reload("rest", "the new page"), "reloaded");
        assert.equal(await host.reload("shut", "the new page"), "reloaded");
        assert.deepEqual(
          app.reloads.map((one) => one.agentId),
          ["rest", "shut"],
        );
      },
    },
    {
      says: "a seat in a turn, or asking a permission, is refused as running and keeps the prompt it has",
      async run({ host, app }) {
        app
          .put({ id: "busy", status: "running" })
          .put({ id: "asks", status: "idle", pendingPermissions: [{}] as never });
        assert.equal(await host.reload("busy", "the new page"), "running");
        assert.equal(await host.reload("asks", "the new page"), "running");
        assert.deepEqual(app.reloads, []);
      },
    },
    {
      says: "a reload the app does not answer in time fails",
      async run({ host, app }) {
        app.put({ id: "a", status: "idle" }).hang.add("reload");
        await assert.rejects(host.reload("a", "the new page"), /did not answer the reload of a/);
      },
    },
  ],
  savedServers: [
    {
      says: "the names of the servers the app saved with an agent, from its record in a project's folder or at the agents folder's root, whatever its line ends and byte order mark, every copy counted; none for one that saved none",
      async run({ host }) {
        try {
          const servers = { docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "x" } } };
          writeRecord(join(AGENTS, "home-me-proj", "a-1.json"), { id: "a-1", config: { mcpServers: servers } }, true);
          assert.deepEqual(host.savedServers("a-1"), { names: ["docs"] });
          writeRecord(join(AGENTS, "a-1.json"), { id: "a-1", config: { mcpServers: { mine: {} } } });
          assert.deepEqual(new Set(namesOf(host.savedServers("a-1"))), new Set(["docs", "mine"]));
          writeRecord(join(AGENTS, "home-me-proj", "a-2.json"), { id: "a-2", config: { model: "m" } });
          writeRecord(join(AGENTS, "home-me-other", "a-3.json"), { id: "a-3", config: { mcpServers: null } });
          assert.deepEqual(host.savedServers("a-2"), { names: [] });
          assert.deepEqual(host.savedServers("a-3"), { names: [] });
        } finally {
          rmSync(AGENTS, { recursive: true, force: true });
        }
      },
    },
    {
      says: "names that cannot be known are said to be, never guessed and never thrown: no agents folder, no record, one not JSON, past its size, of another agent or without a map of servers, an id no file is named by, a folder of agents past its count",
      async run({ host }) {
        try {
          assert.ok("unknown" in host.savedServers("a-1"), "no agents folder");
          writeRecord(join(AGENTS, "p", "a-2.json"), { id: "a-2", config: {} });
          assert.ok("unknown" in host.savedServers("a-1"), "no record");
          mkdirSync(join(AGENTS, "p"), { recursive: true });
          writeFileSync(join(AGENTS, "p", "a-1.json"), '{"id": "a-1", "config": {');
          assert.ok("unknown" in host.savedServers("a-1"), "not JSON");
          const record = JSON.stringify({ id: "a-1", config: { mcpServers: { docs: {} } } });
          writeFileSync(join(AGENTS, "p", "a-1.json"), record.padEnd(limits.agentRecordMostBytes + 1, " "));
          assert.ok("unknown" in host.savedServers("a-1"), "past its size");
          writeFileSync(join(AGENTS, "p", "a-1.json"), record.padEnd(limits.agentRecordMostBytes, " "));
          assert.deepEqual(host.savedServers("a-1"), { names: ["docs"] }, "at its size");
          writeRecord(join(AGENTS, "p", "a-4.json"), { id: "a-1", config: { mcpServers: {} } });
          assert.ok("unknown" in host.savedServers("a-4"), "another agent's");
          writeRecord(join(AGENTS, "p", "a-5.json"), { id: "a-5", config: { mcpServers: ["docs"] } });
          writeRecord(join(AGENTS, "p", "a-6.json"), { id: "a-6", config: "docs" });
          assert.ok("unknown" in host.savedServers("a-5"), "a list of servers");
          assert.ok("unknown" in host.savedServers("a-6"), "no config");
          assert.ok("unknown" in host.savedServers("../p/a-1"), "an id no file is named by");
          for (let n = 0; n < limits.agentFoldersMost; n += 1) mkdirSync(join(AGENTS, `f-${n}`));
          assert.ok("unknown" in host.savedServers("a-1"), "folders past their count");
        } finally {
          rmSync(AGENTS, { recursive: true, force: true });
        }
      },
    },
  ],
};

const AGENTS = join(PASEO_HOME, "agents");

/** Writes an agent record where the app keeps one, as JSON with a byte order mark and Windows line ends where `windows` says. */
function writeRecord(file: string, record: object, windows = false): void {
  mkdirSync(dirname(file), { recursive: true });
  const text = JSON.stringify(record, null, 2);
  writeFileSync(file, windows ? `\uFEFF${text.replace(/\n/g, "\r\n")}` : text);
}

/** The names a read gave, none where it could not. */
const namesOf = (read: ReturnType<Host["savedServers"]>): string[] => ("names" in read ? read.names : []);

/** What a follower of the stream heard: each list's agents by id, each update as id and status, null for one gone, and how often it was told the stream was lost. */
function follower(stream: AgentStream) {
  const lists: string[][] = [];
  const updates: [string, string | null][] = [];
  let lost = 0;
  const stop = stream.follow(
    (agents: readonly LiveSeat[]) => lists.push(agents.map((agent) => agent.id).sort()),
    (id, agent) => updates.push([id, agent?.status ?? null]),
    () => (lost += 1),
  );
  return { lists, updates, lost: () => lost, stop };
}

/** What the screens' stream of agents owes them, run on a Host over a fresh stand-in app modelled on the fork's client (`client/src/index.ts` `agents.list({ subscribe })`, `connection/owned.ts`). */
export const STREAM_CONTRACT: {
  says: string;
  run(subject: { stream: AgentStream; app: StandInApp }): Promise<void>;
}[] = [
  {
    says: "the open agents at its start, background ones among them, then each agent the app changes as it is now, a change made before the daemon answered too, and one archived as gone; stopped, it holds no subscription",
    async run({ stream, app }) {
      app.put({ id: "seen", status: "idle", provider: "claude-lead" });
      app.put({ id: "hidden", status: "idle", provider: "codex-scribe", background: true });
      const heard = follower(stream);
      app.put({ id: "seen", status: "running" });
      await until("the stream's first list", () => heard.lists.length > 0);
      app.put({ id: "seen", status: "error" });
      app.put({ id: "hidden", archivedAt: LATER });
      assert.deepEqual(heard.lists, [["hidden", "seen"]]);
      assert.deepEqual(heard.updates, [
        ["seen", "running"],
        ["seen", "error"],
        ["hidden", null],
      ]);
      assert.equal(app.streaming(), 1);
      heard.stop();
      await until("the subscription of a stopped follower released", () => app.streaming() === 0);
      app.put({ id: "seen", status: "idle" });
      assert.equal(heard.updates.length, 3, "a stopped follower still hears updates");
    },
  },
  {
    says: "stopped before the daemon answered, the subscription is released once it opens",
    async run({ stream, app }) {
      const heard = follower(stream);
      heard.stop();
      assert.equal(app.streaming(), 1, "the daemon had not opened the subscription when the follower stopped");
      await until("the subscription released once it opened", () => app.streaming() === 0);
      assert.deepEqual(heard.lists, []);
    },
  },
  {
    says: "after the plugin's client reconnects, the open agents again",
    async run({ stream, app }) {
      app.put({ id: "seen", status: "idle", provider: "claude-lead" });
      const heard = follower(stream);
      await until("the stream's first list", () => heard.lists.length > 0);
      app.put({ id: "later", status: "idle", provider: "claude-peer" });
      app.reconnect();
      assert.deepEqual(heard.lists, [["seen"], ["later", "seen"]]);
      assert.equal(heard.lost(), 0);
      heard.stop();
    },
  },
  {
    says: "a re-subscription the daemon refuses after a reconnect, or a list it refuses, is told as the stream lost, once; never to a follower stopped before it",
    async run({ stream, app }) {
      app.put({ id: "seen", status: "idle", provider: "claude-lead" });
      const heard = follower(stream);
      await until("the stream's first list", () => heard.lists.length > 0);
      app.reconnect(new Error("the daemon refused the subscription"));
      await until("the stream told lost", () => heard.lost() > 0);
      heard.stop();
      assert.equal(app.streaming(), 0);
      app.refuse.add("list");
      const refused = follower(stream);
      await until("a refused list told as the stream lost", () => refused.lost() > 0);
      const stopped = follower(stream);
      stopped.stop();
      const after = follower(stream);
      await until("a later refused list told", () => after.lost() > 0);
      assert.deepEqual([heard.lost(), refused.lost(), stopped.lost()], [1, 1, 0]);
    },
  },
];
