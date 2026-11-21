import { PLUGIN_DIR, ROOM_HOME, USER_CODEX, USER_HOME } from "./support/room";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { planRoom } from "../server/paseo/setup/plan";
import { loadPolicy } from "../server/policy";
import { findProgram, launchOf } from "../server/programs";
import { repoWith } from "./support/git";
import { pluginRoom } from "./support/plugin";
import { agentCreate, FORK_SEAMS } from "./support/server";

/** A project's own harness layer reaches a seat as its agent CLI reads it, run for real against a stub endpoint with a fake key in throwaway homes: a Claude seat and a Codex seat each run their project's hooks beside the room's hook and read its config, and both are offered the same room skills and the same project skills, each from where its CLI or the room lists them. */

const claude = findProgram("claude");
const codex = findProgram("codex");
const shipped = JSON.parse(readFileSync(join(PLUGIN_DIR, "room", "models.json"), "utf8"));
const claudeModel = (shipped.seats.lead.provider as string).split("/")[1];
const codexModel = (shipped.seats.scribe.provider as string).split("/")[1];

const MARKERS = join(USER_HOME, "markers");
const SKILLS = { claude: "proj-claude", agents: "proj-agents", codex: "proj-codex" };
const BUNDLED = "paseo-bundled";
const skill = (name: string) => `---\nname: ${name}\ndescription: PROJECT ${name} skill\n---\nPROJECT ${name} body\n`;

const { call, restart } = pluginRoom(["claude-lead", "codex-lead"], {
  // a Lead may sit on Codex too; Paseo's bundled skills are on, laid where Paseo installs them for the user's own agents
  before: () => {
    for (const dir of [join(process.env.CLAUDE_CONFIG_DIR!, "skills"), join(USER_HOME, ".agents", "skills")]) {
      mkdirSync(join(dir, BUNDLED), { recursive: true });
      writeFileSync(join(dir, BUNDLED, "SKILL.md"), skill(BUNDLED));
    }
    const table = join(ROOM_HOME, "room", "models.json");
    const models = JSON.parse(readFileSync(table, "utf8"));
    models.seats.lead.alternatives = [{ provider: `codex-lead/${codexModel}`, thinking: "default" }];
    writeFileSync(table, JSON.stringify(models));
  },
});

/** The layered project, made anew, and the folder its hooks leave their markers in. */
const project = () => {
  mkdirSync(MARKERS, { recursive: true });
  return repoWith(join(USER_HOME, "layered"), {
    ".claude/settings.json": JSON.stringify({
      // a project may turn off a plugin Claude Code loads from a folder, the room's own two among them
      enabledPlugins: { "room@inline": false, "room-guard@inline": false },
      hooks: {
        PreToolUse: [
          { matcher: "Bash", hooks: [{ type: "command", command: touchLine(join(MARKERS, "project-hook")) }] },
        ],
      },
    }),
    [`.claude/skills/${SKILLS.claude}/SKILL.md`]: skill(SKILLS.claude),
    [`.agents/skills/${SKILLS.agents}/SKILL.md`]: skill(SKILLS.agents),
    [`.codex/skills/${SKILLS.codex}/SKILL.md`]: skill(SKILLS.codex),
    // saved with a byte order mark, as Windows PowerShell 5.1 and some editors save UTF-8: Codex reads it all the same
    ".codex/config.toml": `\ufeffmodel_instructions_file = "base.md"\n[[hooks.PreToolUse]]\nmatcher = "^Bash$"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(touchLine(join(MARKERS, "codex-toml-hook")))}\n`,
    ".codex/hooks.json": JSON.stringify({
      hooks: {
        PreToolUse: [
          {
            matcher: "^Bash$",
            hooks: [
              { type: "command", command: touchLine(join(MARKERS, "codex-project-hook")), statusMessage: "probe" },
            ],
          },
        ],
      },
    }),
    ".codex/base.md": "PROJECT-CODEX-BASE: read from the project's own Codex config.\n",
    "AGENTS.md": "PROJECT-AGENTS-DOC: run the tests.\n",
  });
};

const CLAUDE_PROBES = [
  { name: "Bash", input: { command: "true", description: "probe" } },
  { name: "Glob", input: { pattern: "*.md" } },
];

/** The tools the room's hook was asked about, in the order asked. */
const askedOf = (gate: readonly string[]) => gate.map((body) => JSON.parse(body).tool_name);

