import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ACP_AGENTS } from "../shared/harness";
import { pluginRoom } from "./support/plugin";
import { ownPath } from "./support/path";
import { PROJECT, ROOM_HOME } from "./support/room";

/** The room's guard on Antigravity where the room home's path holds an apostrophe, as a Windows user folder's may: a quote inside a quoted path is read as its shell reads it, PowerShell's '' and a POSIX shell's '\'' alike. */

ownPath();
const { seat } = pluginRoom(["claude-supervisor", "agy-lead"], {
  policy: (policy) => void (policy.acp.agents.agy = { command: "/opt/agy/agy" }),
  before: () => {
    const table = join(ROOM_HOME, "room", "models.json");
    const models = JSON.parse(readFileSync(table, "utf8"));
    models.seats.lead.alternatives = [{ provider: "agy-lead/agy-model", thinking: "default" }];
    writeFileSync(table, JSON.stringify(models));
    const token = join(ROOM_HOME, "acp", "agy", "antigravity-cli", "antigravity-oauth-token");
    mkdirSync(dirname(token), { recursive: true });
    writeFileSync(token, "{}");
  },
});

const hooks = join(ROOM_HOME, "acp", "agy", "room", ".agents", "hooks.json");

test("in a room home whose path holds an apostrophe, a command that quotes the home's path as its shell quotes an apostrophe is refused: PowerShell's and a POSIX shell's", async () => {
  assert.ok(ROOM_HOME.includes("'"), `the room home has no apostrophe: ${ROOM_HOME}`);
  const supervisor = await seat("supervisor-apostrophe", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-apostrophe", "agy-lead", supervisor.agent.id, "[Lead] apostrophe");
  const decision = async (command: string) =>
    (JSON.parse(await lead.hook("run_command", { CommandLine: command }, PROJECT, "agy")) as { decision: string })
      .decision;
  const hook = ACP_AGENTS.agy.hook as { shell?: Record<string, string> };
  const shipped = hook.shell;
  try {
    hook.shell = { ...shipped, [process.platform]: "powershell" };
    assert.equal(await decision(`Remove-Item '${hooks.replaceAll("'", "''")}'`), "deny");
    assert.equal(await decision(`Set-Content -Path "${hooks}" -Value x`), "deny");
    hook.shell = { ...shipped, [process.platform]: "sh" };
    assert.equal(await decision(`rm '${hooks.replaceAll("'", "'\\''")}'`), "deny");
    assert.equal(await decision(`rm "${hooks}"`), "deny");
  } finally {
    hook.shell = shipped;
  }
});
