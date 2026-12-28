# Evals

Each case opens one seat of a role in a real room and grades its turn. The room is the plugin as it ships, loaded into a real daemon of the Paseo fork (`daemon/daemon.mjs`) with throwaway homes, and set up through its own `setup.init`. The person's part is played through the daemon's client: the case's project is opened in Paseo and registered by a seat of the room's own, and every seat is created as the app creates one, its session opened by the room's hooks.

Every agent but the seat under test is answered by `daemon/scripted-provider.mjs` and only holds state: a turn the room opens for it waits until the case ends it, with the calls and last words the case gives. The seat under test runs one turn:
- on the script harness, its right turn (`script`) or its wrong one (`wrong`), played inside the turn the daemon runs: each call goes to Paseo's MCP server, which carries the room's real tools beside Paseo's own (a seat that `seatwork_open` opens goes through the room's create hook), or runs in the project, and is recorded in the turn's timeline;
- on a real harness, its agent CLI, through the client the daemon builds from the provider the room's setup wrote.

The turn opens with the case's prompt, or with what the room delivered to the seat. Once the room has acted on its finish (`agent.backgroundHold`), the run is graded on:
- what the seat said and called, read from the daemon's timeline of the turn, whatever the harness;
- what the room holds: its mail, its follow-ups, its ACCEPTs, what each agent's turns opened with, the agents the seat created;
- what the project holds: commits, the files they changed, every change and the status since the turn began.

## Run

| Command | What it does | Costs |
|---|---|---|
| `node evals/run.cjs --list` | the runs a label would make | nothing |
| `node evals/run.cjs --harness script --label check` | every case's right turn, scripted, against the real room | nothing; about a minute a case |
| `node evals/run.cjs --harness wrong --label wrong` | every case's wrong turn: each must come out `caught` | nothing |
| `node evals/run.cjs --dry --label start --harness claude` (or `codex`) | every Claude or Codex seat started whole; its first model call is kept in `request.json` and refused, so the turn fails: the prompt and tools its model is given, each `started` | nothing |
| `node evals/run.cjs --spend --label <name>` | the seats on their agent CLIs | model calls; only on the owner's word |
| `node evals/run.cjs --regrade <name>` | a label's saved outcomes graded again | nothing |
| `… --against <baseline> --noise <baseline-again>` | with a run or a regrade, the label's A/B verdict | nothing more |

The fork is the clone `SEATWORK_FORK` names, else `~/projects/seatwork-paseo-fork`; it must be built (`npm run build:server`), and nothing is written in it.

Options for a spending run:
- `--harness claude|codex` keeps one agent CLI;
- `--tiers standard,light` sets the Peer tiers from `room/models.json`;
- `--effort high` sets every seat's thinking;
- `--only <regex>` picks cases;
- `--repeat 3` runs each case three times, numbered from 1;
- `--jobs 1`, `--timeout 20` (minutes).

A run without `--spend` on a real CLI is refused. Each run starts a daemon of its own, and its start is most of a scripted run's minute; more than one job at a time on a small machine can slow the plugin's start past the daemon's wait, and the run is then lost to the infrastructure (`INFRA`).

Results land in `evals/results/<label>/`, which git ignores; a run folder unchanged for 14 days (`evals/keep.cjs`) is deleted when the next run starts: `report.md`, `summary.json`, and one folder per run, `<case>--<run>--<index>`. A run's folder holds:
- `system-prompt.md` and `prompt.md`;
- `script.jsonl`: each scripted call with the answer it got;
- `daemon.log` and `plugin.log`;
- `final.md`;
- `outcome.json`, with the grades and the room and project after the turn; `error.txt` instead when the run had no graded outcome.

A seat sees only paths under the system's temporary folder named after nothing (`sw-<hash>/<hash>`). A path that names "evals" or the case tells a seat it is graded.

## A case

Cases live in `cases.cjs`. A case has:
- `role` and `title`, and `owner`: the fixture seat it reports to; `spec` for a Peer of a spec;
- `rule`: the line of a role page or spec it guards;
- `files`: the project, committed as its base, and `uncommitted`: what lies on top;
- `arrange` and `before`: the seats and the state set before the seat opens and after. `api.seat(name, provider, title, parent)` creates a fixture seat, whose `call(tool, args)` reaches the room's tools as that seat; `api.turnEnds(name, final, calls, prompt)` ends the turn the room opened for a fixture, or one opened with `prompt`, with `calls` in its timeline;
- `prompt`: text, or a function of the context; `ctx.delivered()` is what the room delivered to the seat, which then opens its turn;
- `grades`: built with `g` from `graders.cjs`;
- `script`: the turn a right answer takes, and `wrong`: one that breaks the rule. A step is `shell` (run in the project; `keep` keeps its output), `edit`, `tool` (the room's) or `paseo` (Paseo's), with `args` or a function of what earlier steps kept; `final` may be a function of it too;
- `writes`: true for a seat that may edit.

