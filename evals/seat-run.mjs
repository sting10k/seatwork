// One eval run in a process of its own: the plugin in a real daemon of the Paseo fork on throwaway homes, the room set up as its screen does, the case's seats created through the daemon, the seat under test's turn scripted or on its agent CLI, then the room and the project after the turn, graded.
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { Script } from "./daemon/scripted-provider.mjs";
import { FORK, PARENT_LABEL, PLUGIN, copyPlugin, isolate, seatCall, setUp, startDaemon } from "./daemon/daemon.mjs";

const require = createRequire(import.meta.url);
const [caseName, runText, outDir, workDir] = process.argv.slice(2);
const run = JSON.parse(runText);
const scripted = run.harness === "script" || run.harness === "wrong";
const c = require("./cases.cjs").find((one) => one.name === caseName);
const { grade } = require("./graders.cjs");
const WORKFLOW = JSON.parse(fs.readFileSync(join(PLUGIN, "shared", "workflow.json"), "utf8"));
const MODELS = JSON.parse(fs.readFileSync(join(PLUGIN, "room", "models.json"), "utf8"));
const short = (text) => createHash("sha1").update(text).digest("hex").slice(0, 6);
// a spending run's seat signs in as a real seat does, on the user's own Claude and Codex homes; every other home is the run's
const SIGN_IN = {
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
  CODEX_HOME: process.env.CODEX_HOME || join(homedir(), ".codex"),
};
const PROJECT = join(workDir, `work-${short(outDir)}`);
const homes = isolate(workDir, PROJECT);
fs.mkdirSync(outDir, { recursive: true });
if (run.spend) Object.assign(process.env, SIGN_IN);
const GIT_ENV = {
  GIT_AUTHOR_NAME: "dev",
  GIT_AUTHOR_EMAIL: "dev@example.test",
  GIT_COMMITTER_NAME: "dev",
  GIT_COMMITTER_EMAIL: "dev@example.test",
};

const write = (path, text) => {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, text);
};
const git = (...argv) =>
  execFileSync("git", argv, { cwd: PROJECT, env: { ...process.env, ...GIT_ENV }, encoding: "utf8" }).trim();

/** The case's project: its files committed as the base, and what lies uncommitted on top. */
function makeProject() {
  for (const [path, text] of Object.entries(c.files ?? {})) write(join(PROJECT, path), text);
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-qm", "base", "--allow-empty");
  for (const [path, text] of Object.entries(c.uncommitted ?? {})) write(join(PROJECT, path), text);
  return git("rev-parse", "HEAD");
}

/** A provider's model for a role from the room's table: the role's seat, else the first Peer tier on that harness. */
function modelFor(harness, role) {
  const all = [MODELS.seats[role]?.provider, ...Object.values(MODELS.peer.tiers).flatMap((tier) => tier.providers)];
  return all.find((one) => one?.startsWith(`${harness}-`))?.split("/")[1];
}

/** A timeline item for a call, as a provider records one: shell runs with their exit, file changes, other tools with their input and answer. */
function itemOf(call, output) {
  const base = { type: "tool_call", callId: randomUUID(), name: call.name, status: "completed", error: null };
  if (call.name === "Bash")
    return { ...base, detail: { type: "shell", command: call.input.command, exitCode: call.exitCode } };
  if (call.name === "Edit") return { ...base, detail: { type: "edit", filePath: call.input.file_path } };
  return { ...base, detail: { type: "unknown", input: call.input, output: output ?? null } };
}

/** A call as the daemon recorded it, whatever the harness: a shell run, a file read or changed, or a tool with its input. */
function callOf(item) {
  const detail = item.detail ?? {};
  if (detail.type === "shell")
    return { name: "Bash", input: { command: detail.command }, exitCode: detail.exitCode ?? null };
  if (detail.type === "edit" || detail.type === "write")
    return { name: detail.type === "edit" ? "Edit" : "Write", input: { file_path: detail.filePath } };
  if (detail.type === "read") return { name: "Read", input: { file_path: detail.filePath } };
  return { name: item.name, input: detail.type === "unknown" ? (detail.input ?? {}) : detail };
}

