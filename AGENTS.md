# Working on this repo

A Paseo plugin that runs a room of coding agents. This file is for an agent changing the plugin; what seats read lives in `plugin/room/`.

## What the design serves

The room exists so that each seat's attention goes to what changes its next move, at the moment it can act on it. Attention, not tokens or time, is what the room spends most carefully, and every change to the plugin is judged by what it does to it.

- Every wake, mail, gate line and timeline line costs its reader attention. A false or repeated one costs twice: the reader spends a turn on it, then passes it up or down the tree as if it were true. Make the room's signals true and few before making them richer.
- The Supervisor exists to turn a Lead's attention to what matters while its word can still change the Lead's next move, and stays quiet while the work goes as planned. Which moments those are is read from the work at hand, not fixed in a list: a rule that names them freezes one guess. A timeline or mail change is judged by whether it brings the Supervisor what it needs to see such a moment as the work happens, and nothing else.
- A seat's attention goes to the work, not to a shape code parses. Code reads no prose a seat writes: what the room needs comes as a tool argument, checked at the call, or from facts the room holds. A word code compares is written once in `shared/` and reaches a prompt by `{{placeholder}}`. A Peer, which knows nothing of the room, writes prose for its Lead only.
- Mail waits for the reader's turn to end; a word its sender marks for now, to one seat below it, is read at the reader's next tool call; only a STOP ends a turn.
- The room's code calls no model of its own: seats are the only models the room runs. A call from code to a classifier, judge or decision model is added only on the owner's word, with its failure path, cost and accuracy measured against the rule it would replace; the last one is kept at tag `jev-last` with `research/2026-11-01/decision-model.md`.
- A finding from a live run, a seat or an agent is checked against the role files and this section before it becomes a change: what looks like a defect may be the design working.

## Branches

- `dev/main` is where the plugin is changed, tested and evaluated; pull requests go to it.
- `main` holds releases only. `node scripts/release.cjs --push` makes one from `dev/main`: the same tree without `plugin/test`, `evals`, `scripts` and `maintainer`, its package and TypeScript files trimmed to compile without them, committed on top of `main`; without `--push` it builds and checks that commit and prints it, moving no ref, and `--from <ref>` builds it from another branch for such a look only: `--push` refuses it. Nothing is edited or merged on `main` by hand, and `main` is never merged back.

## Paseo fork

From 2.0.0 the plugin runs only on the owner's fork of Paseo, where the plugin API gets what the room needs instead of the room working around it.

