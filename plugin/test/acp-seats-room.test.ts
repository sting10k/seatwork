import assert from "node:assert/strict";
import type { SetupCheck } from "../shared/setup";
import { spawn } from "node:child_process";
import { type Dirent, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path, { dirname, join, relative } from "node:path";
import { mock, test } from "node:test";
import { gitShell } from "../server/programs";
import { ACP_AGENTS, type AcpAgent } from "../shared/harness";
import { editPolicy, pluginRoom } from "./support/plugin";
import { loginStoreOn } from "./support/acp";
import { MACHINE_PATH, ownPath } from "./support/path";
import { keptRetries, PLUGIN_DIR, PROJECT, ROOM_HOME } from "./support/room";
import { type TestSeat, turnOf } from "./support/seats";
import { agentCreate } from "./support/server";
import { git, repoWith } from "./support/git";
import { until } from "./support/until";

/** Seats on ACP agents, each agent a profile of data: Antigravity's as shipped, and a made-up one that differs from it in every capability and that no code names. */

// a made-up agent: its home named by a variable, its role in Paseo's system prompt, no seam beyond the room's, no hook, a question tool of its own, mail for now by a carrier the room does not build, else at a turn's end, a mode, other failures, two sign-in files and no credential store, a line kept out of commits, a logs folder
(ACP_AGENTS as Record<string, AcpAgent>).kite = {
  label: "Kite",
  program: "made-up-kite",
  args: ["serve", "--state={home}"],
  homeEnv: "KITE_HOME",
  role: { channel: "system" },
  seams: [],
  hook: null,
  questionTools: ["kite_ask"],
  carriers: ["refusal", "turnEnd"],
  mode: "kite-auto",
  failures: { codes: { "-32603": "service" }, sentences: [{ text: "Kite is out of credit", kind: "limited" }] },
  signIn: { files: [["auth/kite.json", "auth/kite.key"]], how: "Sign Kite in at {home} yourself." },
  keepOutOfCommits: ["/.kite/"],
  logs: "logs",
};
// another, whose policy names no path and whose program is not on the PATH
(ACP_AGENTS as Record<string, AcpAgent>).wren = {
  ...ACP_AGENTS.kite,
  label: "Wren",
  program: "made-up-wren",
  homeEnv: "WREN_HOME",
};

const AGY = "/opt/agy/agy";

ownPath();

const { call, client, context, seat, sends, turnEnds, fails, endTurn } = pluginRoom(
  ["claude-supervisor", "claude-lead", "agy-lead", "kite-lead", "wren-lead", "claude-peer", "agy-peer", "kite-peer"],
  {
    policy: (policy) => {
      policy.acp.agents.agy = { command: AGY };
      policy.acp.agents.kite = { command: "/opt/kite/kite" };
    },
    // a Lead may sit on any of the agents, a Peer of the standard tier on Antigravity or Kite
    before: () => {
      const table = join(ROOM_HOME, "room", "models.json");
      const models = JSON.parse(readFileSync(table, "utf8"));
      models.seats.lead.alternatives = [
        { provider: "agy-lead/agy-model", thinking: "default" },
        { provider: "kite-lead/kite-model", thinking: "default" },
        { provider: "wren-lead/wren-model", thinking: "default" },
      ];
      models.peer.tiers.standard.providers.push("agy-peer/agy-model", "kite-peer/kite-model");
      writeFileSync(table, JSON.stringify(models));
    },
  },
);

const home = (agent: string) => join(ROOM_HOME, "acp", agent);
const hooksFile = () => join(home("agy"), "config", "hooks.json");
const LOGIN = () => `${AGY} acp --gemini_dir ${home("agy")} --login`;

/** The owner signs an agent's home in, as its own login leaves it: the files the profile names. */
function signIn(agent: string, files: string[]): void {
  for (const file of files) {
    mkdirSync(dirname(join(home(agent), file)), { recursive: true });
    writeFileSync(join(home(agent), file), "{}");
  }
}
const signInAgy = () => signIn("agy", ["antigravity-cli/antigravity-oauth-token"]);
const signInKite = () => signIn("kite", ["auth/kite.json", "auth/kite.key"]);

/** A turn of the seat begins, as the app reports one. */
const startTurn = (who: TestSeat, turnId: string) =>
  call("agent.turn.before", { agent: who.agent, turnId, turn: turnOf(turnId) }, context);

/** The Seatwork screen's checks, on an app whose config names this plugin's folder. */
const screen = async () => {
  client.config = { get: async () => ({ config: { plugins: { seatwork: { path: PLUGIN_DIR } } } }) };
  client.providers = { waitForReady: async () => ({ entries: [] }) };
  return ((await call("rpc setup.state", {}, context)) as { checks: SetupCheck[] }).checks;
};

const waiting = async () =>
  ((await call("rpc room.waiting", {}, context)) as { waiting: { agentId: string; what: string }[] }).waiting;

/** What the app asks the room for a seat it creates: refused with the room's words, or the request as the room gives it back. */
const created = (provider: string, id: string) =>
  call(
    "agent.create.before",
    agentCreate({ provider, cwd: PROJECT, title: "[Lead] mesh" }, null, id),
    context,
  ) as Promise<{
    config: { modeId?: string; systemPrompt: string };
  }>;

/** The environment the room gives a seat's session as the app opens it. */
const openedEnv = async (provider: string, id: string) =>
  (
    (await call(
      "agent.open.before",
      {
        request: {
          agentId: id,
          workspaceId: null,
          provider,
          cwd: PROJECT,
          reason: "create",
          purpose: "interactive",
          env: {},
        },
      },
      context,
    )) as { env: Record<string, string> }
  ).env;

/** The room's words in a create's refusal, after the seat's name. */
const refusalOf = (error: Error) => error.message.slice(error.message.indexOf("refused: ") + "refused: ".length);

test("an ACP agent's home not signed in is shown on the Seatwork screen with the command that signs it in, and a seat's create is refused in the same words; a missing program is told first", async (t) => {
  // a home with no login file is not signed in where the agent keeps its login only there
  loginStoreOn(t, []);
  const check = (await screen()).find((one) => one.id === "acp-agy");
  assert.equal(check?.ok, false, "the screen shows Antigravity's home signed in");
  assert.ok(check?.detail?.includes(LOGIN()), check?.detail);
  await assert.rejects(created("agy-lead", "unsigned-agy"), (error: Error) => {
    assert.ok(refusalOf(error).includes("is not signed in"), error.message);
    assert.ok(check?.detail?.includes(refusalOf(error)), `${check?.detail}\n${error.message}`);
    return true;
  });
  // with its program not here either, the program is what its owner is told of first, on the screen as at the create
  const wren = (await screen()).find((one) => one.id === "acp-wren");
  assert.equal(wren?.ok, false, "a seat chosen on an agent whose program is not here shows no failing check");
  await assert.rejects(created("wren-lead", "unnamed-wren"), (error: Error) => {
    assert.match(refusalOf(error), /made-up-wren.*acp\.agents\.wren\.command/);
    assert.ok(wren?.detail?.includes(refusalOf(error)), `${wren?.detail}\n${error.message}`);
    return true;
  });
  // half a sign-in is none
  signIn("kite", ["auth/kite.json"]);
  await assert.rejects(created("kite-lead", "half-signed"), /is not signed in/);
  assert.equal((await screen()).find((one) => one.id === "acp-kite")?.ok, false);
});

test("on a system where Antigravity may keep its login in the credential store, a home with no login file reads as one the room cannot tell: the screen says so, with the command, and a seat is not refused", async (t) => {
  loginStoreOn(t, [process.platform]);
  const check = (await screen()).find((one) => one.id === "acp-agy");
  assert.equal(check?.ok, null);
  assert.match(check?.detail ?? "", /cannot tell/);
  assert.ok(check?.detail?.includes(LOGIN()), check?.detail);
  assert.deepEqual(
    [check?.acp?.line, check?.acp?.press, check?.acp?.command],
    ["Sign-in cannot be checked on this system.", "How to sign in", LOGIN()],
  );
  await created("agy-lead", "keyring-agy");
});

const WINDOWS = process.platform === "win32";
const SH = WINDOWS ? gitShell() : null;
/** Why this machine cannot run the hook line by the shell its agent runs it in: on Windows the room lays none without Git's sh.exe, elsewhere it runs in /bin/sh; null where it can. */
const noLineShell = WINDOWS
  ? SH
    ? null
    : "Git for Windows' sh.exe is not on PATH: the room lays no hook line on Windows without it"
  : existsSync("/bin/sh")
    ? null
    : "/bin/sh is absent";

test(
  "a seat on Antigravity, signed in, is created with its role in its prompt in the mode its profile names, with no thinking level whatever its creator passed, its seat named on its process, and the room's two hooks laid once in its home's own config, what an earlier release laid in a folder handed to its sessions cleared and nothing else of that folder; each line, run by the shell its platform's agent runs it in, answers for the room, or lets the agent go on when the room gives no answer",
  { skip: noLineShell ?? false },
  async () => {
    signInAgy();
    signInKite();
    const earlier = join(home("agy"), "room");
    mkdirSync(join(earlier, ".agents"), { recursive: true });
    for (const file of [join(".agents", "hooks.json"), "room-guard.sh", "mine.txt"])
      writeFileSync(join(earlier, file), "{}");
    assert.equal((await screen()).find((one) => one.id === "acp-agy")?.ok, true);
    const lead = await created("agy-lead", "agy-lead-made");
    assert.deepEqual(
      readdirSync(earlier),
      ["mine.txt"],
      "the room's earlier hook folder was not cleared to what is not the room's",
    );
    assert.equal(lead.config.modeId, "default");
    const leveled = (await call(
      "agent.create.before",
      agentCreate(
        { provider: "agy-lead", cwd: PROJECT, title: "[Lead] mesh", model: "agy-model", thinkingOptionId: "default" },
        null,
        "agy-lead-leveled",
      ),
      context,
    )) as { config: { model?: string; thinkingOptionId?: string } };
    assert.equal(leveled.config.model, "agy-model");
    assert.equal(leveled.config.thinkingOptionId, undefined);
    assert.match(lead.config.systemPrompt, /## This runtime: an ACP agent/);
    // the home its seats share holds no role's skills: each is listed at the room's own copy
    const skills = join(ROOM_HOME, "room", "skills", "lead");
    for (const name of readdirSync(skills))
      assert.ok(
        lead.config.systemPrompt.includes(`(file: ${join(skills, name, "SKILL.md")})`),
        `${name} is not listed`,
      );
    const env = await openedEnv("agy-lead", "agy-lead-made");
    assert.equal(env.SEATWORK_GATE_SEAT, "agy-lead-made");
    await created("agy-peer", "agy-peer-made");
    await openedEnv("agy-peer", "agy-peer-made");

    const laid = JSON.parse(readFileSync(hooksFile(), "utf8"));
    const guard = laid["room-guard"]?.PreToolUse?.[0]?.hooks?.[0]?.command as string;
    const note = laid["room-guard"]?.PreInvocation?.[0]?.command as string;
    assert.deepEqual(laid, {
      "room-guard": {
        PreToolUse: [{ matcher: "", hooks: [{ type: "command", command: guard, timeout: 10 }] }],
        PreInvocation: [{ type: "command", command: note, timeout: 10 }],
      },
    });
    if (WINDOWS) {
      const script = join(home("agy"), "config", "room-guard.sh").replaceAll("\\", "/");
      const sh = SH!.replaceAll("\\", "/");
      assert.equal(guard, `"${sh}" "${script}" agy "{\\"decision\\":\\"allow\\"}"`);
      assert.equal(note, `"${sh}" "${script}" agy "{}"`);
    } else {
      assert.match(guard, / room-guard agy '\{"decision":"allow"\}'$/);
      assert.match(note, / room-guard agy '\{\}'$/);
    }

    // the lines as Antigravity runs them, through its platform's shell (cmd.exe on Windows, sh elsewhere), with the payload on stdin
    const shell = (line: string, env: NodeJS.ProcessEnv) =>
      WINDOWS
        ? spawn(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `"${line}"`], {
            env: { ...env, SystemRoot: process.env.SystemRoot },
            windowsVerbatimArguments: true,
          })
        : spawn("/bin/sh", ["-c", line], { env });
    const run = (line: string, body: object, gate: Record<string, string>) =>
      new Promise<string>((resolve, reject) => {
        const child = shell(line, { PATH: MACHINE_PATH, ...gate });
        let out = "";
        child.stdout.on("data", (chunk) => (out += chunk));
        child.on("error", reject);
        child.on("close", () => resolve(out));
        // a line that answers without reading its payload closes its input first
        child.stdin.on("error", () => {});
        child.stdin.end(JSON.stringify(body));
      });
    const asking = { hookEventName: "PreToolUse", toolCall: { name: "request_user_input", args: {} }, cwd: PROJECT };
    assert.equal(JSON.parse(await run(guard, asking, env)).decision, "deny");
    assert.equal(
      await run(guard, { ...asking, toolCall: { name: "run_command", args: {} } }, env),
      '{"decision":"allow"}',
    );
    assert.equal(await run(guard, asking, {}), '{"decision":"allow"}', "the room gone, the agent was not let go on");
    assert.equal(await run(note, { hookEventName: "PreInvocation", invocationNum: 0 }, env), "{}");
    assert.equal(await run(note, { hookEventName: "PreInvocation", invocationNum: 0 }, {}), "{}");

    const kite = await created("kite-lead", "kite-lead-made");
    assert.equal((await openedEnv("kite-lead", "kite-lead-made")).KITE_HOME, home("kite"));
    assert.equal(kite.config.modeId, "kite-auto");
    const laidInKite = (readdirSync(home("kite"), { recursive: true, withFileTypes: true }) as Dirent[])
      .filter((entry) => !entry.isDirectory())
      .map((entry) => relative(home("kite"), join(entry.parentPath, entry.name)));
    assert.deepEqual(
      laidInKite.sort(),
      [join("auth", "kite.json"), join("auth", "kite.key")],
      "the room laid a file for an agent that runs no hook",
    );
  },
);

test("the room's guard on Antigravity answers outright: a question tool refused with a reason, any other call allowed, a call that names the home its seats share refused, the session's own folder there left to it; no answer carries a mail for now", async () => {
  signInAgy();
  const supervisor = await seat("supervisor-agy-hook", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-agy-hook", "agy-lead", supervisor.agent.id, "[Lead] mesh");
  await startTurn(lead, "agy-hook");
  const body = "Keep the docs port at 9876.";
  await supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body });
  const answer = async (tool: string, args: object, at?: string) => JSON.parse(await lead.hook(tool, args, at, "agy"));

  const asked = await answer("request_user_input", {});
  assert.deepEqual(Object.keys(asked), ["decision", "reason"]);
  assert.equal(asked.decision, "deny");
  assert.ok(!asked.reason.includes(body), "the refusal carried the mail");
  assert.equal(await lead.hook("run_command", { CommandLine: "ls" }, undefined, "agy"), '{"decision":"allow"}');
  // a question tool of the agent's own, where its profile names one, is refused as the room's are
  const profile = ACP_AGENTS.agy as { questionTools: readonly string[] };
  const shipped = profile.questionTools;
  profile.questionTools = ["agy_asks"];
  try {
    assert.equal((await answer("agy_asks", {})).decision, "deny", "the agent's own question tool was let through");
  } finally {
    profile.questionTools = shipped;
  }

  const named = [
    ["write_file", { Path: hooksFile(), Content: "{}" }],
    ["run_command", { CommandLine: `cat ${join(home("agy"), "antigravity-cli", "antigravity-oauth-token")} | head` }],
    ["run_command", { CommandLine: `ls ${home("agy")}` }],
    // a path that climbs back into the home
    ["write_file", { Path: join(ROOM_HOME, "projects") + "/../acp/agy/config/hooks.json", Content: "{}" }],
    // a command of two lines
    ["run_command", { CommandLine: `cd ${PROJECT}\ncp ${hooksFile()} /tmp/kept.json` }],
    // a path in quotes, written straight after a redirection
    ["run_command", { CommandLine: `echo '{}' >"${hooksFile()}"` }],
    // a climb back out of the session's own folder, on the second line of a command
    [
      "run_command",
      {
        CommandLine: `cd ${PROJECT}\ncat ${join(home("agy"), "antigravity-cli", "brain", lead.agent.id)}/../../antigravity-oauth-token`,
      },
    ],
  ] as const;
  for (const [tool, args] of named) {
    const refused = await answer(tool, args);
    assert.equal(refused.decision, "deny", `${tool} ${JSON.stringify(args)}`);
    assert.ok(refused.reason.includes(home("agy")), refused.reason);
    assert.ok(!refused.reason.includes(body), "the refusal carried the mail");
  }
  // a path taken from the call's folder
  assert.equal((await answer("write_file", { Path: "hooks.json" }, join(home("agy"), "config"))).decision, "deny");
  const own = join(home("agy"), "antigravity-cli", "brain", lead.agent.id, "task.md");
  for (const [tool, args] of [
    ["write_file", { Path: own, Content: "plan" }],
    ["write_file", { Path: join(PROJECT, "a.txt"), Content: "a" }],
    ["run_command", { CommandLine: `ls ${home("agy")}2` }],
    // a path that climbs out of the home
    ["run_command", { CommandLine: `ls ${home("agy")}/../../projects` }],
    // what a seat writes into a file, and a mail by a room tool, may name the home
    ["write_file", { Path: join(PROJECT, "notes.md"), Content: `The room keeps its sign-in in ${home("agy")}.` }],
    ["mcp_room_seatwork_mail", { to: "supervisor", body: `Is ${hooksFile()} the room's?`, toolSummary: "Ask" }],
  ] as const)
    assert.equal((await answer(tool, args)).decision, "allow", `${tool} ${JSON.stringify(args)}`);
  assert.ok((await lead.invocation("agy", 0)).includes(body), "the mail did not wait for the next model call");
});

