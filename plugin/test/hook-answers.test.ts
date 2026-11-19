import { installRoom, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { RouteServer } from "../server/http-routes";
import { gitShell } from "../server/programs";
import { RoomHook } from "../server/hook/index";
import {
  answerHook,
  claudePlugin,
  codexHooks,
  gateScript,
  GATE_ENV,
  openCodePlugin,
  piExtension,
  SKILLS_ENV,
} from "../server/hook/hooks";
import { addSkill, removeSkill } from "../server/orchestration/local-skills";
import { claudeSkillsList, ensureRuntime } from "../server/orchestration/runtimes";
import { loadPolicy } from "../server/policy";
import roomTools from "../shared/tools.json";

const DIR = join(ROOM_HOME, "hooks-test");
mkdirSync(DIR, { recursive: true });
const WINDOWS = process.platform === "win32";

/** Git for Windows' sh.exe, which runs the hooks on Windows. */
function sh(): string {
  const found = gitShell();
  if (!found) throw new Error("the hooks run in Git for Windows' sh.exe, and this machine has none on PATH");
  return found;
}

/** A Claude hook as the room lays it: for `platform`, and on Windows with Git's sh.exe `sh` running the scripts laid in the plugin folder, or with none (null) the one line. */
type ClaudeForm = { platform: NodeJS.Platform; sh?: string | null };

/** The forms of a Claude hook this machine runs: on Windows Git's sh.exe on the laid scripts, and the line with no Git; elsewhere also the program with its arguments, and Windows' forms with /bin/sh in Git's sh.exe's place. */
function claudeForms(): ClaudeForm[] {
  const windows: ClaudeForm[] = [
    { platform: "win32", sh: WINDOWS ? sh() : "/bin/sh" },
    { platform: "win32", sh: null },
  ];
  return WINDOWS ? windows : [{ platform: "linux" }, ...windows];
}

/** What a form is called in a failure's message. */
const formName = (form: ClaudeForm) => `${form.platform}${form.sh === null ? " with no Git" : ""}`;

let laidFolders = 0;
/** The hooks of a Claude plugin folder the room lays in `form`, its files written into a folder of their own. */
function claudeLaid(
  form: ClaudeForm,
): Record<string, { matcher: string; hooks: { command: string; args?: string[] }[] }[]> {
  const dir = join(DIR, `claude-${(laidFolders += 1)}`);
  const files = claudePlugin(form.platform, form.sh === undefined ? undefined : { dir, sh: form.sh });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return JSON.parse(files["hooks/hooks.json"]).hooks;
}

/** A Claude hook as Claude runs it: a program with its arguments, started with no shell, or one line alone, which Claude on Windows runs in Git Bash: here /bin/sh, there Git's sh.exe. */
function claudeRun(hook: { command: string; args?: string[] }): [string, string[]] {
  if (hook.args) return [hook.command, hook.args];
  return [WINDOWS ? sh() : "/bin/sh", ["-c", hook.command]];
}

/** The environment a hook runs with: the seat's variables, PATH, and on Windows the SystemRoot its network calls need. */
function hookEnv(env: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH ?? "", ...(WINDOWS && { SystemRoot: process.env.SystemRoot }), ...env };
}

/** A room server whose hook route answers as `answer` says; it returns the address the hooks call. */
async function room(
  answer: (body: string, cli: string, seat: string) => Promise<{ type: string; text: string }>,
  port = 0,
): Promise<{ url: string; port: number; close(): Promise<void> }> {
  const server = new RouteServer("tok");
  server.route("gate", (body, request) => answer(body, request.query.get("cli") ?? "", request.header("x-seat") ?? ""));
  const bound = await server.listen(port);
  return { url: server.routeUrl(bound, "gate"), port: bound, close: () => server.close() };
}

/** The hook each CLI runs, as its config declares it, Claude's as laid in `form`; Codex hands its command line to a shell, on Windows a line that runs the room's script file in Git's sh.exe. */
function hookOf(cli: "claude" | "codex", form: ClaudeForm): [string, string[]] {
  if (cli === "claude") return claudeRun(claudeLaid(form).PreToolUse[0].hooks[0]);
  if (!WINDOWS) return ["/bin/sh", ["-c", JSON.parse(codexHooks()).hooks.PreToolUse[0].hooks[0].command]];
  const script = join(DIR, "gate.sh");
  writeFileSync(script, gateScript());
  return [sh(), [script, "codex"]];
}

