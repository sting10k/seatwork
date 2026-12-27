# seatwork

Seatwork is a plugin for [Paseo](https://paseo.sh). It runs several coding
agents as one team. You talk to one agent. It splits the work, hands the
parts to other agents, checks what comes back and reports to you.

```text
You ── daily work ──▶ Supervisor     one per project
 │                        │
 │                      Lead         one per request
 │                        └─ Peer    one per task
 │
 └── management ───▶ HQ              one for all projects
```

| Role | What it does |
|---|---|
| **Supervisor** | Hands your request to a Lead, in the project's own workspace, apart from the Supervisor's, or to a Peer when you ask for one; watches how the work goes and proposes the smallest correction. Brings you the decisions that are yours. Writes no code, and reads it only when you ask. |
| **Lead** | Owns one request: plans, briefs Peers, integrates, accepts or sends work back. Writes no code. |
| **Peer** | Does one task inside the scope its brief names. A spec in its title (`search`, `scout`, `review`, `arch`) makes it answer a question or judge a candidate, a plan or a design instead. It knows nothing of the room: it takes its Lead for the person it works for. |
| **HQ** | Sees every project, adds new ones and runs the room: incidents, turn budgets, the settings it may tune. |
| **Scribe** | One per project, started by the room: reads each Lead's turn and the mail around it and tells the project's timeline in a few checked lines. With `timeline.mode` `on` in the policy, the lines reach the Supervisor as a digest, but for those a Lead's report still on its way to it tells, and an ask of a Lead's left unanswered past its time, or the narrator down, wakes it; as shipped (`shadow`) they are only kept. It writes nothing and runs on Claude Code or Codex. |

The room is built around attention: each seat should see what changes its
next move, when it can act on it, and little else. Mail waits for a turn to
end unless marked for now, routine progress wakes nobody, and the Supervisor
speaks up while its word can still change a Lead's next move, not while the
work goes as planned.

Each role runs on the agent CLI and model you choose: Claude Code, Codex, Pi
or OpenCode, or an ACP agent the room has a profile for (it ships one,
Antigravity's `agy acp`, offered on the Seatwork screen as the four CLIs are).

What the plugin adds to Paseo:

- **Roles.** Each agent gets the room's law, its role's prompt and skills,
  and the project's law; with `decisions.mode` on in the policy (off
  as shipped, and switched on the Seatwork screen), a Supervisor also gets the room's and the project's
  decisions in force and a Lead the project's, the project's purpose and
  what done looks like first; the workspace's Decisions tab shows them, yours
  apart from those a seat added, and lets you strike one. A Peer is told
  nothing of the room: it gets its agent CLI's own prompt, a short role page,
  the project's law and your instruction files, but none of the room's law
  or tools, so it takes its Lead for the person it works for.
- **Instructions.** Your instruction files are the room's `AGENTS.md` and
  what `room.instructions` in `~/.config/seatwork/policy.json` lists: one
  list for every role, or lists by role (`{"all": [...], "lead": [...]}`).
  A project's `project.json` in its home can list its own the same way,
  its paths in the project; its agents read them after the room's. A Peer
  reads them too, so write them as plain instructions that name no room,
  seat or mail.
- **Isolation.** An agent of the room does not load your personal skills,
  plugins, hooks, MCP servers or memory, nor your own instruction files:
  it reads the ones the room lists and its project's `AGENTS.md` files, as
  Codex does. A project's own `.claude/settings.json` and `.codex/` do
  reach its agents; the Seatwork screen warns of a key there that works
  against the room. An MCP server you want a role's
  agents to have goes in `mcp` of `~/.config/seatwork/policy.json`; a key
  it sends as a header or environment variable is named there by the
  environment variable that holds it. An agent of that role gets it the
  next time its session opens.
- **Mail.** Agents write to each other without interrupting a running turn.
  The plugin checks who may mail whom and who may create whom.
- **Checks in code.** A daily turn cap per project. No code reads an
  agent's commands: what refuses one is its agent CLI's own deny rules,
  which the room lays for nested agent CLIs, Paseo's acting commands and,
  on Claude, Paseo's key files. How
  strict a project is about tests is set by its own law or instruction
  files: a compiler might want a test seen failing before every change of
  behaviour, a game tests for its logic and screenshots and a
  play-through for its visuals.

## Install

You need the Seatwork fork of Paseo's daemon, on macOS, Linux or Windows,
and at least one of Claude Code, Codex, Pi (0.99 or later) and OpenCode,
signed in. Claude seats need Claude Code 2.1.267 or later: each starts with
its `--system-prompt-snapshot off`, so a changed prompt reaches the seat at its
next request, and an older Claude Code refuses that option and starts no seat.
On Windows, turn on Developer Mode (**Settings → System → For
developers**), which lets the room link folders; seats there run on Claude
Code or Codex, and a Codex seat needs Git for Windows on PATH.

The room runs only on the fork,
[github.com/sting10k/seatwork-paseo-fork](https://github.com/sting10k/seatwork-paseo-fork): its
plugin API gives the room what upstream Paseo's does not, and the
Seatwork screen names what an upstream daemon lacks. Only the daemon is
forked; the official Paseo app is the client. A fork release is the tag
`v<upstream>-sw.<n>`, the upstream release it is built on and its number
on top. Its daemon is packed as upstream packs Paseo's, as npm packages,
but not published on npm: the release `daemon-<upstream>-sw.<n>` of
[github.com/sting10k/seatwork-paseo-fork](https://github.com/sting10k/seatwork-paseo-fork/releases)
holds the packages' tarballs and a `SHA256SUMS` file, and the same files
in one archive, `daemon-<upstream>-sw.<n>.tar`, with its own SHA-256
file. This version of the plugin runs on a fork release whose seams the
Seatwork screen finds complete: the newest one, first on the releases
page. Its screens run on the Paseo app 0.20 or later: an older app
refuses them with a message of its own, or, older still, loads them and
they fail.

1. Download the release's archive and its SHA-256 file into a new folder
   of their own (here `~/paseo-fork-<version>`, `<version>` being the
   release's `<upstream>-sw.<n>`; on Windows a folder such as
   `C:\Users\<you>\paseo-fork-<version>`) from its page, or with GitHub's
   CLI, and check them:

   ```
   mkdir ~/paseo-fork-<version> && cd ~/paseo-fork-<version>
   gh release download daemon-<version> -R sting10k/seatwork-paseo-fork -p 'daemon-*'
   sha256sum -c daemon-<version>.tar.sha256
   tar -xf daemon-<version>.tar
   sha256sum -c SHA256SUMS
   ```

   On Windows, unpack it with the same `tar -xf`, and compare
   `Get-FileHash -Algorithm SHA256 <file>` of the archive, then of each
   tarball, with its line in the `.sha256` file and in `SHA256SUMS`.

2. Install the packages there, all of them in one command, with the Node
   that will run the daemon, leaving development packages out:

   ```
   npm install --omit=dev ./getpaseo-*.tgz
   ```

   On Windows name each `getpaseo-*.tgz` file of the folder instead of the
   pattern.

3. Stop the running daemon with the `paseo` you have, point `paseo` at the
   installed CLI, `<folder>/node_modules/@getpaseo/cli/bin/paseo`, and start
   the fork's daemon. A restart would not do: it keeps the running
   supervisor, which runs the daemon of the package it was started from. On
   macOS and Linux, replace the link npm made for `paseo` on your PATH:

   ```
   paseo daemon stop
   ln -sf <folder>/node_modules/@getpaseo/cli/bin/paseo "$(command -v paseo)"
   paseo daemon start
   ```

   On Windows, after the stop, put a `paseo.cmd` that runs
   `node <folder>\node_modules\@getpaseo\cli\bin\paseo %*` on PATH ahead of
   npm's; then `paseo daemon start`.

   The official Paseo app connects to the fork's daemon as to any daemon.
   The fork's daemon is not updated from npm: Paseo refuses to update a
   daemon that does not run from npm's global install. A newer release is a
   new folder installed the same way, then the same stop, link and start.

The way back to upstream Paseo is the same three steps: `paseo daemon
stop`, point `paseo` at the official package again (on macOS and Linux,
`ln -sf "$(npm root -g)/@getpaseo/cli/bin/paseo" "$(command -v paseo)"`; on
Windows, remove your `paseo.cmd` or run `npm install -g @getpaseo/cli`),
then `paseo daemon start`. Remove the room first: on upstream Paseo the room
neither runs nor can be removed.

With the fork running:

1. Pack a release archive (`seatwork-<id>.tar.gz` and `seatwork-<id>.tar.gz.sha256`,
   where `<id>` is `<version>-<pluginTree8>`) from a development checkout with
   `node scripts/release.cjs --pack <dir>` (or take the archive and `.sha256`
   file provided for that release). Verify the archive checksum, unpack it into
   `<root>/releases/<id>` (here `~/seatwork-plugin`; on Windows a folder such as
   `C:\Users\<you>\seatwork-plugin`), check `SHA256SUMS` inside it, and point
   `<root>/current` at `<root>/releases/<id>`:

   ```
   sha256sum -c seatwork-<id>.tar.gz.sha256
   mkdir -p ~/seatwork-plugin/releases/<id>
   tar -xzf seatwork-<id>.tar.gz -C ~/seatwork-plugin/releases/<id>
   (cd ~/seatwork-plugin/releases/<id> && sha256sum -c SHA256SUMS)
   ln -sfn releases/<id> ~/seatwork-plugin/current
   ```

   On Windows, verify `Get-FileHash -Algorithm SHA256` against the `.sha256`
   file and `SHA256SUMS`, unpack into `<root>\releases\<id>`, and create an
   NTFS directory junction `<root>\current` pointing to `<root>\releases\<id>`.

2. In Paseo open **Settings → Plugins**. Paste the full path of the stable
   `current` pointer into **Plugin source** (`/home/<you>/seatwork-plugin/current`;
   on Windows `C:\Users\<you>\seatwork-plugin\current`) and press **Install plugin**,
   or run `paseo plugin install ~/seatwork-plugin/current`. Paseo runs the plugin
   from that folder in place, copying nothing, and nothing in it needs
   installing or building. Nothing of the room is created yet.

3. Press **Seatwork**, now at the top of Paseo's sidebar. Choose what each
   role runs on, or keep the shipped choices.

4. Press **Init**. It creates the room's folder (`~/.config/seatwork`), the
   room's providers and four profiles in Paseo, and the `hq-seatwork`
   project.

That is the whole setup. Past the fork and the unpacked release, nothing is
left to run in a terminal.

To update, unpack and verify the new release archive into
`<root>/releases/<new-id>`, swap `<root>/current` to `releases/<new-id>` (on
Linux atomically via symlink rename; on Windows by replacing the NTFS junction),
and when no agent of the room is in a turn, run `paseo plugin reload seatwork`:
the room brings its files to the new version as it starts. A reload stops the
plugin first, and a seat in a turn would be left on the stopped plugin's tools
until its next prompt. `paseo plugin update` does not apply: it updates only
plugins Paseo fetched itself. Never remove the plugin to update it or to change
its source: removing it takes the room out of Paseo, as below.

To change a choice later, change it on the same screen and press **Apply**:
it reaches every project that has no models of its own, for the seats
opened from then on. A project gets models of its own on the same screen,
on its **Projects** tab. **Remove the room** undoes Init, once every seat of a
project is archived; the room's own HQ seat it archives itself. The room's seats,
profiles, the `hq-seatwork` project and the records of its archived seats
leave Paseo, the daemon-wide switches Init set go back to what they were,
and the room's folder is moved aside together with each project's home and
its seats' Claude sessions. That folder is kept for 30 days, then the plugin
deletes it.

Removing the plugin in **Settings → Plugins** does the same by itself,
leaving the archived seats' records in Paseo, then puts the room's folder
and any an earlier Remove set aside in the Trash. Either way, when the
room's folder cannot move because a program still holds a file in it or
watches a folder there, nothing is taken out and the room stays as it was.
When Paseo lacks a seat or profile of the room's, the screen says so, and
**Apply** puts it back. **Clean up now** on the Seatwork screen runs the
clean-up the room does on its own schedule.

After a plugin update or reload that changed `plugin/room/harness/room.md`
or `plugin/room/roles/hq.md`, archive the HQ seat: the room starts a fresh one within
about ten minutes, on the new prompt and without the old seat's history. A
project's Supervisor, in its own workspace, is detached from it, not
archived.

## First project

1. In the `hq-seatwork` project, open an agent on the **HQ Supervisor**
   profile and write "set up project X", naming its folder. It asks once
   for what only you know (the law's open questions, the project's purpose
   and what done looks like, a model table of its own), adds the folder to
   Paseo if it is not there yet, registers the project and opens its
   Supervisor with the purpose in its brief.
2. Talk to that Supervisor in your project's workspace, or open another on
   the **Supervisor** profile there, and say what you need. From the first
   registration on, a Supervisor, Lead or Peer opens only in a registered
   project.

## What it changes on your machine

- Paseo's config: the room's providers and profiles, and the switch that
  gives agents Paseo's tools.
- Switches for every agent on the machine, not only the room's: Paseo's
  browser tools and terminal agent hooks off, as Paseo ships them, and
  dictation and voice mode off (from the daemon's next restart). Paseo's
  orchestration skills stay as you set them in Paseo; no seat is offered
  them, and the Seatwork screen says when they are on.
  Your own Claude, Codex, Pi and OpenCode agents keep the Paseo tools you
  gave them and start in the mode you pick; the room's `policy.json` can
  keep them to the Paseo tools the room's roles use (`daemon.ownAgentTools`
  `roles`) and start them in the seats' mode (`daemon.ownAgentMode` `room`).
  Every seat starts without permission prompts: Claude in bypass, Codex in
  full access, OpenCode in build; you can switch a seat's mode after it
  starts. Init and Apply set these switches again;
  a plugin update sets each one that still holds the value the room set last,
  and leaves one you changed in Paseo since (Apply sets it). A switch the
  room's `policy.json` no longer sets is given back at that setup; Remove
  gives each one back while it still holds the value the room set last.
- A server on `127.0.0.1` that the room's hook calls (`mail.port` in the
  policy). The room's tools, mail among them, come with Paseo's own.
- `~/.config/seatwork`: logs, copies of your agent CLI config and each
  agent's temporary files, readable by your user only. Its `policy.json`
  holds the turn caps and the room's other settings:
  what you change there stays through Apply and plugin updates. Nothing
  there grows without end: logs and what seats leave behind go after three
  days; a closed seat's temporary files after six hours, or sooner while the
  volume has less free than `gc.scratchFreeFloorGiB` asks, but not while its
  hand-in waits for a verdict; finished mail, the operations log, the timeline and closed
  follow-ups after thirty; the record of every turn and mail after sixty
  (`knowledge.keepDays`), but your words in a turn that recorded a decision,
  or that holds a message it names, kept while it is in force.
- For each project you register, a home in
  `~/.config/seatwork/projects/<name>/`: its law, model table and
  instruction list (`project.json`), long review reports, rotation
  handoffs, and the stores of mail, work, record and timeline. The room
  writes nothing into a project's repository, and the room's law tells a
  seat to write nothing in the room's folder but its scratch, a reviewer
  its long reports and HQ its own folder.

The room's checks catch mistakes in the work. Nothing stops a command an
agent runs: every agent runs under your account.

## Working on the room

The repository's layout, the checks before a commit and how a release is
made: [AGENTS.md](AGENTS.md), "Layout", "Checks" and "Branches".

- The plugin builds against the fork's packages, pinned in
  `plugin/package.json` as the tarballs of one fork release. In `plugin/`,
  `npm ci`, then `npm run typecheck` and `npm test`, need no clone of the
  fork.
- The tests that hold the plugin to the daemon's own limits and option
  schemas need a daemon: set `SEATWORK_FORK` to a clone of
  [the fork](https://github.com/sting10k/seatwork-paseo-fork) at that
  release, built (`npm ci`, then `npm run build:server`), or to a daemon's
  folder Install made. Unset, they read the built server that sits beside
  the installed `@getpaseo/protocol`, as in a linked clone, and are skipped,
  saying so, where there is none. A daemon of another version fails them. A
  daemon's folder must match the pinned release whole, its `-sw.<n>` too; a
  clone's packages carry only the upstream version, so two fork releases on
  one upstream version cannot be told apart there: check out the right tag.
  The evals need the built clone.
- To try a fork candidate before its release, link its built packages for
  the moment: `npm install --no-save
  <fork>/packages/{plugin,protocol,client,relay}` in `plugin/`. Do not commit
  the links: once the candidate is tagged and packed, pin the new
  release's tarballs in `package.json`. `scripts/release.cjs` refuses a
  `node_modules` that is not what the lock pins; `npm ci` puts it back.
- To run the room from a `dev/main` clone instead of a packed release folder,
  install its `plugin` folder directly: `paseo plugin install <clone>/plugin`,
  then Init on the Seatwork screen. After an edit, when no seat is in a turn, run `paseo plugin reload seatwork`, then press
  **Apply**: it lays the room's files into `~/.config/seatwork` again. A reload
  stops the plugin before it builds the new source, so an edit that does not
  build leaves the room down until a reload of one that does.
- `main` holds releases only. The work, the tests and the evals are on the
  `dev/main` branch: `npm test` in `plugin/` there (Node 22.15 or later).
- Logs: `paseo plugin logs seatwork`.

## Sources

Forked from [github.com/sting9k/seatwork](https://github.com/sting9k/seatwork).

The video "Giáo án của Quỷ Vương", the Quỷ Vương Codex Room toolkit,
and vhlam.com on SLP and coding-agent anti-patterns. The room's skills
adapt openclaw, pstack, Codex and pi-herdsman; see
[plugin/room/skills/NOTICE.md](plugin/room/skills/NOTICE.md).
