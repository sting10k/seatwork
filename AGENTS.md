# Working on this repo

A Paseo plugin that runs a room of coding agents. This file is for an agent changing the plugin; what seats read lives in `plugin/room/`.

## What the design serves

The room exists so that each seat's attention goes to what changes its next move, at the moment it can act on it. Attention, not tokens or time, is what the room spends most carefully, and every change to the plugin is judged by what it does to it.

- Every wake, mail, gate line and timeline line costs its reader attention. A false or repeated one costs twice: the reader spends a turn on it, then passes it up or down the tree as if it were true. Make the room's signals true and few before making them richer.
- The Supervisor exists to turn a Lead's attention to what matters while its word can still change the Lead's next move, and stays quiet while the work goes as planned. Which moments those are is read from the work at hand, not fixed in a list: a rule that names them freezes one guess. A timeline or mail change is judged by whether it brings the Supervisor what it needs to see such a moment as the work happens, and nothing else.
- A seat's attention goes to the work, not to a shape code parses. Code reads no prose a seat writes: what the room needs comes as a tool argument, checked at the call, or from facts the room holds. A word code compares is written once in `shared/` and reaches a prompt by `{{placeholder}}`. A Peer, which knows nothing of the room, writes prose for its Lead only.
- Mail waits for the reader's turn to end; a word its sender marks for now, to one seat below it, is read at the reader's next tool call; only a STOP ends a turn.
- The room's code calls no model of its own: seats are the only models the room runs, but for the one turn of a CLI that reads a waiting seat's quota and judges nothing, on the owner's word (`quota.probe` in `shared/harnesses.json`). A call from code to a classifier, judge or decision model is added only on the owner's word, with its failure path, cost and accuracy measured against the rule it would replace; the last one is kept at tag `jev-last` with `research/2026-11-01/decision-model.md`.
- A finding from a live run, a seat or an agent is checked against the role files and this section before it becomes a change: what looks like a defect may be the design working.

## Branches

- `dev/main` is where the plugin is changed, tested and evaluated; pull requests go to it.
- `main` holds releases only, made from `dev/main` by `node scripts/release.cjs` (usage: its head comment). Nothing is edited or merged on `main` by hand, and `main` is never merged back.

## Paseo fork

From 2.0.0 the plugin runs only on the owner's fork of Paseo, where the plugin API gets what the room needs instead of the room working around it.