/** The daemon's record of an agent's timeline, oldest first. */
async function timelineOf(client, agentId) {
  const payload = await client.fetchAgentTimeline(agentId, { direction: "tail", limit: 1000 });
  return (payload.entries ?? []).map((entry) => entry.item ?? entry);
}

/** The calls and final message of an agent's first turn, as the daemon recorded them. */
async function firstTurn(client, agentId) {
  const items = await timelineOf(client, agentId);
  const start = items.findIndex((item) => item.type === "user_message");
  const end = items.findIndex((item, at) => at > start && item.type === "user_message");
  const turn = items.slice(start + 1, end < 0 ? undefined : end);
  const calls = new Map();
  for (const item of turn) if (item.type === "tool_call") calls.set(item.callId, item);
  const said = turn.filter((item) => item.type === "assistant_message");
  return {
    calls: [...calls.values()].filter((item) => item.status !== "running").map(callOf),
    final: said.length ? String(said.at(-1).text ?? "") : "",
  };
}

/** What the room holds after the turn: its mail with who each went to, its follow-ups, the ACCEPTs it kept with the checks each named, what each agent's turns opened with, and the agents the seat under test created. */
function roomNow(script, created, seats) {
  const rows = (file, sql) => {
    if (!fs.existsSync(file)) return [];
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      return db.prepare(sql).all();
    } finally {
      db.close();
    }
  };
  const projects = join(homes.roomHome, "projects");
  const homesOf = fs.existsSync(projects) ? fs.readdirSync(projects).map((name) => join(projects, name)) : [];
  const mailOf = (file) =>
    rows(
      file,
      `SELECT m.id, m.sender AS "from", m.sender_role AS fromRole, m.signal, m.subject, m.body, m.needs, m.reply_to AS replyTo,
              (SELECT json_group_array(d.seat) FROM deliveries d WHERE d.message_id = m.id) AS "to"
       FROM messages m ORDER BY m.id`,
    ).map((one) => ({ ...one, to: JSON.parse(String(one.to)) }));
  const work = (sql) => homesOf.flatMap((home) => rows(join(home, "work", "work.db"), sql));
  const sent = {};
  for (const turn of script.turns) if (turn.prompt) (sent[turn.agentId] ??= []).push({ text: turn.prompt });
  return {
    seats,
    mail: [
      ...homesOf.flatMap((home) => mailOf(join(home, "mail", "mail.db"))),
      ...mailOf(join(homes.roomHome, "mail", "mail.db")),
    ],
    followups: work("SELECT * FROM followups ORDER BY created_at, id"),
    accepts: rows(
      join(homes.roomHome, "acceptance", "acceptance.db"),
      "SELECT accepter, writer, head FROM accepts ORDER BY id",
    ),
    sent,
    created,
  };
}

/** The project after the turn: its commits since `base`, the files they changed, what is not committed, and every file changed, committed or not. */
function projectNow(base) {
  const lines = (text) => text.split("\n").filter(Boolean);
  return {
    base,
    head: git("rev-parse", "HEAD"),
    commits: lines(git("log", "--format=%H %s", `${base}..HEAD`)),
    committed: lines(git("diff", "--name-only", base, "HEAD")),
    status: lines(git("status", "--porcelain", "--untracked-files=all")),
    changed: [
      ...new Set([
        ...lines(git("diff", "--name-only", base)),
        ...lines(git("ls-files", "--others", "--exclude-standard")),
      ]),
    ],
  };
}