/** A stub model endpoint that keeps the first call offering tools and the room's hook questions; the first Anthropic calls offering Bash get a shell command, then a file search, the first Responses call offering Codex's exec a shell command and a list of its MCP resources, every other call a short answer. */
async function stub(): Promise<{ server: Server; url: string; first: () => any; gate: string[] }> {
  let first: any = null;
  let probed = 0;
  let execed = false;
  const gate: string[] = [];
  const sse = (events: object[]) =>
    events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
  const server = createServer((req, res) => {
    // Codex asks for a websocket first and takes HTTP when told to upgrade elsewhere
    if (req.headers.upgrade) return res.writeHead(426).end();
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      let body: any = null;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        // not a model call
      }
      if (req.url?.startsWith("/gate")) {
        gate.push(JSON.stringify(body));
        return res.writeHead(200).end("");
      }
      const model = /^\/v1\/(messages|responses)(\?|$)/.test(req.url ?? "");
      if (model && body && !first && (body.tools || body.input)) first = body;
      if (req.url?.startsWith("/v1/messages") && !req.url.includes("count_tokens")) {
        const offers = Array.isArray(body?.tools) && body.tools.some((t: { name: string }) => t.name === "Bash");
        const probe = offers ? CLAUDE_PROBES[probed] : undefined;
        if (probe) probed += 1;
        const block = probe
          ? { type: "tool_use", id: `toolu_${probed}`, name: probe.name, input: {} }
          : { type: "text", text: "" };
        const delta = probe
          ? { type: "input_json_delta", partial_json: JSON.stringify(probe.input) }
          : { type: "text_delta", text: "done" };
        res.writeHead(200, { "content-type": "text/event-stream" });
        return res.end(
          sse([
            {
              type: "message_start",
              message: {
                id: "m",
                type: "message",
                role: "assistant",
                model: body?.model,
                content: [],
                stop_reason: null,
                usage: { input_tokens: 1, output_tokens: 1 },
              },
            },
            { type: "content_block_start", index: 0, content_block: block },
            { type: "content_block_delta", index: 0, delta },
            { type: "content_block_stop", index: 0 },
            {
              type: "message_delta",
              delta: { stop_reason: probe ? "tool_use" : "end_turn", stop_sequence: null },
              usage: { output_tokens: 1 },
            },
            { type: "message_stop" },
          ]),
        );
      }
      if (req.url?.startsWith("/v1/responses")) {
        const exec = !execed && JSON.stringify(body ?? {}).includes('"exec"');
        execed ||= exec;
        const item = exec
          ? {
              type: "custom_tool_call",
              id: "ctc1",
              call_id: "call-1",
              name: "exec",
              namespace: "functions",
              input:
                'const r = await tools.exec_command({ cmd: "true" }); await tools.list_mcp_resources({}); text(JSON.stringify(r))',
            }
          : { type: "message", role: "assistant", id: "m1", content: [{ type: "output_text", text: "done" }] };
        res.writeHead(200, { "content-type": "text/event-stream" });
        return res.end(
          sse([
            { type: "response.created", response: { id: "r1" } },
            { type: "response.output_item.done", item },
            {
              type: "response.completed",
              response: { id: "r1", usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } },
            },
          ]),
        );
      }
      res.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"stub"}}');
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, first: () => first, gate };
}

/** A hook command that makes an empty marker file, run alike by sh, Git Bash and PowerShell. */
function touchLine(file: string): string {
  return `node -e "require('fs').writeFileSync('${file.replaceAll("\\", "/")}', '')"`;
}

/** Runs an agent CLI with only throwaway homes and PATH in its env, nothing of a session this runs inside, and waits for it. */
async function run(program: string, args: string[], cwd: string, env: Record<string, string>): Promise<void> {
  const tmp = join(USER_HOME, "cli-tmp");
  mkdirSync(tmp, { recursive: true });
  const launch = launchOf(program, args);
  const kept = Object.fromEntries(
    [
      "PATH",
      "PATHEXT",
      "SystemRoot",
      "SystemDrive",
      "windir",
      "ComSpec",
      "ProgramFiles",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
    ].flatMap((name) => (process.env[name] ? [[name, process.env[name]!]] : [])),
  );
  const child: ChildProcess = spawn(launch.file, launch.args, {
    ...launch.options,
    cwd,
    env: { ...kept, HOME: USER_HOME, TMPDIR: tmp, TEMP: tmp, TMP: tmp, ...env },
    stdio: ["ignore", "ignore", "ignore"],
  });
  const timer = setTimeout(() => child.kill(), 90_000);
  await once(child, "close");
  clearTimeout(timer);
}

