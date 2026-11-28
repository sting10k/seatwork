import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { git, repoWith } from "./support/git";
import { pluginRoom } from "./support/plugin";
import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import { roomProjectDir } from "../server/orchestration/registry";

/** HQ's list of seats: every open seat of each project, by project and in trees, whoever opened it, whatever of the room's records cannot be read. */

const base = dirname(PROJECT);
const ALPHA = join(base, "alpha-src");
const BETA = join(base, "beta-src");
const DELTA = join(base, "delta-src");
const RING = join(base, "ring-src");
const DEEP = join(base, "deep-src");
const LATE = join(base, "late-src");
const TREE = `${ALPHA}-wt`;
const REGISTRY = join(ROOM_HOME, "projects.json");
const homes: Record<string, string> = {};

const { agents, call, context, seat, restart } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer", "codex-scribe"],
  {
    policy: (policy) => {
      policy.timeline.mode = "on";
    },
    before: () => {
      repoWith(ALPHA, { "README.md": "alpha\n" });
      repoWith(BETA, { "README.md": "beta\n" });
      rmSync(TREE, { recursive: true, force: true });
      git(ALPHA, "worktree", "add", "-q", "-b", "fix", TREE);
      homes.alpha = registerProject(ALPHA, "alpha");
      homes.beta = registerProject(BETA, "beta");
      homes.gamma = registerProject(join(base, "gamma-src"), "gamma");
    },
  },
);

/** The app archived the seat `id`: it lists it no more. */
function archive(id: string): void {
  const handle = agents[id] as { current(): object | null };
  const now = handle.current();
  Object.assign(handle, { current: () => ({ ...now, archivedAt: new Date().toISOString() }) });
}

/** A list of seats read back: each group's name over its seats, each as its depth and id. */
function groups(text: string): { name: string; seats: string[] }[] {
  const out: { name: string; seats: string[] }[] = [];
  for (const line of text.split("\n").slice(1)) {
    const head = /^(\S.*):$/.exec(line);
    if (head) {
      out.push({ name: head[1], seats: [] });
      continue;
    }
    const row = /^ {2}( *)- .*? · (\S+) · /.exec(line);
    assert.ok(row && out.length > 0, `a seat line under a project: ${line}`);
    out.at(-1)!.seats.push(`${row[1].length / 2} ${row[2]}`);
  }
  return out;
}

/** A project seat's own list read back: the id of each seat on it, at its depth. */
const listed = (text: string) =>
  text
    .split("\n")
    .slice(1)
    .flatMap((line) => {
      const row = /^( *)- .*? · (\S+) · /.exec(line);
      return row ? [`${row[1].length / 2} ${row[2]}`] : [];
    });

/** The seats HQ is shown, by group. */
const shownTo = async (hq: { call(name: string, args: object): Promise<string> }) =>
  groups(await hq.call("seatwork_seats", {}));

/** The projects the Room screen shows, each with its seats' ids. */
async function screen(): Promise<{ name: string; seats: string[] }[]> {
  const status = (await call("rpc room.status", {}, context)) as {
    projects: { name: string; seats: { agentId: string }[] }[];
  };
  return status.projects.map((project) => ({ name: project.name, seats: project.seats.map((row) => row.agentId) }));
}

let hq: Awaited<ReturnType<typeof seat>>;
let supB: Awaited<ReturnType<typeof seat>>;
test("HQ with no project seat open is told so", async () => {
  const old = await seat("hq-old", "claude-hq", null, "[HQ] room", roomProjectDir());
  assert.equal(await old.call("seatwork_seats", {}), "No project seat is open.");
});

