// Runs the plugin in a real daemon of the Paseo fork, its agents answered by a scripted provider with no model, and checks five things the room does through the daemon: a seat created, mail held for a seat's turn end, a turn's result recorded, a seat's prompt reloaded at rest, and a seat's report held while its background work runs.
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { Script } from "./scripted-provider.mjs";
import {
  FORK,
  PARENT_LABEL,
  PLUGIN_ID,
  REPO,
  copyPlugin,
  forkBuild,
  isolate,
  pluginRunning as running,
  poll,
  seatCall,
  setUp as setUpRoom,
  startDaemon,
} from "./daemon.mjs";

const started = performance.now();
const args = process.argv.slice(2);
const keep = args.includes("--keep");
const verbose = args.includes("--verbose");
const TOKEN = Math.random().toString(36).slice(2, 8);

const root = mkdtempSync(join(tmpdir(), "seatwork-it-"));
const homes = isolate(root);
const results = [];
let daemon = null;
let client = null;

/** A project folder with one commit, as a seat's work tree. */
function makeProject() {
  writeFileSync(join(homes.project, "README.md"), "A project for the runner.\n");
  const git = (...argv) => execFileSync("git", argv, { cwd: homes.project, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "start");
}

const rpc = (method, input = {}) => client.invokePluginRpc(PLUGIN_ID, method, input);

/** Runs one step, keeping what it observed and whether it held. */
async function step(name, run) {
  const at = performance.now();
  try {
    const observed = await run();
    results.push({ name, ok: true, observed, ms: performance.now() - at });
  } catch (error) {
    results.push({
      name,
      ok: false,
      observed: error instanceof Error ? error.message : String(error),
      ms: performance.now() - at,
    });
  }
}

/** Calls one of the room's tools on the Paseo server a seat's session was given, as that seat; the tool's answer, parsed when it is JSON. */
async function seatTool(server, name, input) {
  const { text, error } = await seatCall(server, name, input);
  if (error) throw new Error(`${name}: ${text}`);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

const pluginRunning = () => running(client);

/** Sets the room up as its screen does, on the daemon's harnesses. */
async function setUp() {
  const setup = await setUpRoom(client);
  if (verbose) console.log("setup:", JSON.stringify({ applied: setup.applied, failing: setup.failing }, null, 1));
  return setup;
}

/** Throws `why` unless `ok`. */
function expect(ok, why) {
  if (!ok) throw new Error(why);
}

/** A line of the room's own role page that reaches a seat's prompt unchanged: no placeholder, long enough to be its own. */
function roleLine(role) {
  const page = readFileSync(join(homes.roomHome, "room", "roles", `${role}.md`), "utf8");
  const line = page.split("\n").find((one) => one.trim().length > 40 && !one.includes("{{"));
  expect(line, `the room's ${role} page has no plain line to look for`);
  return line.trim();
}

let lead = null;

/** Step 1: the Owner creates a Lead; the room takes it as its seat and opens its session on the Lead's page, with Paseo's server, which carries the room's tools. */
async function createSeat(script) {
  const created = await client.createAgent({
    provider: "claude-lead",
    cwd: homes.project,
    title: "[Lead] runner",
    model: "claude-opus-5-5",
  });
  const session = await script.until("the Lead's session", () => script.sessionsOf(created.id)[0]);
  const line = roleLine("lead");
  expect(created.provider === "claude-lead", `the agent is on ${created.provider}`);
  expect(
    session.systemPrompt?.includes(line),
    `the session opened without the Lead's page: ${session.systemPrompt?.slice(0, 120)}`,
  );
  expect(session.mcpServers.paseo, "the session opened without Paseo's server, which carries the room's tools");
  lead = { id: created.id, server: session.mcpServers.paseo };
  return `agent ${created.id} on claude-lead; its session opened with the Lead's page (${session.systemPrompt.length} chars) and Paseo's server`;
}

/** Where mail for `agentId` waits: how many the room holds (room.status), and how many that carry `text` the daemon queues (agent.deliver). */
async function mailWaits(agentId, text) {
  const status = await rpc("room.status");
  const held = status.projects.flatMap((project) => project.seats).find((seat) => seat.agentId === agentId)?.held ?? 0;
  const file = join(homes.paseoHome, "plugin-deliveries.json");
  const queued = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8")).filter((one) => one.agentId === agentId && one.text.includes(text)).length
    : 0;
  return { held, queued };
}

/** Step 2: the Lead's turn is held open while its Peer's turn ends; the Peer's report waits for the Lead's turn end and arrives as the Lead's next turn. */
async function mailAfterTurn(script) {
  expect(lead, "no Lead (step 1 failed)");
  const report = `PEER-REPORT-${TOKEN}: the scan is done`;
  const hold = script.hold((turn) => turn.agentId === lead.id && turn.prompt.includes(`WORK-${TOKEN}`));
  try {
    await client.sendMessage(lead.id, `WORK-${TOKEN}: brief a Peer and wait for its report.`);
    const held = await script.until("the Lead's held turn", () => hold.turn ?? undefined);
    script.reply((turn) => turn.provider === "claude-peer", report);
    const peer = await client.createAgent({
      provider: "claude-peer",
      cwd: homes.project,
      title: "[Peer] scan",
      model: "claude-sonnet-5-5",
      labels: { [PARENT_LABEL]: lead.id },
      initialPrompt: "Scan the project and report.",
    });
    await script.until("the Peer's turn end", () => script.turnsOf(peer.id).find((turn) => turn.outcome) ?? undefined);
    const looked = [];
    const waiting = await poll("the room to hold the Peer's report for the Lead", async () => {
      const found = await mailWaits(lead.id, `PEER-REPORT-${TOKEN}`);
      looked.push(found);
      return found.held + found.queued > 0 ? found : undefined;
    }).catch((error) => {
      const last = looked.at(-1);
      throw new Error(`${error.message}; the room holds ${last?.held} mail, the daemon queues ${last?.queued}`);
    });
    const during = script.turnsOf(lead.id).filter((turn) => turn !== held);
    expect(held.outcome === null, `the held turn ended before its release (${held.outcome})`);
    expect(
      waiting.held > 0 && waiting.queued === 0,
      `the report waits in the daemon, not the room: the room holds ${waiting.held} mail, the daemon queues ${waiting.queued}`,
    );
    expect(!during.some((turn) => turn.startedAt >= held.startedAt), "a turn of the Lead started while its turn ran");
    hold.release(`Planned; waiting for the Peer. LEAD-${TOKEN}`);
    const next = await script.until("the Lead's next turn", () =>
      script.turnsOf(lead.id).find((turn) => turn.startedAt >= held.startedAt && turn !== held),
    );
    expect(held.outcome === "completed", `the held turn ended ${held.outcome}, not by its release`);
    expect(!held.prompt.includes(report), "the report reached the turn that was running");
    expect(next.startedAt >= held.endedAt, "the next turn started before the held one ended");
    expect(
      next.prompt.includes(report),
      `the Lead's next turn opened without the report: ${next.prompt.slice(0, 200)}`,
    );
    return `the room held the report (${waiting.held} mail, none queued in the daemon) while the turn ran; it opened the Lead's next turn ${next.startedAt - held.endedAt} ms after the release`;
  } finally {
    hold.release("released by the runner");
  }
}

/** Step 3: a Lead's turn ends with a final message; the room's record, read through the seat's own knowledge tool, holds that message as said, a hit marking the words it matched in brackets. */
async function turnResult(script) {
  expect(lead, "no Lead (step 1 failed)");
  await script.until("the Lead at rest", () =>
    script.turnsOf(lead.id).every((turn) => turn.outcome) ? true : undefined,
  );
  const said = `RESULT-${TOKEN}: the plan has three parts.`;
  script.reply((turn) => turn.agentId === lead.id && turn.prompt.includes(`ASK-${TOKEN}`), said);
  await client.sendMessage(lead.id, `ASK-${TOKEN}: what is the plan?`);
  const turn = await script.until(
    "the Lead's answer",
    () => script.turnsOf(lead.id).find((one) => one.prompt.includes(`ASK-${TOKEN}`) && one.outcome) ?? undefined,
  );
  expect(turn.finalText === said, "the provider gave another final message");
  let answer = null;
  const hit = await poll("the room's record of the turn", async () => {
    answer = await seatTool(lead.server, "seatwork_knowledge", { do: "search", q: `RESULT-${TOKEN}`, kinds: ["say"] });
    const hits = Array.isArray(answer?.hits) ? answer.hits : Array.isArray(answer) ? answer : [];
    return hits.find((one) => one.kind === "say" && String(one.text).replace(/[[\]]/g, "").includes(`RESULT-${TOKEN}`));
  }).catch((error) => {
    throw new Error(`${error.message}; the search answered ${JSON.stringify(answer).slice(0, 400)}`);
  });
  const view = await seatTool(lead.server, "seatwork_knowledge", { do: "view", address: hit.address });
  const entry = view.entries?.find((one) => String(one.text ?? "").includes(`RESULT-${TOKEN}`));
  expect(entry, `the record at ${hit.address} holds no such entry`);
  expect(entry.text === said, `the record holds ${JSON.stringify(entry.text)}, not the final message`);
  return `the record at ${hit.address} holds the turn's final message, said, word for word`;
}

/** Step 4: the Lead's page changes in the room's files and the plugin starts again; the room reloads the open Lead with the new page (agent.reload), without a turn, at its first minute's sweep and with no word from the app, and the session it reopens in calls the room's tools, as any session Paseo resumes does. */
async function reloadPrompt(script) {
  expect(lead, "no Lead (step 1 failed)");
  await script.until("the Lead at rest", () =>
    script.turnsOf(lead.id).every((turn) => turn.outcome) ? true : undefined,
  );
  const line = `- A Lead names the runner's line ${TOKEN}.`;
  const page = join(homes.roomHome, "room", "roles", "lead.md");
  appendFileSync(page, `\n${line}\n`);
  const sessions = script.sessionsOf(lead.id).length;
  const turns = script.turnsOf(lead.id).length;
  const at = performance.now();
  await client.reloadPlugin(PLUGIN_ID);
  await pluginRunning();
  const reloadMs = Math.round(performance.now() - at);
  const reopened = await poll(
    "the Lead reopened on its new page",
    async () =>
      script
        .sessionsOf(lead.id)
        .slice(sessions)
        .find((one) => one.systemPrompt?.includes(line)),
    90_000,
    1_000,
  ).catch(async (error) => {
    const held = await mailWaits(lead.id, "").catch(() => undefined);
    throw new Error(
      `${error.message} (the plugin reloaded in ${reloadMs} ms; the Lead opened ${script.sessionsOf(lead.id).length - sessions} session(s) since, ran ${script.turnsOf(lead.id).length - turns} turn(s), and has ${held?.held ?? 0} mail held in the room)`,
    );
  });
  const woken = script.turnsOf(lead.id).slice(turns);
  expect(
    woken.length === 0,
    `the reload started ${woken.length} turn(s) of the Lead: ${woken[0]?.prompt.slice(0, 120)}`,
  );
  const call = await seatCall(reopened.mcpServers.paseo, "seatwork_inbox", {});
  expect(!call.error, `the reopened Lead's call of seatwork_inbox failed: ${call.text}`);
  return `the Lead's session was ${reopened.kind === "resume" ? "resumed" : "created"} as ${lead.id} on its new page, with no turn, and called seatwork_inbox (the plugin reloaded in ${reloadMs} ms)`;
}

/** Step 5: a Peer's turn ends with work still running in the background (agent.backgroundHold); the daemon keeps it running and the room sends its Lead nothing until the turn that work wakes ends, and then one mail, with the words of both turns, oldest first. */
async function finishAfterBackground(script) {
  expect(lead, "no Lead (step 1 failed)");
  await script.until("the Lead at rest", () =>
    script.turnsOf(lead.id).every((turn) => turn.outcome) ? true : undefined,
  );
  const first = `BG-START-${TOKEN}: the e2e run goes on in the background`;
  const last = `BG-DONE-${TOKEN}: the e2e run passed`;
  const work = script.background((turn) => turn.provider === "claude-peer" && turn.prompt.includes(`BG-${TOKEN}`));
  script.reply((turn) => turn.provider === "claude-peer" && turn.prompt.includes(`BG-${TOKEN}`), first);
  const since = Date.now();
  const peer = await client.createAgent({
    provider: "claude-peer",
    cwd: homes.project,
    title: "[Peer] e2e",
    model: "claude-sonnet-5-5",
    labels: { [PARENT_LABEL]: lead.id },
    initialPrompt: `BG-${TOKEN}: run the e2e suite in the background and report.`,
  });
  const ended = await script.until(
    "the Peer's turn end",
    () => script.turnsOf(peer.id).find((turn) => turn.outcome) ?? undefined,
  );
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const told = () => script.turnsOf(lead.id).filter((turn) => turn.startedAt >= since && turn.prompt.includes(`BG-`));
  expect(ended.finalText === first, "the Peer's first turn ended with other words");
  expect(work.session, "the Peer's turn left no work in the background");
  expect(told().length === 0, `the Lead was told while the Peer's work ran: ${told()[0]?.prompt.slice(0, 160)}`);
  const at = Date.now();
  work.wake(last);
  await script.until("the Lead's turn on the Peer's report", () => (told().length > 0 ? true : undefined));
  await new Promise((resolve) => setTimeout(resolve, 3_000));
  const turns = told();
  const reports = turns.flatMap((turn) => turn.prompt.match(/BG-(START|DONE)-\w+/g) ?? []);
  expect(turns.length === 1, `the Lead had ${turns.length} turns on the Peer's work`);
  expect(
    reports.join(" ") === `BG-START-${TOKEN} BG-DONE-${TOKEN}`,
    `the Lead read ${reports.join(", ") || "nothing"} of the Peer's work, not the words of both its turns, oldest first`,
  );
  return `the Lead was told nothing for 3 s while the Peer's background work ran; ${turns[0].startedAt - at} ms after the turn that work woke, it had one mail, with the words of both turns`;
}

/** The plugin's last log lines, for a step that failed. */
async function pluginLog() {
  const entries = await client.getPluginLogs(PLUGIN_ID).catch(() => []);
  return entries
    .slice(-30)
    .map((entry) => `  ${entry.level ?? ""} ${entry.message ?? entry.text ?? JSON.stringify(entry)}`.trimEnd());
}

const script = new Script();
let setupNote = "";
let build = null;
try {
  build = forkBuild();
} catch (error) {
  console.log(`the fork's commit is unknown: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
}
if (build) {
  console.log(`running against the fork at ${FORK}, HEAD ${build.head} (${build.headAt})`);
  for (const one of build.stale)
    console.log(
      `STALE BUILD: ${one.dist} was built at ${one.builtAt}, before HEAD; it was most likely built from ${one.from}`,
    );
}
try {
  copyPlugin(homes);
  makeProject();
  ({ daemon, client } = await startDaemon({ homes, script, log: join(root, "daemon.log"), verbose }));
  const setup = await setUp();
  setupNote = `room set up with ${setup.seats.length} seats in ${Math.round(setup.initMs)} ms${setup.failing.length ? `; failing checks: ${setup.failing.join(" | ")}` : ""}`;
  await step("1 a room seat is created", () => createSeat(script));
  await step("2 mail waits for the turn's end", () => mailAfterTurn(script));
  await step("3 the room records a turn's result", () => turnResult(script));
  await step("4 a changed prompt reloads the seat", () => reloadPrompt(script));
  await step("5 a seat's background work holds its report", () => finishAfterBackground(script));
} catch (error) {
  results.push({ name: "setup", ok: false, observed: error instanceof Error ? error.stack : String(error), ms: 0 });
} finally {
  const failed = results.some((result) => !result.ok);
  const log = client && (failed || verbose) ? await pluginLog() : [];
  await client?.close().catch(() => undefined);
  await daemon?.stop().catch(() => undefined);
  await daemon?.agentManager.flush().catch(() => undefined);
  if (setupNote) console.log(setupNote);
  for (const result of results)
    console.log(`${result.ok ? "PASS" : "FAIL"} ${result.name} (${Math.round(result.ms)} ms): ${result.observed}`);
  if (log.length) console.log(`plugin log:\n${log.join("\n")}`);
  if (keep) console.log(`kept ${root} (${relative(REPO, root)})`);
  else rmSync(root, { recursive: true, force: true });
  const stale = build?.stale.length
    ? `, against a stale build of the fork (${build.stale.map((one) => one.dist).join(", ")})`
    : "";
  console.log(
    `${results.filter((result) => result.ok).length}/${results.length} in ${((performance.now() - started) / 1000).toFixed(1)} s${stale}`,
  );
  process.exit(failed ? 1 : 0);
}
