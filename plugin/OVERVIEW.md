Seatwork turns Paseo into a room of coding agents that work as a small organization. You talk to one seat. It splits the work, hands it to other seats, and reports back with what was done and what still needs you.

## Roles

| Role | Where | Does | Never |
|---|---|---|---|
| HQ | the `hq-seatwork` project | Knows every project, adds one, runs the room: incidents, spend, the settings it may tune | Starts Leads or Peers |
| Supervisor | one per project | Starts a Lead for each request in the project's own workspace, apart from its own, or a Peer when you ask for one, and judges that Peer's work; watches how the work goes, proposes the smallest correction, brings you the decisions that are yours, reads code when you ask | Decides for the project or writes code |
| Lead | one per request | Plans, opens Peers, integrates, accepts or sends work back | Writes code |
| Peer | one per task | One outcome in one scope. A spec in its title (`search`, `scout`, `review`, `arch`) makes it answer a question or judge a candidate, a plan or a design instead | Widens its own task |
| Scribe | one per project, started by the room | Reads each Lead's turn and the mail around it and tells the project's timeline in a few checked lines; with `timeline.mode` on, a line that shows the work going other than its Lead said wakes the Supervisor and the rest reach it as a digest (as shipped, `shadow`, they are only kept). Runs on Claude Code or Codex | Writes anything |

The room is built around attention: each seat should see what changes its next move, when it can act on it, and little else. Mail waits for a turn to end unless marked for now, routine progress wakes nobody, and the Supervisor speaks up while its word can still change a Lead's next move, not while the work goes as planned.

## How it works

Each role is a Paseo provider named after the agent CLI and the role, for example `claude-lead` or `codex-peer`. You open a seat on a role's profile in the app; a seat opens one under it with the room's tool `seatwork_open`, naming the role, a spec, the row of the model table, a title and the brief, and the room fills the model, thinking, mode, parent and workspace. When an agent is created on one, the plugin gives it the room's prompt, its role's prompt and skills, the project's law (with the policy's `knowledge.decisions` on, a Supervisor and a Lead also the decisions in force, the project's purpose and what done looks like first, given again to an open seat when one is recorded), and the room's tools. Seats write to each other by mail along the tree, and mail is delivered between turns. A Peer is told nothing of the room: it gets its agent CLI's own prompt with a short role page, the project's law and the owner's instruction files, but no room law, no room or Paseo tools and no MCP server its creator passed on (only those the policy gives its role), and its Lead's mail as plain words, so it answers its Lead as it would a person; each of its turns goes up as a reply its Lead reads and judges.

The room checks the work in code, not by asking seats to behave:
- no code reads a seat's shell commands or file writes: what refuses a call is its agent CLI's own deny rules, which the room lays for nested agent CLIs, Paseo's acting commands and, on Claude, Paseo's key files; the room's hook only carries the room's own lines into a seat's turn and refuses Codex's question tool, whose question nobody would see;
- Peers that write at the same time get a git worktree each, which Paseo makes where it keeps its worktrees, on the branch `seatwork/<name>` (`seatwork_worktree` `do: "make"`), and are opened in its workspace (`seatwork_open` with its `worktree`); one Peer writing at a time, and Peers that write nothing, share the Lead's tree. This is the Lead's guidance: the room makes no worktree by itself and refuses no second writer in a tree. `do: "done"` lets it go once its work is merged, and a seat's DONE names each one still there;
- what is left when a run ends is a follow-up in the project's list (`seatwork_followups`), kept until a Lead or Supervisor closes it, or you do in the workspace's Follow-ups tab, which shows the list;
- a project can have a daily spend cap.

A seat does not run on your personal agent setup. Claude seats use your sign-in with personal settings switched off. Codex, Pi and OpenCode seats each get a home of their own, built from yours with plugins, MCP servers and memory left out. The MCP servers a role's seats should have are listed in the policy's `mcp`; each seat, a Peer included, is given them every time Paseo opens its session, so a change reaches an open seat at its next opening. A value a server takes as an environment variable or header is named there by the variable in Paseo's environment that holds it, and read from there by the room; a server's args and url are passed as written, so a key goes in neither, and a url with a user or password is refused. Paseo saves none of them with a seat: one an earlier version of the plugin created keeps the servers saved with it then, values included, in Paseo's record of it, and is given only those of its role it did not save. A role gets at most 8 servers of the first 32 names it lists; a server missing, malformed, named seatwork or paseo, or whose variable is not set, is left out and told in the room's log.

## Setup

Press Seatwork at the top of Paseo's sidebar, choose what each role runs on, and press Init. Press Apply after changing a choice. Init creates the room's folder (`~/.config/seatwork`), the seats and four profiles in Paseo, and the `hq-seatwork` project. Open HQ there to add a project: it asks for the project's law and purpose, then opens its Supervisor with the purpose in its brief (and records it as a project decision while decisions are on).

