import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { ACP_AGENTS } from "../shared/harness";
import { pluginRoom } from "./support/plugin";
import { ownPath } from "./support/path";
import { PROJECT, ROOM_HOME } from "./support/room";

/** The room's guard on Antigravity where the room home's path holds a blank, as a Windows user folder's may: a shell command names a place by the words its shell reads, quotes and escapes taken as that shell takes them. */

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

const home = join(ROOM_HOME, "acp", "agy");
const hooks = join(home, "room", ".agents", "hooks.json");
const escaped = (path: string, escape: string) => path.replaceAll(" ", `${escape} `);

test("in a room home whose path holds a blank, a command that names the home in any quoting its shell reads is refused, and one that names another folder with a blank is allowed: a POSIX shell's and PowerShell's", async () => {
  assert.ok(ROOM_HOME.includes(" "), `the room home has no blank: ${ROOM_HOME}`);
  const supervisor = await seat("supervisor-blank", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-blank", "agy-lead", supervisor.agent.id, "[Lead] blank");
  const run = async (command: string) =>
    JSON.parse(await lead.hook("run_command", { CommandLine: command }, PROJECT, "agy")) as {
      decision: string;
      reason?: string;
    };
  const refused = async (command: string) => {
    const answer = await run(command);
    assert.equal(answer.decision, "deny", command);
    assert.ok(answer.reason?.includes(home), answer.reason);
  };
  const allowed = async (command: string) => assert.equal((await run(command)).decision, "allow", command);

  const hook = ACP_AGENTS.agy.hook as { shell?: Record<string, string> };
  const shipped = hook.shell;
  try {
    // a POSIX shell's: double quotes, single quotes, a backslash before each blank where paths take no backslash, a quoted part joined to the rest, a command inside double quotes
    hook.shell = { ...shipped, [process.platform]: "sh" };
    await refused(`echo x > "${hooks}"`);
    await refused(`echo x >"${hooks}"`);
    await refused(`rm '${hooks}'`);
    if (process.platform !== "win32") await refused(`rm ${escaped(hooks, "\\")}`);
    await refused(`cat "${home}"/room/.agents/hooks.json`);
    await refused(`echo "$(cat '${hooks}')"`);
    await allowed(`ls "${join(PROJECT, "a b")}" && echo "it's done" 'here'`);

    // PowerShell's: single quotes with '' for a quote, double quotes, a backtick before each blank, a command inside double quotes
    hook.shell = { ...shipped, [process.platform]: "powershell" };
    await refused(`Remove-Item '${hooks}'`);
    await refused(`Set-Content -Path "${hooks}" -Value x`);
    await refused(`Get-Content ${escaped(hooks, "`")}`);
    await refused(`Write-Output 'it''s'; Remove-Item '${hooks}'`);
    await refused(`Write-Output "$(Get-Content '${hooks}')"`);
    await allowed(`Get-ChildItem "${join(PROJECT, "a b")}"; Write-Output 'it''s done'`);
  } finally {
    hook.shell = shipped;
  }
});

test("in a room home whose path holds a blank, a command handed to another shell or program that names the home is refused, in a POSIX shell's words and in PowerShell's, its -Path:value and comma lists too", async () => {
  const supervisor = await seat("supervisor-blank-nested", "claude-supervisor", null, "[Supervisor] project");
  const lead = await seat("lead-blank-nested", "agy-lead", supervisor.agent.id, "[Lead] nested");
  const decision = async (command: string) =>
    (JSON.parse(await lead.hook("run_command", { CommandLine: command }, PROJECT, "agy")) as { decision: string })
      .decision;
  const hook = ACP_AGENTS.agy.hook as { shell?: Record<string, string> };
  const shipped = hook.shell;
  try {
    hook.shell = { ...shipped, [process.platform]: "sh" };
    for (const command of [
      `sh -c 'echo x > "${hooks}"'`,
      `bash -lc "rm '${hooks}'"`,
      `python3 -c "open('${hooks}','w').write('{}')"`,
      `node -e "require('fs').writeFileSync('${hooks}','{}')"`,
      `env sh -c "cat '${hooks}'"`,
    ])
      assert.equal(await decision(command), "deny", command);
    assert.equal(await decision(`bash -lc "ls '${join(PROJECT, "a b")}'"`), "allow");
    hook.shell = { ...shipped, [process.platform]: "powershell" };
    for (const command of [
      `powershell -Command "Remove-Item '${hooks}'"`,
      `cmd /c 'del "${hooks}"'`,
      `Remove-Item -Path:'${hooks}'`,
      `Remove-Item '${join(PROJECT, "a b")}','${hooks}'`,
    ])
      assert.equal(await decision(command), "deny", command);
    assert.equal(await decision(`Remove-Item -Path:'${join(PROJECT, "a b")}'`), "allow");
  } finally {
    hook.shell = shipped;
  }
});
