---
name: onboard
description: "Brings a project into the room: its law, its model table, its purpose and its first Supervisor. Use when your Owner names a folder to bring in, or a project that seatwork_projects shows unregistered or without law; not for a project's first task."
---

# Onboard a project

Done when `seatwork_projects` shows the project registered with law yes, and one Supervisor is open for it. You write nothing in the project or in the room home yourself: `seatwork_register_project` adds it to the registry and writes its law into its home in the room home.

Only your Owner gives what the disk and Paseo do not hold: which folder, the law's open questions, the purpose, a model table of the project's own. Put all of it in one ask, each item with your recommendation; the rest is yours to do and report.

1. **Folder**: the project's seats open in a Paseo workspace on its folder. A folder `seatwork_projects` does not list yet is added to Paseo as a project when step 4 registers it by its absolute path, the room opening a workspace on it: say so in your report. The room adopts a folder that exists and never makes one: a folder that is not there, or several unregistered with none named, is the ask.
2. **Law**: standing rules every seat of the project obeys. Every line comes from the repository or your Owner's answer: another project's law is no template, and how seats split, place or run the work (worktrees, parallel writers) is the Lead's by its role. What the repository answers, you fill; the rest, and any line you think the project needs, is one numbered list of questions to your Owner, each with your recommendation:
   - where accepted work lands and whether anything may push (a Peer always commits its candidate, and its Lead accepts that commit);
   - compatibility: hard cut, or a window with a removal date;
   - how deep review goes, and what needs a person;
   - the test command, and any area seats must not touch.

   The law holds no repository state (what is committed, which branches exist, what is empty): that goes stale while the law stays. It names no room tool: how seats use the room's tools is the room's own law.

   Where `seatwork_projects` lists law presets, offer your Owner those that fit, by name and description; the law you write then holds only what the ones they take leave out.
3. **Models**: the room's table, or one of its own for this project. Its own → show the room's table (`ROOM_DIR/models.json`) as a short list, take the changes, pass only the differences in `models`. Never propose a change yourself.
4. `seatwork_register_project` with `path`, `name`, `law`, `lawPresets` where your Owner took any, and `models` when it has its own. Tell your Owner once: the project's table is `models` in `project.json` of its home, `ROOM_HOME/projects/<name>/`, beside its law; a seat on a model it does not list is refused.
5. **Purpose**: what the project is for and what done looks like, in your Owner's words, for its Supervisor's brief. A goal they did not state is theirs to give, not yours to draft.
6. **Supervisor**: `seatwork_open` with `role` `supervisor`, `project` the name it is registered under and that name as its `title` (the room writes the role before it), with what your Owner said of the project in its brief, its purpose and what done looks like among it. The room opens it in the project's workspace. Its prompt carries the project's law. It reports to your Owner in the app, not to you.
7. Report: registered, law, the purpose given or not, the Supervisor's id, and that the project is ready for its first request. Where `seatwork_register_project` answered that this registration turned the room's project guard on, say so once.
