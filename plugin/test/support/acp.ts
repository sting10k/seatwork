import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { ACP_AGENTS } from "../../shared/harness";

/** Sets, for one test, the systems where an ACP agent may keep its login in the system's credential store instead of its home, as its profile's data says, and puts the profile's own back when the test ends. */
export function loginStoreOn(t: TestContext, systems: readonly string[], agent = "agy"): void {
  const signIn = ACP_AGENTS[agent].signIn as { keyringOn?: readonly string[] };
  const kept = signIn.keyringOn;
  signIn.keyringOn = systems;
  t.after(() => {
    signIn.keyringOn = kept;
  });
}

/** Gives an ACP agent's profile, for one test, a made-up name for its program, so that no program of the machine's goes by it, and puts the profile's own back when the test ends; the name. */
export function programNamed(t: TestContext, name: string, agent = "agy"): string {
  const profile = ACP_AGENTS[agent] as { program: string };
  const kept = profile.program;
  profile.program = name;
  t.after(() => {
    profile.program = kept;
  });
  return name;
}

/** An ACP program of the test's own, a node script in a folder of the test's base: each start of it, a `--version` run among them, is a line of its `starts` file with the arguments it was given; a session it opens reports two models and two modes of its own, and is refused with the message `refuse` names, until the test gives null. */
export function standInAgent(): { program: string; starts(): string[][]; refuse(message: string | null): void } {
  const dir = mkdtempSync(join(process.env.SEATWORK_TEST_BASE!, "stand-in-agent-"));
  const program = join(dir, "agent.mjs");
  writeFileSync(
    program,
    `import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
const here = new URL(".", import.meta.url);
appendFileSync(new URL("starts", here), JSON.stringify(process.argv.slice(2)) + "\\n");
if (process.argv.includes("--version")) process.exit(0);
const scenario = new URL("scenario.json", here);
const refuse = existsSync(scenario) ? JSON.parse(readFileSync(scenario, "utf8")).refuse : undefined;
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method !== "session/new") return send({ id, result: {} });
  if (refuse) return send({ id, error: { code: -32603, message: refuse } });
  send({
    id,
    result: {
      sessionId: "stand-in",
      models: {
        currentModelId: "own-small",
        availableModels: [
          { modelId: "own-small", name: "Own small" },
          { modelId: "own-large", name: "Own large" },
        ],
      },
      modes: { currentModeId: "free", availableModes: [{ id: "free", name: "Free" }, { id: "careful", name: "Careful" }] },
    },
  });
});
`,
  );
  const starts = join(dir, "starts");
  return {
    program,
    starts: () =>
      existsSync(starts)
        ? readFileSync(starts, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        : [],
    refuse: (message) => writeFileSync(join(dir, "scenario.json"), JSON.stringify(message ? { refuse: message } : {})),
  };
}

/** Paseo's answer to a plugin's probeAcp as the fork gives it (paseo.providers.probeAcp): the program started once, run by node as the stand-in is a node script, on the provider's environment laid over the daemon's, a session asked for in the daemon's home folder where no folder is given, its models and modes as the agent gives them, and the program ended; a refused session comes back as `failed` with the agent's message, never thrown. */
export async function probeAcp(input: { command: string[]; env?: Record<string, string>; cwd?: string }) {
  const child = spawn(process.execPath, input.command, {
    env: { ...process.env, ...input.env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const answers = new Map<number, (message: Record<string, any>) => void>();
  createInterface({ input: child.stdout! }).on("line", (line) => {
    const message = JSON.parse(line);
    answers.get(message.id)?.(message);
  });
  const ask = (id: number, method: string, params: unknown) =>
    new Promise<Record<string, any>>((resolve) => {
      answers.set(id, resolve);
      child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  const none = { requestId: "probe", models: [], modes: [], defaultModeId: null };
  try {
    await ask(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
    const opened = await ask(2, "session/new", { cwd: input.cwd ?? homedir(), mcpServers: [] });
    if (opened.error) return { ...none, code: "failed" as const, error: String(opened.error.message) };
    const { models, modes } = opened.result;
    return {
      requestId: "probe",
      models: models.availableModels.map((model: { modelId: string; name: string }) => ({
        provider: "acp",
        id: model.modelId,
        label: model.name,
        isDefault: model.modelId === models.currentModelId,
      })),
      modes: modes.availableModes.map((mode: { id: string; name: string }) => ({ id: mode.id, label: mode.name })),
      defaultModeId: modes.currentModeId,
      code: null,
      error: null,
    };
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const ended = new Promise((resolve) => child.once("exit", resolve));
      child.kill();
      await ended;
    }
  }
}
