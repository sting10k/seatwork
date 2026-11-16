import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { roomProjectDir } from "../server/orchestration/registry";
import { SEAT_TMP_DIR } from "../server/paths";
import { GATE_ENV, SKILLS_ENV } from "../server/safety/hooks";
import fork from "../shared/seams.json";
import { SPAWN, SPEC_LABEL } from "../shared/workflow";
import { knownSpecs } from "../server/orchestration/seats";
import { editPolicy, pluginRoom } from "./support/plugin";
import { agentCreate } from "./support/server";
import { parserRepo, type TestSeat } from "./support/seats";

/** Paseo's agent.create.before hook knows the new agent's id and creator: the room refuses there what a seat may not create, and takes over the finish notice where it reports the finish itself; its agent.open.before hook names the env Paseo keeps with a seat and gives it the room's tools. */

/** A port free on this machine now: the room listens on the policy's fixed port, as on a user's machine, so its address holds across a reload. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      server.close(() => resolve(port));
    });
  });

const { call, restart, seat, turnEnds } = pluginRoom(["claude-hq", "claude-supervisor", "claude-lead", "claude-peer"]);

/** What the room's create hook makes of an agent `parent` creates. */
const created = async (provider: string, parent: TestSeat | null, title: string) =>
  (await call("agent.create.before", agentCreate({ provider, cwd: PROJECT, title }, parent?.agent.id ?? null))) as {
    notifyOnFinish: boolean;
    finishReportedBy?: string;
    promptSource?: "full" | "id";
  };

test("an agent a seat's role may not create is refused at its create, before it exists, and its creator reads what it may create; what a person creates is no seat's to refuse", async () => {
  const lead = await seat("lead-spawns", "claude-lead", null, "[Lead] spawns");
  await assert.rejects(created("claude-lead", lead, "[Lead] a second one"), (error: Error) =>
    error.message.includes(SPAWN.lead.join(", ")),
  );
  await assert.rejects(
    created("claude", lead, "a helper of the Lead's own"),
    /an agent that is no seat of the room \(provider claude\) refused/,
  );
  await created("claude-peer", lead, "[Peer] task");
  await created("claude", null, "the person's own agent");
  await created("claude-lead", null, "[Lead] the person's");
});

test("a Supervisor creates a Peer itself, of any spec the room has or none, as a Lead does", async (t) => {
  const dir = parserRepo("supervisor-peers");
  t.after(() => rmSync(join(ROOM_HOME, "projects.json"), { force: true }));
  registerProject(dir, "supervisor-peers");
  const supervisor = await seat("supervisor-peers", "claude-supervisor", null, "[Supervisor] peers", dir);
  const create = (labels: Record<string, string>) =>
    call(
      "agent.create.before",
      agentCreate(
        { provider: "claude-peer", cwd: dir, title: "[Peer] the parser" },
        supervisor.agent.id,
        undefined,
        labels,
      ),
    );
  await create({});
  for (const spec of knownSpecs()) await create({ [SPEC_LABEL]: spec });
});