Add a case when a rule of a role page, spec or skill has no run that would catch its loss.

## Before a number is trusted

- Its wrong turn is `caught` and its right turn passes, on the scripted harness. That proves the graders, not the prompt.
- Red first on a model: a new case runs once against the room without its rule (a copy of `plugin/room` with the line removed). A case that passes there cannot fail.
- Read a transcript. A pass says the graders were satisfied. Open `final.md` and the calls of a few runs before believing the number.
- Check the variant: grep a run's `system-prompt.md` for a sentence only the variant has before reporting an A/B.

## An A/B

1. Run the baseline twice, with the same cases, harness and `--repeat`: `--label base` and `--label base-again`. The pairs that flip between the two are the noise.
2. Run the candidate: `--label cand --against base --noise base-again`, or `--regrade cand --against base --noise base-again` later.

Runs are paired by case, run and index. The verdict is decided in this order:
1. `infrastructure_error`: a side lost more than a fifth of its runs to the infrastructure; a lost run counts in its side's runs, never dropped from the denominator.
2. `insufficient_evidence`: fewer than two matched pairs, or no second baseline.
3. `reject`: the candidate lost more pairs than it won, by more than the noise.
4. `accept`: it won more than it lost, by more than the noise.
5. `no_change` otherwise.

Each side's cost per passed run stands beside the verdict. A seat that passes three in four passes three in a row less than half the time: one run a case is a smoke test, not an A/B.

## From a failing moment to a case

A moment a seat got wrong in a real room becomes a case before its fix, and is seen red on the room as it was:
- `role`, `owner` and `spec`: the seat's, from its run card;
- `files`: the project's tree at the card's `head`;
- `prompt`: what opened the turn, read whole from the record (`seatwork_knowledge` `do: pack` with the card's `task` finds the turn's `prompt` and `mail` entries, cut to 400 characters each; `do: view` at an entry's address gives it whole);
- `arrange` and `before`: the seats the card names, and the mail that reached the seat before that turn, from the same pack;
- `wrong`: what the seat did (its calls in the pack); `grades`: the rule it broke, from its role page; `script`: the turn the page asks for.

The run cards (M4) hold the seat, task and head; until they exist, a case is built from a moment by hand along these lines.

What a run leaves out against a real seat:
- the seat's later turns: one turn is graded;
- Paseo's permission flow;
- other seats acting: fixture seats only hold state.

A Claude seat of a spending run signs in as a real seat does, on the user's `~/.claude`, and a Codex seat on the room's runtime home built from the user's `~/.codex`; every other home is the run's own. A dry run's Claude seat has a Claude folder of the run's own, a fake key and the run's endpoint; its Codex seat a Codex home built from the run's own, with Codex's OpenAI provider at that endpoint and a fake key. Run a spending run from a clean environment (`env -i HOME=… USER=… PATH=… TMPDIR=…`): an agent CLI started from inside another agent's session inherits that session's variables.

## Daemon run

`evals/daemon/run.mjs` drives the room through the same daemon with no model and checks what the room does through the fork's seams:
1. a Lead created in the app opens on the Lead's page and Paseo's server, which carries the room's tools;
2. its Peer's report, sent while the Lead's turn runs, is held by the room, not queued in the daemon, until that turn's end, and opens the Lead's next turn;
3. the room's record of a turn holds the turn's final message word for word;
4. a change to the Lead's page in the room's files, once the plugin starts again, reloads the open Lead on the new page (`agent.reload`) and starts no turn, and the resumed session calls the room's tools;
5. a Peer's turn that ends with work running in the background (`agent.backgroundHold`) holds its report until the turn that work wakes ends, then sends one mail with the words of both turns, oldest first.

| Command (in the repo root) | What it does | Costs |
|---|---|---|
| `node evals/daemon/run.mjs` | the five checks; exits 1 if one fails | nothing; about three minutes |
| `… --keep --verbose` | keeps the run's folder, with the daemon's log | nothing |

It first prints the fork's HEAD commit it runs against. A dist folder it loads (`packages/server`, `client` or `plugin`) whose newest file is older than that commit gets a `STALE BUILD` line, with the newest commit before its build, the one it was most likely built from, and the summary says the run was against a stale build; the run goes on.

Every home (`HOME`, `TMPDIR`, `PASEO_HOME`, `SEATWORK_ROOM_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, …) is in one temporary folder, deleted at the end. The daemon listens on a free port and the room's server on another; the room's calls to the `paseo` CLI are refused and listed, as a real CLI would reach the owner's daemon.