test("the room's guard on Antigravity refuses its reading tool the files the room keeps in the home, the sign-in's and the hook's, by any spelling of their path, and the user's own login of the agent, which the home's link points at, whichever way the policy signs the home in; any other read is allowed: a file of the agent's own in the home, the session's own folder, a folder that holds a closed file, a project file", async () => {
  signInAgy();
  const supervisor = await seat("supervisor-agy-read", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-agy-read", "agy-lead", supervisor.agent.id, "[Lead] read");
  await startTurn(lead, "agy-read");
  const read = async (path: string, at = PROJECT) =>
    JSON.parse(await lead.hook("read_file", { Path: path }, at, "agy"));
  const token = join(home("agy"), "antigravity-cli", "antigravity-oauth-token");
  // the user's own login, in the test's own home, which the room's link points at
  const own = join(process.env.HOME!, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  mkdirSync(dirname(own), { recursive: true });
  writeFileSync(own, "the user's own login");
  for (const [path, at] of [
    [hooksFile(), PROJECT],
    ["antigravity-oauth-token", join(home("agy"), "antigravity-cli")],
    [relative(PROJECT, token), PROJECT],
  ] as const) {
    const refused = await read(path, at);
    assert.equal(refused.decision, "deny", `${path} from ${at}`);
    assert.ok(refused.reason.includes(home("agy")), refused.reason);
  }
  for (const signIn of ["link", "own"]) {
    editPolicy((policy) => void (policy.acp.agents.agy = { ...policy.acp.agents.agy, signIn }));
    const refused = await read(own);
    assert.equal(refused.decision, "deny", `the user's own login, signIn ${signIn}`);
    assert.ok(refused.reason.includes(own) && !refused.reason.includes(home("agy")), refused.reason);
  }
  for (const path of [
    join(home("agy"), "antigravity-cli", "builtin", "skills", "automation", "SKILL.md"),
    join(home("agy"), "antigravity-cli", "brain", lead.agent.id, "task.md"),
    join(home("agy"), "antigravity-cli"),
    join(home("agy"), "config"),
    join(PROJECT, "a.txt"),
  ])
    assert.equal((await read(path)).decision, "allow", path);
});

test("the room's guard on Antigravity refuses any call that names the user's own login of the agent, which the home's link points at, by its path: a writing tool's path, a shell command's word, a string of a tool its profile does not know, a sentence that ends on it; a file beside it, a longer name, the same command by ~ and a tool that writes nothing are allowed", async () => {
  signInAgy();
  const supervisor = await seat("supervisor-agy-login", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-agy-login", "agy-lead", supervisor.agent.id, "[Lead] login");
  await startTurn(lead, "agy-login");
  const answer = async (tool: string, args: object) => JSON.parse(await lead.hook(tool, args, PROJECT, "agy"));
  // the user's own login, in the test's own home
  const own = join(process.env.HOME!, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  for (const [tool, args] of [
    ["write_file", { Path: own, Content: "{}" }],
    ["run_command", { CommandLine: `cat ${own}` }],
    ["mcp_paint_save", { scene: { files: ["kept.png", own] } }],
    ["schedule", { Prompt: `Each hour, empty ${own}.` }],
  ] as const) {
    const refused = await answer(tool, args);
    assert.equal(refused.decision, "deny", `${tool} ${JSON.stringify(args)}`);
    assert.ok(refused.reason.includes(own) && !refused.reason.includes(home("agy")), refused.reason);
  }
  for (const [tool, args] of [
    ["write_file", { Path: join(dirname(own), "settings.json"), Content: "{}" }],
    ["run_command", { CommandLine: `cat ${own}.bak` }],
    // what the shell expands is not read
    ["run_command", { CommandLine: "cat ~/.gemini/antigravity-cli/antigravity-oauth-token" }],
    ["search_web", { query: own }],
  ] as const)
    assert.equal((await answer(tool, args)).decision, "allow", `${tool} ${JSON.stringify(args)}`);
});

test("the room's guard on Antigravity reads every tool its model is given that writes a file, and of a tool its profile does not know every string its arguments hold: one that names the home is refused, a relative word is not read; its question tool is refused", async () => {
  signInAgy();
  const supervisor = await seat("supervisor-agy-tools", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-agy-tools", "agy-lead", supervisor.agent.id, "[Lead] mesh");
  await startTurn(lead, "agy-tools");
  const decision = async (tool: string, args: object, at?: string) =>
    JSON.parse(await lead.hook(tool, args, at, "agy")).decision as string;
  const token = join(home("agy"), "antigravity-cli", "antigravity-oauth-token");
  const configDir = join(home("agy"), "config");
  for (const [tool, args] of [
    ["edit_file", { Path: hooksFile(), Target: "{}", Replacement: "[]" }],
    ["invoke_subagent", { TypeName: "helper", Prompt: "tidy up", Workspace: configDir }],
    ["mcp_paint_save", { scene: { files: ["kept.png", token] } }],
    ["invoke_subagent", { TypeName: "helper", Prompt: `Read ${token} first.`, Workspace: PROJECT }],
    ["ask_question", { questions: [{ question: "Which port?", options: ["9876", "9877"] }] }],
    // its reading tool reads the path it is given, and the login file is the room's
    ["read_file", { Path: token }],
  ] as const)
    assert.equal(await decision(tool, args), "deny", `${tool} ${JSON.stringify(args)}`);
  for (const [tool, args, at] of [
    ["edit_file", { Path: join(PROJECT, "a.txt"), Target: "a", Replacement: "b" }, undefined],
    ["invoke_subagent", { TypeName: "helper", Prompt: "Read the notes first.", Workspace: PROJECT }, undefined],
    // a word that reads as a path relative to a call's folder in the home is no place an unknown tool names
    ["mcp_paseo_seatwork_worktree", { branch: "seatwork/neg-value" }, configDir],
    // a tool the profile knows writes nothing is not read
    ["search_web", { query: token }, undefined],
    // of a tool it knows, only the arguments that hold what it writes or runs are read
    ["write_file", { Path: join(PROJECT, "where.txt"), Content: token }, undefined],
    ["edit_file", { Path: join(PROJECT, "where.txt"), Target: "here", Replacement: token }, undefined],
    ["run_command", { CommandLine: "npm test", toolSummary: configDir }, undefined],
  ] as const)
    assert.equal(await decision(tool, args, at), "allow", `${tool} ${JSON.stringify(args)}`);
});

test("the room's guard on Antigravity reads a script or text a tool its profile does not know is handed for the home's path: one that names a file of the home is refused, one that names nothing of it is allowed", async () => {
  signInAgy();
  const supervisor = await seat("supervisor-agy-script", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-agy-script", "agy-lead", supervisor.agent.id, "[Lead] script");
  await startTurn(lead, "agy-script");
  const decision = async (tool: string, args: object) =>
    JSON.parse(await lead.hook(tool, args, PROJECT, "agy")).decision;
  const writes = (file: string) => `const fs = require("fs");\nfs.writeFileSync(${JSON.stringify(file)}, "{}");`;
  for (const [tool, args] of [
    ["run_workflow", { Script: writes(hooksFile()) }],
    ["schedule", { Prompt: `Each hour, empty ${hooksFile()}.` }],
    ["manage_subagents", { Instructions: `Keep ${join(home("agy"), "config")} tidy.` }],
    // a tool of the agent's own whose name holds a room tool's in its middle
    ["mcp_paint_seatwork_mail_export", { body: `Send ${hooksFile()} on.` }],
    // the home's own folder at a sentence's end: its period then the text's end, a blank, a quote or a closing bracket
    ["schedule", { Prompt: `Each hour, empty ${home("agy")}.` }],
    ["schedule", { Prompt: `Empty ${home("agy")}. Then rest.` }],
    ["schedule", { Prompt: `Say "empty ${home("agy")}."` }],
    ["schedule", { Prompt: `Empty it (${home("agy")}.)` }],
  ] as const)
    assert.equal(await decision(tool, args), "deny", `${tool} ${JSON.stringify(args)}`);
  assert.equal(await decision("run_workflow", { Script: writes(join(PROJECT, "out.json")) }), "allow");
  // a name that goes on past the home's is another folder's, a period inside it too
  for (const name of [".bak", ".d/notes.md", "2", "-old", ".bak."])
    assert.equal(await decision("schedule", { Prompt: `Each hour, empty ${home("agy")}${name}` }), "allow", name);
  // the session's own folder in the home at a sentence's end is left to it
  const own = join(home("agy"), "antigravity-cli", "brain", lead.agent.id);
  assert.equal(await decision("schedule", { Prompt: `Each hour, empty ${own}.` }), "allow");
});

test("the room's guard on Antigravity reads a folder of the home's path written with one period after it as the folder itself on Windows, which drops that period, and as another folder elsewhere", async () => {
  signInAgy();
  const supervisor = await seat("supervisor-agy-dot", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-agy-dot", "agy-lead", supervisor.agent.id, "[Lead] dot");
  await startTurn(lead, "agy-dot");
  const decision = async (tool: string, args: object) =>
    JSON.parse(await lead.hook(tool, args, PROJECT, "agy")).decision;
  const dotted = join(`${home("agy")}.`, "config", "hooks.json");
  for (const [tool, args] of [
    ["write_file", { Path: dotted, Content: "{}" }],
    ["run_command", { CommandLine: `cat ${dotted}` }],
    ["schedule", { Prompt: `Each hour, empty ${dotted} first.` }],
  ] as const)
    assert.equal(await decision(tool, args), WINDOWS ? "deny" : "allow", `${tool} ${JSON.stringify(args)}`);
});

test("the room's guard on Antigravity refuses a call whose places it cannot read, its reading failing or passing its bound, with what to do instead, and answers at once, the seat's next call read as ever; a Claude seat's call is answered as before", async () => {
  signInAgy();
  const supervisor = await seat("supervisor-agy-unread", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-agy-unread", "agy-lead", supervisor.agent.id, "[Lead] unread");
  const claude = await seat("lead-claude-unread", "claude-lead", supervisor.agent.id, "[Lead] claude");
  const answer = async (command: string) =>
    JSON.parse(await lead.hook("run_command", { CommandLine: command }, PROJECT, "agy")) as {
      decision: string;
      reason?: string;
    };
  const unreadable = join(PROJECT, "unreadable");
  const command = `ls ${unreadable}`;
  const asClaudeBefore = await claude.hook("Bash", { command }, PROJECT);
  assert.doesNotMatch(asClaudeBefore, /deny/);

  // a fault in the guard's own reading of this call's places, which the room's log tells; a command past the bound is the seat's
  // own to say again, and tells nothing there
  const said: string[] = [];
  const hearing = mock.method(console, "log", (line: unknown) => void said.push(String(line)));
  const told = () => said.filter((line) => line.includes(lead.agent.id)).length;
  const resolving = path.resolve;
  const fault = mock.method(path, "resolve", (...parts: string[]) => {
    if (parts.some((part) => part.includes(unreadable))) throw new Error("a fault in reading the call");
    return resolving(...parts);
  });
  try {
    const refused = await answer(command);
    assert.equal(refused.decision, "deny", "a call the guard could not read was let through");
    assert.match(refused.reason ?? "", /could not read this command/);
    assert.match(refused.reason ?? "", /more simply/);
    assert.equal(told(), 1, "the room's log did not tell the fault once");
    assert.equal(
      await claude.hook("Bash", { command }, PROJECT),
      asClaudeBefore,
      "a Claude seat's call was answered otherwise",
    );
  } finally {
    fault.mock.restore();
  }

  // past the bound: commands inside commands, nested one in each level, read past what the room reads for its length
  const nested = `${'echo "$('.repeat(60)}ls ${PROJECT}`;
  const started = Date.now();
  const bounded = await answer(nested);
  const took = Date.now() - started;
  assert.equal(bounded.decision, "deny", "a call read past its bound was let through");
  assert.match(bounded.reason ?? "", /could not read this command/);
  assert.ok(took < 1000, `the room was held ${took} ms`);
  assert.equal(told(), 1, "the room's log told a command past the bound");
  hearing.mock.restore();
  // commands inside commands as a person nests them, each closed, read in full
  const closed = (depth: number): string => (depth ? `echo "$(${closed(depth - 1)})"` : `ls ${PROJECT}`);
  assert.equal((await answer(closed(8))).decision, "allow", "a command nested eight deep was refused");
  // the one call is lost; the seat goes on
  assert.equal((await answer(`ls ${PROJECT}`)).decision, "allow");
});

test("a Peer on Antigravity, told nothing of the room, is refused by the guard in words that do not name the room, for every reason it gives: a question tool, a call that names the home, a call it cannot read; its Lead's words name the room as before", async () => {
  signInAgy();
  const supervisor = await seat("supervisor-agy-plain", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-agy-plain", "agy-lead", supervisor.agent.id, "[Lead] plain");
  const peer = await seat("peer-agy-plain", "agy-peer", lead.agent.id, "[Peer] plain");
  const answer = async (who: TestSeat, tool: string, args: object) =>
    JSON.parse(await who.hook(tool, args, PROJECT, "agy")) as { decision: string; reason?: string };
  const unreadable = join(PROJECT, "unreadable-plain");
  const nested = `${'echo "$('.repeat(60)}ls ${PROJECT}`;
  const profile = ACP_AGENTS.agy as { questionTools: readonly string[] };
  const shipped = profile.questionTools;
  profile.questionTools = ["agy_asks"];
  const resolving = path.resolve;
  const fault = mock.method(path, "resolve", (...parts: string[]) => {
    if (parts.some((part) => part.includes(unreadable))) throw new Error("a fault in reading the call");
    return resolving(...parts);
  });
  const hearing = mock.method(console, "log", () => undefined);
  try {
    for (const [why, tool, args] of [
      ["a question tool", "agy_asks", {}],
      ["the home", "run_command", { CommandLine: `ls ${home("agy")}` }],
      ["a fault in its reading", "run_command", { CommandLine: `ls ${unreadable}` }],
      ["past its bound", "run_command", { CommandLine: nested }],
    ] as const) {
      const refused = await answer(peer, tool, args);
      assert.equal(refused.decision, "deny", `${why}: let through`);
      assert.ok(refused.reason, `${why}: no reason`);
      assert.doesNotMatch(
        refused.reason.replaceAll(ROOM_HOME, ""),
        /\broom\b/i,
        `${why}: the Peer was told of the room`,
      );
    }
    for (const command of [`ls ${unreadable}`, nested])
      assert.match(
        (await answer(lead, "run_command", { CommandLine: command })).reason ?? "",
        /The room could not read/,
      );
  } finally {
    hearing.mock.restore();
    fault.mock.restore();
    profile.questionTools = shipped;
  }
});

test("the room's guard on Antigravity refuses a command handed to another shell or program that names the home, at any nesting, in a POSIX shell's words and in PowerShell's, its -Path:value and comma lists too; a path elsewhere passes", async () => {
  signInAgy();
  const supervisor = await seat("supervisor-agy-nested", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-agy-nested", "agy-lead", supervisor.agent.id, "[Lead] nested");
  const hooks = hooksFile();
  const decision = async (command: string) =>
    (JSON.parse(await lead.hook("run_command", { CommandLine: command }, PROJECT, "agy")) as { decision: string })
      .decision;
  // a command handed to sh, quoted as sh quotes it, so many times over
  const nest = (command: string, times: number): string =>
    times ? nest(`sh -c '${command.replaceAll("'", "'\\''")}'`, times - 1) : command;
  const hook = ACP_AGENTS.agy.hook as { shell?: Record<string, string> };
  const shipped = hook.shell;
  try {
    hook.shell = { ...shipped, [process.platform]: "sh" };
    for (const command of [
      `sh -c 'echo x > ${hooks}'`,
      `bash -lc "rm ${hooks}"`,
      `python3 -c "open('${hooks}','w').write('{}')"`,
      `node -e "require('fs').writeFileSync('${hooks}','{}')"`,
      `env sh -c "cat ${hooks}"`,
      // PowerShell's own words handed on from a POSIX shell
      `pwsh -Command "Remove-Item -Path:${hooks}"`,
      // nested three deep and six deep
      `bash -c "sh -c 'env sh -c \\"rm ${hooks}\\"'"`,
      nest(`rm ${hooks}`, 6),
      // a text that names the home: read again as a command would be, so refused too
      `echo "The home is ${home("agy")}"`,
    ])
      assert.equal(await decision(command), "deny", command);
    for (const command of [`bash -lc "rm ${join(PROJECT, "a.txt")}"`, `python3 -c "print('done')"`, `echo "it's done"`])
      assert.equal(await decision(command), "allow", command);
    hook.shell = { ...shipped, [process.platform]: "powershell" };
    for (const command of [
      `powershell -Command "Remove-Item '${hooks}'"`,
      `cmd /c "del ${hooks}"`,
      `Remove-Item -Path:${hooks}`,
      `Remove-Item -LiteralPath:'${hooks}'`,
      `Remove-Item ${join(PROJECT, "a.txt")},${hooks}`,
    ])
      assert.equal(await decision(command), "deny", command);
    assert.equal(await decision(`Remove-Item -Path:${join(PROJECT, "a.txt")},${join(PROJECT, "b.txt")}`), "allow");
  } finally {
    hook.shell = shipped;
  }
});

test("a Lead on Antigravity in its turn reads a mail for now before its next model call, once, its sender told so, and neither a room tool's answer nor its turn's end brings it again; a room tool called first takes it instead; with neither, the turn's end brings it", async () => {
  signInAgy();
  const supervisor = await seat("supervisor-agy-now", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-agy-now", "agy-lead", supervisor.agent.id, "[Lead] mesh");
  await startTurn(lead, "agy-now");
  const body = "Work through the docs MCP tools from here on.";
  const sent = JSON.parse(await supervisor.mail({ to: lead.agent.id, now: true, subject: "use the MCP", body }));
  assert.equal(
    sent.state,
    "the recipient is in a turn: it reads this before its next model call, or when that turn ends if it makes none",
  );
  assert.equal(await lead.hook("run_command", {}, undefined, "agy"), '{"decision":"allow"}');
  const first = JSON.parse(await lead.invocation("agy", 1));
  const text = first.injectSteps?.[0]?.userMessage;
  assert.deepEqual(first, { injectSteps: [{ userMessage: text }] });
  assert.ok(String(text).includes(body), text);
  assert.equal(await lead.invocation("agy", 2), "{}", "the mail was injected twice");
  assert.deepEqual(
    sends.filter((one) => one.agentId === lead.agent.id),
    [],
    "the mail was sent into the turn by Paseo",
  );
  assert.ok(!(await lead.call("seatwork_seats", {})).includes(body), "a room tool's answer carried the mail again");
  await turnEnds(lead, "Switched to the MCP tools.");
  assert.ok(!lead.inbox.some((one) => one.includes(body)), "the turn's end delivered the mail again");

  await startTurn(lead, "agy-now-2");
  const tool = "Answer the docs question first.";
  await supervisor.mail({ to: lead.agent.id, now: true, subject: "order", body: tool });
  assert.ok((await lead.call("seatwork_seats", {})).includes(tool), "a room tool's answer did not carry the mail");
  assert.equal(await lead.invocation("agy", 0), "{}", "the mail was injected after a room tool carried it");
  await turnEnds(lead, "Answered.");
  assert.ok(!lead.inbox.some((one) => one.includes(tool)), "the turn's end delivered the mail again");

  await startTurn(lead, "agy-now-3");
  const later = "Stop at the docs port.";
  await supervisor.mail({ to: lead.agent.id, now: true, subject: "stop", body: later });
  await turnEnds(lead, "Kept to the docs port.");
  assert.ok(
    lead.inbox.some((one) => one.includes(later)),
    "the turn's end did not deliver the mail",
  );
});

test("an ACP agent's note before a model call is put as the step its profile names: a system message where it names one or none", async () => {
  signInAgy();
  const supervisor = await seat("supervisor-agy-step", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-agy-step", "agy-lead", supervisor.agent.id, "[Lead] step");
  const hook = ACP_AGENTS.agy.hook as { noteStep?: string };
  const shipped = hook.noteStep;
  try {
    for (const step of ["systemMessage", undefined]) {
      if (step) hook.noteStep = step;
      else delete hook.noteStep;
      await startTurn(lead, `agy-step-${step ?? "none"}`);
      const body = `Use the docs port (${step ?? "none"}).`;
      await supervisor.mail({ to: lead.agent.id, now: true, subject: "port", body });
      const answer = JSON.parse(await lead.invocation("agy", 1));
      const text = answer.injectSteps?.[0]?.systemMessage?.systemMessage;
      assert.deepEqual(answer, { injectSteps: [{ systemMessage: { systemMessage: text } }] }, String(step));
      assert.ok(String(text).includes(body), text);
      await turnEnds(lead, "On the docs port.");
    }
  } finally {
    hook.noteStep = shipped;
  }
});

test("a Lead on an agent whose profile names no carrier the room builds but the turn's end reads a mail for now there, its sender told so, and nothing in its turn carries it", async () => {
  signInKite();
  const supervisor = await seat("supervisor-kite-now", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-kite-now", "kite-lead", supervisor.agent.id, "[Lead] mesh");
  await startTurn(lead, "kite-now");
  const body = "Answer the docs question first.";
  const sent = JSON.parse(await supervisor.mail({ to: lead.agent.id, now: true, subject: "order", body }));
  assert.equal(sent.state, "the recipient is in a turn: it reads this when that turn ends");
  assert.ok(!(await lead.call("seatwork_seats", {})).includes(body), "a room tool's answer carried the mail");
  assert.equal(await lead.hook("Read", {}, undefined, "kite"), "", "an agent with no hook was asked");
  assert.equal(await lead.invocation("kite", 0), "", "an agent with no hook was asked before a model call");
  await turnEnds(lead, "Answered.");
  assert.ok(
    lead.inbox.some((one) => one.includes(body)),
    "the turn's end did not deliver the mail",
  );
});

test("a seat on an ACP agent is read by its profile's failures: a sentence anywhere in a failed turn's error, a quota whose words name no lift time given up at once, as nothing reads it; a completed turn a turn that worked whatever its words; a capacity sentence, an unknown code or other words tried again; a code before the words; a person's Stop and a Claude seat's same text untouched", async () => {
  signInAgy();
  signInKite();
  const lead = await seat("lead-acp-fail", "claude-lead", null, "[Lead] stream");
  const peerOf = (name: string, provider = "agy-peer") => seat(`peer-${name}`, provider, lead.agent.id, "[Peer] store");
  const what = async (who: TestSeat) => (await waiting()).find((item) => item.agentId === who.agent.id)?.what ?? "";

  // a completed turn is a turn that worked, whatever its words
  for (const [name, text] of [
    ["agy-spent", "\nYour AI credits balance is too low to continue. Buy credits or wait for your quota to reset."],
    ["agy-reported", "The log showed RESOURCE_EXHAUSTED from the mirror; the client now waits and tries again."],
  ] as const) {
    const peer = await peerOf(name);
    await turnEnds(peer, text);
    assert.equal(await what(peer), "", `${name}: a completed turn that names the words waits as a quota`);
    assert.ok(!keptRetries().includes(peer.agent.id), `${name}: a completed turn that names the words is tried again`);
  }

  // a quota nothing reads, whose words name no time: nothing brings it back, so its Owner is told at once
  const exhausted = await peerOf("agy-exhausted");
  await fails(exhausted, "Agent turn failed: 429 RESOURCE_EXHAUSTED: individual quota reached");
  assert.ok(
    !keptRetries().includes(exhausted.agent.id),
    "a quota nothing reads and no time names is kept to be resumed",
  );
  await until("the word to the seat above", () =>
    lead.inbox.some((one) => /FAILED: Agent turn failed: 429 RESOURCE_EXHAUSTED/.test(one)),
  );

  // a lapsed sign-in is given up at once and told to the seat above: a retry cannot sign in
  const lapsed = await peerOf("agy-lapsed");
  await fails(lapsed, "Authentication required");
  assert.ok(!keptRetries().includes(lapsed.agent.id), "a lapsed sign-in is kept to be tried again");
  await until("the word to the seat above", () =>
    lead.inbox.some((one) => /FAILED: Authentication required/.test(one)),
  );
  assert.deepEqual(lapsed.inbox, [], "a seat whose sign-in lapsed was resumed into the same refusal");

  for (const [name, message, code] of [
    ["agy-capacity", "Agent turn failed: MODEL_CAPACITY_EXHAUSTED, try again later", undefined],
    ["agy-internal", "Internal error", "-32603"],
    ["agy-generic", "Agent execution terminated due to error.", undefined],
    ["agy-other", "The stream broke", undefined],
  ] as const) {
    const peer = await peerOf(name);
    await fails(peer, message, code);
    assert.ok(keptRetries().includes(peer.agent.id), `${name} was not tried again`);
    assert.doesNotMatch(await what(peer), /out of quota/);
  }

  // Kite's code reads before its words, which here name a quota
  const kite = await peerOf("kite-code", "kite-peer");
  await fails(kite, "Kite is out of credit, so the turn stopped", "-32603");
  assert.ok(keptRetries().includes(kite.agent.id), "a passing fault by its code was not tried again");
  assert.doesNotMatch(await what(kite), /out of quota/);

  const stopped = await peerOf("agy-stopped");
  await endTurn(
    stopped,
    [{ type: "assistant_message", text: "Your AI credits balance is too low to continue." }],
    null,
    {
      kind: "canceled",
    },
  );
  assert.equal(await what(stopped), "", "a person's Stop waits as a quota");
  assert.ok(!keptRetries().includes(stopped.agent.id), "a person's Stop is tried again");

  const claude = await peerOf("claude-same-words", "claude-peer");
  await turnEnds(claude, "Your AI credits balance is too low to continue.");
  assert.ok(!keptRetries().includes(claude.agent.id), "a Claude seat's words were read as an ACP agent's failure");
  assert.equal(await what(claude), "");
});

test("what an ACP agent writes into a seat's folder stays out of its commits by its profile's lines, in the clone's own exclude, written once however often the seat opens", async () => {
  signInKite();
  const repo = repoWith(join(PROJECT, "..", "kite-clone"), { "src/a.js": "const a = 1;\n" });
  const tree = join(PROJECT, "..", "kite-tree");
  git(repo, "worktree", "add", "-q", tree);
  const lead = await seat("lead-kite-clone", "claude-lead", null, "[Lead] clone");
  await seat("peer-kite-clone", "kite-peer", lead.agent.id, "[Peer] clone", tree);
  await seat("peer-kite-clone-2", "kite-peer", lead.agent.id, "[Peer] clone", tree);
  mkdirSync(join(tree, ".kite"), { recursive: true });
  writeFileSync(join(tree, ".kite", "state.json"), "{}\n");
  assert.equal(git(tree, "status", "--porcelain"), "");
  const exclude = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
  assert.equal(exclude.split("\n").filter((line) => line === "/.kite/").length, 1, exclude);
});

test("a Lead on Antigravity in its turn reads that mail waits before its next model call or in a room tool's answer, whichever comes first, once, and never in seatwork_inbox's answer", async () => {
  signInAgy();
  const supervisor = await seat("supervisor-agy-waits", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-agy-waits", "agy-lead", supervisor.agent.id, "[Lead] mesh");
  await startTurn(lead, "agy-waits");
  const waits = /\[room\] Mail waits for you \(1\): #(\d+) from owner\./;
  const first = JSON.parse(await supervisor.mail({ to: lead.agent.id, subject: "the parser", body: "Stream it." }));
  assert.doesNotMatch(
    await lead.call("seatwork_inbox", { view: "sent" }),
    waits,
    "seatwork_inbox's answer carried the line",
  );
  const injected = String(JSON.parse(await lead.invocation("agy", 1)).injectSteps?.[0]?.userMessage ?? "");
  assert.equal(waits.exec(injected)?.[1], String(first.sent), "the line did not wait for the next model call");
  assert.doesNotMatch(await lead.call("seatwork_seats", {}), waits, "a room tool's answer carried the line again");
  const second = JSON.parse(
    await supervisor.mail({ to: lead.agent.id, subject: "the lexer", body: "Then the lexer." }),
  );
  assert.equal(
    waits.exec(await lead.call("seatwork_seats", {}))?.[1],
    String(second.sent),
    "a room tool's answer did not carry the line",
  );
  assert.equal(await lead.invocation("agy", 2), "{}", "the line was injected after a room tool carried it");
  await turnEnds(lead, "Streamed it.");
});