/** Runs a CLI's hook as that CLI would, Claude's as laid in `form`: the payload on stdin, the seat's env set. */
function runHook(
  cli: "claude" | "codex",
  payload: object,
  env: Record<string, string>,
  form: ClaudeForm = WINDOWS ? { platform: "win32", sh: sh() } : { platform: "linux" },
): Promise<{ status: number | null; stdout: string }> {
  return runLaid(hookOf(cli, form), payload, env);
}

/** Runs a hook's program with its arguments: the payload on stdin, the seat's env set. */
function runLaid(
  [command, args]: [string, string[]],
  payload: object,
  env: Record<string, string>,
): Promise<{ status: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env: hookEnv(env) });
    let stdout = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.on("close", (status) => resolve({ status, stdout }));
    child.on("error", (error) => resolve({ status: null, stdout: String(error) }));
    // a hook that ends before it reads its input closes the pipe under the payload: the call still runs
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

const DENY = {
  type: "application/json",
  text: JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no" },
  }),
};

test("each CLI's hook carries the payload and the seat to the room, and prints exactly what the room answers", async () => {
  let seen = { body: "", cli: "", seat: "" };
  const live = await room(async (body, cli, seat) => {
    seen = { body, cli, seat };
    return body.includes("reset") ? DENY : { type: "text/plain", text: "" };
  });
  try {
    const env = { [GATE_ENV.url]: live.url, [GATE_ENV.seat]: "agent-1" };
    const hooks = [...claudeForms().map((form) => ["claude", form] as const), ["codex", undefined] as const];
    for (const [cli, form] of hooks) {
      const platform = form ? formName(form) : process.platform;
      seen = { body: "", cli: "", seat: "" };
      const allowed = await runHook(cli, { tool_name: "Bash", tool_input: { command: "ls 'a b'" } }, env, form);
      assert.deepEqual([allowed.status, allowed.stdout], [0, ""], `${cli} on ${platform}`);
      assert.deepEqual([seen.cli, seen.seat, JSON.parse(seen.body).tool_input.command], [cli, "agent-1", "ls 'a b'"]);
      const denied = await runHook(cli, { tool_name: "Bash", tool_input: { command: "git reset --hard" } }, env, form);
      assert.deepEqual([denied.status, denied.stdout], [0, DENY.text], `${cli} on ${platform}`);
    }
  } finally {
    await live.close();
  }
});

test("on Windows with Git the room lays Claude's hook as Git's sh.exe on the room's scripts laid in the plugin folder, which Claude starts with no shell: no line goes to Git Bash", () => {
  const dir = "C:\\Users\\ann\\.config\\seatwork\\hook\\claude";
  const git = "D:\\Program Files\\Git\\bin\\sh.exe";
  const files = claudePlugin("win32", { dir, sh: git });
  const { PreToolUse, SessionStart } = JSON.parse(files["hooks/hooks.json"]).hooks;
  const forward = "C:/Users/ann/.config/seatwork/hook/claude";
  assert.deepEqual(
    [PreToolUse[0].hooks[0].command, PreToolUse[0].hooks[0].args],
    [git, [`${forward}/hooks/room-guard.sh`, "claude"]],
  );
  assert.deepEqual(
    [SessionStart[0].hooks[0].command, SessionStart[0].hooks[0].args],
    [git, [`${forward}/hooks/skills.sh`]],
  );
  assert.equal(files["hooks/room-guard.sh"], gateScript());
  assert.ok(files["hooks/skills.sh"].includes(SKILLS_ENV));
  // with no Git on PATH Claude runs its own shell, and the line stays
  const lined = claudePlugin("win32", { dir, sh: null });
  assert.equal(JSON.parse(lined["hooks/hooks.json"]).hooks.PreToolUse[0].hooks[0].args, undefined);
  assert.equal(lined["hooks/room-guard.sh"], undefined);
});

