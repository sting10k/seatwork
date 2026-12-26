import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pluginRoom } from "./support/plugin";
import { ownPath } from "./support/path";
import { PLUGIN_DIR, PROJECT, ROOM_HOME } from "./support/room";
import { agentCreate, FORK_SEAMS } from "./support/server";
import { acpAgent } from "../shared/harness";
import fork from "../shared/seams.json";

/** A Paseo without a seam an ACP agent's profile needs beyond the room's and the models read: only the seats on that agent are refused. */

const lacked = acpAgent("agy")!.seams.find((id) => id !== fork.acpModels)!;

ownPath();
const { call, client, context } = pluginRoom(["claude-supervisor", "claude-lead", "agy-lead"], {
  seams: FORK_SEAMS.filter((id) => id !== lacked),
  policy: (policy) => void (policy.acp.agents.agy = { command: "/opt/agy/agy" }),
  before: () => {
    const table = join(ROOM_HOME, "room", "models.json");
    const models = JSON.parse(readFileSync(table, "utf8"));
    models.seats.lead.alternatives = [{ provider: "agy-lead/agy-model", thinking: "default" }];
    writeFileSync(table, JSON.stringify(models));
    // its home signed in, so only the seam is lacking
    const home = join(ROOM_HOME, "acp", "agy", "antigravity-cli");
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "antigravity-oauth-token"), "{}");
  },
});

/** The Seatwork screen's checks, on an app whose config names this plugin's folder. */
const screen = async () => {
  client.config = { get: async () => ({ config: { plugins: { seatwork: { path: PLUGIN_DIR } } } }) };
  client.providers = { waitForReady: async () => ({ entries: [] }) };
  return (await call("rpc setup.state", {}, context)) as {
    checks: { id: string; ok: boolean; detail?: string }[];
    harnesses: { id: string; available: boolean; why: string }[];
  };
};

const create = (provider: string) =>
  call("agent.create.before", agentCreate({ provider, cwd: PROJECT, title: "[Lead] mesh" }), context);

test("on a Paseo without a seam Antigravity's profile needs a seat on Antigravity is refused, naming it, a Claude seat is not, the screen offers Antigravity as not ready for it, and names the seam in its checks only while an Antigravity seat is chosen", async () => {
  const said = `This Paseo lacks ${lacked}, which the room's seats on Antigravity need; they are refused until it runs a Seatwork fork build that has it. See Install in the plugin's README: github.com/nghiant0704/seatwork#install`;
  await assert.rejects(create("agy-lead"), { message: `seatwork: agy-lead refused: ${said}` });
  await create("claude-lead");
  const agy = (await screen()).harnesses.find((one) => one.id === "agy");
  assert.equal(agy?.available, false, "Antigravity offered as ready on a Paseo without the seam");
  assert.match(agy?.why ?? "", new RegExp(`\\b${lacked}\\b`));
  const check = (await screen()).checks.find((one) => one.id === "paseo-fork-acp");
  assert.equal(check?.ok, false);
  assert.equal(check?.detail, said);
  assert.equal(
    (await screen()).checks.filter((one) => one.id === "paseo-fork").length,
    0,
    "the room's own fork check named a seam only an agent needs",
  );

  const seats = join(ROOM_HOME, "seats.json");
  const chosen = JSON.parse(readFileSync(seats, "utf8"));
  writeFileSync(seats, JSON.stringify({ ...chosen, providers: ["claude-supervisor", "claude-lead"] }));
  assert.equal(
    (await screen()).checks.find((one) => one.id === "paseo-fork-acp"),
    undefined,
  );
});
