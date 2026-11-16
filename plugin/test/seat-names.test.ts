import { PROJECT } from "./support/room";
import assert from "node:assert/strict";
import { test } from "node:test";
import pool from "../shared/names.json";
import { drawName, shownTitle } from "../server/orchestration/names";
import { pluginRoom } from "./support/plugin";
import { projectFolder } from "./support/seats";

const room = pluginRoom(["claude-hq", "claude-supervisor", "claude-lead", "claude-peer"]);
const { agents, seat, turnEnds, rotatable, restart, shownAs } = room;

/** What the app shows for a seat: its title, and the spec the room labelled it with. */
const shown = (id: string) => ({
  title: shownAs(id).title,
  label: shownAs(id).labels["seatwork.spec"] ?? null,
});

/** The name a shown title opens with. */
const nameIn = (title: string) => title.split(" - ")[0];

test("a Lead and its Peers each draw a name no other seat of their project holds, shown before at most six words of their task; a Supervisor keeps its title", async () => {
  const supervisor = await seat("sup-names", "claude-supervisor", null, "[Supervisor] names");
  const lead = await seat("lead-names", "claude-lead", supervisor.agent.id, "[Lead] Build the parser for hours");
  await seat(
    "peer-names-r",
    "claude-peer",
    lead.agent.id,
    "[Peer:review] Review the parser change for the hours format",
    PROJECT,
    "review",
  );
  const writer = await seat("peer-names-w", "claude-peer", lead.agent.id, "[Peer] Write");
  assert.deepEqual(shown("sup-names"), { title: "[Supervisor] names", label: null });
  const [l, r, w] = ["lead-names", "peer-names-r", "peer-names-w"].map((id) => shown(id));
  assert.match(l.title, /^\w+ - Build the parser for hours$/);
  assert.match(r.title, /^\w+ - Review the parser change for the$/);
  assert.equal(r.label, "review");
  assert.deepEqual(w, { title: `${nameIn(w.title)} - Write`, label: null });
  const names = [l, r, w].map((one) => nameIn(one.title));
  for (const name of names) assert.ok(pool.names.includes(name), name);
  assert.equal(new Set(names).size, 3);

  // a seat is mailed by its name
  await lead.mail({
    to: names[2],
    subject: "the hours format",
    body: "Hours are HH:MM.",
    needs: "nothing",
  });
  assert.match(writer.inbox.join("\n"), /Hours are HH:MM/);
});

test("a reviewer the app shows by its name and task alone still reports as a reviewer, also after the room starts again", async () => {
  const lead = await seat("lead-shown", "claude-lead", null, "[Lead] stream");
  const reviewer = await seat("peer-shown", "claude-peer", lead.agent.id, "[Peer:review] abc1", PROJECT, "review");
  reviewer.agent.title = shown("peer-shown").title;
  await turnEnds(reviewer, "ACCEPTABLE: holds");
  assert.match(lead.inbox.at(-1)!, /subject="REVIEW from peer \w+ - abc1"/);
  await restart();
  await turnEnds(reviewer, "NOT YET: one case");
  assert.match(lead.inbox.at(-1)!, /subject="REVIEW from peer \w+ - abc1"/);
});

test("a rotated Lead's successor keeps its name", async () => {
  const supervisor = await seat("sup-turn", "claude-supervisor", null, "[Supervisor] turn");
  const lead = await seat("lead-turn", "claude-lead", supervisor.agent.id, "[Lead] Port the store", PROJECT);
  const successor = rotatable(lead, "lead-turn-2", PROJECT);
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });
  await turnEnds(lead, "HANDOFF\nCURRENT TASK: the store\nPROGRESS: half of it\nBLOCKERS: none");
  assert.ok(successor(), "the successor started");
  const name = nameIn(shown("lead-turn").title);
  assert.equal(shown("lead-turn-2").title, `${name} - Port the store (2)`);
});

test("a name a closed seat of the project held is not drawn again (livewin213 Noether c75336c0 / 6d0c46e9)", async (t) => {
  const project = projectFolder("names-closed");
  // the draw takes the first free name, so the name the closed seat freed would come first
  t.mock.method(Math, "random", () => 0);
  await seat("lead-closed", "claude-lead", null, "[Lead] First", project);
  const first = nameIn(shown("lead-closed").title);
  Object.assign(agents["lead-closed"], {
    current: () => ({ status: "idle", archivedAt: "2026-10-01T00:00:00Z" }),
  });
  await seat("lead-after", "claude-lead", null, "[Lead] Second", project);
  assert.notEqual(nameIn(shown("lead-after").title), first);
});

test("once every name is held, a seat draws a name with the lowest number that frees one", () => {
  const all = new Set(pool.names);
  assert.match(drawName(all), /^\w+ 2$/);
  const twice = new Set([...pool.names, ...pool.names.map((name) => `${name} 2`)]);
  assert.match(drawName(twice), /^\w+ 3$/);
  const one = pool.names.slice(1);
  assert.equal(drawName(new Set(one)), pool.names[0]);
});

test("a shown title is the name, then the task's words without its tag, on one line, six words at most", () => {
  assert.equal(shownTitle("Curie", "[Peer:review]"), "Curie");
  assert.equal(shownTitle("Curie", null), "Curie");
  assert.equal(shownTitle("Curie", "  [Lead]  Fix\nthe   store  "), "Curie - Fix the store");
  assert.equal(shownTitle("Curie", "one two three four five six seven"), "Curie - one two three four five six");
});