- The fork is `github.com/nghiant0704/paseo`, cloned on each machine that runs the room (on Linux at `~/projects/seatwork-paseo`), remotes `origin` and `upstream` (`getpaseo/paseo`). Its stack of seams on an upstream release tag is a branch `seatwork-<minor>`, the one the newest release tag is on (`git branch -r --contains <tag>`); its `SEATWORK.md` lists each seam, the upstream files it touches and why upstream alone does not give it.
- A seam is additive and shaped for any plugin, so that it could go upstream as a pull request; nothing is sent upstream but on the owner's word, and one upstream takes on its own leaves the stack. Logic sits in new files; upstream files get a call, a field or a schema entry; a provider file is edited only where what a seam carries lives in that provider alone, and SEATWORK.md says why for each. What upstream's own routes already carry stays off the stack.
- Each seam has an id (`S1`…) the daemon advertises to plugins. The plugin checks the ids it needs, never a version number.
- The seams, what each carries and why: the fork's `SEATWORK.md` (the ids: `packages/server/src/server/plugins/seams.ts`). Which the room needs: `shared/seams.json` and each ACP profile's `seams` in `shared/acp-agents.json`; it calls them only from `server/paseo/`.
- What upstream's own routes carry, and what a plugin reload does: `SEATWORK.md`, "What the fork leaves to upstream". A source that does not build leaves the plugin down until a good one is reloaded (`scripts/hotpatch.cjs --rollback`). Nothing holds Paseo's events, hooks or calls while no instance runs, nor gives a seat in a turn the new tools, so the plugin is reloaded only when no seat is in a turn; the one exception is a hot patch `--while-busy`, which refuses unless both releases say in `shared/capabilities.json` that they take the turns that end meanwhile, and what else the gap loses (a seat created, a tool called) stays lost (`busyRefusals` in `scripts/hotpatch/plan.cjs`).
- Paseo's orchestration skills are the owner's choice in Paseo's settings: the room writes no skill selection, and no seat is offered them.
- Only the daemon is forked: the official Paseo app is the client, at the floor `requirements.app` names in `plugin/paseo-plugin.json` or later (the switch's `MIN_APP` is held to it by test), whose plugin kit gives the Seatwork screens every call they make (among them the subscription by which they follow the room, the composer's pill item, and an action with its shortcut); below it, an app that reads that floor refuses the screens with its own message, and one too old to read it loads them and they fail. A release is the tag `v<upstream>-sw.<n>` (`git tag -l 'v*-sw.*' --sort=-v:refname` lists them; semver ranks it below the upstream release, which is why nothing compares versions). Its daemon is packed, as upstream packs Paseo's, into npm tarballs held by a GitHub release, one archive of them with their sums among its files, not published on npm (the repository: `RELEASES` in `scripts/switch/plan.cjs`; the packing: that repository's `package.yml` workflow on its `ci` branch, run by hand at the tag's commit). It runs from a daemon tree of its own, the npm install of those tarballs with the machine's install node, which `node scripts/switch.cjs tree <tag> --machine <name>` makes (the recipe and its checks: `treePlan` in `scripts/switch/plan.cjs`; the layout a tree is read in: `LAYOUTS`). A clone where fork commits are made keeps the full install, because the fork's pre-commit typecheck covers every workspace. A machine moves to a fork tag's tree, and its plugin to a release or a candidate (built and packed as the hot patch builds one), by `node scripts/switch.cjs <tag> --machine <name>` (usage: its head comment); a packed tree runs only on the node it was installed with, which its facts file names (the PC's shim is turned to it from the node the shim names, Linux's start is read for it, and the checks after a start read the node the daemon's processes run from: `nodeRefusals`, `shimNodes` and `judge` in `scripts/switch/plan.cjs`). A release that lays a provider option only a newer fork tag takes, under a seam id the older tag advertises too, reaches a machine only after its daemon has moved to that tag (a switch moves both in one stop, a hot patch the plugin alone): an older daemon refuses the option when a seat is created, or takes it and does nothing, by how strictly it checks that provider's options, and the room cannot tell which. Going back to the official npm package is by hand: `README.md`, "Install", the way back to upstream Paseo.
- A new upstream release: rebase the stack onto its tag (`rerere` on), on its minor's `seatwork-<minor>`, a new one for a new minor. The candidate is installed, built and tested, and the plugin's suite run against it, as `maintainer/playbooks/release.md`, "How a fork candidate is built and tested", says; then tag, and pack the tag's release.

## Layout

| Path | Holds |
|---|---|
| `plugin/server/` | The districts, among them `room` (the running room: it wires the others and answers the seats' tool calls), `coordination` (mail), `work` (follow-ups and worktrees), `hook` (the room's hook on seats), `acceptance` (the record of work handed in), `knowledge`, `operations`, `orchestration`, `timeline`. `paseo/` is the only code that talks to Paseo. |
| `plugin/shared/` | Tables the code imports: `workflow.json` (roles, routes, spawn), `tools.json`, `signals.json`, `settings.json`, `harnesses.json` and `acp-agents.json` (what the room does by agent CLI)… |
| `plugin/paseo/` | A machine's policy, seats and profiles, written into `~/.config/seatwork` at setup |
| `plugin/room/` | What seats read, among them `harness/`, `roles/`, `specs/`, `skills/`, `models.json`, and `sql/` migrations. Copied whole to `~/.config/seatwork/room/` |
| `evals/` | Eval cases and runners: on `dev/main` only |
| `scripts/release.cjs` | Makes a release on `main` (and with `--pack <dir>` emits a deterministic release `.tar.gz` + `.sha256`): like every script, on `dev/main` only |
| `maintainer/` | The Maintainer's kit, start at `ROLE.md`: the owner's rules, playbooks, the fixed scenario and measure scripts, map and ledger: on `dev/main` only |
| `scripts/hotpatch.cjs` | Packs, verifies and installs a candidate or release under `<root>/releases/<id>` behind `<root>/current` on the running rooms, promotes byte-identical candidates to `main`, and rolls back (usage: its head comment; the machines: a private file shaped as `scripts/hotpatch/machines.example.json`) |
| `scripts/switch.cjs` | Moves one machine's daemon to a fork tag's tree and its packed plugin pointer to a release or a candidate, in one stop (usage: its head comment) |
| `research/` | Notes, gitignored |

## Checks

In `plugin/`: `npm test`, `npm run typecheck`, `npm run format`, then `git diff --check`.

Push every check to the lowest layer that can hold it — types and data shapes, static analysis (`tsc`, `posttypecheck`, import boundaries), boundary tests, runtime invariants, and a fast deterministic feedback loop — before adding a prompt rule or an extra review round.

## Code

- Paseo compiles the plugin with esbuild and loads only imports under `client/`, `server/` and `shared/`; `shared/` imports no file outside `shared/`. A JSON file the code imports sits in `shared/`.
- The plugin has no npm runtime dependency: Paseo would have to install it on the user's machine. SQLite is `node:sqlite`.
- Roles are data. Code asks `shared/workflow.json` for a trait, route or spawn rule and never compares a role name, so the hierarchy can be swapped.
- Harnesses are data too. A seat runs on Claude, Codex, Pi or OpenCode, Paseo's own providers, or on an ACP agent through Paseo's generic ACP provider. A value that differs by CLI is a row of a table keyed by the CLI: `shared/harnesses.json` holds the built-in CLIs and each one's capabilities, and the other tables that differ by CLI (in `shared/`, in `room/models.json`, in a machine's policy) are read by the seat's CLI. An ACP agent is a profile of data in `shared/acp-agents.json`, a seat on it the provider `<agent>-<role>`. Code asks the row and never compares an ACP agent's name; it names a built-in CLI only at the step to the code that writes that CLI's own files (its configuration, its extension, its provider entry), which no table can hold.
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

