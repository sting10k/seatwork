#!/usr/bin/env node
"use strict";
/**
 * Evals for the room's roles: each case opens one seat in a real room, in a daemon of the Paseo fork, runs its turn scripted or on its agent CLI, and grades what it said, called and left.
 *   node evals/run.cjs --list                                   # the runs a label would make
 *   node evals/run.cjs --harness script --label check           # every case's scripted turn, no model: proves the cases and the harness
 *   node evals/run.cjs --harness wrong --label wrong            # every case's wrong turn: each must come out caught
 *   node evals/run.cjs --spend --label baseline [--harness claude|codex] [--tiers standard,light] [--effort high] [--only <regex>] [--repeat 3] [--jobs 1] [--timeout 20]
 *   node evals/run.cjs --dry --label start [--harness claude|codex]  # each seat started whole, its first model call kept and refused: what it is given, for free
 *   node evals/run.cjs --regrade baseline                       # grade saved outcomes again with the graders as they are now
 *   node evals/run.cjs --regrade candidate --against baseline --noise baseline-again   # the A/B verdict of a label against a baseline run twice
 */
const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join, resolve } = require("node:path");
const { grade } = require("./graders.cjs");
const { dropOldResults } = require("./keep.cjs");

const EVALS = __dirname;
const MODELS = JSON.parse(fs.readFileSync(resolve(EVALS, "..", "plugin", "room", "models.json"), "utf8"));
const args = parseArgs(process.argv.slice(2));
const label = String(args.regrade ?? args.label ?? new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-"));
const RESULTS = join(EVALS, "results");
const OUT = join(RESULTS, label);
const short = (text) => createHash("sha1").update(text).digest("hex").slice(0, 8);
// what a seat can see is named after nothing: "evals" or a case's name in a path tells it that it is graded, and on what
const WORK = join(fs.realpathSync(tmpdir()), `sw-${short(OUT)}`);
// an A/B is read only on two pairs or more, with at most this share of a side's runs lost to the infrastructure
const MIN_PAIRS = 2;
const MAX_INFRA_SHARE = 0.2;

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith("--")) continue;
    const key = argv[i].slice(2);
    out[key] = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
  }
  return out;
}

/** The runs of a case: the seat's model for a role with one, each tier's model for a Peer, one scripted turn for the script harness; each `--repeat` times, numbered from 1. */
function runsFor(c) {
  const common = {
    timeoutMs: Number(args.timeout ?? 20) * 60_000,
    effort: args.effort ?? null,
    spend: !!args.spend,
    dry: !!args.dry,
  };
  const repeat = (runs) =>
    runs.flatMap((run) =>
      Array.from({ length: Math.max(1, Number(args.repeat ?? 1)) }, (_, at) => ({ ...run, index: at + 1 })),
    );
  if (args.harness === "script" || args.harness === "wrong")
    return repeat([{ ...common, harness: args.harness, model: null, thinking: null, name: args.harness }]);
  const providers =
    c.role === "peer"
      ? String(args.tiers ?? "standard")
          .split(",")
          .flatMap((tier) =>
            (MODELS.peer.tiers[tier]?.providers ?? []).map((provider) => ({
              provider,
              thinking: MODELS.peer.tiers[tier].thinking,
              tier,
            })),
          )
      : [{ provider: MODELS.seats[c.role].provider, thinking: MODELS.seats[c.role].thinking }];
  return repeat(
    providers
      .map(({ provider, thinking, tier }) => {
        const [id, model] = provider.split("/");
        return { ...common, harness: id.split("-")[0], model, thinking, name: `${tier ? `${tier}-` : ""}${model}` };
      })
      .filter((run) => !args.harness || run.harness === args.harness),
  );
}

/** One run in a process of its own; its outcome, or why it has none. */
function runOne(c, run) {
  const dir = join(OUT, `${c.name}--${run.name}--${run.index}`);
  const work = join(WORK, short(dir));
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
  return new Promise((done) => {
    const child = spawn(process.execPath, [join(EVALS, "seat-run.mjs"), c.name, JSON.stringify(run), dir, work], {
      stdio: ["ignore", "inherit", "inherit"],
    });
    child.on("close", (code) => {
      fs.rmSync(work, { recursive: true, force: true });
      const file = join(dir, "outcome.json");
      if (fs.existsSync(file)) done(JSON.parse(fs.readFileSync(file, "utf8")));
      else
        done({
          case: c.name,
          run,
          passed: false,
          error: fs.existsSync(join(dir, "error.txt"))
            ? fs.readFileSync(join(dir, "error.txt"), "utf8")
            : `exit ${code}`,
          grades: [],
        });
    });
  });
}

/** What one run counts for in an A/B: its case, run and index, whether it passed, what it cost, and whether the infrastructure lost it (no graded outcome). */
const summaryOf = (one) => ({
  case: one.case,
  run: one.run?.name,
  index: one.run?.index ?? 1,
  passed: !!one.passed,
  infra: !!one.error,
  cost: one.cost ?? null,
});

