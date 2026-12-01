import assert from "node:assert/strict";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test } from "node:test";
import { SPEC_LABEL } from "../shared/workflow";
import { roomProjectDir } from "../server/orchestration/registry";
import { loginStoreOn } from "./support/acp";
import { git } from "./support/git";
import { pluginRoom } from "./support/plugin";
import { ownPath } from "./support/path";
import { PASEO_HOME } from "../server/paths";
import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import { parserRepo, type SeatStart } from "./support/seats";

/** A seat opens another by the room's own tool: the caller chooses the role, spec, row, worktree and words, the room fills the rest and asks the app once, and the seat stands as one Paseo's create would have made. */

const AGY = "/opt/agy/agy";

ownPath();
const { agents, client, seat, startsSeats, turnEnds } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "codex-peer", "agy-peer"],
  {
    // Antigravity's program named and its home never signed in, a Peer of the standard tier on it; a project past its cap
    policy: (policy) => {
      policy.acp.agents.agy = { command: AGY };
      policy.budget = { projects: { [join(PROJECT, "..", "open-capped")]: { dailyTurns: 1 } } };
    },
    before: () => {
      registerProject(PROJECT, "demo");
      const table = join(ROOM_HOME, "room", "models.json");
      const models = JSON.parse(readFileSync(table, "utf8"));
      models.peer.tiers.standard.providers.push("agy-peer/agy-model");
      writeFileSync(table, JSON.stringify(models));
    },
  },
);