- The Seatwork fork of Paseo's daemon, `v0.16.0-sw.1` or later, on macOS, Linux or Windows; the screen names the fork's seams a daemon lacks. On Windows, turn on Developer Mode (Settings > System > For developers), which lets the room link folders; seats there run on Claude Code or Codex, and a Codex seat needs Git for Windows on PATH.
- The Paseo app 0.16 or later, whose plugin kit lets the Seatwork screens follow the room as it changes: an older app does not load them.
- At least one of Claude Code, Codex, Pi (0.99 or later) or OpenCode, signed in. The screen lists what it finds on the host.
- Paseo's own tools for agents must be on. This is Paseo's default.

"Remove the room" on the same screen undoes Init, once every seat of a project is archived (it archives HQ itself): it takes the seats and profiles out of Paseo, gives back the daemon switches Init set, and moves the room's folder aside, kept for 30 days. Removing the plugin does the same by itself and puts the room's folder in the Trash. The room's own project leaves Paseo first, as Paseo's watch of it would keep the folder from moving on Windows. When the folder cannot move, because a program still holds a file in it, nothing else is taken out, the room's project comes back, and the screen names what is held. When Paseo lacks a seat or profile of the room's, the screen says so, and Apply puts it back.

## What you can set

| What | Where |
|---|---|
| The agent CLI, model and thinking level of each role. A Peer has several models, each under a name with a line on what it is for; the Lead reads them and picks. | Models, on the Seatwork screen. A project can have its own table under Models for this project. |
| A sound when a seat waits on you | Chime, on the same screen |
| Instructions seats read, on every agent CLI: for every role, or a role's own. Your own CLAUDE.md or AGENTS.md reaches no seat unless you list it. A Peer reads them too and is told nothing of the room, so write them as plain instructions that name no room, seat or mail. | `~/.config/seatwork/AGENTS.md`; `room.instructions` in the policy lists more files, as one list or by role: `{"all": [...], "lead": [...]}`. A project's `project.json` in its home, `~/.config/seatwork/projects/<name>/`, lists its own the same way, its paths in the project; its seats read them after the room's. |
| How strict a project is about tests. A compiler or language project might ask that every change of behaviour comes with a test seen failing first; a game, that its pure logic has tests and its visuals are accepted by screenshots and a play-through. | The project's law, or its instruction files |
| The language seats write in for you (the room's records and mail between seats stay English) | `room.params.ownerLanguage` in `~/.config/seatwork/policy.json` |
| Whether seats record and follow the decisions people make (a project's purpose, what done looks like, rules for the work); off as shipped | `knowledge.decisions` in `~/.config/seatwork/policy.json`, read at the room's start |
| Whether the timeline wakes and sends digests to the Supervisor; `shadow` as shipped keeps its lines only | `timeline.mode` in the policy: `off`, `shadow` or `on` |
| A project's daily spend cap | `~/.config/seatwork/policy.json`. What you change there stays through Apply and plugin updates; a key you leave alone takes the new version's value. |

## What it touches

- Paseo's daemon config: the room's providers and profiles, the switch that gives agents Paseo's tools, the daemon-wide switches (browser tools, terminal agent hooks, dictation and voice mode off), and, where its policy says so, the Paseo tools and mode of the owner's own agents, all through Paseo's own config calls. Remove gives each back while it still holds the room's value. Paseo's orchestration skills are left as the owner set them; the Seatwork screen says when they are on.
- A local server on `127.0.0.1` that the room's hook calls; the room's tools come with Paseo's own.
- For each registered project, a home in the room's folder, `projects/<name>/`: its `project.json` (its own model table and instruction files), law, long review reports, rotation handoffs, and the stores of its mail, work, record and timeline. Nothing is written into a project's repository, and the room's law tells a seat to write nothing in the room's folder but its scratch, a reviewer's long reports, and HQ's own folder.
- The room's folder: the room's files, logs, the mail of seats outside a project, and the copies of your agent CLI config. It is readable by your user only. Logs and what seats leave behind go after three days; finished mail, the operations log, the timeline and closed follow-ups after thirty; the record of turns and mail after `knowledge.keepDays`, sixty as shipped.

## Limits

- The room's prompts, skills and stored data are in English.
- Beyond Claude Code, Codex, Pi and OpenCode, an agent Paseo runs through its ACP provider holds a seat only by a profile of the room's (`shared/acp-agents.json`); the room ships one, Antigravity's (`agy acp`), never run with a seat through Paseo yet. Copilot and other ACP agents have none.
- A seat is billed however its agent CLI is billed. Spend is capped per project only where a cap is set.