/** A label's runs as its summary.json keeps them; throws when the label was never reported. */
function summaryOfLabel(name) {
  const file = join(RESULTS, String(name), "summary.json");
  if (!fs.existsSync(file)) throw new Error(`no results for the label ${name}: run it first`);
  return JSON.parse(fs.readFileSync(file, "utf8")).results;
}

/** The runs both sides graded, paired by case, run and index: each pair whether the baseline and the candidate passed. */
function pairsOf(baseline, candidate) {
  const key = (one) => `${one.case}|${one.run}|${one.index}`;
  const graded = new Map(baseline.filter((one) => !one.infra).map((one) => [key(one), one]));
  return candidate
    .filter((one) => !one.infra && graded.has(key(one)))
    .map((one) => ({ key: key(one), baseline: graded.get(key(one)).passed, candidate: one.passed }));
}

/** A side's counts: runs, runs the infrastructure lost, runs passed, and the cost per passed run (null when no run reported a cost). */
function sideOf(runs) {
  const passed = runs.filter((one) => one.passed).length;
  const costs = runs.filter((one) => typeof one.cost === "number");
  const spent = costs.reduce((sum, one) => sum + one.cost, 0);
  return {
    runs: runs.length,
    infra: runs.filter((one) => one.infra).length,
    passed,
    costPerPassed: costs.length && passed ? spent / passed : null,
  };
}

/**
 * The A/B verdict of `candidate` against `baseline`, its noise read from the baseline run twice (`again`), decided in this order:
 * infrastructure (a side lost more than MAX_INFRA_SHARE of its runs, lost runs counted in the denominator), volume (fewer than MIN_PAIRS matched pairs, or no second baseline: insufficient_evidence), regression (the candidate lost more pairs than it won by more than the noise: reject), then acceptance (it won more than it lost by more than the noise: accept); anything else is no_change.
 */
function verdictOf(baseline, candidate, again) {
  const sides = { baseline: sideOf(baseline), candidate: sideOf(candidate) };
  const pairs = pairsOf(baseline, candidate);
  const won = pairs.filter((one) => one.candidate && !one.baseline).length;
  const lost = pairs.filter((one) => !one.candidate && one.baseline).length;
  const noisePairs = again ? pairsOf(baseline, again) : [];
  const noise = again ? noisePairs.filter((one) => one.baseline !== one.candidate).length : null;
  const facts = { ...sides, pairs: pairs.length, won, lost, noise, noisePairs: noisePairs.length };
  const lostShare = (side) => (side.runs ? side.infra / side.runs : 1);
  if (lostShare(sides.baseline) > MAX_INFRA_SHARE || lostShare(sides.candidate) > MAX_INFRA_SHARE)
    return {
      status: "infrastructure_error",
      why: `the infrastructure lost ${sides.baseline.infra} of ${sides.baseline.runs} baseline runs and ${sides.candidate.infra} of ${sides.candidate.runs} candidate runs`,
      ...facts,
    };
  if (pairs.length < MIN_PAIRS)
    return {
      status: "insufficient_evidence",
      why: `${pairs.length} matched pair(s), fewer than ${MIN_PAIRS}`,
      ...facts,
    };
  if (noise === null || noisePairs.length < MIN_PAIRS)
    return {
      status: "insufficient_evidence",
      why: "no noise floor: run the baseline twice and pass the second run as --noise",
      ...facts,
    };
  if (lost - won > noise)
    return { status: "reject", why: `lost ${lost} pair(s), won ${won}: past the noise of ${noise} flip(s)`, ...facts };
  if (won - lost > noise)
    return { status: "accept", why: `won ${won} pair(s), lost ${lost}: past the noise of ${noise} flip(s)`, ...facts };
  return { status: "no_change", why: `won ${won}, lost ${lost}: within the noise of ${noise} flip(s)`, ...facts };
}

