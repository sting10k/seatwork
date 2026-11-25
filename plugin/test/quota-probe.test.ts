import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { PaseoApi } from "../server/paseo/api";
import { PaseoQuota, spawnProbe } from "../server/paseo/quota";
import { ROOM_HOME } from "../server/paths";
import { limitLine } from "./support/limit-event";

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

const NOW = Date.now();
const REJECTED = limitLine(NOW, { status: "rejected" });
const ALLOWED = limitLine(NOW);
const ASSISTANT = JSON.stringify({ type: "assistant", message: { content: [] } });
const RESULT = JSON.stringify({ type: "result", subtype: "success" });

const LATER_MS = 15_000;
const SOON_MS = 8_000;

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

test("a probe whose limit line comes in one write with the lines after it reads as that line says, and is stopped there", async () => {
  const paseo = {
    providers: { listUsageReports: async () => Promise.reject(new Error("off")) },
    config: {
      get: async () => ({
        config: {
          providers: {
            claude: { command: [process.execPath, "-e", prints([REJECTED, ASSISTANT, RESULT], LATER_MS), "--"] },
          },
        },
      }),
    },
  } as unknown as PaseoApi;
  const from = performance.now();
  const reading = await new PaseoQuota(paseo, spawnProbe, () => {}).read({
    agentId: "a1",
    provider: "claude-peer",
    failedAt: 0,
    rowSince: 0,
  });
  const took = Math.round(performance.now() - from);
  assert.deepEqual(reading.state === "shut" && reading.resetsAt, Math.floor((NOW + 7 * 3_600_000) / 1000) * 1000);
  assert.ok(took < SOON_MS, `the read settled only after ${took} ms, the probe run on past its limit line`);
});

