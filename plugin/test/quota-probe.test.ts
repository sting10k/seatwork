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

/** How long a run took to settle, in ms. */
async function settles(run: Run, line: (text: string) => boolean, signal = new AbortController().signal) {
  const from = performance.now();
  await spawnProbe(run, line, signal);
  return performance.now() - from;
}

const LATER_MS = 15_000;
const SOON_MS = 8_000;

test("the runner stops its program at the first decisive line, before the program would end by itself", async () => {
  const took = await settles(child(prints([REJECTED, ASSISTANT], LATER_MS)), (text) => text === REJECTED);
  assert.ok(took < SOON_MS, `the run settled only after ${Math.round(took)} ms`);
});

test("the runner stops its program at the run's time bound", async () => {
  const took = await settles(child(prints([ASSISTANT], LATER_MS), 1), () => false);
  assert.ok(took < SOON_MS, `the run settled only after ${Math.round(took)} ms`);
});

test("the runner stops its program when its signal aborts", async () => {
  const stopping = new AbortController();
  setTimeout(() => stopping.abort(), 300);
  const took = await settles(child(prints([ASSISTANT], LATER_MS)), () => false, stopping.signal);
  assert.ok(took < SOON_MS, `the run settled only after ${Math.round(took)} ms`);
});

test("a stopped run settles though a program its program started still holds the output open", async () => {
  const holder = `setTimeout(() => {}, ${LATER_MS})`;
  const wrapper = `
    const held = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(holder)}], { stdio: ["ignore", "inherit", "ignore"] });
    process.stdout.write(JSON.stringify({ pid: held.pid }) + "\\n" + ${JSON.stringify(REJECTED)} + "\\n");
    setTimeout(() => {}, ${LATER_MS});`;
  let held = 0;
  try {
    const took = await settles(child(wrapper), (text) => {
      held ||= (JSON.parse(text) as { pid?: number }).pid ?? 0;
      return text === REJECTED;
    });
    assert.ok(took < SOON_MS, `the run settled only after ${Math.round(took)} ms, when the held output closed`);
  } finally {
    if (held) process.kill(held);
  }
});

test("the runner stops a program whose output passes its bound, a line with no end included, and hands that line over to no one", async () => {
  const handed: string[] = [];
  const flood = `process.stdout.write("x".repeat(${4 * 1024 * 1024})); setTimeout(() => {}, ${LATER_MS});`;
  const took = await settles(child(flood), (text) => (handed.push(text), false));
  assert.ok(took < SOON_MS, `the run settled only after ${Math.round(took)} ms`);
  assert.deepEqual(handed, []);
});