test("HQ sees every open seat of each project, by project in the registry's order and in trees, whoever opened it, itself and empty projects left out", async () => {
  supB = await seat("sup-b", "claude-supervisor", "hq-old", "[Supervisor] beta", BETA);
  await seat("lead-b", "claude-lead", "sup-b", "[Lead] beta", BETA);
  archive("hq-old");
  hq = await seat("hq-now", "claude-hq", null, "[HQ] room", roomProjectDir());
  await seat("sup-a", "claude-supervisor", "hq-now", "[Supervisor] alpha", ALPHA);
  await seat("lead-a", "claude-lead", "sup-a", "[Lead] alpha", ALPHA);
  await seat("peer-a", "claude-peer", "lead-a", "[Peer] fix", TREE);
  await seat("lead-gone", "claude-lead", null, "[Lead] alpha", ALPHA);
  await seat("peer-orphan", "claude-peer", "lead-gone", "[Peer] alpha", ALPHA);
  archive("lead-gone");
  await seat("lead-solo", "claude-lead", null, "[Lead] beta", BETA);
  for (const name of ["alpha", "beta"]) {
    mkdirSync(join(homes[name], "timeline"), { recursive: true });
    await seat(`scribe-${name}`, "codex-scribe", null, `Scribe - ${name}`, join(homes[name], "timeline"));
  }
  const text = await hq.call("seatwork_seats", {});
  assert.deepEqual(groups(text), [
    { name: "alpha", seats: ["0 sup-a", "1 lead-a", "2 peer-a", "0 peer-orphan", "0 scribe-alpha"] },
    { name: "beta", seats: ["0 sup-b", "1 lead-b", "0 lead-solo", "0 scribe-beta"] },
  ]);
  assert.match(text, /^9 open project seats\b/, "its head counts them");
});

test("a project seat's own list is still the seats under it", async () => {
  const sup = await seat("sup-a2", "claude-supervisor", null, "[Supervisor] alpha", ALPHA);
  await seat("lead-a2", "claude-lead", "sup-a2", "[Lead] alpha", ALPHA);
  const text = await sup.call("seatwork_seats", {});
  assert.deepEqual(listed(text), ["0 lead-a2"]);
});

test("a seat of a project edited out of the registry is shown under unplaced, with the seats under it", async () => {
  repoWith(DELTA, { "README.md": "delta\n" });
  registerProject(DELTA, "delta");
  const file = readFileSync(REGISTRY, "utf8");
  try {
    await seat("sup-d", "claude-supervisor", null, "[Supervisor] delta", DELTA);
    await seat("lead-d", "claude-lead", "sup-d", "[Lead] delta", DELTA);
    const registry = JSON.parse(file) as { projects: { name: string }[] };
    writeFileSync(
      REGISTRY,
      JSON.stringify({ projects: registry.projects.filter((project) => project.name !== "delta") }),
    );
    const shown = await shownTo(hq);
    assert.deepEqual(shown.at(-1), { name: "unplaced", seats: ["0 sup-d", "1 lead-d"] });
    assert.ok(!shown.some((group) => group.name === "delta"));
  } finally {
    writeFileSync(REGISTRY, file);
  }
});

test("with projects.json unreadable or gone, HQ still sees each seat with the project fixed for it, by its folder's name, and a seat of none under unplaced", async () => {
  const file = readFileSync(REGISTRY, "utf8");
  const loose2 = join(base, "loose-two");
  mkdirSync(loose2, { recursive: true });
  rmSync(REGISTRY);
  try {
    await seat("lead-none", "claude-lead", null, "[Lead] none", loose2);
  } finally {
    writeFileSync(REGISTRY, file);
  }
  const alpha = ["0 sup-a", "1 lead-a", "2 peer-a", "0 peer-orphan", "0 scribe-alpha", "0 sup-a2", "1 lead-a2"];
  try {
    writeFileSync(REGISTRY, "{");
    const unread = await shownTo(hq);
    assert.deepEqual(
      unread.find((group) => group.name === "alpha-src"),
      { name: "alpha-src", seats: alpha },
      "the Supervisor, its Lead, the Lead's worktree Peer and the Scribe together",
    );
    assert.deepEqual(
      unread.find((group) => group.name === "unplaced"),
      { name: "unplaced", seats: ["0 lead-none"] },
    );
    rmSync(REGISTRY);
    const gone = await shownTo(hq);
    assert.deepEqual(gone.find((group) => group.name === "alpha-src")?.seats, alpha);
    assert.deepEqual(gone.find((group) => group.name === "loose-two")?.seats, ["0 lead-none"]);
    assert.ok(!gone.some((group) => group.name === "timeline" || group.name === "alpha-src-wt"));
  } finally {
    writeFileSync(REGISTRY, file);
  }
});