/** The report of a label: each run with what failed and why, the totals with the cost per passed run, and, with --against, its A/B verdict. */
function report(results) {
  const lines = [
    `# Evals: ${label}`,
    "",
    "| case | run | # | result | failed | cost | seconds |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const one of results) {
    const failed = one.error
      ? `error: ${String(one.error).split("\n")[0].slice(0, 120)}`
      : [
          ...(one.finished ? [] : ["did not finish"]),
          ...one.grades.filter((g) => !g.ok).map((g) => `${g.label}: ${g.why}`),
        ].join("; ");
    // a wrong turn is meant to fail, and a dry one to start: each result says whether it did
    const result = one.run?.dry
      ? one.init
        ? "started"
        : "NOT STARTED"
      : one.run?.harness === "wrong"
        ? one.passed || one.error
          ? "MISSED"
          : "caught"
        : one.error
          ? "INFRA"
          : one.passed
            ? "pass"
            : "FAIL";
    lines.push(
      `| ${one.case} | ${one.run?.name ?? ""} | ${one.run?.index ?? 1} | ${result} | ${failed.replace(/\|/g, "/")} | ${one.cost ?? ""} | ${one.seconds ?? ""} |`,
    );
  }
  const summary = results.map(summaryOf);
  const side = sideOf(summary);
  lines.push(
    "",
    `${side.passed} of ${side.runs} runs passed; the infrastructure lost ${side.infra}.${side.costPerPassed === null ? "" : ` $${side.costPerPassed.toFixed(2)} per passed run.`}`,
  );
  let verdict = null;
  if (args.against) {
    verdict = verdictOf(summaryOfLabel(args.against), summary, args.noise ? summaryOfLabel(args.noise) : null);
    const cost = (one) => (one.costPerPassed === null ? "no cost" : `$${one.costPerPassed.toFixed(2)} per passed run`);
    lines.push(
      "",
      `## Against ${args.against}${args.noise ? `, noise from ${args.noise}` : ""}`,
      "",
      `**${verdict.status}**: ${verdict.why}.`,
      "",
      `- ${verdict.pairs} matched pairs: won ${verdict.won}, lost ${verdict.lost}; noise ${verdict.noise ?? "unmeasured"} flip(s) in ${verdict.noisePairs} pairs of the baseline run twice.`,
      `- baseline: ${verdict.baseline.passed} of ${verdict.baseline.runs} passed, ${verdict.baseline.infra} lost; ${cost(verdict.baseline)}.`,
      `- candidate: ${verdict.candidate.passed} of ${verdict.candidate.runs} passed, ${verdict.candidate.infra} lost; ${cost(verdict.candidate)}.`,
    );
  }
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(join(OUT, "report.md"), `${lines.join("\n")}\n`);
  fs.writeFileSync(
    join(OUT, "summary.json"),
    JSON.stringify({ label, ...side, results: summary, ...(verdict ? { verdict } : {}) }, null, 2),
  );
  console.log(lines.slice(4).join("\n"));
}

/** Grades a label's saved outcomes again, with the cases' graders as they are now; a run the infrastructure lost stays lost. */
function regrade() {
  const cases = require("./cases.cjs");
  const results = fs
    .readdirSync(OUT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(({ name }) => {
      const file = join(OUT, name, "outcome.json");
      if (!fs.existsSync(file)) {
        const [caseName, runName, index] = name.split("--");
        const error = join(OUT, name, "error.txt");
        return {
          case: caseName,
          run: { name: runName, index: Number(index ?? 1) },
          passed: false,
          error: fs.existsSync(error) ? fs.readFileSync(error, "utf8") : "no outcome",
          grades: [],
        };
      }
      const outcome = JSON.parse(fs.readFileSync(file, "utf8"));
      const c = cases.find((one) => one.name === outcome.case);
      if (!c) return { ...outcome, passed: false, error: "the case is gone" };
      outcome.grades = grade(c.grades, outcome);
      outcome.passed = outcome.finished && outcome.grades.every((one) => one.ok);
      fs.writeFileSync(file, JSON.stringify(outcome, null, 2));
      return outcome;
    });
  report(order(results));
}

/** Results by case, run and index. */
const order = (results) =>
  results.sort((a, b) =>
    `${a.case}\0${a.run?.name}\0${String(a.run?.index ?? 1).padStart(4, "0")}`.localeCompare(
      `${b.case}\0${b.run?.name}\0${String(b.run?.index ?? 1).padStart(4, "0")}`,
    ),
  );

async function main() {
  if (args.regrade) return regrade();
  const cases = require("./cases.cjs").filter((c) => !args.only || new RegExp(String(args.only)).test(c.name));
  const runs = cases.flatMap((c) => runsFor(c).map((run) => ({ c, run })));
  if (args.list) {
    for (const { c, run } of runs) console.log(`${c.name}\t${run.name}\t${run.index}`);
    return;
  }
  if (!args.spend && !args.dry && runs.some(({ run }) => run.harness !== "script" && run.harness !== "wrong"))
    throw new Error(
      `${runs.length} runs on real agent CLIs cost money: add --spend once the owner has said so, or use --harness script`,
    );
  // a dry run's endpoint answers Anthropic's API and OpenAI's Responses only
  if (args.dry && runs.some(({ run }) => run.harness !== "claude" && run.harness !== "codex"))
    throw new Error("a dry run starts Claude and Codex seats only: add --harness claude or --harness codex");
  for (const gone of dropOldResults(RESULTS)) console.log(`old results deleted: ${gone}`);
  const results = [];
  const queue = [...runs];
  // each run starts a daemon of its own: more than one at a time on a small machine slows the plugin's start past the daemon's wait
  const jobs = Math.max(1, Number(args.jobs ?? 1));
  await Promise.all(
    Array.from({ length: jobs }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) results.push(await runOne(next.c, next.run));
    }),
  );
  report(order(results));
  fs.rmSync(WORK, { recursive: true, force: true });
}

main().catch((error) => {
  console.error(error.message ?? error);
  process.exit(1);
});