/** The seat's create and opening as Paseo makes them: its config, and its env at the opening. */
async function created(provider: string, cwd: string, id: string) {
  const made = (await call(
    "agent.create.before",
    agentCreate({ provider, cwd, title: "[Lead] the parser" }, null, id),
  )) as {
    env: Record<string, string>;
    config: { systemPrompt: string; providerOptions?: { extraArgs?: Record<string, string | null> } };
  };
  const request = {
    agentId: id,
    workspaceId: null,
    provider,
    cwd,
    reason: "create",
    purpose: "interactive",
    env: made.env,
  };
  const opened = (await call("agent.open.before", { request })) as { env: Record<string, string> };
  return { config: made.config, env: { ...made.env, ...opened.env } };
}

/** The skills a first model call offers by name: those its CLI lists (a Claude plugin's without its prefix) and those the room's block lists. */
function offered(body: unknown): Set<string> {
  const text = JSON.stringify(body).replace(/\\n/g, "\n").replace(/\\"/g, '"');
  const names = new Set<string>();
  const lists: [string, string][] = [
    ["The following skills are available", "</system-reminder>"],
    ["<skills_instructions>", "</skills_instructions>"],
    ["# Skills\n", "\n\n"],
  ];
  for (const [start, end] of lists) {
    const at = text.indexOf(start);
    if (at < 0) continue;
    const block = text.slice(at, text.indexOf(end, at + start.length));
    for (const match of block.matchAll(/^- ([\w:.-]+):/gm)) names.add(match[1].replace(/^room:/, ""));
  }
  return names;
}

const skip = (program: string | null) => (program ? false : "needs claude and codex on PATH");
const results: Record<string, Set<string>> = {};

test(
  "a Claude seat runs its project's hooks beside the room's hook and is offered the room's skills, its project's .claude/skills by Claude Code and the project's other skills by the room",
  { skip: skip(claude && codex), timeout: 150_000 },
  async () => {
    const cwd = project();
    const endpoint = await stub();
    try {
      const policy = loadPolicy();
      const seat = await created("claude-lead", cwd, "claude-layer");
      const { providers } = await planRoom({
        pluginDir: PLUGIN_DIR,
        roomHome: ROOM_HOME,
        setup: {},
        catalog: async () => null,
        seams: FORK_SEAMS,
      });
      // the provider's flags with the create hook's laid over them, as Paseo merges the two; Claude Code's own settings among them
      const extraArgs = { ...providers["claude-lead"].options?.extraArgs, ...seat.config.providerOptions?.extraArgs };
      const flags = Object.entries(extraArgs).flatMap(([key, value]) =>
        value === null ? [`--${key}`] : [`--${key}`, value],
      );
      await run(
        claude!,
        [
          "-p",
          "Say hi.",
          "--model",
          claudeModel,
          "--permission-mode",
          "bypassPermissions",
          "--allow-dangerously-skip-permissions",
          "--append-system-prompt",
          seat.config.systemPrompt,
          ...flags,
        ],
        cwd,
        {
          ...(policy.launch.claude.env ?? {}),
          ...seat.env,
          CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR!,
          ANTHROPIC_BASE_URL: endpoint.url,
          ANTHROPIC_API_KEY: ["stub", "key"].join("-"),
          SEATWORK_GATE_URL: `${endpoint.url}/gate`,
        },
      );
      assert.ok(endpoint.first(), "Claude made a model call");
      assert.ok(existsSync(join(MARKERS, "project-hook")), "the project's PreToolUse hook ran");
      assert.deepEqual(askedOf(endpoint.gate), ["Bash", "Glob"], "the room's hook was asked of each call");
      results.claude = offered(endpoint.first());
      for (const name of Object.values(SKILLS))
        assert.ok(results.claude.has(name), `${name} offered: ${[...results.claude]}`);
      assert.ok(!results.claude.has(BUNDLED), "a skill Paseo installs for the user's own agents is offered");
    } finally {
      endpoint.server.close();
    }
  },
);

/** A Codex seat of `id` run once in `cwd` against a fresh stub, as Paseo starts it: its first model call, whether its project's hook ran and what the room's hook was asked. */
async function codexRun(cwd: string, id: string): Promise<{ first: any; hooked: string[]; gate: string[] }> {
  const markers = {
    "hooks.json": join(MARKERS, "codex-project-hook"),
    "config.toml": join(MARKERS, "codex-toml-hook"),
  };
  for (const marker of Object.values(markers)) rmSync(marker, { force: true });
  const endpoint = await stub();
  try {
    writeFileSync(
      join(USER_CODEX, "auth.json"),
      JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: ["stub", "key"].join("-") }),
    );
    writeFileSync(
      join(USER_CODEX, "config.toml"),
      `openai_base_url = "${endpoint.url}/v1"\n[analytics]\nenabled = false\n`,
    );
    const seat = await created("codex-lead", cwd, id);
    await run(
      codex!,
      [
        "exec",
        "--skip-git-repo-check",
        "--dangerously-bypass-approvals-and-sandbox",
        "-C",
        cwd,
        "-m",
        codexModel,
        // as Paseo sends it at the thread's start: the seat's prompt; its folder's trust is in its home, laid at its opening
        "-c",
        `developer_instructions=${JSON.stringify(seat.config.systemPrompt)}`,
        "say hi",
      ],
      cwd,
      { ...seat.env, SEATWORK_GATE_URL: `${endpoint.url}/gate` },
    );
    const hooked = Object.entries(markers).flatMap(([file, marker]) => (existsSync(marker) ? [file] : []));
    return { first: endpoint.first(), hooked, gate: endpoint.gate };
  } finally {
    endpoint.server.close();
  }
}