test("one project's damaged mail store hides no seat: HQ, a project seat and the Room screen still list both projects", async () => {
  const mail = join(homes.beta, "mail");
  assert.ok(!existsSync(join(mail, "mail.db")), "no mail of beta was written before");
  mkdirSync(join(mail, "mail.db"), { recursive: true });
  try {
    const shown = await shownTo(hq);
    assert.deepEqual(
      shown.filter((group) => group.name === "alpha" || group.name === "beta").map((group) => group.seats.length),
      [7, 4],
    );
    assert.deepEqual(listed(await supB.call("seatwork_seats", {})), ["0 lead-b"]);
    const projects = await screen();
    assert.deepEqual(
      projects.filter((group) => group.name === "alpha" || group.name === "beta").map((group) => group.name),
      ["alpha", "beta"],
    );
  } finally {
    rmSync(mail, { recursive: true, force: true });
  }
});

test("seats whose records name each other as Owner are each shown once, and a tree is cut below its seventeenth level, not shown again at the top", async () => {
  repoWith(RING, { "README.md": "ring\n" });
  repoWith(DEEP, { "README.md": "deep\n" });
  registerProject(RING, "ring");
  registerProject(DEEP, "deep");
  const ring = await seat("lead-ring-1", "claude-lead", null, "[Lead] ring", RING);
  await seat("lead-ring-2", "claude-lead", null, "[Lead] ring", RING);
  const deep = Array.from({ length: 18 }, (_, at) => `lead-deep-${at}`);
  for (const id of deep) await seat(id, "claude-lead", null, "[Lead] deep", DEEP);
  // the handovers file as a hand edit could leave it: a ring, and a chain eighteen seats long
  const file = join(ROOM_HOME, "mail", "adoptions.json");
  const kept = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Record<string, string>) : {};
  const chain = Object.fromEntries(deep.slice(1).map((id, at) => [id, deep[at]]));
  writeFileSync(
    file,
    JSON.stringify({ ...kept, ...chain, "lead-ring-1": "lead-ring-2", "lead-ring-2": "lead-ring-1" }),
  );
  await restart();
  const shown = await shownTo(hq);
  assert.deepEqual(shown.find((group) => group.name === "ring")?.seats, ["0 lead-ring-1", "1 lead-ring-2"]);
  assert.deepEqual(
    shown.find((group) => group.name === "deep")?.seats,
    deep.slice(0, 17).map((id, at) => `${at} ${id}`),
  );
  const projects = await screen();
  assert.deepEqual(projects.find((group) => group.name === "ring")?.seats, ["lead-ring-1", "lead-ring-2"]);
  assert.deepEqual(projects.find((group) => group.name === "deep")?.seats, deep);
  const own = await ring.call("seatwork_seats", {});
  assert.deepEqual(listed(own), ["0 lead-ring-2"], "a seat under itself is not listed again");
});

test("a seat handed over to an Owner opened after it is shown under that Owner, to HQ and on the Room screen", async () => {
  repoWith(LATE, { "README.md": "late\n" });
  registerProject(LATE, "late");
  await seat("lead-early", "claude-lead", null, "[Lead] late", LATE);
  const sup = await seat("sup-late", "claude-supervisor", null, "[Supervisor] late", LATE);
  await sup.adopt("lead-early");
  const shown = await shownTo(hq);
  assert.deepEqual(shown.find((group) => group.name === "late")?.seats, ["0 sup-late", "1 lead-early"]);
  const projects = await screen();
  assert.deepEqual(projects.find((group) => group.name === "late")?.seats, ["sup-late", "lead-early"]);
});