test("the room's start lays Claude's hook for this machine, and the hook it laid hands the room the call", async () => {
  const dir = join(DIR, "installed");
  new RoomHook({ dir, policy: () => ({ mode: "on" }), seat: () => null, log: () => {} }).install();
  const hook = JSON.parse(readFileSync(join(dir, "claude", "hooks", "hooks.json"), "utf8")).hooks.PreToolUse[0]
    .hooks[0];
  if (WINDOWS) assert.deepEqual([hook.command, hook.args.length], [sh(), 2], "Git's sh.exe on the laid script");
  else assert.deepEqual([hook.command, hook.args[0]], ["/bin/sh", "-c"]);
  let seen = "";
  const live = await room(async (_body, cli) => {
    seen = cli;
    return DENY;
  });
  try {
    const ran = await runLaid(claudeRun(hook), { tool_name: "Read" }, { [GATE_ENV.url]: live.url });
    assert.deepEqual([ran.status, ran.stdout, seen], [0, DENY.text, "claude"]);
  } finally {
    await live.close();
  }
});

test("with the policy's hook off, a hook an open seat still runs from an earlier setup is answered with nothing, so its call runs, a question tool's too", () => {
  const answer = (mode: "on" | "off") =>
    new RoomHook({
      dir: join(DIR, "unlaid"),
      policy: () => ({ mode }),
      seat: () => ({ role: "lead" }),
      log: () => {},
    }).answer("claude", { tool_name: "request_user_input", tool_input: {} }, "lead-1", () => "a mail for now").text;
  assert.match(answer("on"), /"permissionDecision":\s*"deny"/);
  assert.equal(answer("off"), "");
});

test("a call the room does not answer runs: no address, a room that is down, a refused request, or no answer in time", async () => {
  const unwired = await runHook("claude", { tool_name: "Bash" }, {});
  assert.deepEqual([unwired.status, unwired.stdout], [0, ""]);
  const gone = await room(async () => ({ type: "text/plain", text: "" }));
  await gone.close();
  for (const cli of ["claude", "codex"] as const) {
    const down = await runHook(cli, { tool_name: "Read" }, { [GATE_ENV.url]: gone.url });
    assert.deepEqual([down.status, down.stdout], [0, ""], `${cli} with the room down`);
  }
  const live = await room(async () => ({ type: "text/plain", text: "" }));
  const stalled = await room(
    () => new Promise((resolve) => setTimeout(() => resolve({ type: "text/plain", text: "" }), 3000)),
  );
  try {
    const failed = await runHook("codex", { tool_name: "Bash" }, { [GATE_ENV.url]: live.url.replace(/tok$/, "old") });
    assert.deepEqual([failed.status, failed.stdout], [0, ""]);
    const slow = await runHook(
      "claude",
      { tool_name: "Bash" },
      { [GATE_ENV.url]: stalled.url, [GATE_ENV.seconds]: "1" },
    );
    assert.deepEqual([slow.status, slow.stdout], [0, ""]);
  } finally {
    await Promise.all([live.close(), stalled.close()]);
  }
});

/** A room that fails every call it is asked, counting them: a 503 answer, or with `drop` the connection closed unanswered. */
async function failing(drop = false): Promise<{ url: string; asked(): number; close(): Promise<void> }> {
  let asked = 0;
  const server = createServer((req, res) => {
    if (drop) return req.socket.destroy();
    req.resume();
    res.writeHead(503).end();
  });
  server.on("connection", () => (asked += 1));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/gate/tok`,
    asked: () => asked,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test("each CLI's hook asks the room once: a room that fails lets the call run, asked no second time, and one that answers is handed the call whole", async () => {
  const down = await failing();
  try {
    for (const cli of ["claude", "codex"] as const) {
      const before = down.asked();
      const ran = await runHook(
        cli,
        { tool_name: "Read", tool_input: { file_path: "/x/a.ts" } },
        { [GATE_ENV.url]: down.url },
      );
      assert.deepEqual([ran.status, ran.stdout], [0, ""]);
      assert.equal(down.asked() - before, 1, `${cli}'s hook asked a failing room again`);
    }
  } finally {
    await down.close();
  }
  let seen = "";
  const live = await room(async (body) => ((seen = body), DENY));
  try {
    const write = { tool_name: "Write", tool_input: { file_path: "/x/a.ts", content: "x".repeat(200_000) } };
    assert.equal((await runHook("codex", write, { [GATE_ENV.url]: live.url })).stdout, DENY.text);
    assert.equal(JSON.parse(seen).tool_input.content.length, 200_000);
  } finally {
    await live.close();
  }
});

