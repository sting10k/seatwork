// A real daemon of the Paseo fork with the plugin loaded, in throwaway homes: what the daemon runner and the seat runs both start the room on.
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ScriptedClient } from "./scripted-provider.mjs";

export const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const PLUGIN = join(REPO, "plugin");
export const FORK = process.env.SEATWORK_FORK || join(homedir(), "projects", "seatwork-paseo-fork");
export const PLUGIN_ID = "seatwork";
export const PARENT_LABEL = "paseo.parent-agent-id";

/** Moves every home the plugin, the daemon and an agent CLI read into `base`, and drops the variables of any agent session this runs inside; the homes by name. The room's port is any free one, not the owner's room's, and its calls to the paseo CLI are refused and logged, since a real CLI would find the owner's daemon. */
export function isolate(base, project = join(base, "project")) {
  const at = (...parts) => join(base, ...parts);
  for (const name of Object.keys(process.env))
    if (/^(PASEO_|SEATWORK_|CLAUDE|CODEX_|ANTHROPIC_|OPENAI_|OPENROUTER_|OPENCODE_|PI_|XDG_|GIT_)/.test(name))
      delete process.env[name];
  const dirs = {
    home: at("home"),
    tmp: at("tmp"),
    paseoHome: at("paseo", ".paseo"),
    roomHome: at("room-home"),
    project,
    plugin: at("plugin"),
    staticDir: at("static"),
  };
  for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true });
  writeFileSync(join(dirs.roomHome, "setup.json"), JSON.stringify({ mailPort: 0 }));
  Object.assign(process.env, {
    HOME: dirs.home,
    TMPDIR: dirs.tmp,
    XDG_CONFIG_HOME: at("home", ".config"),
    XDG_DATA_HOME: at("home", ".local", "share"),
    XDG_STATE_HOME: at("home", ".local", "state"),
    XDG_CACHE_HOME: at("home", ".cache"),
    PASEO_HOME: dirs.paseoHome,
    SEATWORK_ROOM_HOME: dirs.roomHome,
    CLAUDE_CONFIG_DIR: at("claude"),
    CODEX_HOME: at("codex"),
    PI_CODING_AGENT_DIR: at("pi"),
    OPENCODE_CONFIG_DIR: at("opencode"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Runner",
    GIT_AUTHOR_EMAIL: "runner@example.invalid",
    GIT_COMMITTER_NAME: "Runner",
    GIT_COMMITTER_EMAIL: "runner@example.invalid",
  });
  return dirs;
}

/** The time of the newest file under `dir`, in ms; null when it holds none. */
function newestFile(dir) {
  if (!existsSync(dir)) return null;
  let newest = null;
  for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true }))
    if (entry.isFile()) newest = Math.max(newest ?? 0, statSync(join(entry.parentPath, entry.name)).mtimeMs);
  return newest;
}

/** The fork's HEAD commit, and each dist folder the runner loads that was built before it: its build time (its newest file) and the newest commit before then, the one it was most likely built from. */
export function forkBuild() {
  const git = (...argv) => execFileSync("git", ["-C", FORK, ...argv], { encoding: "utf8" }).trim();
  const [head, headAt] = git("log", "-1", "--format=%H %cI").split(" ");
  const stale = [];
  for (const name of ["server", "client", "plugin"]) {
    const dist = join(FORK, "packages", name, "dist");
    const builtAt = newestFile(dist);
    if (builtAt === null || builtAt >= Date.parse(headAt)) continue;
    const from = git("log", "-1", `--before=${new Date(builtAt).toISOString()}`, "--format=%H %cI %s");
    stale.push({ dist: relative(FORK, dist), builtAt: new Date(builtAt).toISOString(), from: from || "none" });
  }
  return { head, headAt, stale };
}

/** The plugin as it ships, copied so nothing the daemon or the room writes lands in the repo. */
export function copyPlugin(homes) {
  const skip = new Set(["node_modules", "test", "tools"].map((name) => join(PLUGIN, name)));
  cpSync(PLUGIN, homes.plugin, { recursive: true, filter: (from) => !skip.has(from) });
}