test("a probe whose limit line comes, as the CLI prints it, at the turn's end with the result in a later write, the CLI finishing its turn through the stop, reads as that line says", async () => {
  const paced = `process.on("SIGTERM", () => {});
    const lines = ${JSON.stringify([ASSISTANT, ALLOWED, RESULT])}; let next = 0;
    const write = () => { if (next < lines.length) { process.stdout.write(lines[next++] + "\\n"); setTimeout(write, 12); } else setTimeout(() => process.exit(0), 800); };
    write();`;
  const paseo = {
    providers: { listUsageReports: async () => Promise.reject(new Error("off")) },
    config: {
      get: async () => ({ config: { providers: { claude: { command: [process.execPath, "-e", paced, "--"] } } } }),
    },
  } as unknown as PaseoApi;
  const reading = await new PaseoQuota(paseo, spawnProbe, () => {}).read({
    agentId: "a1",
    provider: "claude-peer",
    failedAt: 0,
    rowSince: 0,
  });
  assert.deepEqual(reading, { state: "open" });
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

/** Whether a process is there. */
const running = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A run of `script`, its program first printing its own pid, which no `line` is handed: how long it took to settle in ms, and whether the program was still there then; one left running is ended after. */
async function stopped(
  script: string,
  line: (text: string) => boolean,
  seconds = 60,
  signal = new AbortController().signal,
) {
  let pid = 0;
  const from = performance.now();
  await spawnProbe(
    child(`process.stdout.write(JSON.stringify({ pid: process.pid }) + "\\n"); ${script}`, seconds),
    (text) => {
      if (pid) return line(text);
      pid = (JSON.parse(text) as { pid: number }).pid;
      return false;
    },
    signal,
  );
  const took = performance.now() - from;
  const alive = pid > 0 && running(pid);
  if (alive) process.kill(pid);
  return { took: Math.round(took), alive };
}

test("the runner stops its program at the first decisive line, before the program would end by itself", async () => {
  const { took, alive } = await stopped(prints([REJECTED, ASSISTANT], LATER_MS), (text) => text === REJECTED);
  assert.deepEqual(
    [took < SOON_MS, alive],
    [true, false],
    `settled after ${took} ms, the program left running: ${alive}`,
  );
});

test("the runner stops its program at the run's time bound", async () => {
  const { took, alive } = await stopped(prints([ASSISTANT], LATER_MS), () => false, 1);
  assert.deepEqual(
    [took < SOON_MS, alive],
    [true, false],
    `settled after ${took} ms, the program left running: ${alive}`,
  );
});

test("the runner stops its program when its signal aborts", async () => {
  const stopping = new AbortController();
  setTimeout(() => stopping.abort(), 300);
  const { took, alive } = await stopped(prints([ASSISTANT], LATER_MS), () => false, 60, stopping.signal);
  assert.deepEqual(
    [took < SOON_MS, alive],
    [true, false],
    `settled after ${took} ms, the program left running: ${alive}`,
  );
});

test("a stopped run settles though a program its program started still holds the output open", async () => {
  const holder = `setTimeout(() => {}, ${LATER_MS})`;
  const wrapper = `
    const held = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(holder)}], { stdio: ["ignore", "inherit", "ignore"] });
    process.stdout.write(JSON.stringify({ pid: held.pid }) + "\\n" + ${JSON.stringify(REJECTED)} + "\\n");
    setTimeout(() => {}, ${LATER_MS});`;
  let held = 0;
  try {
    const from = performance.now();
    await spawnProbe(
      child(wrapper),
      (text) => {
        held ||= (JSON.parse(text) as { pid?: number }).pid ?? 0;
        return text === REJECTED;
      },
      new AbortController().signal,
    );
    const took = performance.now() - from;
    assert.ok(took < SOON_MS, `the run settled only after ${Math.round(took)} ms, when the held output closed`);
  } finally {
    if (held && running(held)) process.kill(held);
  }
});

test("the runner stops a program whose output passes its bound, a line with no end included, and hands that line over to no one", async () => {
  const handed: string[] = [];
  const flood = `process.stdout.write("x".repeat(${4 * 1024 * 1024})); setTimeout(() => {}, ${LATER_MS});`;
  const { took, alive } = await stopped(flood, (text) => (handed.push(text), false));
  assert.deepEqual(
    [took < SOON_MS, alive],
    [true, false],
    `settled after ${took} ms, the program left running: ${alive}`,
  );
  assert.deepEqual(handed, []);
});

test(
  "a stopped run settles at its grace though its program does not end at the stop, and the program is then ended for good",
  {
    skip:
      process.platform === "win32" &&
      "on Windows a stop ends the program outright, so no program outlives it to the grace",
  },
  async () => {
    const stubborn = `process.on("SIGTERM", () => {}); process.stdout.write(JSON.stringify({ pid: process.pid }) + "\\n"); ${prints([REJECTED], LATER_MS)}`;
    let pid = 0;
    try {
      const from = performance.now();
      await spawnProbe(
        child(stubborn),
        (text) => {
          pid ||= (JSON.parse(text) as { pid?: number }).pid ?? 0;
          return text === REJECTED;
        },
        new AbortController().signal,
      );
      const took = Math.round(performance.now() - from);
      assert.ok(
        took > 1_000,
        `the run settled after ${took} ms: the program ended at the stop, and this case proves nothing`,
      );
      assert.ok(took < SOON_MS, `the run settled only after ${took} ms, when the program ended by itself`);
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      assert.equal(running(pid), false, "a program that ignored the stop was left running after the run settled");
    } finally {
      if (pid && running(pid)) process.kill(pid, "SIGKILL");
    }
  },
);

test("a stopped run lets go of its output: a program still writing to it is not held by the daemon", async () => {
  const writer = `setInterval(() => process.stdout.write("{}\\n"), 50); setTimeout(() => {}, ${LATER_MS})`;
  const wrapper = `
    const held = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(writer)}], { stdio: ["ignore", "inherit", "ignore"] });
    process.stdout.write(JSON.stringify({ pid: held.pid }) + "\\n" + ${JSON.stringify(REJECTED)} + "\\n");
    setTimeout(() => {}, ${LATER_MS});`;
  let held = 0;
  try {
    await spawnProbe(
      child(wrapper),
      (text) => {
        held ||= (JSON.parse(text) as { pid?: number }).pid ?? 0;
        return text === REJECTED;
      },
      new AbortController().signal,
    );
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    assert.equal(running(held), false, "a program writing to the output was still held a second after the run settled");
  } finally {
    if (running(held)) process.kill(held);
  }
});