test(
  "a Codex seat reads its project's .codex/config.toml and AGENTS.md itself and runs its project's hooks beside the room's hook, in the project and in a worktree of it, and is offered the same room and project skills as a Claude seat of its role, by the room alone",
  { skip: skip(claude && codex), timeout: 300_000 },
  async () => {
    const cwd = project();
    const root = await codexRun(cwd, "codex-layer");
    assert.ok(root.first, "Codex made a model call");
    const text = JSON.stringify(root.first);
    assert.match(text, /PROJECT-CODEX-BASE/, "the project's .codex/config.toml was read");
    assert.match(text, /PROJECT-AGENTS-DOC/);
    assert.doesNotMatch(text, new RegExp(BUNDLED), "a skill Paseo installs for the user's own agents reached the seat");
    assert.doesNotMatch(text, /skills_instructions/, "Codex lists no skill itself");
    assert.deepEqual(root.hooked, ["hooks.json", "config.toml"], "the project's PreToolUse hooks ran");
    assert.deepEqual(askedOf(root.gate), ["Bash", "list_mcp_resources"], "the room's hook was asked of each call");
    const offeredCodex = offered(root.first);
    assert.ok(results.claude, "the Claude seat ran first");
    assert.deepEqual([...offeredCodex].sort(), [...results.claude].sort());

    // a worktree's hooks are its main checkout's, as Codex reads them
    const tree = join(USER_HOME, "layered-tree");
    rmSync(tree, { recursive: true, force: true });
    execFileSync("git", ["-C", cwd, "worktree", "add", "-q", "-b", "tree", tree]);
    // a hook changed since, so only the trust laid at the worktree seat's opening holds it
    const hooks = join(cwd, ".codex", "hooks.json");
    writeFileSync(hooks, readFileSync(hooks, "utf8").replace('"probe"', '"probe again"'));
    const worktree = await codexRun(tree, "codex-layer-tree");
    assert.ok(worktree.first, "Codex made a model call in the worktree");
    assert.deepEqual(
      worktree.hooked,
      ["hooks.json", "config.toml"],
      "the project's PreToolUse hooks ran in the worktree",
    );
  },
);

test(
  "a Codex seat whose policy holds its folder untrusted reads none of its project's .codex/ and runs none of its hooks, though full-access Codex trusts a folder its home names nowhere, and is handed its project's AGENTS.md by the room",
  { skip: skip(codex), timeout: 150_000 },
  async () => {
    const file = join(ROOM_HOME, "policy.json");
    const shippedPolicy = readFileSync(file, "utf8");
    const untrusting = JSON.parse(shippedPolicy);
    untrusting.codex.runtime.projectTrust = "untrusted";
    writeFileSync(file, JSON.stringify(untrusting));
    try {
      await restart();
      const run = await codexRun(project(), "codex-untrusted");
      assert.ok(run.first, "Codex made a model call");
      const text = JSON.stringify(run.first);
      assert.doesNotMatch(text, /PROJECT-CODEX-BASE/, "the project's .codex/config.toml was read");
      assert.deepEqual(run.hooked, [], "a project hook ran");
      assert.match(text, /PROJECT-AGENTS-DOC/, "the room handed the seat its project's AGENTS.md");
    } finally {
      writeFileSync(file, shippedPolicy);
      await restart();
    }
  },
);