/** Every model id the room's table names, by harness. */
function tableModels() {
  const byHarness = new Map();
  const walk = (value) => {
    if (typeof value === "string") {
      const match = /^([a-z]+)-[a-z]+\/(.+)$/.exec(value);
      if (match) byHarness.set(match[1], [...new Set([...(byHarness.get(match[1]) ?? []), match[2]])]);
    } else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(JSON.parse(readFileSync(join(PLUGIN, "room", "models.json"), "utf8")));
  return byHarness;
}

/** A scripted client for every provider the daemon could start: each built-in, and each room seat on a harness the table uses. */
function scriptedClients(script, builtins) {
  const models = tableModels();
  const roles = Object.keys(JSON.parse(readFileSync(join(PLUGIN, "shared", "workflow.json"), "utf8")).roles);
  const clients = {};
  for (const id of builtins) clients[id] = new ScriptedClient(id, script, models.get(id) ?? []);
  for (const [harness, ids] of models)
    for (const role of roles) clients[`${harness}-${role}`] = new ScriptedClient(`${harness}-${role}`, script, ids);
  return clients;
}

/** The fork's daemon with the plugin loaded from its copy, on a free port, its homes in `homes`, every agent answered by `script`, its log in `log`; with `route`, each scripted client is wrapped by it. */
export async function startDaemon({ homes, script, log, verbose = false, route = (client) => client }) {
  const dist = join(FORK, "packages", "server", "dist", "server", "server");
  if (!existsSync(join(dist, "bootstrap.js")))
    throw new Error(`no built fork at ${FORK}: build its server (npm run build:server) or set SEATWORK_FORK`);
  const forkRequire = createRequire(join(FORK, "packages", "server", "package.json"));
  const pino = forkRequire("pino");
  const load = (file) => import(pathToFileURL(join(dist, file)).href);
  const { createPaseoDaemon } = await load("bootstrap.js");
  const { BuiltinPluginLoader } = await load("plugins/builtin/index.js");
  const { BUILTIN_PROVIDER_IDS } = await load("exports.js");
  const logger = pino({ level: verbose ? "info" : "warn" }, pino.destination({ dest: log, sync: true }));
  const clients = Object.fromEntries(
    Object.entries(scriptedClients(script, BUILTIN_PROVIDER_IDS)).map(([id, client]) => [id, route(client)]),
  );
  const config = {
    listen: "127.0.0.1:0",
    paseoHome: homes.paseoHome,
    corsAllowedOrigins: [],
    hostnames: true,
    mcpEnabled: true,
    mcpDebug: false,
    staticDir: homes.staticDir,
    agentClients: clients,
    agentStoragePath: join(homes.paseoHome, "agents"),
    relayEnabled: false,
    relayEndpoint: "relay.invalid:443",
    appBaseUrl: "https://app.paseo.sh",
    voiceLlmProvider: null,
    voiceLlmProviderExplicit: false,
    voiceLlmModel: null,
    pluginsEnabled: true,
    plugins: { [PLUGIN_ID]: { source: "directory", path: homes.plugin, enabled: true } },
  };
  const made = await createPaseoDaemon(config, logger, { builtinPlugins: new BuiltinPluginLoader(undefined, []) });
  await made.start();
  const target = made.getListenTarget();
  if (target?.type !== "tcp") throw new Error("the daemon exposed no TCP port");
  const { DaemonClient } = await import(
    pathToFileURL(join(FORK, "packages", "client", "dist", "daemon-client.js")).href
  );
  const { WebSocket } = forkRequire("ws");
  const connected = new DaemonClient({
    url: `ws://127.0.0.1:${target.port}/ws`,
    clientId: `clid_seatwork_runner_${Math.random().toString(36).slice(2, 8)}`,
    webSocketFactory: (url, options) => new WebSocket(url, options?.protocols, { headers: options?.headers }),
  });
  await connected.connect();
  return { daemon: made, client: connected, logger };
}

/** Polls `probe` until it returns something other than undefined; throws after `ms`. */
export async function poll(what, probe, ms = 20_000, every = 200) {
  const until = Date.now() + ms;
  for (;;) {
    const found = await probe();
    if (found !== undefined) return found;
    if (Date.now() > until) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, every));
  }
}

/** One tool call to an MCP server over HTTP, such as the `paseo` server a seat's session was given, which carries the room's tools as that seat: its text and whether it is a refusal, opening a session first where the server keeps them. */
export async function seatCall(server, tool, args) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...server.headers,
  };
  const post = async (body, extra = {}) => {
    const response = await fetch(server.url, {
      method: "POST",
      headers: { ...headers, ...extra },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    const json = text.startsWith("{") ? text : (/^data: (.*)$/m.exec(text)?.[1] ?? "{}");
    return { response, body: JSON.parse(json) };
  };
  const opened = await post({
    jsonrpc: "2.0",
    id: 0,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "eval", version: "0" } },
  });
  const session = opened.response.headers.get("mcp-session-id");
  const extra = session ? { "mcp-session-id": session } : {};
  if (session) await post({ jsonrpc: "2.0", method: "notifications/initialized" }, extra);
  const { body } = await post(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } },
    extra,
  );
  if (body.error) return { text: JSON.stringify(body.error), error: true };
  return {
    text: (body.result?.content ?? []).map((part) => part.text ?? "").join("\n"),
    error: !!body.result?.isError,
  };
}

/** Waits for the daemon to list the plugin as running; throws at once when it lists it disabled, or failed with an error. */
export async function pluginRunning(client) {
  return poll("the plugin to run", async () => {
    const plugin = (await client.listPlugins()).find((one) => one.id === PLUGIN_ID);
    if (plugin?.status === "disabled" || (plugin?.status === "failed" && plugin.error))
      throw new Error(`the daemon lists the plugin ${plugin.status}${plugin.error ? `: ${plugin.error}` : ""}`);
    return plugin?.status === "running" ? plugin : undefined;
  });
}

/** Sets the room up as its screen does, on the daemon's harnesses: the seats it made, the checks that fail, and how long it took. */
export async function setUp(client) {
  await pluginRunning(client);
  const at = performance.now();
  const applied = await client.invokePluginRpc(PLUGIN_ID, "setup.init", { models: {}, notify: false });
  const initMs = performance.now() - at;
  const state = await client.invokePluginRpc(PLUGIN_ID, "setup.state", {});
  const failing = state.checks.filter((check) => !check.ok).map((check) => `${check.label}: ${check.detail ?? ""}`);
  return { seats: applied.seats, failing, initMs, applied };
}