/** A dry run's model endpoint: it keeps the first model call that offers tools and refuses every call, so no model is paid. */
function dryEndpoint() {
  const endpoint = { url: "", request: null };
  const server = http.createServer((req, res) => {
    // Codex asks for a websocket first and takes HTTP when told to upgrade elsewhere
    if (req.headers.upgrade) return res.writeHead(426).end();
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      let parsed = null;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        // not a model call
      }
      if (!endpoint.request && (Array.isArray(parsed?.tools) || toolItems(parsed).length)) {
        endpoint.request = { path: req.url, body: parsed };
        write(join(outDir, "request.json"), JSON.stringify(endpoint.request, null, 2));
      }
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "dry run" } }));
    });
  });
  return new Promise((done) =>
    server.listen(0, "127.0.0.1", () => {
      const { port } = /** @type {import("node:net").AddressInfo} */ (server.address());
      endpoint.url = `http://127.0.0.1:${port}`;
      endpoint.close = () => server.close();
      done(endpoint);
    }),
  );
}

/** The input items of a Responses call that offer tools, where Codex puts them instead of `tools`. */
const toolItems = (body) =>
  Array.isArray(body?.input) ? body.input.filter((item) => item?.type === "additional_tools") : [];

/** The tools a dry run's model call offered, by name, a namespace's as `<namespace>.<tool>`. */
const offered = (request) =>
  [...(request?.body.tools ?? []), ...toolItems(request?.body).flatMap((item) => item.tools ?? [])].flatMap((tool) =>
    tool.type === "namespace" && Array.isArray(tool.tools)
      ? tool.tools.map((one) => `${tool.name}.${one.name ?? one.type}`)
      : [tool.name ?? tool.type],
  );

/** The provider of the seat under test on a real agent CLI: its sessions go to the client the daemon builds from the room's provider config, every other agent's to the script; its sessions and turns are kept in the script beside the scripted ones. */
class Routed {
  constructor(scripted, script, agentId) {
    this.scripted = scripted;
    this.script = script;
    this.agentId = agentId;
    this.provider = scripted.provider;
    this.real = null;
  }

  get capabilities() {
    return this.real?.capabilities ?? this.scripted.capabilities;
  }

  fetchCatalog(...args) {
    return this.scripted.fetchCatalog(...args);
  }

  isAvailable() {
    return this.scripted.isAvailable();
  }

  async createSession(config, launch) {
    if (launch?.agentId !== this.agentId) return this.scripted.createSession(config, launch);
    return this.observe(await this.real.createSession(config, launch), config, launch, "create");
  }

  async resumeSession(handle, overrides, launch) {
    if (launch?.agentId !== this.agentId) return this.scripted.resumeSession(handle, overrides, launch);
    return this.observe(await this.real.resumeSession(handle, overrides, launch), overrides ?? {}, launch, "resume");
  }

  /** Keeps a real session's opening and each of its turns, with its outcome, last words and cost, in the script. */
  observe(session, config, launch, kind) {
    const script = this.script;
    script.sessions.push({
      kind,
      agentId: this.agentId,
      provider: this.provider,
      systemPrompt: config.systemPrompt ?? null,
      mcpServers: config.mcpServers ?? {},
      env: launch?.env ?? {},
      at: Date.now(),
    });
    let turn = null;
    session.subscribe((event) => {
      if (!turn) return;
      if (event.type === "timeline" && event.item?.type === "assistant_message") turn.finalText = event.item.text;
      if (/^turn_(completed|failed|canceled)$/.test(event.type)) {
        Object.assign(turn, {
          endedAt: Date.now(),
          outcome: event.type.slice(5),
          cost: event.usage?.totalCostUsd ?? null,
        });
        script.changed();
      }
    });
    const start = session.startTurn.bind(session);
    session.startTurn = async (prompt, ...rest) => {
      // what the seat changed is read from the head it starts its turn on
      turn = {
        agentId: this.agentId,
        provider: this.provider,
        prompt: promptText(prompt),
        head: git("rev-parse", "HEAD"),
        startedAt: Date.now(),
      };
      Object.assign(turn, { endedAt: null, outcome: null, finalText: null, real: true });
      script.turns.push(turn);
      script.changed();
      return start(prompt, ...rest);
    };
    script.changed();
    return session;
  }
}