- The fork is `github.com/nghiant0704/paseo`, cloned on each machine that runs the room (on Linux at `~/projects/seatwork-paseo`), remotes `origin` and `upstream` (`getpaseo/paseo`). Its branch `seatwork-016` is an upstream release tag plus a stack of seams (`seatwork-015-nine` holds the 0.15 stack, `seatwork-015` the earlier, larger 0.15 one and `seatwork` the 0.13 one, for their old releases); its `SEATWORK.md` lists each seam, the upstream files it touches and why upstream alone does not give it.
- A seam is additive and shaped for any plugin, so that it could go upstream as a pull request; nothing is sent upstream but on the owner's word, and one upstream takes on its own leaves the stack. Logic sits in new files; upstream files get a call, a field or a schema entry; a provider file is edited only where what a seam carries lives in that provider alone (S6, S7, S8 and S9 edit one; S10 edits the ACP provider's own files, where what it carries lives), and SEATWORK.md says why for each. What upstream's own routes already carry stays off the stack.
- Each seam has an id (`S1`…) the daemon advertises to plugins. The plugin checks the ids it needs, never a version number, and says on the Seatwork screen which are missing.
- The seams: S1 a turn's result as data, with a stable id, its items and a turn end for one a restart cut; S2 reload a seat's system prompt, which reaches its model at the seat's next request (a Claude seat's provider has `--system-prompt-snapshot off` for that, from `paseo/policy.json`, on every launch: one launch without it sends the session's first prompt and tool texts again), at the price of a cache write where the seat is warm, which is why the room reloads only a prompt that truly changed; S3 a delivery that never steers: a text waits for the seat's turn to end and opens its next one, only a STOP interrupting, and a refusal comes as a typed code; S4 a plugin acts outside hooks: its client and the seam list from its start, and the agent and project calls it needs there, deleting an agent among them; S5 the create hook sees id, parent, labels and notifyOnFinish, and hook env is kept, and when the hook takes the finish notice over, the creator's reply says the room reports the finish instead of telling it to poll `get_agent_status`, and it may have the new agent's first prompt name its creator by id alone (`promptSource`); S6 nothing reports a Claude agent finished while work it started still runs: the agent stays running until its background shells, monitors, sub-agents or workflows and the turn that reports them are over, a person's Stop releases it at once, and plugins get `agent.finish.after` when it is truly at rest, which the room keys a seat's report on; a Codex agent is finished at its turn's end, as upstream has it; S7 the plugin's agent tools, the room's tools on Paseo's own server, may load up front (`alwaysLoad`; on Codex its whole server, Paseo's own tools too), and on Codex run without asking (`preapproved`); S8 a Codex provider's options take `features.goals`, which outranks Paseo's `--enable goals` from a thread's start or resume, so an open seat takes a change at its next opening; S9 on a Claude turn upstream fails for an API error, Claude Code's kind of error as the failure's code, by which the room tells a quota from a refusal or a passing fault; S10 a custom ACP provider's session options: the system prompt at a path of the session request's `_meta` (`systemPromptMeta`, which S2's reload takes at the seat's next opening), fixed `_meta` fields (`sessionMeta`), folders handed to each session as additional directories (`additionalDirectories`), and stop reasons that fail a turn, coded `acp.<reason>` (`failOnStopReasons`); S11 a custom ACP provider's modes in its config (`modes`, beside `models`): with both given, no session of its program is opened to list them, as one otherwise is once for each folder the daemon knows, and its program is run only for Paseo's `--version` check; and `providers.probeAcp`, one start of an ACP program that opens one session and closes it, for the models and modes it lists, a call nothing of Paseo's makes by itself. The room calls every one, S10 and S11 only while a seat is chosen on an ACP agent whose profile names them, and lays no provider of an agent on a daemon that lacks one its profile names; it makes S11's call only when the owner presses for an agent's models on the Seatwork screen.
- Upstream's own routes carry the rest: a Claude seat's settings go to Claude Code as its `--settings` (a provider's `extraArgs.settings`, which Paseo folds its own into); a Claude turn that ended on an API error, a plan's limit among them, is a failed turn whose error is Claude Code's own text, read for when a quota lifts and for a kind S9 does not name; a project's narrator is started as a background agent, out of the person's lists, tabs and notifications, and still in the plugin's own list, which asks for background agents; a permission Claude Code still raises in a seat under `bypassPermissions` is approved by upstream, and no PERMISSION mail comes of it; a Codex seat's folder trust is written in its own home's `config.toml`; a running seat's last sign of life is the time the agent list says Paseo last touched it; and a session a plugin reload left on the old instance's tools is opened again on the new one's at its next prompt, whose model then reads the new tool texts. A reload is upstream's: the old instance stops, then the new source is built and started, so a source that does not build leaves the plugin down until a good one is reloaded (`scripts/hotpatch.cjs --rollback`). Nothing holds Paseo's events, hooks or calls while no instance runs, nor gives a seat in a turn the new tools, so the plugin is reloaded only when no seat is in a turn.
- Paseo's orchestration skills are the owner's choice in Paseo's settings: the room writes no skill selection, and the Seatwork screen says, from `config.get`, when they are on. No seat is offered them: a Claude seat reads no user skills under `--setting-sources project,local`, and a Codex seat's home turns off every skill in `~/.agents/skills`.
- Only the daemon is forked: the official Paseo app is the client, at 0.16 or later, whose plugin kit gives the Seatwork screens the subscription by which they follow the room; an older app does not load them. A release is the tag `v<upstream>-sw.<n>` (e.g. `v0.16.0-sw.1`; semver ranks it below the upstream release, which is why nothing compares versions). It runs from its own worktree checked out at that tag, installed for the daemon's packages only (`npm ci --include-workspace-root -w packages/protocol -w packages/relay -w packages/client -w packages/highlight -w packages/plugin -w packages/server -w packages/cli`, which leaves out the app, desktop and website) and built with `npm run build:server`, the `paseo` command pointed at its `packages/cli`; no tarball, no CI build, no client build. A clone where fork commits are made keeps the full install, because the fork's pre-commit typecheck covers every workspace. A machine moves to a fork tag's tree, and its plugin to a release, by `node scripts/switch.cjs <tag> --machine <name>` (`tree <tag>` makes the tree; `--back` goes back from its record; a `--go` run is started as `setsid nohup … > <log> 2>&1 < /dev/null &` and read from its log, since the stop ends its caller's turn): it stops the daemon, points `paseo` at the other CLI and starts it, because a restart keeps the running supervisor, which runs the daemon of the package it was started from; on the PC only the owner's logon task starts it. Going back to the official npm package is by hand, the same three steps.
- A new upstream release: rebase the stack onto its tag (`rerere` on), on `seatwork-016` within 0.16 and on a new `seatwork-<minor>` for a new minor, run the fork's tests for touched packages and the plugin's suite against it, then tag.
- `server/paseo/` stays the only code that calls Paseo, now through the seams.

## Layout

| Path | Holds |
|---|---|
| `plugin/server/` | The districts: `coordination` (mail), `work` (follow-ups and worktrees), `hook` (the room's hook on seats), `acceptance` (the record of work handed in), `knowledge`, `operations`, `orchestration`, `timeline`. `paseo/` is the only code that talks to Paseo. |
| `plugin/shared/` | Tables the code imports: `workflow.json` (roles, routes, spawn), `tools.json`, `signals.json`, `settings.json`, `harnesses.json` and `acp-agents.json` (what the room does by agent CLI)… |
| `plugin/paseo/` | A machine's policy, seats and profiles, written into `~/.config/seatwork` at setup |
| `plugin/room/` | What seats read: `harness/`, `roles/`, `specs/`, `skills/`, `models.json`, and `sql/` migrations. Copied whole to `~/.config/seatwork/room/` |
| `evals/` | Eval cases and runners: on `dev/main` only |
| `scripts/release.cjs` | Makes a release on `main` |
| `maintainer/` | The Maintainer's kit, start at `ROLE.md`: the owner's rules, playbooks, the fixed scenario and measure scripts, map and ledger: on `dev/main` only |
| `scripts/hotpatch.cjs` | Puts a candidate on the running rooms, the PC first: a dry run by default, `--go` to carry it out, `--rollback` to go back; the PC's ssh name and folders come from a private file shaped as `scripts/hotpatch/machines.example.json` |
| `scripts/switch.cjs` | Moves one machine's daemon to a fork tag's built tree and its plugin to a release in one stop, on the hot patch's parts: a dry run by default that reads what the machine runs, `--go`, `--back` from its record, `--check`, `--step` for the hand steps after a cut connection, and `tree <tag>` to make a tree; a machine's own values come from the same private file's `daemon` object |
| `research/` | Notes, gitignored |

## Checks

In `plugin/`: `npm test`, `npm run typecheck`, `npm run format`, then `git diff --check`. Prettier covers code and JSON at 120 columns and leaves Markdown alone.

## Code

- Paseo compiles the plugin with esbuild and loads only imports under `client/`, `server/` and `shared/`; `shared/` imports no file outside `shared/`. A JSON file the code imports sits in `shared/`.
- The plugin has no npm runtime dependency: Paseo would have to install it on the user's machine. SQLite is `node:sqlite`.
- Roles are data. Code asks `shared/workflow.json` for a trait, route or spawn rule and never compares a role name, so the hierarchy can be swapped.
- Harnesses are data too. A seat runs on Claude, Codex, Pi or OpenCode, Paseo's own providers, or on an ACP agent through Paseo's generic ACP provider. What the room does differently by CLI (its hook's answer, the carriers of mail for now, the tools that ask a person) is `shared/harnesses.json`; an ACP agent is a profile of data in `shared/acp-agents.json` (its program's arguments, the home its seats share and its sign-in, its role's channel, its hook, its failures, Paseo's own provider of the same program, which the room keeps off), a seat on it the provider `<agent>-<role>`. Code asks a capability and never compares an agent's name.
- Paseo stays behind contracts. A district defines the interface it needs; on the server, Paseo's SDK, hooks and CLI are called only from `server/paseo/` and wired in `index.server.ts`. The screens in `client/` and the RPC definitions in `shared/` use Paseo's plugin kit.
- A setting is written once, as data: a machine's policy in `paseo/policy.json`, the plugin's own tables in `shared/*.json`.
- Setup keeps the keys the owner or HQ changed in the room home's `policy.json` (`server/paseo/setup/policy-changes.ts`), so a new default in `paseo/policy.json` reaches only rooms that left that key alone.
- A store's layout changes by a new `room/sql/<store>/V<n>__<what>.sql`. An applied script stays as it is: its checksum is kept.
- Whatever grows (logs, records, seat homes) gets an end date in `server/gc.ts`, the one table-driven sweep.
- The room runs for days: keep per-call cost flat as history grows, bound every table, file and outside input, and release listeners and timers.
- Everything the plugin stores is English.
- Bump the version in `package.json`, `package-lock.json` and `index.server.ts` with a change to `room/` or `paseo/`: an installed room re-lays its files when the version differs.

## Comments

One line, at the head of a file, class or function. Fields, constants and variables carry none; a unit or null meaning goes in the docstring of their type. A JSON `$comment` or tool description says what a key means and, in a few words, why: no dates, incidents or measured counts.

## Tests

- Run them only through `npm test`. `test/isolate.cjs` sets throwaway homes before any module loads, because `server/paths.ts` reads the environment on import.
- After touching test support, prove the real homes untouched: touch a marker, run the suite, and `find ~/.config/seatwork ~/.paseo/config.json -newer <marker>` prints nothing.
- A new test protects a named claim and is seen red with that claim broken: a fix's test against the code before the fix; a new behaviour's test by breaking, alone, each condition the change rests on. A test a newer one supersedes is deleted.
- A test is judged by the owner's two rules, kept in `plugin/test/rules/`: the test proof debt audit (`test-proof-debt-audit.md`, with its catalog `test-proof-debt-catalog.md`) and `test-discipline.md`. In short:
  - no production API, option, state or branch whose only consumer is a test;
  - no test of a removed name;
  - no lock on private call order, labels or report prose;
  - outcomes are tested at the boundary that owns them;
  - a fixture that models the runtime beside it proves only itself.
- The same rules hold for tests in the Paseo fork.

## Room prompts and skills

- Code enforces, prompts inform. A prompt carries room facts and lines of authority; a rule the code enforces gets one line or none.
- A model's mistake is evidence to investigate. Fix it at the earliest source of the ambiguity, in code where possible, before adding a sentence.
- A skill answers a failure seen in a real run. Start from a proven base, keep its license in `room/skills/NOTICE.md`, and write judgment, not steps.
- HQ lives on: the room never archives it, and it compacts like any Claude seat. A change to `room/harness/room.md` or `room/roles/hq.md` reaches it by archiving it: after the plugin reload, archive HQ, and the room starts a fresh one within about ten minutes. Supervisors in their own workspaces are detached from it, not archived.
- `{{placeholders}}` come from `room/models.json` and the policy's `room.params`. `test/prompt-contract.test.ts` checks that every prompt renders and names only real tools, skills and specs.
- MIT or Apache text may be adapted with its notice. Dicklesworthstone repositories carry a rider against Anthropic and OpenAI: take ideas only.

## Owner's machine

- Secrets stay out of the repo, notes and logs. Scan the diff for the OpenRouter key prefix before a commit; a fake key in a test is built from parts.
- Installs, global npm packages and downloads wait for the owner's word.
- Code under test or in a script writes only to throwaway homes, never `~/.config/seatwork`, `~/.paseo`, `~/.claude` or `~/.codex`. One exception: a spending eval run's Claude seat signs in through `~/.claude`, as a real seat does, and keeps no session there.
- The owner's files go to the Trash, never a hard delete.
- Commit, push or open a pull request when the owner asks.
