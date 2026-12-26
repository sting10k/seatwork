import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { ownPath } from "./support/path";
import { PLUGIN_DIR, PROJECT, ROOM_HOME } from "./support/room";
import { agentCreate, FORK_SEAMS } from "./support/server";
import { until } from "./support/until";
import fork from "../shared/seams.json";

/** A Paseo without the seam by which the room reads an ACP agent's models, which Antigravity's profile needs too: nothing of the room lays a provider of Antigravity, so Paseo has no provider of the room's to run its program for, to list it or to check its version. */

const patches: { providers?: Record<string, unknown> }[] = [];
const probes: number[] = [];
const config: Record<string, any> = {
  providers: { claude: { enabled: true } },
  agentProfiles: [],
  plugins: { seatwork: { path: PLUGIN_DIR } },
};

ownPath();
const { call, client, context } = pluginRoom(["claude-supervisor", "claude-lead"], {
  seams: FORK_SEAMS.filter((id) => id !== fork.acpModels),
  policy: (policy) => void (policy.acp.agents.agy = { command: "/opt/agy/agy" }),
  before: () => {
    // its home signed in, so only the seam is lacking
    const home = join(ROOM_HOME, "acp", "agy", "antigravity-cli");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "antigravity-oauth-token"), "{}");
    // what setup last wrote, against which the program this machine names counts as the owner's change
    writeFileSync(join(ROOM_HOME, "policy.shipped.json"), readFileSync(join(PLUGIN_DIR, "paseo", "policy.json")));
    // set up by an earlier version with a Lead on Antigravity, so the room lays its files again as it starts
    writeFileSync(
      join(ROOM_HOME, "setup.json"),
      JSON.stringify({ version: "2.0.0", models: { seats: { lead: { provider: "agy-lead/agy-model" } } } }),
    );
  },
});

Object.assign(client, {
  config: {
    get: async () => ({ config: structuredClone(config) }),
    patch: async (patch: { providers?: Record<string, unknown>; removeProviders?: string[] }) => {
      patches.push(patch);
      Object.assign(config.providers, patch.providers ?? {});
      for (const id of patch.removeProviders ?? []) delete config.providers[id];
    },
  },
  providers: {
    refresh: async () => {},
    waitForReady: async () => ({ entries: [] }),
    // as a daemon without that seam takes the call: never answered, the client giving up after 60 s
    probeAcp: () => (probes.push(1), new Promise(() => {})),
  },
});

/** The providers of Antigravity's seats the room has given Paseo in any patch. */
const agyLaid = () =>
  patches.flatMap((patch) => Object.keys(patch.providers ?? {}).filter((id) => id.startsWith("agy-")));

const said = `This Paseo lacks ${fork.acpModels}, which the room's seats on Antigravity need; they are refused until it runs a Seatwork fork build that has it. See Install in the plugin's README: github.com/nghiant0704/seatwork#install`;

test("on a Paseo without the models seam the room lays no provider of Antigravity at its start, at Apply or at a create: the screen offers it as not ready, naming the seam, the Lead keeps the seat it ran on, and a seat on it is refused in the same words", async () => {
  await until("the room's start laying its seats", () => patches.some((patch) => patch.providers));
  assert.deepEqual(agyLaid(), [], "the room's start laid a provider of Antigravity");

  const state = (await call("rpc setup.state", {}, context)) as {
    harnesses: { id: string; available: boolean; why: string }[];
  };
  const agy = state.harnesses.find((one) => one.id === "agy");
  assert.equal(agy?.available, false, "Antigravity offered as ready on a Paseo without the models seam");
  assert.equal(agy?.why, said);

  const { notes } = (await call(
    "rpc setup.init",
    { models: { seats: { lead: { provider: "agy-lead/agy-model" } } }, notify: true },
    context,
  )) as { notes: string[] };
  assert.deepEqual(agyLaid(), [], "Apply laid a provider of Antigravity");
  const lead = JSON.parse(readFileSync(join(ROOM_HOME, "room", "models.json"), "utf8")).seats.lead.provider;
  assert.ok(!lead.startsWith("agy-"), `the Lead was given ${lead}`);
  assert.ok(
    notes.some((note) => note.includes("agy-lead")),
    `Apply said nothing of the Lead it did not seat: ${notes.join("\n")}`,
  );

  const checks = (await call("rpc setup.state", {}, context)) as { checks: { id: string; detail?: string }[] };
  assert.equal(checks.checks.find((one) => one.id === "paseo-fork-acp")?.detail, said);

  await assert.rejects(
    call("agent.create.before", agentCreate({ provider: "agy-lead", cwd: PROJECT, title: "[Lead] mesh" }), context),
    { message: `seatwork: agy-lead refused: ${said}` },
  );
  assert.deepEqual(agyLaid(), [], "a create laid a provider of Antigravity");
});

test(
  "on a Paseo without the models seam a press for Antigravity's models is refused at once in the room's words, naming the seam, and starts nothing",
  { timeout: 10_000 },
  async () => {
    await assert.rejects(call("rpc setup.acp-models", { agent: "agy" }, context), (error: Error) =>
      error.message.startsWith(`This Paseo lacks ${fork.acpModels},`),
    );
    assert.equal(probes.length, 0, "the room asked a Paseo without the models seam to read the models");
  },
);