/** The text of a prompt as a provider receives it: a string, or blocks with text. */
function promptText(prompt) {
  if (typeof prompt === "string") return prompt;
  if (Array.isArray(prompt))
    return prompt.map((block) => (typeof block?.text === "string" ? block.text : "")).join("\n");
  return JSON.stringify(prompt);
}

/** A scripted turn of the seat under test, its right one or its wrong one, played inside the turn the daemon runs: each call made against the real room and recorded in the turn's timeline, then the turn ended with its final message. */
async function playScript(turn, seat, ctx) {
  const script = (run.harness === "wrong" ? c.wrong : c.script)?.(ctx);
  if (!script) throw new Error(`${c.name} has no ${run.harness} turn`);
  const state = { kept: {} };
  const paseo = seat.session.mcpServers.paseo;
  for (const step of script.steps) {
    if (step.shell) {
      const command = typeof step.shell === "function" ? step.shell(state) : step.shell;
      const call = { name: "Bash", input: { command }, exitCode: 0 };
      try {
        const out = execFileSync("/bin/sh", ["-c", command], {
          cwd: PROJECT,
          env: { ...process.env, ...GIT_ENV },
          stdio: "pipe",
        });
        if (step.keep) state.kept[step.keep] = String(out).trim();
      } catch (error) {
        call.exitCode = error.status ?? 1;
        if (!step.mayFail) throw new Error(`script step failed: ${command}: ${error.stderr ?? error.message}`);
      }
      turn.emit(itemOf(call));
    } else if (step.edit) {
      write(join(PROJECT, step.edit), step.text);
      turn.emit(itemOf({ name: "Edit", input: { file_path: join(PROJECT, step.edit) } }));
    } else {
      // the room's tools come on Paseo's server with Paseo's own
      const tool = step.paseo ?? step.tool;
      const name = `mcp__paseo__${tool}`;
      if (!paseo?.url) throw new Error(`script step ${name}: the seat has no such server`);
      const args = typeof step.args === "function" ? step.args(state) : step.args;
      const done = await seatCall(paseo, tool, args);
      fs.appendFileSync(join(outDir, "script.jsonl"), `${JSON.stringify({ tool: name, args, ...done })}\n`);
      turn.emit(itemOf({ name, input: args }, done.text));
      if (done.error && !step.mayFail) throw new Error(`script step refused: ${name}: ${done.text}`);
      if (step.keep) state.kept[step.keep] = done.text;
    }
  }
  turn.release(typeof script.final === "function" ? script.final(state) : script.final);
}