/** Loads a generated hook module (Pi's extension, OpenCode's plugin) from a file, as its CLI would. */
function load(name: string, text: string): any {
  const file = join(DIR, name);
  writeFileSync(file, text);
  return require(file);
}

test("Pi's extension asks the room once at every call, and what the room says rides on the next result", async () => {
  const live = await room(async (body) =>
    JSON.parse(body).input.command === "rm -rf ~"
      ? { type: "application/json", text: JSON.stringify({ note: "a decision changed" }) }
      : { type: "text/plain", text: "" },
  );
  const dropping = await failing(true);
  const handlers: Record<string, (event: object, ctx?: object) => Promise<any>> = {};
  load("pi-hook.ts", piExtension()).default({ on: (event: string, handler: never) => (handlers[event] = handler) });
  process.env[GATE_ENV.url] = live.url;
  const result = { content: [{ type: "text", text: "done" }], structuredContent: { ok: true } };
  try {
    const call = (toolName: string, command: string) =>
      handlers.tool_call({ toolName, input: { command } }, { cwd: "/x" });
    assert.equal(await call("bash", "ls"), undefined, "a call always runs");
    assert.equal(await handlers.tool_result(result), undefined, "no note leaves the result as it is");
    await call("read", "rm -rf ~");
    assert.deepEqual(await handlers.tool_result(result), {
      content: [
        { type: "text", text: "done" },
        { type: "text", text: "a decision changed" },
      ],
      structuredContent: { ok: true },
    });
    assert.equal(await handlers.tool_result(result), undefined, "a note rides once");
    await call("docs_search", "rm -rf ~");
    assert.deepEqual(
      (await handlers.tool_result(result))?.content.at(-1),
      { type: "text", text: "a decision changed" },
      "a call of a tool of its own or a server's",
    );
    await live.close();
    assert.equal(await call("bash", "rm -rf ~"), undefined, "a room that is down");
    process.env[GATE_ENV.url] = dropping.url;
    assert.equal(await call("read", "ls"), undefined, "a room that drops the call");
    assert.equal(dropping.asked(), 1, "a room that dropped the call was asked again");
  } finally {
    delete process.env[GATE_ENV.url];
    await Promise.all([live.close(), dropping.close()]);
  }
});

test("OpenCode's plugin asks the room once before every call and adds what the room says to the call's output", async () => {
  const live = await room(async () => ({
    type: "application/json",
    text: JSON.stringify({ note: "a decision changed" }),
  }));
  const dropping = await failing(true);
  const hooks: Record<string, (event: Record<string, any>) => Promise<void>> = {};
  load("opencode-hook.ts", openCodePlugin()).default.setup({
    tool: { hook: (name: string, fn: (event: Record<string, any>) => Promise<void>) => (hooks[name] = fn) },
    location: { directory: "/x" },
  });
  process.env[GATE_ENV.url] = live.url;
  try {
    const before = { tool: "write", input: { path: "/Users/u/.zshrc" } };
    await hooks["execute.before"](before);
    assert.deepEqual(before, { tool: "write", input: { path: "/Users/u/.zshrc" } }, "the call runs as it was asked");
    const failed = { status: "error", result: { output: "no" } };
    await hooks["execute.after"](failed);
    assert.equal(failed.result.output, "no", "a failed call carries nothing more");
    const done = { status: "completed", result: { output: "written" } };
    await hooks["execute.after"](done);
    assert.equal(done.result.output, "written\n\na decision changed");
    await hooks["execute.before"]({ tool: "docs_search", input: { q: "port" } });
    const found = { status: "completed", result: { output: "found" } };
    await hooks["execute.after"](found);
    assert.equal(found.result.output, "found\n\na decision changed", "a call of a tool of its own or a server's");
    process.env[GATE_ENV.url] = dropping.url;
    await hooks["execute.before"]({ tool: "read", input: { path: "/x" } });
    assert.equal(dropping.asked(), 1, "a room that dropped the call was asked again");
  } finally {
    delete process.env[GATE_ENV.url];
    await Promise.all([live.close(), dropping.close()]);
  }
});

