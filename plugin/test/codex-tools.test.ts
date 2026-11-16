import { installRoom, USER_CODEX, USER_HOME } from "./support/room";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import models from "../room/models.json";
import { loadPolicy } from "../server/policy";
import { ensureRuntime } from "../server/orchestration/runtimes";
import { findProgram, launchOf } from "../server/programs";
import { parseToml, type TomlTable } from "../server/toml";

/** What a Codex seat is offered beside the room's tools: what the room holds (plans, asking a person, sub-agents, goals, waits) stays off whatever the user's own config turns on. FEATURES and TOOLS are Codex's switches for it, each turned on in the user's config; OFFERED_WHEN_ON the tools they bring, as Codex names them to its model. */

const FEATURES = [
  "multi_agent",
  "goals",
  "sleep_tool",
  "memories",
  "send_message_to_user_async",
  "request_permissions_tool",
  "image_generation",
  "apps",
  "plugins",
  "browser_use",
  "computer_use",
];
const TOOLS = ["update_plan", "experimental_request_user_input"];
const USER_ON = [
  "[features]",
  ...FEATURES.map((name) => `${name} = true`),
  ...TOOLS.flatMap((name) => [`[tools.${name}]`, "enabled = true"]),
].join("\n");
const OFFERED_WHEN_ON = [
  "update_plan",
  "request_user_input",
  "send_message_to_user_async",
  "request_permissions",
  "create_goal",
];
const WORKING_ROLES = ["hq", "supervisor", "lead", "peer"];

/** The home a Codex seat of `role` gets from the shipped policy when the user's own config is `user`. */
function seatHome(role: string, user: string): string {
  installRoom([]);
  writeFileSync(join(USER_CODEX, "config.toml"), user);
  return ensureRuntime({ harness: "codex", role }, loadPolicy())!;
}

test("a Codex seat's home keeps off what the room holds, whatever the user's own config turns on", () => {
  for (const role of WORKING_ROLES) {
    const config = parseToml(readFileSync(join(seatHome(role, USER_ON), "config.toml"), "utf8"));
    const features = config.get("features") as TomlTable;
    const tools = config.get("tools") as TomlTable;
    for (const name of FEATURES) assert.equal(features.get(name), "false", `${role}: feature ${name}`);
    for (const name of TOOLS)
      assert.equal((tools.get(name) as TomlTable).get("enabled"), "false", `${role}: tool ${name}`);
  }
});

/** Every tool a Responses call offers: its own, a namespace's, and the nested tools an `exec` lists. */
function offered(body: { tools?: unknown[]; input?: unknown[] }): string[] {
  type Tool = { type?: string; name?: string; description?: string; tools?: Tool[] };
  const items = (body.input ?? []) as { type?: string; tools?: Tool[] }[];
  const top = [
    ...((body.tools ?? []) as Tool[]),
    ...items.filter((i) => i.type === "additional_tools").flatMap((i) => i.tools ?? []),
  ];
  return top
    .flatMap((tool) => (tool.type === "namespace" ? (tool.tools ?? []) : [tool]))
    .flatMap((tool) => [
      tool.name ?? tool.type ?? "",
      ...(tool.name === "exec" ? [...(tool.description ?? "").matchAll(/^### `([^`]+)`/gm)].map((m) => m[1]) : []),
    ]);
}

const codex = findProgram("codex");
const model = [...Object.values(models.peer.tiers).flatMap((tier) => tier.providers)]
  .find((provider) => provider.startsWith("codex-"))
  ?.split("/")[1];

test(
  "Codex itself offers a seat none of what its home turns off, against a stub endpoint with a fake key",
  { skip: !codex || !model ? "needs codex on PATH and a Codex model in the room's table" : false, timeout: 90_000 },
  async () => {
    let body: { tools?: unknown[]; input?: unknown[] } | null = null;
    // Codex asks for a websocket first and takes HTTP when told to upgrade elsewhere; every call is refused, so no model runs
    const stub = createServer((req, res) => {
      if (req.headers.upgrade) return res.writeHead(426).end();
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          if (!body && (parsed.tools || parsed.input)) body = parsed;
        } catch {
          // not a model call
        }
        res.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"stub"}}');
      });
    });
    stub.listen(0, "127.0.0.1");
    await once(stub, "listening");
    try {
      const url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}/v1`;
      writeFileSync(
        join(USER_CODEX, "auth.json"),
        JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: ["stub", "key"].join("-") }),
      );
      const home = seatHome("peer", `openai_base_url = "${url}"\n[analytics]\nenabled = false\n${USER_ON}\n`);
      const work = join(USER_HOME, "codex-work");
      const tmp = join(USER_HOME, "codex-tmp");
      mkdirSync(work, { recursive: true });
      mkdirSync(tmp, { recursive: true });
      const launch = launchOf(codex!, ["exec", "--skip-git-repo-check", "-C", work, "-m", model!, "say hi"]);
      // only the throwaway homes and PATH: nothing of a session this runs inside reaches Codex
      const env = Object.fromEntries(
        ["PATH", "SystemRoot", "USERPROFILE", "APPDATA", "LOCALAPPDATA"].flatMap((name) =>
          process.env[name] ? [[name, process.env[name]!]] : [],
        ),
      );
      const child = spawn(launch.file, launch.args, {
        ...launch.options,
        env: { ...env, HOME: USER_HOME, CODEX_HOME: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp },
        stdio: ["ignore", "ignore", "ignore"],
      });
      const timer = setTimeout(() => child.kill(), 60_000);
      await once(child, "close");
      clearTimeout(timer);
      assert.ok(body, "Codex made a model call");
      const names = offered(body!);
      assert.ok(names.includes("exec_command"), `the call offers the seat's shell: ${names.join(", ")}`);
      for (const name of OFFERED_WHEN_ON) assert.ok(!names.includes(name), `${name} is offered: ${names.join(", ")}`);
    } finally {
      stub.close();
    }
  },
);
