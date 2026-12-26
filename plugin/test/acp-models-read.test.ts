import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { SetupCheck } from "../shared/setup";
import { probeAcp, standInAgent } from "./support/acp";
import { pluginRoom } from "./support/plugin";
import { ownPath } from "./support/path";
import { PLUGIN_DIR, ROOM_HOME } from "./support/room";

/** A Paseo with the seam by which the room reads an ACP agent's models, and an ACP agent's program of the test's own that counts its starts: its models are read from it only when its owner presses for them on the Seatwork screen, then offered and laid from this machine's policy with no start more. */

const agent = standInAgent();
const patches: { providers?: Record<string, Record<string, unknown>> }[] = [];
const probes: unknown[] = [];
const config: Record<string, any> = {
  providers: { claude: { enabled: true } },
  agentProfiles: [],
  plugins: { seatwork: { path: PLUGIN_DIR } },
};

ownPath();
const { call, client, context } = pluginRoom(["claude-supervisor", "claude-lead"], {
  policy: (policy) => void (policy.acp.agents.agy = { ...policy.acp.agents.agy, command: agent.program }),
  before: () => {
    const home = join(ROOM_HOME, "acp", "agy", "antigravity-cli");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "antigravity-oauth-token"), "{}");
    // what setup last wrote, against which the program this machine names counts as the owner's change
    writeFileSync(join(ROOM_HOME, "policy.shipped.json"), readFileSync(join(PLUGIN_DIR, "paseo", "policy.json")));
  },
});

Object.assign(client, {
  config: {
    get: async () => ({ config: structuredClone(config) }),
    patch: async (patch: { providers?: Record<string, any>; removeProviders?: string[] }) => {
      patches.push(structuredClone(patch));
      Object.assign(config.providers, patch.providers ?? {});
      for (const id of patch.removeProviders ?? []) delete config.providers[id];
    },
  },
  providers: {
    refresh: async () => {},
    waitForReady: async () => ({ entries: [] }),
    probeAcp: (input: Parameters<typeof probeAcp>[0]) => (probes.push(structuredClone(input)), probeAcp(input)),
  },
});

const policyFile = join(ROOM_HOME, "policy.json");
const press = () => call("rpc setup.acp-models", { agent: "agy" }, context) as Promise<{ models: number; at: string }>;
const offered = async () =>
  (
    (await call("rpc setup.state", {}, context)) as {
      harnesses: { id: string; models: { id: string; label: string }[] }[];
    }
  ).harnesses.find((one) => one.id === "agy")?.models;
const apply = () =>
  call("rpc setup.init", { models: { seats: { lead: { provider: "agy-lead/own-large" } } }, notify: true }, context);
const card = async () =>
  ((await call("rpc setup.state", {}, context)) as { checks: SetupCheck[] }).checks.find((one) => one.id === "acp-agy")
    ?.acp;
const kept = () => JSON.parse(readFileSync(policyFile, "utf8")).acp.agents.agy.models;

test("a press on a program that refuses to open a session is answered with the agent's own words, after one start, and the machine keeps the models it offered", async () => {
  agent.refuse("Sign in first.");
  const before = readFileSync(policyFile, "utf8");
  await assert.rejects(press(), (error: Error) => error.message.includes("Sign in first."));
  assert.equal(agent.starts().length, 1);
  assert.equal(readFileSync(policyFile, "utf8"), before, "a refused reading changed the policy");
  agent.refuse(null);
});

test("a press starts the agent's program once, on the command, environment and session options its seats' providers carry; the machine's policy then holds its models with their labels, the screen offers them, and an Apply lays its seat's provider with them, starting it no more", async () => {
  const startsBefore = agent.starts().length;
  assert.equal((await card())?.modelsRead, false, "the plugin's own list was told as read from the agent");
  const read = await press();
  assert.equal(agent.starts().length, startsBefore + 1, "a press did not start the program exactly once");
  assert.equal(read.models, 2);
  assert.ok(Math.abs(Date.parse(read.at) - Date.now()) < 60_000, `read at ${read.at}`);
  const models = [
    { id: "own-small", label: "Own small" },
    { id: "own-large", label: "Own large" },
  ];
  assert.deepEqual(kept(), models);

  assert.deepEqual(
    await offered(),
    models.map((model) => ({ ...model, thinking: [], defaultThinking: "" })),
  );
  await apply();
  const laid = patches.flatMap((patch) => (patch.providers?.["agy-lead"] ? [patch.providers["agy-lead"]] : [])).at(-1);
  assert.ok(laid, "Apply laid no provider of Antigravity's Lead");
  assert.deepEqual(laid.models, [{ id: "own-large", label: "Own large", isDefault: true }]);
  const { command, env, options } = laid as Record<string, unknown>;
  assert.deepEqual(probes.at(-1), { command, ...(env ? { env } : {}), ...(options ? { options } : {}) });
  await offered();
  assert.equal((await card())?.modelsRead, true, "the models read from the agent were told as the plugin's own list");
  assert.equal(agent.starts().length, startsBefore + 1, "the screen or Apply started the program");
});

test("the models read from the agent stay this machine's through a second setup", async () => {
  await apply();
  assert.deepEqual(kept(), [
    { id: "own-small", label: "Own small" },
    { id: "own-large", label: "Own large" },
  ]);
  assert.equal(
    JSON.parse(readFileSync(join(ROOM_HOME, "policy.shipped.json"), "utf8")).acp.agents.agy.models,
    undefined,
  );
});
