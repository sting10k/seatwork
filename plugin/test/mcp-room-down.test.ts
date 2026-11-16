import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import contribute from "../index.server";
import { PASEO_HOME } from "../server/paths";
import { editPolicy } from "./support/plugin";
import { installRoom, PROJECT, ROOM_HOME } from "./support/room";
import { FORK_SEAMS, fakeServer } from "./support/server";

/** A seat Paseo opens while no room runs, as after a plugin reload that could not bring the room up: its role's MCP servers come from the policy on file and Paseo's record of the seat, never under a name it saved. */

const BROWSER = { type: "stdio", command: "npx", args: ["browser-mcp"] };

test("a seat opened while no room runs is given its role's servers from the policy on file, less every name the app saved with it; none where what it saved, or the policy, cannot be read", async () => {
  installRoom(["claude-lead"]);
  process.env.SEATWORK_TEST_DOCS_KEY = "docs-secret";
  editPolicy((policy) => {
    policy.mcp.servers = {
      docs: { type: "http", url: "https://docs.example/mcp", headersFrom: { Authorization: "SEATWORK_TEST_DOCS_KEY" } },
      browser: BROWSER,
    };
    policy.mcp.roles.lead = ["docs", "browser"];
  });
  const record = (id: string, config: object) => {
    const file = join(PASEO_HOME, "agents", "home-me-proj", `${id}.json`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ id, config }));
  };
  const saved = { docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "old" } } };
  record("lead-saved", { mcpServers: saved });
  record("lead-none", { model: "m" });
  // a daemon that lacks one of the room's seams runs no room
  const paseo = fakeServer(FORK_SEAMS.slice(1));
  const said: string[] = [];
  const output = { log: console.log, error: console.error };
  console.log = console.error = (line: unknown) => void said.push(String(line));
  const dispose = contribute(paseo.server);
  const opened = async (agentId: string) =>
    (
      (await paseo.call(
        "agent.open.before",
        {
          request: {
            agentId,
            workspaceId: null,
            provider: "claude-lead",
            cwd: PROJECT,
            reason: "resume",
            purpose: "interactive",
            env: {},
          },
        },
        { paseo: paseo.client },
      )) as { mcpServers: Record<string, unknown> }
    ).mcpServers;
  try {
    assert.deepEqual(await opened("lead-saved"), { browser: BROWSER }, "a name it saved would fail its opening");
    assert.deepEqual(await opened("lead-none"), {
      docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "docs-secret" } },
      browser: BROWSER,
    });
    assert.deepEqual(await opened("lead-unrecorded"), {}, "what it saved cannot be known");
    assert.equal(said.filter((line) => line.includes("lead-unrecorded")).length, 1, "one line names the seat");
    writeFileSync(join(ROOM_HOME, "policy.json"), "{");
    assert.deepEqual(await opened("lead-none"), {}, "the policy cannot be read");
  } finally {
    await dispose();
    Object.assign(console, output);
    delete process.env.SEATWORK_TEST_DOCS_KEY;
  }
});
