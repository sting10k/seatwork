import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { PaseoApi } from "../server/paseo/api";
import { PaseoQuota, spawnProbe } from "../server/paseo/quota";
import { ROOM_HOME } from "../server/paths";

/** The probe's runner as the daemon runs it, its child `node` itself printing what a script says: input to the runner, no agent program. */

type Run = Parameters<typeof spawnProbe>[0];

/** A run of `node` on `script`, bounded at `seconds`. */
const child = (script: string, seconds = 60): Run => ({
  file: process.execPath,
  args: ["-e", script],
  env: process.env,
  cwd: ROOM_HOME,
  seconds,
  options: {},
});

const REJECTED = JSON.stringify({
  type: "rate_limit_event",
  rate_limit_info: { status: "rejected", resetsAt: 1_800_000_000 },
});
const ASSISTANT = JSON.stringify({ type: "assistant", message: { content: [] } });
const RESULT = JSON.stringify({ type: "result", subtype: "success" });

/** A script that prints `lines` in one write, then waits `ms` before it ends. */
const prints = (lines: string[], ms = 0) =>
  `process.stdout.write(${JSON.stringify(lines.map((line) => `${line}\n`).join(""))}); setTimeout(() => {}, ${ms});`;

test("the runner hands over no line after the one it was stopped at, though the program printed them in the same write", async () => {
  const handed: string[] = [];
  await spawnProbe(
    child(prints([REJECTED, ASSISTANT, RESULT])),
    (text) => (handed.push(text), true),
    new AbortController().signal,
  );
  assert.deepEqual(handed, [REJECTED]);
});

test("a probe whose limit line comes in one write with the lines after it reads as that line says", async () => {
  const paseo = {
    providers: { listUsage: async () => Promise.reject(new Error("off")) },
    config: {
      get: async () => ({
        config: {
          providers: { claude: { command: [process.execPath, "-e", prints([REJECTED, ASSISTANT, RESULT]), "--"] } },
        },
      }),
    },
  } as unknown as PaseoApi;
  const reading = await new PaseoQuota(paseo, spawnProbe, () => {}).read({
    agentId: "a1",
    provider: "claude-peer",
    failedAt: 0,
    rowSince: 0,
  });
  assert.deepEqual(reading.state === "shut" && reading.resetsAt, 1_800_000_000_000);
});

test("the runner starts nothing on a signal already aborted", async () => {
  const marker = join(ROOM_HOME, `probe-started-${process.pid}`);
  const closed = new AbortController();
  closed.abort();
  await spawnProbe(
    child(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`),
    () => false,
    closed.signal,
  );
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(existsSync(marker), false, "a program started on a signal already aborted");
});