test("the room's server reads a letter split between two chunks whole, and a client gone mid-body leaves no failure behind", async () => {
  const live = await room(async (body) => ({ type: "text/plain", text: body }));
  const { port, pathname } = new URL(live.url);
  /** A POST written in the parts given, then ended or dropped. */
  const post = (parts: Buffer[], drop: boolean) =>
    new Promise<string>((resolve) => {
      const sent = request({ host: "127.0.0.1", port, path: pathname, method: "POST" }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (text += chunk));
        res.on("end", () => resolve(text));
      });
      sent.on("error", () => resolve(""));
      for (const part of parts) sent.write(part);
      if (drop) setTimeout(() => (sent.destroy(), resolve("")), 20);
      else sent.end();
    });
  const unhandled: unknown[] = [];
  const note = (reason: unknown) => unhandled.push(reason);
  try {
    const word = Buffer.from("café", "utf8");
    assert.equal(await post([word.subarray(0, 4), word.subarray(4)], false), "café");
    process.on("unhandledRejection", note);
    await post([Buffer.from("half of a pay")], true);
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    process.off("unhandledRejection", note);
    await live.close();
  }
  assert.deepEqual(unhandled, []);
});

test("after a compaction a Claude seat is told its skills again, each with its description as a Codex seat's prompt gives it, a folded one whole", () => {
  installRoom(["claude-peer"]);
  const files = {
    "SKILL.md": "---\nname: folded-notes\ndescription: >-\n  Notes on a folded\n  description.\n---\nBody\n",
  };
  addSkill({
    role: "peer",
    name: "folded-notes",
    files,
    source: { license: "own" },
    why: "a seat skipped the notes",
    by: "hq-1",
  });
  try {
    ensureRuntime({ harness: "claude", role: "peer" }, loadPolicy());
    for (const form of claudeForms()) {
      const platform = formName(form);
      const [entry] = claudeLaid(form).SessionStart;
      assert.equal(entry.matcher, "compact");
      const run = (env: Record<string, string>) =>
        spawnSync(...claudeRun(entry.hooks[0]), { encoding: "utf8", env: hookEnv(env) });
      const told = run({ [SKILLS_ENV]: claudeSkillsList("peer") });
      assert.equal(told.status, 0, platform);
      const lines = told.stdout.split("\n").filter((line) => line.startsWith("- "));
      assert.deepEqual(
        lines.map((line) => line.split(":")[0]),
        ["- blast-radius", "- folded-notes", "- test-audit"],
        platform,
      );
      assert.ok(lines.includes("- folded-notes: Notes on a folded description."), told.stdout);
      assert.ok(
        lines.every((line) => !/: "/.test(line)),
        told.stdout,
      );
      assert.deepEqual([run({}).status, run({}).stdout], [0, ""], "a session the room did not start is told nothing");
    }
  } finally {
    removeSkill("peer", "folded-notes");
  }
});

test("Codex's question tool is refused, as nobody sees a question asked there: a seat that knows the room is told the mail tool every seat may call, one told nothing of it plain words; any other call runs with the room's note", () => {
  for (const tool of ["request_user_input", "request_user_input_async"]) {
    const asked = JSON.parse(answerHook("codex", { tool_name: tool, tool_input: {} }, false).text).hookSpecificOutput;
    assert.equal(asked.permissionDecision, "deny", tool);
    const named: string[] = asked.permissionDecisionReason.match(/\bseatwork_\w+/g) ?? [];
    const callers = roomTools.tools as Record<string, { callers: string }>;
    assert.ok(named.length > 0, "the refusal names the room's tool to ask by");
    for (const name of named) assert.equal(callers[name]?.callers, "any", `${name} is a tool every seat may call`);
  }
  const plain = JSON.parse(answerHook("codex", { tool_name: "request_user_input", tool_input: {} }, true).text);
  assert.match(plain.hookSpecificOutput.permissionDecisionReason, /final message/);
  assert.doesNotMatch(plain.hookSpecificOutput.permissionDecisionReason, /seatwork_|seat|room|brief/i);
  const shell = answerHook("codex", { tool_name: "Bash", tool_input: { command: "ls" } }, true, () => "a note");
  assert.deepEqual(JSON.parse(shell.text).hookSpecificOutput, {
    hookEventName: "PreToolUse",
    additionalContext: "a note",
  });
  assert.equal(shell.noted, true);
});