test("a seat's spec is the label its create names, refused there when the room has no such spec; a tag in its title names none", async () => {
  const lead = await seat("lead-specs", "claude-lead", null, "[Lead] specs");
  const unknown = agentCreate(
    { provider: "claude-peer", cwd: PROJECT, title: "[Peer] the cache" },
    lead.agent.id,
    "peer-spec-unknown",
    {
      [SPEC_LABEL]: "research",
    },
  );
  await assert.rejects(call("agent.create.before", unknown), /no specialization "research"/);

  const labelled = await seat(
    "peer-spec-label",
    "claude-peer",
    lead.agent.id,
    "[Peer] Read the parser",
    PROJECT,
    "review",
  );
  const tagged = await seat("peer-spec-tag", "claude-peer", lead.agent.id, "[Peer:review] Read the parser");
  await turnEnds(labelled, "Two findings.");
  assert.match(
    lead.inbox.at(-1)!,
    /subject="REVIEW from peer/,
    "a Peer labelled with a reviewing spec reports as a reviewer",
  );
  await turnEnds(tagged, "Two findings.");
  assert.match(lead.inbox.at(-1)!, /subject="reply: peer/, "a title's tag makes no reviewer");
});

test("where the room sends a new seat's turns up to its creator, Paseo's finish notice is off and the room is named as who reports the finish; a creator the room sends nothing up to is told of no finish, and no one is named", async () => {
  const hq = await seat("hq-finish", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("supervisor-finish", "claude-supervisor", hq.agent.id, "[Supervisor] demo");
  const lead = await seat("lead-finish", "claude-lead", supervisor.agent.id, "[Lead] finish");
  const notice = ({ notifyOnFinish, finishReportedBy }: Awaited<ReturnType<typeof created>>) => ({
    notifyOnFinish,
    finishReportedBy,
  });
  const reported = { notifyOnFinish: false, finishReportedBy: fork.finishReportedBy };

  assert.deepEqual(notice(await created("claude-peer", lead, "[Peer] task")), reported, "a Lead's Peer");
  assert.deepEqual(notice(await created("claude-lead", supervisor, "[Lead] next")), reported, "a Supervisor's Lead");
  assert.deepEqual(
    notice(await created("claude-supervisor", hq, "[Supervisor] next")),
    { notifyOnFinish: false, finishReportedBy: undefined },
    "nothing a Supervisor writes travels up to HQ, its finish included",
  );
});

test("a room seat an agent outside the room creates keeps Paseo's finish notice as that agent asked it, and no one else is named", async () => {
  const made = (await call(
    "agent.create.before",
    agentCreate({ provider: "claude-supervisor", cwd: PROJECT, title: "[Supervisor] outside" }, "agent-outside-room"),
  )) as { notifyOnFinish: boolean; finishReportedBy?: string };
  assert.deepEqual(
    { notifyOnFinish: made.notifyOnFinish, finishReportedBy: made.finishReportedBy },
    {
      notifyOnFinish: true,
      finishReportedBy: undefined,
    },
  );
});

test("a seat that knows its creator only as its Owner gets a first prompt that names the creator by id alone, without the title that tags its role; a seat that knows its creator's role reads it whole", async () => {
  const hq = await seat("hq-named", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("supervisor-named", "claude-supervisor", hq.agent.id, "[Supervisor] demo");
  const lead = await seat("lead-named", "claude-lead", supervisor.agent.id, "[Lead] named");
  const named = async (made: ReturnType<typeof agentCreate>) =>
    ((await call("agent.create.before", made)) as Awaited<ReturnType<typeof created>>).promptSource ?? "full";
  const create = (provider: string, parent: TestSeat, title: string, labels: Record<string, string> = {}) =>
    agentCreate({ provider, cwd: PROJECT, title }, parent.agent.id, undefined, labels);

  assert.equal(await named(create("claude-lead", supervisor, "[Lead] next")), "id", "a Supervisor's Lead");
  assert.equal(await named(create("claude-peer", lead, "[Peer] task")), "id", "a Lead's Peer");
  assert.equal(
    await named(create("claude-peer", supervisor, "[Peer] look it up", { [SPEC_LABEL]: "search" })),
    "id",
    "a Supervisor's searching Peer",
  );
  assert.equal(await named(create("claude-supervisor", hq, "[Supervisor] next")), "full", "HQ's Supervisor");
});

test("a seat whose creator is no seat above it, as when an agent creates it detached or no room seat creates it, reads that creator by id alone: the envelope names whoever created it, the hook sees no parent", async () => {
  const named = async (parentAgentId: string | null) =>
    (
      (await call(
        "agent.create.before",
        agentCreate({ provider: "claude-lead", cwd: PROJECT, title: "[Lead] loose" }, parentAgentId),
      )) as Awaited<ReturnType<typeof created>>
    ).promptSource ?? "full";

  assert.equal(await named(null), "id", "created detached");
  assert.equal(await named("an-agent-of-no-room-role"), "id", "created by an agent the room does not seat");
});

test("Paseo keeps a seat's own homes and the room's hook address with it, so one reopened while the room is down runs on its homes and, once the room is back, with its hook (hotpatch C)", async () => {
  const open = async (agentId: string, provider: string) =>
    (await call("agent.open.before", {
      request: {
        agentId,
        workspaceId: null,
        provider,
        cwd: PROJECT,
        reason: "resume",
        purpose: "interactive",
        env: {},
      },
    })) as { env: Record<string, string>; persistEnv?: string[] };

  const port = await freePort();
  editPolicy((policy) => (policy.mail.port = port));
  await restart();
  await seat("kept-peer", "claude-peer", null, "[Peer] kept");
  const opened = await open("kept-peer", "claude-peer");
  const persisted = opened.persistEnv ?? [];
  assert.ok(persisted.includes("TMPDIR") && persisted.includes(SKILLS_ENV), "its temporary folder and its skills");
  // what Paseo gives back to an opening no hook answers: the keys the hook named, with the values it laid
  const kept = Object.fromEntries(persisted.filter((key) => key in opened.env).map((key) => [key, opened.env[key]]));
  assert.ok(
    kept[GATE_ENV.url] && kept[GATE_ENV.seat],
    "a seat reopened while the room is down would run without the room's hook",
  );

  await restart();
  const answered = await fetch(`${kept[GATE_ENV.url]}?cli=codex`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-seat": kept[GATE_ENV.seat] },
    body: JSON.stringify({ tool_name: "request_user_input", tool_input: {}, cwd: PROJECT }),
  });
  assert.equal(answered.status, 200);
  assert.equal(
    ((await answered.json()) as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput
      .permissionDecision,
    "deny",
    "the room did not answer the reopened seat's hook",
  );
  assert.equal(
    (await open("kept-own", "claude")).persistEnv,
    undefined,
    "an agent that is no seat keeps nothing of the room's",
  );
});

test("a seat Paseo opens again after the plugin started on an earlier version's files is given the tools it opened with, the room brought up first", async () => {
  const lead = await seat("updated-lead", "claude-lead", null, "[Lead] updated");
  const opened = await lead.shown();
  const file = join(ROOM_HOME, "setup.json");
  const setup = readFileSync(file, "utf8");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(setup), version: "0.1.0" }));
  try {
    await restart();
    assert.deepEqual(await lead.shown(), opened);
  } finally {
    writeFileSync(file, setup);
    await restart();
  }
});

test("the app reading an archived seat's history lays nothing of an opening: no env of the room, no temporary folder", async () => {
  const request = {
    agentId: "archived-hq-read",
    workspaceId: null,
    provider: "claude-hq",
    cwd: PROJECT,
    reason: "resume",
    purpose: "history",
    env: { KEPT: "as the seat's last opening laid it" },
  };
  const read = (await call("agent.open.before", { request })) as { env: Record<string, string>; persistEnv?: string[] };
  assert.deepEqual([read.env, read.persistEnv], [request.env, undefined]);
  assert.ok(!existsSync(join(SEAT_TMP_DIR, request.agentId.slice(0, 8))), "the history's reading laid a seat's folder");
});