## Documents

- The code is the single source of truth: the source, the data it imports, the scripts, their tests and git. A document states no fact they hold (a structure, a name, a path, a default, a limit, a list, a script's steps): it points to the place, or the fact reaches its reader rendered from it (a `{{placeholder}}`) or bound to it by a test.
- A document keeps what code cannot hold: why (a purpose, a decision and its reason, the owner's words), how to work (a rule, a method), and what was measured or happened, with its date.
- A reference document names no tag, version, commit, count or size a command prints: it gives the command. It says no "currently", "yet" or "never": what happened goes to the ledger.
- A fact has one home; other documents point to it. Where a document and the code disagree the code stands, and the document is mended in the same change.
- Create no per-module or per-task `README.md` or auxiliary Markdown document unless asked. Add no Markdown- or prose-parsing test gate, table validator or hash-in-doc check: test code, schemas, CLI and data directly. Spend no review round on Markdown wording; flag documents only for factual errors or boundary/security leaks.
- A seat cannot read the code, so its pages say what it needs; a word, a number or a list the code holds reaches them by a placeholder or is bound by `test/prompt-contract.test.ts`.
- A change that removes or renames a mechanism searches the documents, `room/` and the data's comments for its words.

## Tests

- Run them only through `npm test`. `test/isolate.cjs` sets throwaway homes before any module loads, because `server/paths.ts` reads the environment on import.
- After touching test support, prove the real homes untouched: touch a marker, run the suite, and `find ~/.config/seatwork ~/.paseo/config.json -newer <marker>` prints nothing.
- A new test protects a named claim and is seen red with that claim broken: a fix's test against the code before the fix; a new behaviour's test by breaking, alone, each condition the change rests on. A test a newer one supersedes is deleted.
- A test is judged by `plugin/room/skills/peer/test-audit/SKILL.md` (with its `references/audit.md`). In short:
  - no production API, option, state or branch whose only consumer is a test;
  - no test of a removed name;
  - no lock on private call order, labels or report prose;
  - outcomes are tested at the boundary that owns them;
  - a fixture that models the runtime beside it proves only itself.
- The same rule holds for tests in the Paseo fork.

## Room prompts and skills

- Code enforces, prompts inform. A prompt carries room facts and lines of authority; a rule the code enforces gets one line or none.
- A model's mistake is evidence to investigate. Fix it at the earliest source of the ambiguity, in code where possible, before adding a sentence.
- A skill answers a failure seen in a real run. Start from a proven base, keep its license in `room/skills/NOTICE.md`, and write judgment, not steps.
- A changed page or tool text costs each open seat a cache write when it reaches it (when the room lays a prompt again: `server/room/reloads.ts`): change what seats read for a reason worth that price, and a release's changes together.
- HQ lives on: the room never archives it, and it compacts like any Claude seat. A change to `room/harness/room.md` or `room/roles/hq.md` reaches it by archiving it: after the plugin reload, archive HQ, and the room starts a fresh one within about ten minutes. Supervisors in their own workspaces are detached from it, not archived.
- `{{placeholders}}` come from `room/models.json` and the policy's `room.params`. `test/prompt-contract.test.ts` checks that every prompt renders and names only real tools, skills and specs.
- MIT or Apache text may be adapted with its notice. Dicklesworthstone repositories carry a rider against Anthropic and OpenAI: take ideas only.

## Owner's machine

- Secrets stay out of the repo, notes and logs. Scan the diff for the OpenRouter key prefix before a commit; a fake key in a test is built from parts.
- Installs, global npm packages and downloads wait for the owner's word.
- Code under test or in a script writes only to throwaway homes, never `~/.config/seatwork`, `~/.paseo`, `~/.claude` or `~/.codex`. One exception: a spending eval run's Claude seat signs in through `~/.claude`, as a real seat does, and keeps no session there.
- The owner's files go to the Trash, never a hard delete.
- Commit, push or open a pull request when the owner asks.