/** The app's workspaces as the room asks for them: each folder opened, each name set, and the worktrees made, which the app opens a workspace on. */
function workspaces() {
  const opened: string[] = [];
  const named: string[] = [];
  const open = client.workspaces.open as (input: { cwd: string }) => Promise<{ id: string }>;
  client.workspaces = {
    ...client.workspaces,
    open: async (input: { cwd: string }) => {
      opened.push(input.cwd);
      const workspace = await open(input);
      return { ...workspace, setTitle: async (title: string) => (named.push(title), { title }) };
    },
    create: async (options: { source: { cwd: string; branchName: string } }) => {
      const directory = join(PASEO_HOME, "worktrees", options.source.branchName.replace(/\//g, "-"));
      git(options.source.cwd, "worktree", "add", "-q", "-b", options.source.branchName, directory);
      return { id: (await open({ cwd: directory })).id, directory };
    },
  };
  return { opened, named };
}

/** A project of its own, a git repository the room knows by `name`. */
function project(name: string): string {
  const root = realpathSync(parserRepo(name));
  registerProject(root, name);
  return root;
}

/** The first line of a spec's page as the room keeps it. */
const page = (spec: string) => readFileSync(join(ROOM_HOME, "room", "specs", `${spec}.md`), "utf8").split("\n")[0];

/** The seat a start made. */
const made = (start: SeatStart | undefined) => {
  assert.ok(start?.seat, start?.error?.message ?? "no start");
  return start.seat;
};

test("a Supervisor opens a Lead in a worktree it made, and the Lead a Peer: one create each, under its caller, on the row's provider, model, mode and thinking, the spec's label under the room's key and its page in the Peer's prompt, the Peer in the Lead's own workspace and another in the Lead's worktree", async () => {
  const root = project("open-chain");
  const starts = startsSeats();
  const { opened, named } = workspaces();
  const supervisor = await seat("sup-open", "claude-supervisor", null, "[Supervisor] open", root);
  const tree = JSON.parse(await supervisor.call("seatwork_worktree", { do: "make", name: "parser" })) as {
    worktree: string;
    workspaceId: string;
  };
  await supervisor.call("seatwork_open", {
    role: "lead",
    worktree: "parser",
    title: "Build the parser",
    brief: "Build the parser.",
  });
  const lead = made(starts[0]);
  assert.equal(starts[0].workspaceId, tree.workspaceId);
  assert.equal(starts[0].request.config.provider, "claude-lead/claude-opus-5-5", "the row's first provider");

  const answer = await lead.call("seatwork_open", {
    role: "peer",
    spec: "review",
    tier: "outside",
    title: "Review the parser change",
    brief: "Review the parser change on this branch.",
  });
  assert.equal(starts.length, 2, "one create");
  const peer = made(starts[1]);
  assert.deepEqual(starts[1].request.labels, { "paseo.parent-agent-id": lead.agent.id, [SPEC_LABEL]: "review" });
  assert.equal(starts[1].request.prompt, "Review the parser change on this branch.");
  assert.equal(starts[1].request.title, "[Peer] Review the parser change");
  assert.deepEqual(
    [starts[1].config?.provider, starts[1].config?.model, starts[1].config?.modeId, starts[1].config?.thinkingOptionId],
    ["codex-peer", "gpt-6.1-sol", "full-access", "high"],
  );
  assert.equal(starts[1].workspaceId, tree.workspaceId, "the Peer shares the Lead's own workspace");
  assert.equal(starts[1].cwd, tree.worktree);
  assert.ok(peer.prompt.includes(page("review")), "the reviewer was not given its spec's page");
  for (const word of [peer.agent.id, "codex-peer/gpt-6.1-sol", "outside", tree.worktree, "report"])
    assert.ok(answer.includes(word), `${word}: ${answer}`);

  const own = JSON.parse(await lead.call("seatwork_worktree", { do: "make", name: "fixture" })) as {
    worktree: string;
    workspaceId: string;
  };
  await lead.call("seatwork_open", {
    role: "peer",
    tier: "light",
    worktree: "fixture",
    title: "Add a fixture",
    brief: "Add one.",
  });
  assert.deepEqual([starts[2].workspaceId, starts[2].cwd], [own.workspaceId, own.worktree]);
  assert.equal(starts[2].request.config.provider, "claude-peer/claude-haiku-5-5", "the row's first provider");
  // a worktree its Supervisor made is not the Lead's to open a seat in
  const theirs = await lead
    .call("seatwork_open", { role: "peer", tier: "light", worktree: "parser", title: "Add", brief: "Add." })
    .then(
      () => "opened",
      (error: Error) => error.message,
    );
  assert.ok(theirs.includes("fixture"), theirs);
  assert.equal(starts.length, 3);
  // the worktree's workspace is the room's to know, the caller's its own: none was asked of the app
  assert.deepEqual(opened, []);
  assert.deepEqual(named, [], "a workspace was renamed");
});

test("a spec that is not one of the room's is refused with the room's specs, and nothing is created or opened", async () => {
  const root = project("open-spec");
  const starts = startsSeats();
  const { opened } = workspaces();
  const lead = await seat("lead-open-spec", "claude-lead", null, "[Lead] spec", root);
  await assert.rejects(
    lead.call("seatwork_open", {
      role: "peer",
      spec: "reviewer",
      tier: "standard",
      title: "Review",
      brief: "Review it.",
    }),
    (error: Error) => ["arch", "review", "scout", "search"].every((spec) => error.message.includes(spec)),
  );
  // a role the caller's role may not create is not one it is offered
  await assert.rejects(
    lead.call("seatwork_open", { role: "lead", title: "Lead", brief: "Lead it." }),
    (error: Error) => error.message.includes("peer") && !error.message.includes("supervisor"),
  );
  assert.deepEqual([starts.length, opened.length], [0, 0]);
});

test("each call the tool cannot resolve is refused with the valid values, before anything is created or a workspace opened", async () => {
  const root = project("open-refused");
  const other = project("open-elsewhere");
  const starts = startsSeats();
  const { opened } = workspaces();
  // two folders of one name, registered under two names: the folder's name alone names both
  const twins = ["open-twin-a", "open-twin-b"].map((name) => {
    const folder = realpathSync(parserRepo(join(name, "twin")));
    registerProject(folder, name);
    return folder;
  });
  const supervisor = await seat("sup-open-refused", "claude-supervisor", null, "[Supervisor] refused", root);
  const lead = await seat("lead-open-refused", "claude-lead", supervisor.agent.id, "[Lead] refused", root);
  const hq = await seat("hq-open-refused", "claude-hq", null, "[HQ] refused", roomProjectDir());
  const peer = { role: "peer", title: "Do it", brief: "Do it." };
  const run = { role: "supervisor", title: "Run it", brief: "Run it." };
  for (const [caller, args, valid] of [
    [lead, { ...peer, tier: "deep", brief: " \n\t " }, ["brief"]],
    [hq, run, ["give `project`", "open-refused", "open-twin-a"]],
    [hq, { ...run, project: "twin" }, ["several", "open-twin-a", "open-twin-b"]],
    [lead, peer, ["light", "standard", "deep", "outside", "outside-deep"]],
    [lead, { ...peer, tier: "huge" }, ["light", "standard", "deep", "outside", "outside-deep"]],
    [lead, { ...peer, tier: "deep", provider: "codex-peer/gpt-6.1-sol" }, ["claude-peer/claude-opus-5-5"]],
    [lead, { ...peer, tier: "deep", worktree: "nowhere" }, ["none"]],
    [lead, { ...peer, tier: "deep", project: "open-elsewhere" }, [root]],
    [lead, { ...peer, tier: "deep", brief: "x".repeat(100_001) }, ["100000"]],
    [lead, { ...peer, tier: "deep", title: " " }, ["title"]],
    [supervisor, { role: "lead", tier: "deep", title: "Build", brief: "Build." }, ["tier"]],
    [
      supervisor,
      { role: "lead", provider: "claude-lead/claude-haiku-5-5", title: "Build", brief: "Build." },
      ["claude-lead/claude-opus-5-5", "claude-lead/claude-fable-5-2"],
    ],
  ] as const) {
    const refusal = await caller.call("seatwork_open", args).then(
      () => assert.fail(`${JSON.stringify(args).slice(0, 120)} was not refused`),
      (error: Error) => error.message,
    );
    for (const word of valid) assert.ok(refusal.includes(word), `${word}: ${refusal}`);
  }
  assert.deepEqual([starts.length, opened.length], [0, 0]);
  assert.ok(other && twins.length === 2);
});

test("each role that opens seats is offered, as the roles to open, exactly those its spawn rule names, and a role outside them is refused", async () => {
  const spawn = JSON.parse(readFileSync(join(__dirname, "..", "shared", "workflow.json"), "utf8")).spawn as Record<
    string,
    string[]
  >;
  const root = project("open-roles");
  const starts = startsSeats();
  const opening = Object.entries(spawn).filter(([, roles]) => roles.length > 0);
  assert.ok(opening.length > 1, "more than one role opens seats");
  for (const [role, roles] of opening) {
    const where = role === "hq" ? roomProjectDir() : root;
    const caller = await seat(`${role}-open-roles`, `claude-${role}`, null, `[${role}] roles`, where);
    const open = (await caller.shown()).find((tool) => tool.name === "seatwork_open");
    // one role is written as a constant, several as a list
    const offered = open?.inputSchema.properties.role ?? {};
    assert.deepEqual([...(offered.enum ?? [offered.const])].sort(), [...roles].sort(), role);
    const outside = Object.keys(spawn).find((other) => !roles.includes(other))!;
    await assert.rejects(caller.call("seatwork_open", { role: outside, title: "Open", brief: "Open." }), role);
  }
  assert.equal(starts.length, 0);
});

test("a create the room's hook refuses is the tool's answer in the hook's own sentence: a project the budget holds, an ACP agent's home not signed in", async (t) => {
  // a home with no login file is not signed in where the agent keeps its login only there
  loginStoreOn(t, []);
  const capped = project("open-capped");
  const starts = startsSeats();
  workspaces();
  const lead = await seat("lead-open-capped", "claude-lead", null, "[Lead] capped", capped);
  await lead.call("seatwork_open", { role: "peer", tier: "light", title: "First pass", brief: "Pass." });
  const first = made(starts[0]);
  Object.assign(agents[first.agent.id], {
    current: () => ({ status: "idle", provider: "claude-peer" }),
  });
  await turnEnds(first, "A first pass.");
  const held = await lead.call("seatwork_open", { role: "peer", tier: "light", title: "Second", brief: "Again." }).then(
    () => "opened",
    (error: Error) => error.message,
  );
  assert.match(held, /^seatwork: claude-peer refused: .*open-capped is held by the room's budget/);

  const root = project("open-agy");
  const other = await seat("lead-open-agy", "claude-lead", null, "[Lead] agy", root);
  const unsigned = await other
    .call("seatwork_open", {
      role: "peer",
      tier: "standard",
      provider: "agy-peer/agy-model",
      title: "Try",
      brief: "Try.",
    })
    .then(
      () => "opened",
      (error: Error) => error.message,
    );
  assert.match(unsigned, /^seatwork: agy-peer refused: /);
  assert.ok(unsigned.includes(AGY), unsigned);
});

test("a Supervisor's Lead and HQ's Supervisor open in the workspace on the project's root: the one the app has, its name kept, or one the app makes", async () => {
  const root = project("open-root");
  const fresh = project("open-fresh");
  const starts = startsSeats();
  const standing = await (client.workspaces.open as (input: { cwd: string }) => Promise<{ id: string }>)({ cwd: root });
  const { named } = workspaces();
  const supervisor = await seat("sup-open-root", "claude-supervisor", null, "[Supervisor] root", join(root, "src"));
  await supervisor.call("seatwork_open", { role: "lead", title: "Build", brief: "Build it." });
  assert.deepEqual([starts[0].workspaceId, starts[0].cwd], [standing.id, root]);

  const hq = await seat("hq-open", "claude-hq", null, "[HQ] room", roomProjectDir());
  const answer = await hq.call("seatwork_open", {
    role: "supervisor",
    project: "open-fresh",
    title: "Run open-fresh",
    brief: "Run it.",
  });
  // a Supervisor reports to a person, not to HQ: the room reports no finish of it
  assert.ok(!answer.includes("report"), answer);
  assert.equal(starts[1].cwd, fresh);
  assert.ok(starts[1].workspaceId && starts[1].workspaceId !== standing.id, "no workspace made on the fresh root");
  assert.equal(starts[1].request.labels?.["paseo.parent-agent-id"], hq.agent.id);
  assert.deepEqual(named, [], "a workspace was named");
});

test("a seat the tool opened is the room's as Paseo's create would have made it: listed under its caller, its finish reported to the caller, its caller its parent; the same call again opens a second seat", async () => {
  const root = project("open-same");
  const starts = startsSeats();
  workspaces();
  const lead = await seat("lead-open-same", "claude-lead", null, "[Lead] same", root);
  const same = { role: "peer", tier: "standard", title: "Write the store", brief: "Write it." };
  await lead.call("seatwork_open", same);
  // a retry is the whole brief again: a second seat, not the first again
  await lead.call("seatwork_open", same);
  assert.equal(new Set(starts.map((one) => made(one).agent.id)).size, 2);
  const peer = made(starts[0]);
  // Paseo archives a seat's children with it by the parent label its create named (agent-manager.ts cascadeArchiveChildren)
  assert.equal(starts[0].request.labels?.["paseo.parent-agent-id"], lead.agent.id);
  assert.ok((await lead.call("seatwork_seats", {})).includes(peer.agent.id), "not listed under its caller");
  await turnEnds(peer, "The store is written; npm test passes.");
  assert.ok(
    lead.inbox.some((text) => text.includes("The store is written; npm test passes.")),
    lead.inbox.join("\n---\n"),
  );
});

test("HQ registers a folder Paseo has no project for yet: the room opens a workspace on it, which Paseo names, and registers it; a folder Paseo has is not opened again", async () => {
  const folder = realpathSync(parserRepo("open-new"));
  startsSeats();
  const { opened, named } = workspaces();
  // as the app has it: a folder with a workspace is a project
  client.projects = {
    ...client.projects,
    list: async () => ({
      projects: opened.map((path) => ({ projectId: path, projectDisplayName: basename(path), projectRootPath: path })),
    }),
  };
  const hq = await seat("hq-open-new", "claude-hq", null, "[HQ] room", roomProjectDir());
  const answer = await hq.call("seatwork_register_project", { path: folder, law: "- Commits: one per task" });
  assert.ok(answer.startsWith("registered: open-new at "), answer);
  // a folder Paseo has is not opened again
  await hq.call("seatwork_register_project", { path: folder });
  assert.deepEqual([opened, named], [[folder], []]);
});