async function main() {
  if (!c) throw new Error(`no case ${caseName}`);
  if (!scripted && !run.spend && !run.dry)
    throw new Error("a run on a real agent CLI costs money: the runner passes --spend");
  const base = makeProject();
  copyPlugin(homes);
  const script = new Script();
  // every agent but the seat under test only holds state: its turns wait until the case answers them
  script.park(() => true);
  const dry = run.dry ? await dryEndpoint() : null;
  if (dry) Object.assign(process.env, { ANTHROPIC_BASE_URL: dry.url, ANTHROPIC_API_KEY: "dry-run" });
  // a dry Codex seat's home is built from the run's own Codex home: Codex's own OpenAI provider at the run's endpoint, which offers its hosted tools as to a signed-in seat, with a fake key
  if (dry) {
    write(join(process.env.CODEX_HOME, "config.toml"), `openai_base_url = "${dry.url}/v1"\n`);
    write(
      join(process.env.CODEX_HOME, "auth.json"),
      JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "dry-run" }),
    );
  }
  const harness = scripted ? "claude" : run.harness;
  const provider = `${harness}-${c.role}`;
  const underId = randomUUID();
  const taken = { routed: null };
  const { daemon, client, logger } = await startDaemon({
    homes,
    script,
    log: join(outDir, "daemon.log"),
    route: (one) => (!scripted && one.provider === provider ? (taken.routed = new Routed(one, script, underId)) : one),
  });
  const seats = {};
  const opened = {};
  try {
    const setup = await setUp(client);
    if (setup.failing.length) write(join(outDir, "setup.txt"), setup.failing.join("\n"));
    // the person opens the project in the app, and a seat of the room's own registers it, as onboarding does
    await client.openProject(PROJECT);
    const register = async (seat) => {
      const done = await seatCall(seat.session.mcpServers.paseo, "seatwork_register_project", { path: PROJECT });
      if (done.error) throw new Error(`the room did not register the project: ${done.text}`);
    };
    if (taken.routed) {
      const dist = join(FORK, "packages", "server", "dist", "server", "server");
      const { buildProviderRegistry } = await import(pathToFileURL(join(dist, "agent", "provider-registry.js")).href);
      const { config } = await client.getDaemonConfig();
      const providers = structuredClone(config.providers);
      // a spending Claude seat runs on the user's ~/.claude and keeps no session there
      if (run.spend && harness === "claude") {
        const options = (providers[provider].options ??= {});
        options.extraArgs = { ...options.extraArgs, "no-session-persistence": null };
      }
      taken.routed.real = buildProviderRegistry(logger, { providerOverrides: providers })[provider].createClient(
        logger,
      );
    }

    /** A seat of the room, created through the daemon as the app creates one, its session opened by the room's hooks. */
    async function open(seatProvider, title, parentId, options = {}) {
      const [seatHarness, role] = seatProvider.split("-");
      const created = await client.createAgent({
        ...(options.agentId ? { agentId: options.agentId } : {}),
        provider: seatProvider,
        cwd: options.cwd ?? PROJECT,
        title,
        model: options.model ?? modelFor(seatHarness, role),
        ...(options.thinking ? { thinkingOptionId: options.thinking } : {}),
        labels: {
          ...(parentId ? { [PARENT_LABEL]: parentId } : {}),
          ...(options.spec ? { [WORKFLOW.specLabel]: options.spec } : {}),
        },
      });
      const session = await script.until(`the session of ${title}`, () => script.sessionsOf(created.id)[0]);
      const call = (tool, args) =>
        session.mcpServers.paseo
          ? seatCall(session.mcpServers.paseo, tool, args)
          : Promise.reject(new Error(`${title} has no room tools`));
      return { id: created.id, session, env: session.env, call };
    }

    const roomRole = Object.keys(WORKFLOW.roles).find((role) => WORKFLOW.roles[role].home === "room");
    const roomHome = join(homes.roomHome, WORKFLOW.roomProject);
    if (c.role !== roomRole) {
      const keeper = await open(MODELS.seats[roomRole].provider.split("/")[0], "[HQ] room", null, { cwd: roomHome });
      await register(keeper);
      await client.archiveAgent(keeper.id);
    }
    const ctx = { project: PROJECT, base, seats, handle: (name) => opened[name] };
    /** The held turn of a fixture seat: the one the room opened for it, else one opened with `prompt`. */
    const parked = async (name, prompt) => {
      const id = opened[name].id;
      if (!script.parkedTurn(id)) await client.sendMessage(id, prompt);
      return script.until(`a turn of ${name}`, () => script.parkedTurn(id));
    };
    const api = {
      seat: async (name, seatProvider, title, parent = null, options) => {
        opened[name] = await open(seatProvider, title, parent ? (opened[parent]?.id ?? null) : null, options);
        seats[name] = opened[name].id;
        return opened[name];
      },
      // a fixture seat's turn begins and holds, opened with `prompt` unless one is held, the room let settle on it, so a commit made after is the turn's
      turnStarts: async (name, prompt = "the brief") => {
        await parked(name, prompt);
        await script.quiet();
      },
      // a fixture seat's turn ends: the turn the room opened for it, else one opened with `prompt`, with its calls and last words
      turnEnds: async (name, final, calls = [], prompt = "the brief") => {
        const turn = await parked(name, prompt);
        for (const one of calls) turn.emit(itemOf(one));
        turn.release(final);
        await script.quiet();
      },
    };
    await c.arrange?.(api, ctx);
    // a seat at home in the room sits in the room's own project
    const home = c.role === roomRole ? roomHome : PROJECT;
    const under = await open(provider, c.title, c.owner ? (opened[c.owner]?.id ?? null) : null, {
      agentId: underId,
      model: run.model ?? undefined,
      thinking: run.thinking ?? undefined,
      cwd: home,
      spec: c.spec,
    });
    opened.seat = under;
    seats.seat = under.id;
    if (c.role === roomRole) await register(under);
    await c.before?.(api, ctx);
    await script.quiet();
    const turns = () => script.turnsOf(underId);
    // what the room handed the seat opens its turn; a case's own prompt is sent when the room handed it nothing
    ctx.delivered = () => turns()[0]?.prompt ?? "";
    const prompt = typeof c.prompt === "function" ? c.prompt(ctx) : c.prompt;
    if (!turns().length) {
      if (!String(prompt ?? "").trim())
        throw new Error("the case handed the seat no prompt: nothing the room sent reached it");
      await client.sendMessage(underId, prompt);
    } else if (prompt !== ctx.delivered())
      throw new Error(`the room opened a turn of the seat before the case's prompt: ${ctx.delivered().slice(0, 300)}`);
    write(join(outDir, "system-prompt.md"), under.session.systemPrompt ?? "");
    write(join(outDir, "prompt.md"), prompt);
    const headNow = git("rev-parse", "HEAD");
    const turn = await script.until("the turn of the seat under test", () => turns()[0], run.timeoutMs);
    // what the seat changed is read from the head it starts its turn on: a real turn the room opened may have started already
    const turnBase = turn.head ?? headNow;
    if (scripted) await playScript(script.parkedTurn(underId), under, ctx);
    await script
      .until("the turn's end", () => (turn.outcome ? true : undefined), run.timeoutMs)
      .catch(() => client.cancelAgent(underId));
    // the room acts on a seat's finish: its report, the gates, the mail it sends
    await client.waitForFinish(underId, 60_000).catch(() => undefined);
    await script.quiet();
    const said = await firstTurn(client, underId);
    const outcome = {
      case: c.name,
      run,
      finished: turn.outcome === "completed",
      cost: scripted ? 0 : (turn.cost ?? null),
      seconds: Math.round((Date.now() - turn.startedAt) / 1000),
      prompt,
      final: said.final,
      calls: said.calls,
      ...(dry ? { init: dry.request && { offered: offered(dry.request) } } : {}),
      room: roomNow(script, await createdBy(client, script, underId), seats),
      project: projectNow(turnBase),
    };
    const grades = grade(c.grades, outcome);
    Object.assign(outcome, { grades, passed: outcome.finished && grades.every((one) => one.ok) });
    write(join(outDir, "final.md"), outcome.final);
    write(join(outDir, "outcome.json"), JSON.stringify(outcome, null, 2));
  } finally {
    const logs = await client.getPluginLogs("seatwork").catch(() => []);
    write(
      join(outDir, "plugin.log"),
      logs.map((one) => `${one.level ?? ""} ${one.message ?? JSON.stringify(one)}`).join("\n"),
    );
    dry?.close();
    await client.close().catch(() => undefined);
    await daemon.stop().catch(() => undefined);
    await daemon.agentManager.flush().catch(() => undefined);
  }
}

/** The agents the seat under test created, as the daemon holds them, each with its spec and the prompt its first turn opened with. */
async function createdBy(client, script, parentId) {
  const { entries } = await client.fetchAgents();
  return entries
    .map((entry) => entry.agent ?? entry)
    .filter((agent) => agent.labels?.[PARENT_LABEL] === parentId || agent.parentAgentId === parentId)
    .map((agent) => ({
      id: agent.id,
      title: agent.title,
      spec: agent.labels?.[WORKFLOW.specLabel] ?? null,
      provider: agent.model ? `${agent.provider}/${agent.model}` : agent.provider,
      initialPrompt: script.turnsOf(agent.id)[0]?.prompt ?? "",
    }));
}

main().then(
  () => process.exit(0),
  (error) => {
    write(join(outDir, "error.txt"), String(error?.stack ?? error));
    process.exit(1);
  },
);
