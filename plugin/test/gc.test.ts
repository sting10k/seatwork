import { delivered } from "./support/mail";
import { closedSeats, scratchOf } from "./support/scratch";
import { hostOf, MAIL_CHARS, MAIL_POLICY, PROJECT, ROOM_HOME, shipSql } from "./support/room";
import assert from "node:assert/strict";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { mock, test } from "node:test";
import operations from "../shared/operations.json";
import { ACP_AGENTS, type AcpAgent } from "../shared/harness";
import { incidentOf } from "../server/operations/lines";
import {
  collectFiles,
  Collector,
  KEEP_LOG_DAYS,
  REVIEWS_SWEPT_MOST,
  seatsListed,
  sweepAcpLogs,
  sweepRuntimes,
  type DistrictRecords,
} from "../server/gc";
import { stamp } from "../server/stamp";
import { MailEngine } from "../server/coordination/engine";
import { MailStore } from "../server/coordination/store";
import { PROJECT_FILES, ROOM_REVIEWS, RUNTIMES_DIR } from "../server/paths";

shipSql();

const SWEEP = new AbortController().signal;

/** The app's config as the room laid it: a provider for each seat the room knows. */
const configOf = (engine: MailEngine) => ({
  get: async () => ({
    config: { providers: Object.fromEntries(engine.allSeats().map((seat) => [seat.provider, {}])) },
  }),
});

/** One GC pass over the seats `paseo` lists, on the app's config `paseo` gives or else the one the room laid. */
const pass = (
  paseo: object,
  engine: MailEngine,
  policy: object,
  log: (line: string) => void = () => {},
  districts: readonly DistrictRecords[] = [],
) =>
  new Collector(
    hostOf({ config: configOf(engine), ...paseo }),
    engine,
    policy as never,
    log,
    () => {},
    () => [],
    scratchOf(),
    undefined,
    undefined,
    districts,
  ).run();

test("GC archives a seat that is at rest, never one that waits on someone or went back to work", async () => {
  const longAgo = new Date(Date.now() - 72 * 3_600_000).toISOString();
  // what agents.list reported, and (when it differs) what the agent is by the time GC reaches it
  const seats: Record<string, { listed: object; now?: object }> = {
    idle: { listed: { status: "idle" } },
    closed: { listed: { status: "closed" } },
    error: { listed: { status: "error" } },
    "pending-permission": { listed: { status: "idle", pendingPermissions: [{ id: "p1" }] } },
    "woke-up": { listed: { status: "idle" }, now: { status: "running" } },
  };
  const archived: string[] = [];
  const paseo = {
    agents: {
      list: async () => ({
        entries: Object.entries(seats).map(([id, seat]) => ({ agent: { id, updatedAt: longAgo, ...seat.listed } })),
      }),
      ref: (id: string) => ({
        refresh: async () => {},
        current: () => ({ id, updatedAt: longAgo, ...(seats[id].now ?? seats[id].listed) }),
        archive: async () => void archived.push(id),
      }),
    },
  };
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, { mailChars: MAIL_CHARS });
  for (const agentId of Object.keys(seats))
    engine.rememberSeat({
      agentId,
      parentAgentId: null,
      role: "peer",
      provider: "claude-peer",
      title: null,
      project: null,
    });
  const policy = {
    everyMinutes: 10,
    idleHoursBeforeArchive: { peer: 48 },
    tellParent: false,
    runtimes: {},
  };

  await pass(paseo, engine, policy);

  assert.deepEqual(archived, ["idle", "closed", "error"]);
});

test("GC archives no seat for idling whose role's hours are 0 or not in the table, however long at rest, and archives one of a role with hours in the same pass", async () => {
  const longAgo = new Date(Date.now() - 365 * 24 * 3_600_000).toISOString();
  const roles: Record<string, string> = { "at-zero": "lead", "not-named": "supervisor", "with-hours": "peer" };
  const archived: string[] = [];
  const paseo = {
    agents: {
      list: async () => ({
        entries: Object.keys(roles).map((id) => ({ agent: { id, status: "idle", updatedAt: longAgo } })),
      }),
      ref: (id: string) => ({
        refresh: async () => {},
        current: () => ({ id, status: "idle", updatedAt: longAgo }),
        archive: async () => void archived.push(id),
      }),
    },
  };
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, { mailChars: MAIL_CHARS });
  for (const [agentId, role] of Object.entries(roles))
    engine.rememberSeat({ agentId, parentAgentId: null, role, provider: `claude-${role}`, title: null, project: null });
  const policy = { idleHoursBeforeArchive: { lead: 0, peer: 48 }, tellParent: false, runtimes: {} };

  await pass(paseo, engine, policy);

  assert.deepEqual(archived, ["with-hours"]);
});

const NOW = new Date(2026, 9, 20, 12, 0, 0);
const daysAgo = (days: number) => new Date(NOW.getTime() - days * 86_400_000).toISOString();
const lines = (file: string) =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { subject?: string; kind: string })
    : [];

test("GC's file sweep clears what the room left longer ago than it keeps it", async () => {
  // local skills taken out: kept as long as a folder set aside by Remove
  const removed = join(ROOM_HOME, "skills-local", "removed");
  for (const at of ["20260901-120000", "20261015-120000"])
    mkdirSync(join(removed, at, "peer", "flaky"), { recursive: true });

  const done = await collectFiles(ROOM_HOME, NOW, undefined, SWEEP);

  assert.deepEqual(readdirSync(removed), ["20261015-120000"]);
  assert.equal(done.length, 1);
  assert.deepEqual(await collectFiles(ROOM_HOME, NOW, undefined, SWEEP), [], "a second sweep found something to clear");
});

test("GC's file sweep ends the damaged files the room set aside, wherever it keeps one, after the keep of what is set aside, and nothing else", async () => {
  const folders = ["", "mail", "acceptance", join("projects", "swept", "mail")].map((name) => join(ROOM_HOME, name));
  const put = (name: string) => {
    for (const folder of folders) {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, name), "{ not json");
    }
  };
  const old = stamp(new Date(NOW.getTime() - 31 * 86_400_000));
  const kept = [
    `owed.json.corrupt-${stamp(new Date(NOW.getTime() - 29 * 86_400_000))}`,
    `notes.corrupt-${old}`,
    `owed.json.corrupt-${old}.txt`,
    "owed.json.corrupt-old",
  ];
  for (const name of [`owed.json.corrupt-${old}`, ...kept]) put(name);
  const done = await collectFiles(ROOM_HOME, NOW, undefined, SWEEP);
  for (const folder of folders)
    assert.deepEqual(
      readdirSync(folder).filter((name) => name.includes(".corrupt-")),
      [...kept].sort(),
      folder,
    );
  assert.equal(done.length, folders.length);
  for (const folder of folders) for (const name of kept) rmSync(join(folder, name));
});

test("GC clears what agent CLIs left in a seat's home once no seat of it is open, and only what the table names", async () => {
  const runtimes = join(ROOM_HOME, "runtimes-swept");
  const old = new Date(Date.now() - 8 * 86_400_000);
  const put = (path: string, aged = false) => {
    mkdirSync(join(runtimes, path, ".."), { recursive: true });
    writeFileSync(join(runtimes, path), "x");
    if (aged) utimesSync(join(runtimes, path), old, old);
  };
  for (const home of ["codex/lens", "codex/peer"]) {
    put(`${home}/.tmp/plugins/pack`);
    put(`${home}/tmp/scratch`);
    put(`${home}/config.toml`, true);
    put(`${home}/state_5.sqlite`, true);
    put(`${home}/sessions/2026/10/01/old.jsonl`, true);
    put(`${home}/sessions/2026/10/13/new.jsonl`);
    put(`${home}/archived_sessions/old.jsonl`, true);
  }
  // the owner's own sessions, shared into a seat's home by a link, are not the room's
  put("owner/kept.jsonl", true);
  mkdirSync(join(runtimes, "pi", "peer"), { recursive: true });
  symlinkSync(join(runtimes, "owner"), join(runtimes, "pi", "peer", "sessions"));
  const table = {
    codex: {
      rebuilt: [".tmp", "tmp", "../../owner", "/etc"],
      sessions: ["sessions", "archived_sessions", "config.toml"],
    },
    pi: { rebuilt: [], sessions: ["sessions"] },
  };

  const done = await sweepRuntimes(runtimes, () => new Set(["codex-peer"]), table, SWEEP);
  const left = (home: string) =>
    (readdirSync(join(runtimes, home), { recursive: true }) as string[])
      .filter((path) => statSync(join(runtimes, home, path)).isFile())
      .map((path) => path.split(sep).join("/"))
      .sort();
  // a home with no open seat: what the CLI makes again is gone, old session files are gone, the rest stays
  assert.deepEqual(left("codex/lens"), ["config.toml", "sessions/2026/10/13/new.jsonl", "state_5.sqlite"]);
  assert.ok(!existsSync(join(runtimes, "codex/lens/sessions/2026/10/01")));
  // a home with an open seat is left whole
  assert.equal(left("codex/peer").length, 7);
  assert.ok(existsSync(join(runtimes, "owner", "kept.jsonl")));
  assert.equal(done.length, 4);
  assert.deepEqual(await sweepRuntimes(runtimes, () => new Set(["codex-peer"]), table, SWEEP), []);

  // inside a GC pass, Paseo says which seats are open
  const scratch = (home: string) => join(ROOM_HOME, "runtimes", home, ".tmp");
  for (const home of ["codex/lens", "codex/peer"]) mkdirSync(scratch(home), { recursive: true });
  const seat = { id: "a1", status: "running", updatedAt: new Date().toISOString(), provider: "codex-peer" };
  const paseo = { agents: { list: async () => ({ entries: [{ agent: seat }] }) } };
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, { mailChars: MAIL_CHARS });
  const policy = { idleHoursBeforeArchive: {}, tellParent: false, runtimes: table };
  await pass(paseo, engine, policy);
  assert.deepEqual([existsSync(scratch("codex/lens")), existsSync(scratch("codex/peer"))], [false, true]);
});

test("GC deletes the handoffs of a project's home and of the room, and the review reports at the top of a project's home's reviews and of the room's own, once older than the logs are kept, a bounded number a pass and past a home it cannot sweep, and leaves newer ones and what keeps them out of git", async () => {
  const project = join(ROOM_HOME, "handoff-project");
  const home = join(ROOM_HOME, "projects", "handoff-project");
  const unswept = join(ROOM_HOME, "unswept-project");
  const unsweptHome = join(ROOM_HOME, "projects", "unswept-project");
  mkdirSync(unsweptHome, { recursive: true });
  writeFileSync(join(unsweptHome, "reviews"), "a file where a folder belongs");
  const folders = [join(home, "handoffs"), join(ROOM_HOME, "handoffs")];
  const old = new Date(Date.now() - (KEEP_LOG_DAYS + 1) * 86_400_000);
  const reviews = join(home, "reviews");
  mkdirSync(join(reviews, "round-1"), { recursive: true });
  mkdirSync(join(ROOM_REVIEWS, "round-1"), { recursive: true });
  for (const name of ["old.md", "new.md"]) writeFileSync(join(ROOM_REVIEWS, name), name);
  utimesSync(join(ROOM_REVIEWS, "old.md"), old, old);
  for (const [name, aged] of [
    ["abc123.md", true],
    ["round-1/def456.txt", true],
    ["fed789.md", false],
    ...Array.from({ length: REVIEWS_SWEPT_MOST }, (_, i) => [`aged-${i}.md`, true] as const),
  ] as const) {
    writeFileSync(join(reviews, name), name);
    if (aged) utimesSync(join(reviews, name), old, old);
  }
  for (const handoffs of folders) {
    mkdirSync(handoffs, { recursive: true });
    for (const [name, aged] of [
      ["2026-10-01-10-00_aaaaaaaa.md", true],
      ["2026-10-14-10-00_bbbbbbbb.md", false],
      [".gitignore", true],
    ] as const) {
      writeFileSync(join(handoffs, name), name);
      if (aged) utimesSync(join(handoffs, name), old, old);
    }
  }
  const paseo = { agents: { list: async () => ({ entries: [] }) } };
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, {
    mailChars: MAIL_CHARS,
    homeOf: (root: string) => (root === project ? home : root === unswept ? unsweptHome : null),
    rootOf: (cwd) => (cwd.startsWith(project) ? project : cwd.startsWith(unswept) ? unswept : null),
  });
  engine.rememberSeat({
    agentId: "lead-u",
    parentAgentId: null,
    role: "lead",
    provider: "claude-lead",
    title: null,
    cwd: unswept,
    project: unswept,
  });
  engine.rememberSeat({
    agentId: "lead-h",
    parentAgentId: null,
    role: "lead",
    provider: "claude-lead",
    title: null,
    cwd: project,
    project,
  });
  const policy = { idleHoursBeforeArchive: {}, tellParent: false, runtimes: {} };
  await pass(paseo, engine, policy);
  for (const handoffs of folders)
    assert.deepEqual(readdirSync(handoffs).sort(), [".gitignore", "2026-10-14-10-00_bbbbbbbb.md"], handoffs);
  // more entries than a pass looks at, and only two of them not aged: one aged file at least waits for the next pass
  assert.ok(readdirSync(reviews).length > 2, "a pass looked at more entries than its bound");
  await pass(paseo, engine, policy);
  assert.deepEqual(readdirSync(reviews).sort(), ["fed789.md", "round-1"]);
  assert.deepEqual(readdirSync(join(reviews, "round-1")), ["def456.txt"], "a pass went below the top of reviews");
  assert.deepEqual(readdirSync(ROOM_REVIEWS).sort(), ["new.md", "round-1"], "the reviews of no project's home");
});

test("a link where the room's own review reports lie is not followed", async () => {
  const target = join(ROOM_HOME, "reviews-elsewhere");
  const report = join(target, "old.md");
  mkdirSync(target);
  writeFileSync(report, "x");
  const old = new Date(Date.now() - (KEEP_LOG_DAYS + 1) * 86_400_000);
  utimesSync(report, old, old);
  rmSync(ROOM_REVIEWS, { recursive: true, force: true });
  mkdirSync(dirname(ROOM_REVIEWS), { recursive: true });
  symlinkSync(target, ROOM_REVIEWS, "junction");
  const paseo = { agents: { list: async () => ({ entries: [] }) } };
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, { mailChars: MAIL_CHARS });
  try {
    await pass(paseo, engine, { idleHoursBeforeArchive: {}, tellParent: false, runtimes: {} });
    assert.equal(existsSync(report), true);
  } finally {
    engine.close();
    rmSync(ROOM_REVIEWS);
  }
});

test("a registered project with no seat open is swept as one with seats: its old handoffs go, and its finished mail past the line", async () => {
  const project = join(ROOM_HOME, "dormant-project");
  const home = join(ROOM_HOME, "projects", "dormant-project");
  const handoffs = join(home, "handoffs");
  mkdirSync(handoffs, { recursive: true });
  const old = new Date(Date.now() - (KEEP_LOG_DAYS + 1) * 86_400_000);
  writeFileSync(join(handoffs, "2026-10-01-10-00_aaaaaaaa.md"), "old");
  utimesSync(join(handoffs, "2026-10-01-10-00_aaaaaaaa.md"), old, old);
  const store = new MailStore(join(home, PROJECT_FILES.mail), 2000);
  const done = store.insert(
    {
      sender: "lead-d",
      senderRole: "lead",
      signal: "",
      subject: "done",
      body: "done",
      needs: "nothing",
      fingerprint: "d",
    },
    [{ seat: "peer-d", kind: "to", priority: "action" }],
  );
  store.mark("peer-d", [done.id], "delivered", "idle");
  store.close();
  const paseo = { agents: { list: async () => ({ entries: [] }) } };
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, {
    mailChars: MAIL_CHARS,
    homeOf: (root: string) => (root === project ? home : null),
    projectsAt: (word: string) => (word === "all" ? [project] : []),
  });
  const policy = { idleHoursBeforeArchive: {}, tellParent: false, runtimes: {} };
  await pass(paseo, engine, policy);
  assert.deepEqual(readdirSync(handoffs), []);
  assert.equal(engine.prune(new Date(Date.now() + 86_400_000).toISOString()), 1);
});

test("the mail prune keeps the record of whom a seat the room holds replaced, and drops a forgotten seat's", () => {
  const cwd = join(PROJECT, "lineage");
  const paseo = { agents: { list: async () => ({ entries: [] }) } };
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, {
    mailChars: MAIL_CHARS,
    homeOf: (root: string) => root,
    rootOf: (folder) => folder,
  });
  engine.rememberSeat({
    agentId: "lead-l2",
    parentAgentId: null,
    role: "lead",
    provider: "claude-lead",
    title: null,
    cwd,
    project: cwd,
  });
  const store = engine.storeOf("lead-l2")!;
  store.readdress("lead-l1", "lead-l2");
  store.readdress("lead-f1", "lead-f2");
  engine.prune(new Date(Date.now() + 86_400_000).toISOString());
  assert.deepEqual(store.replaced("lead-l2"), ["lead-l1"], "the record of whom a held seat replaced went");
  assert.deepEqual(store.replaced("lead-f2"), [], "the record of a seat the room forgot stayed");
});

test("one step of a GC pass that fails is logged and the others still run", async () => {
  const project = join(ROOM_HOME, "isolated-project");
  const handoffs = join(project, "handoffs");
  mkdirSync(handoffs, { recursive: true });
  const old = new Date(Date.now() - (KEEP_LOG_DAYS + 1) * 86_400_000);
  writeFileSync(join(handoffs, "2026-10-01-10-00_aaaaaaaa.md"), "old");
  utimesSync(join(handoffs, "2026-10-01-10-00_aaaaaaaa.md"), old, old);
  const policy = { idleHoursBeforeArchive: {}, tellParent: false, runtimes: {} };
  const rooted = {
    homeOf: (root: string) => root,
    rootOf: (cwd: string) => (cwd.startsWith(project) ? project : null),
  };
  const seat = {
    agentId: "lead-i",
    parentAgentId: null,
    role: "lead",
    provider: "claude-lead",
    title: null,
    cwd: project,
    project,
  };

  for (const list of [
    async () => ({ entries: [] }),
    async () => {
      throw new Error("the daemon does not answer");
    },
  ]) {
    writeFileSync(join(handoffs, "2026-10-01-10-00_aaaaaaaa.md"), "old");
    utimesSync(join(handoffs, "2026-10-01-10-00_aaaaaaaa.md"), old, old);
    const paseo = { agents: { list } };
    const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, { mailChars: MAIL_CHARS, ...rooted });
    engine.rememberSeat(seat);
    const log: string[] = [];
    const ran: string[] = [];
    await pass(paseo, engine, policy, (message) => void log.push(message), [
      {
        what: "seat starts",
        expire: () => {
          throw new Error("disk full");
        },
      },
      { what: "decision states", expire: () => (ran.push("ran"), 0) },
    ]);

    assert.deepEqual(ran, ["ran"], "a district after the failing one was skipped");
    assert.deepEqual(readdirSync(handoffs), [], "the step after the failing ones did not run");
    assert.ok(
      log.some((line) => /seat starts.*failed.*disk full/.test(line)),
      log.join("\n"),
    );
  }
});

test("GC trims the seat records to what the room can still need: recent seats, open seats and the seats above them, the newest seat of each folder, and a seat not archived on a provider out of the app's config, which the app does not list", async () => {
  const file = join(ROOM_HOME, "registry-log.jsonl");
  const seat = (
    agentId: string,
    cwd: string | undefined,
    days: number,
    parentAgentId: string | null = null,
    more: object = {},
  ) =>
    JSON.stringify({
      at: daysAgo(days),
      agentId,
      parentAgentId,
      role: "peer",
      provider: "claude-peer",
      title: null,
      cwd,
      ...more,
    });
  const unlisted = { provider: "codex-peer" };
  writeFileSync(
    file,
    [
      seat("a-old", "/p/a", 20),
      seat("a-newer", "/p/a", 10),
      seat("b-only", "/p/b", 15),
      seat("c-boss", "/p/c", 14),
      seat("c-dead", "/p/c", 13),
      seat("c-open", "/p/c", 12, "c-boss"),
      seat("nowhere", undefined, 11),
      seat("x-boss", "/p/x", 19),
      seat("x-held", "/p/x", 18, "x-boss", unlisted),
      seat("x-archived", "/p/x", 18, null, unlisted),
      seat("x-archived", "/p/x", 17, null, { ...unlisted, archived: daysAgo(17) }),
      JSON.stringify({ at: daysAgo(17), agentId: "x-unknown", cwd: "/p/x" }),
      seat("x-newest", "/p/x", 16),
      "a torn li",
      seat("d-recent", "/p/d", 1),
      JSON.stringify({ agentId: "undated", cwd: "/p/e" }),
      seat("e-newest", "/p/e", 9),
    ].join("\n") + "\n",
  );
  const ids = () => lines(file).map((line) => (line as unknown as { agentId: string }).agentId);
  try {
    // without a daemon there is no telling which seats are open: the records stay
    const before = readFileSync(file, "utf8");
    await collectFiles(ROOM_HOME, NOW, undefined, SWEEP);
    assert.equal(readFileSync(file, "utf8"), before);

    const seats = { open: new Set(["c-open"]), configured: new Set(["claude-peer"]) };
    await collectFiles(ROOM_HOME, NOW, seats, SWEEP);

    assert.deepEqual(ids(), [
      "a-newer",
      "b-only",
      "c-boss",
      "c-open",
      "x-boss",
      "x-held",
      "x-newest",
      "d-recent",
      "undated",
      "e-newest",
    ]);
    assert.deepEqual(await collectFiles(ROOM_HOME, NOW, seats, SWEEP), [], "a second sweep found something");
  } finally {
    rmSync(file, { force: true });
  }
});

test("the file sweep reads the open seats between two reads of the app's config, a provider out of it at either counting as out, and has no seats where any of the three fails", async () => {
  const both = ["claude-lead", "codex-peer"];
  /** A host whose config reads give `reads` in turn (null for no answer), and whose list of open seats is `open`, or fails. */
  const host = (reads: (string[] | null)[], open: string[] | null) => ({
    configuredProviders: async () => {
      const read = reads.shift();
      return read ? new Set(read) : null;
    },
    live: async () => {
      if (!open) throw new Error("no answer");
      return new Map(open.map((id) => [id, {} as never]));
    },
  });
  const read = async (reads: (string[] | null)[], open: string[] | null = ["lead-s"]) => {
    const seats = await seatsListed(host(reads, open));
    return seats && { open: [...seats.open], configured: [...seats.configured].sort() };
  };
  assert.deepEqual(await read([both, both]), { open: ["lead-s"], configured: both });
  assert.deepEqual(
    await read([["claude-lead"], both]),
    { open: ["lead-s"], configured: ["claude-lead"] },
    "laid again",
  );
  assert.deepEqual(await read([both, ["claude-lead"]]), { open: ["lead-s"], configured: ["claude-lead"] }, "taken out");
  assert.equal(await read([null, both]), undefined, "no config before the list");
  assert.equal(await read([both, null]), undefined, "no config after it");
  assert.equal(await read([both, both], null), undefined, "no list");
});

test("GC keeps the record of the seat that adopted an open seat, though another seat is newer in its folder: after a restart the open seat's Owner is still known", async () => {
  const file = join(ROOM_HOME, "registry-log.jsonl");
  const [first, adopter, child, later] = ["lead-first", "lead-adopter", "peer-adopted", "lead-later"];
  const live = {
    refresh: async () => {},
    current: () => ({ status: "idle" }),
    deliver: delivered(),
    update: async () => {},
  };
  const handles: Record<string, object> = { [adopter]: live, [child]: live, [later]: live };
  const paseo = { agents: { ref: (id: string) => handles[id] ?? { refresh: async () => null, current: () => null } } };
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, {
    mailChars: MAIL_CHARS,
    now: () => new Date(daysAgo(20)),
  });
  const record = (agentId: string, role: string, parentAgentId: string | null, cwd: string) => ({
    agentId,
    parentAgentId,
    role,
    provider: `claude-${role}`,
    title: null,
    cwd,
    project: null,
  });
  try {
    engine.rememberSeat(record(first, "lead", null, "/p/first"));
    engine.rememberSeat(record(adopter, "lead", null, "/p/shared"));
    engine.rememberSeat(record(child, "peer", first, "/p/child"));
    assert.deepEqual(await engine.adopt(adopter, child), { ok: true, previous: first, linkMoved: true, handed: [] });
    engine.rememberSeat(record(later, "lead", null, "/p/shared"));
    engine.close();

    await collectFiles(
      ROOM_HOME,
      NOW,
      { open: new Set([child]), configured: new Set(["claude-lead", "claude-peer"]) },
      SWEEP,
    );

    const again = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, { mailChars: MAIL_CHARS });
    assert.equal(again.parentOf(child), adopter);
    assert.equal(again.seat(adopter)?.agentId, adopter, "the adopter's record went");
    again.close();
  } finally {
    rmSync(file, { force: true });
    rmSync(join(ROOM_HOME, "mail", "adoptions.json"), { force: true });
  }
});

test("GC trims the records of an open seat and of the seat above it older than the log keeps to the last and the newest that logged its brief: a room started after the trim holds every seat as one started before it, the records of the last days stay, and the sweep counts the records that went", async () => {
  const file = join(ROOM_HOME, "registry-log.jsonl");
  const [lead, peer, fresh] = ["lead-long", "peer-under", "lead-fresh"];
  const paseo = { agents: { ref: () => ({ refresh: async () => null, current: () => null }) } };
  let at = daysAgo(20);
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, {
    mailChars: MAIL_CHARS,
    now: () => new Date(at),
  });
  /** What `work` logs, `days` before the sweep. */
  const on = (days: number, work: () => unknown) => {
    at = daysAgo(days);
    work();
  };
  const record = (agentId: string, role: string, parentAgentId: string | null, cwd: string) => ({
    agentId,
    parentAgentId,
    role,
    provider: `claude-${role}`,
    title: `[${role}] ${agentId}`,
    cwd,
    project: null,
  });
  /** Every seat a room started now holds, by id. */
  const started = () => {
    const room = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, { mailChars: MAIL_CHARS });
    try {
      return room.allSeats().sort((a, b) => a.agentId.localeCompare(b.agentId));
    } finally {
      room.close();
    }
  };
  const now = (id: string) => engine.seat(id)!;
  const brief = { first: "Build the streaming parser.", mails: ["### Later: escapes\nAdd the escape cases."], left: 1 };
  try {
    on(20, () =>
      engine.rememberSeat({
        ...record(lead, "lead", null, "/p/long"),
        brief,
        opener: "sup-long",
        name: "Ada",
        mcp: { saved: ["files"], given: ["files"] },
      }),
    );
    on(19, () => engine.rememberSeat({ ...now(lead), decisions: { laid: "d1" } }));
    on(18, () => engine.rememberSeat({ ...now(lead), decisions: { laid: "d1", told: "d1" } }));
    on(17, () => engine.rememberSeat({ ...now(lead), table: { laid: "t1", told: "t1" } }));
    on(16, () => engine.rememberSeat({ ...now(lead), decisions: { laid: "d2", told: "d1" } }));
    on(15, () => engine.rememberSeat({ ...now(lead), prompt: "the prompt laid again" }));
    on(14, () => engine.takeOpener(lead));
    on(13, () => engine.archived(lead));
    // listed again: the app holds it open after all
    on(12, () => {
      const { archived: _archived, ...seat } = now(lead);
      engine.rememberSeat(seat);
    });
    on(11, () => engine.rememberSeat(record(peer, "peer", lead, "/p/shared")));
    // seats no one needs are the newest in each folder: only being needed keeps the others' records
    on(10, () => engine.rememberSeat({ ...record("peer-gone", "peer", null, "/p/shared"), archived: daysAgo(10) }));
    on(9, () => engine.rememberSeat({ ...record("lead-gone", "lead", null, "/p/long"), archived: daysAgo(9) }));
    on(2, () => engine.rememberSeat(record(fresh, "lead", null, "/p/fresh")));
    on(1, () => engine.rememberSeat({ ...now(fresh), name: "Grace" }));
    engine.close();
    const whole = started();
    const long = whole.find((seat) => seat.agentId === lead);
    assert.deepEqual(long?.brief, brief, "the whole log gives no brief");
    assert.equal(long?.prompt, "the prompt laid again");

    const done = await collectFiles(
      ROOM_HOME,
      NOW,
      { open: new Set([peer, fresh]), configured: new Set(["claude-lead", "claude-peer"]) },
      SWEEP,
    );

    assert.deepEqual(started(), whole, "a room started on the trimmed log holds its seats otherwise");
    assert.equal(lines(file).length, 7, "the open seat's older records stayed, or a record that was needed went");
    const went = done.find((line) => line.includes("registry-log.jsonl"))?.match(/^\d+/)?.[0];
    assert.equal(Number(went), 7, `the sweep counted otherwise: ${done.join("; ")}`);
    assert.deepEqual(
      await collectFiles(
        ROOM_HOME,
        NOW,
        { open: new Set([peer, fresh]), configured: new Set(["claude-lead", "claude-peer"]) },
        SWEEP,
      ),
      [],
      "a second sweep found something",
    );
  } finally {
    rmSync(file, { force: true });
  }
});

test(
  "a seat home GC cannot clear is named, and the homes after it are still cleared",
  {
    skip:
      process.getuid?.() === 0 || (process.platform === "win32" && "Windows keeps no mode bits to lock a folder by"),
  },
  async () => {
    const runtimes = join(ROOM_HOME, "runtimes-locked");
    const scratch = (role: string) => join(runtimes, "codex", role, ".tmp");
    for (const role of ["lens", "peer"]) {
      mkdirSync(scratch(role), { recursive: true });
      writeFileSync(join(scratch(role), "scratch"), "x");
    }
    chmodSync(scratch("lens"), 0o500);
    try {
      const done = await sweepRuntimes(
        runtimes,
        () => new Set(),
        { codex: { rebuilt: [".tmp"], sessions: [] } },
        SWEEP,
      );

      assert.ok(!existsSync(scratch("peer")), "the home after the locked one was not cleared");
      assert.ok(
        done.some((line) => line.startsWith("could not clear") && line.includes("lens")),
        done.join("\n"),
      );
    } finally {
      // the folder that could not go may stand set aside under a name of the sweep's
      const lens = dirname(scratch("lens"));
      for (const name of readdirSync(lens)) chmodSync(join(lens, name), 0o700);
    }
  },
);

test("GC lets the room forget a seat the app has not listed for the keep, but not one the room still needs", async () => {
  const day = 86_400_000;
  let at = Date.now();
  const listed = new Set(["boss-f", "lead-f", "peer-f-live"]);
  const paseo = {
    agents: {
      list: async () => ({
        entries: [...listed].map((id) => ({ agent: { id, status: "idle", updatedAt: new Date(at).toISOString() } })),
      }),
      // an app that does not say what a seat is: its mail waits
      ref: () => ({
        refresh: async () => {
          throw new Error("no answer");
        },
      }),
    },
  };
  const [one, other] = [join(PROJECT, "forget-one"), join(PROJECT, "forget-other")];
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, {
    mailChars: MAIL_CHARS,
    now: () => new Date(at),
    homeOf: (root: string) => root,
    rootOf: (cwd) => cwd,
  });
  const seat = (agentId: string, role: string, parentAgentId: string | null, cwd = one) =>
    engine.rememberSeat({ agentId, parentAgentId, role, provider: `claude-${role}`, title: null, cwd, project: cwd });
  // the newest seat of a folder stays, so the one that goes is registered before the others
  seat("peer-f-gone", "peer", "lead-f");
  seat("peer-f-waiting", "peer", "lead-f");
  seat("lead-f-gone", "lead", "boss-f");
  seat("peer-f-live", "peer", "lead-f-gone");
  seat("lead-f", "lead", "boss-f");
  seat("boss-f", "supervisor", null);
  seat("boss-f-other", "supervisor", null, other);
  await engine.post({
    from: { agentId: "lead-f", role: "lead" },
    to: "peer-f-waiting",
    priority: "action",
    signal: "",
    subject: "go on",
    body: "Go on.",
    needs: "nothing",
  });
  const policy = { idleHoursBeforeArchive: {}, tellParent: false, runtimes: {} };
  const known = () => engine.allSeats().map((one) => one.agentId);
  const all = known();

  await pass(paseo, engine, policy);
  at += (KEEP_LOG_DAYS - 1) * day;
  await pass(paseo, engine, policy);
  assert.deepEqual(known(), all, "a seat gone for less than the keep stays");

  at += 2 * day;
  await pass(paseo, engine, policy);
  assert.deepEqual(
    known(),
    all.filter((id) => id !== "peer-f-gone"),
    "gone past the keep and needed by none, it leaves; a seat with mail waiting, one with a live seat below it, and the last of a folder, stay",
  );
  assert.equal(engine.projectOf("peer-f-gone"), null, "nothing of it is remembered");
  assert.equal(engine.canWrite("lead-f", "peer-f-gone").ok, false);
});

/** A room of a Lead on Claude and a Peer on Codex the app lists while `listed` holds them, on a config whose providers each read takes from `reads` in turn (null for no answer), else both; the Peer's temporary folder and its CLI's leftovers, written before the keep. */
function heldRoom(at: () => number) {
  const providers = ["claude-lead", "codex-peer"];
  const listed = new Set(["lead-h", "peer-h", "gone-h"]);
  const reads: (string[] | null)[] = [];
  const paseo = {
    agents: {
      list: async () => ({
        entries: [...listed].map((id) => ({
          agent: { id, status: "closed", updatedAt: new Date(at()).toISOString() },
        })),
      }),
      ref: () => ({
        refresh: async () => {
          throw new Error("no answer");
        },
      }),
    },
    config: {
      get: async () => {
        const read = reads.length > 0 ? reads.shift() : providers;
        if (!read) throw new Error("no answer");
        return { config: { providers: Object.fromEntries(read.map((id) => [id, {}])) } };
      },
    },
  };
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, {
    mailChars: MAIL_CHARS,
    now: () => new Date(at()),
    homeOf: (root: string) => root,
    rootOf: (cwd) => cwd,
  });
  const cwd = join(PROJECT, "held");
  const seat = (agentId: string, role: string, provider: string, parentAgentId: string | null) =>
    engine.rememberSeat({ agentId, parentAgentId, role, provider, title: null, cwd, project: cwd });
  seat("gone-h", "peer", "codex-peer", "lead-h");
  seat("peer-h", "peer", "codex-peer", "lead-h");
  seat("lead-h", "lead", "claude-lead", null);
  const old = new Date(Date.now() - (KEEP_LOG_DAYS + 1) * 86_400_000);
  const scratch = join(RUNTIMES_DIR, "codex", "peer", ".tmp");
  mkdirSync(scratch, { recursive: true });
  utimesSync(scratch, old, old);
  // the app knows both as archived: the one the room holds open is protected by that alone
  const seats = closedSeats();
  const [tmp, goneTmp] = ["peer-h", "gone-h"].map((id) => seats.opens(id));
  for (const id of ["peer-h", "gone-h"]) seats.closes(id);
  const policy = {
    idleHoursBeforeArchive: {},
    tellParent: false,
    runtimes: { codex: { rebuilt: [".tmp"], sessions: [] } },
  };
  const forgot: string[] = [];
  // the registry log holds the seats of other tests too, which are none of these
  const forget = (id: string) => void (id.endsWith("-h") && forgot.push(id));
  const retained: string[] = [];
  const pass = () =>
    new Collector(
      hostOf(paseo),
      engine,
      policy as never,
      () => {},
      forget,
      () => retained,
      seats.scratch,
    ).run();
  const cleanUp = () => {
    engine.close();
    for (const dir of [join(RUNTIMES_DIR, "codex"), tmp, goneTmp]) rmSync(dir, { recursive: true, force: true });
  };
  return { engine, listed, reads, retained, pass, forgot, scratch, tmp, goneTmp, cleanUp };
}

test("a closed seat whose provider leaves the app's config, which then lists it no more, stays open in the room as it was past the keep, its state, temporary folder and CLI files kept, while one archived on it is forgotten; once the provider is back, a seat still not listed is archived", async () => {
  let at = Date.now();
  const room = heldRoom(() => at);
  try {
    await room.pass();
    room.listed.delete("peer-h");
    // archived as the app tells it, on the same provider
    room.listed.delete("gone-h");
    room.engine.archived("gone-h");
    room.reads.push(["claude-lead"], ["claude-lead"]);
    await room.pass();
    assert.ok(room.engine.isOpen("peer-h"), "a seat the app cannot list is not read as archived");
    assert.deepEqual(room.forgot, [], "nothing the room holds for it went");
    assert.equal(existsSync(room.goneTmp), false, "the archived seat's temporary folder stayed");
    at += (KEEP_LOG_DAYS + 1) * 86_400_000;
    room.reads.push(["claude-lead"], ["claude-lead"]);
    await room.pass();
    assert.ok(room.engine.isOpen("peer-h"), "the seat is held open past the keep");
    assert.equal(room.engine.seat("gone-h"), undefined, "a seat archived before its provider went is still forgotten");
    assert.ok(existsSync(room.tmp), "its temporary folder went");
    assert.ok(existsSync(room.scratch), "its CLI's files went");

    await room.pass();
    assert.equal(room.engine.isOpen("peer-h"), false, "with its provider back, a seat not listed is archived");
    assert.deepEqual(room.forgot, ["peer-h"]);
  } finally {
    room.cleanUp();
  }
});

test("a gone seat the room still needs stays known past the keep, with the seats above it; once it is not needed, the next pass forgets it", async () => {
  let at = Date.now();
  const room = heldRoom(() => at);
  try {
    await room.pass();
    room.listed.delete("gone-h");
    room.engine.archived("gone-h");
    room.retained.push("gone-h");
    at += (KEEP_LOG_DAYS + 1) * 86_400_000;
    await room.pass();
    assert.ok(room.engine.seat("gone-h"), "a seat the room still needs was forgotten");
    room.retained.length = 0;
    await room.pass();
    assert.equal(room.engine.seat("gone-h"), undefined);
  } finally {
    room.cleanUp();
  }
});

test("a pass that cannot read the app's config before or after the list of open seats takes no seat the list lacks for archived, since it cannot tell which providers the app lists", async () => {
  const room = heldRoom(() => Date.now());
  try {
    await room.pass();
    room.listed.delete("peer-h");
    room.reads.push(null);
    await room.pass();
    assert.ok(room.engine.isOpen("peer-h"), "a pass with no config before the list took a seat it lacks for archived");
    room.reads.push(["claude-lead", "codex-peer"], null);
    await room.pass();
    assert.ok(room.engine.isOpen("peer-h"), "a pass with no config after the list took a seat it lacks for archived");
    assert.deepEqual(room.forgot, []);
    await room.pass();
    assert.equal(room.engine.isOpen("peer-h"), false, "with the config read, a seat the list lacks is archived");
  } finally {
    room.cleanUp();
  }
});

test("a provider out of the app's config at either read around the list of open seats holds the seats of it the list lacks: one taken out or laid again while the list is read never makes a seat read as archived", async () => {
  const room = heldRoom(() => Date.now());
  try {
    await room.pass();
    room.listed.delete("peer-h");
    // laid again while the app was listing
    room.reads.push(["claude-lead"], ["claude-lead", "codex-peer"]);
    await room.pass();
    assert.ok(room.engine.isOpen("peer-h"), "a provider back by the second read");
    // taken out while the app was listing
    room.reads.push(["claude-lead", "codex-peer"], ["claude-lead"]);
    await room.pass();
    assert.ok(room.engine.isOpen("peer-h"), "a provider out by the second read");
    assert.deepEqual(room.forgot, []);
  } finally {
    room.cleanUp();
  }
});

test("an archived seat whose parent could not be told does not keep the other idle seats from being archived", async () => {
  const longAgo = new Date(Date.now() - 72 * 3_600_000).toISOString();
  const archived: string[] = [];
  const seats: Record<string, { status: string; updatedAt: string }> = {
    "lead-t": { status: "running", updatedAt: new Date().toISOString() },
    "peer-t1": { status: "idle", updatedAt: longAgo },
    "peer-t2": { status: "idle", updatedAt: longAgo },
  };
  const paseo = {
    agents: {
      list: async () => ({ entries: Object.entries(seats).map(([id, seat]) => ({ agent: { id, ...seat } })) }),
      ref: (id: string) => ({
        refresh: async () => {},
        current: () => ({ id, ...seats[id] }),
        archive: async () => void archived.push(id),
      }),
    },
  };
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, { mailChars: MAIL_CHARS });
  engine.rememberSeat({
    agentId: "lead-t",
    parentAgentId: null,
    role: "lead",
    provider: "claude-lead",
    title: null,
    project: null,
  });
  for (const agentId of ["peer-t1", "peer-t2"])
    engine.rememberSeat({
      agentId,
      parentAgentId: "lead-t",
      role: "peer",
      provider: "claude-peer",
      title: null,
      project: null,
    });
  engine.post = async () => {
    throw new Error("the mail store is locked");
  };
  const log: string[] = [];
  const policy = {
    idleHoursBeforeArchive: { peer: 48 },
    tellParent: true,
    runtimes: {},
  };

  await pass(paseo, engine, policy, (line) => void log.push(line));

  assert.deepEqual(archived.sort(), ["peer-t1", "peer-t2"]);
  assert.ok(
    log.some((line) => /lead-t.*mail store is locked/.test(line)),
    log.join("\n"),
  );
});

test("the room's notice of a seat it archived idle starts no turn of the seat above: it is read with that seat's next mail", async () => {
  // w/du-an-demo#32: a Supervisor at rest for 93 hours was started to read that a Peer under it had been archived
  const longAgo = new Date(Date.now() - 72 * 3_600_000).toISOString();
  const archived: string[] = [];
  const handed: string[] = [];
  const seats: Record<string, { status: string; updatedAt: string }> = {
    "lead-q": { status: "idle", updatedAt: new Date().toISOString() },
    "peer-q": { status: "idle", updatedAt: longAgo },
  };
  const paseo = {
    agents: {
      list: async () => ({ entries: Object.entries(seats).map(([id, seat]) => ({ agent: { id, ...seat } })) }),
      ref: (id: string) => ({
        refresh: async () => {},
        current: () => ({
          id,
          ...seats[id],
          ...(archived.includes(id) ? { archivedAt: new Date().toISOString() } : {}),
        }),
        archive: async () => void archived.push(id),
        deliver: async (text: string, options: { messageId?: string } = {}) => {
          handed.push(`${id}: ${text}`);
          return { messageId: options.messageId ?? "m", status: "dispatched" as const };
        },
      }),
    },
  };
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, { mailChars: MAIL_CHARS });
  engine.rememberSeat({
    agentId: "lead-q",
    parentAgentId: null,
    role: "lead",
    provider: "claude-lead",
    title: null,
    project: null,
  });
  engine.rememberSeat({
    agentId: "peer-q",
    parentAgentId: "lead-q",
    role: "peer",
    provider: "claude-peer",
    title: null,
    project: null,
  });
  await pass(paseo, engine, {
    idleHoursBeforeArchive: { peer: 48 },
    tellParent: true,
    runtimes: {},
  });

  assert.deepEqual(archived, ["peer-q"]);
  assert.deepEqual(handed, [], "the notice started the turn of the seat above");
  assert.equal(engine.holding("lead-q")?.mails, 1, "the notice waits for the seat's next mail");
});

test("a GC step of the room's own that holds the event loop past its bound is said as a fault of the gc district, which wakes the room's operator, while a quick step says nothing", async () => {
  const paseo = { agents: { list: async () => ({ entries: [] }) } };
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, { mailChars: MAIL_CHARS });
  const policy = { idleHoursBeforeArchive: {}, tellParent: false, runtimes: {} };
  const hold = (ms: number) => () => {
    const until = Date.now() + ms;
    while (Date.now() < until);
    return 0;
  };
  const lines: string[] = [];
  await pass(paseo, engine, policy, (line) => lines.push(line), [
    { what: "quick rows", expire: hold(1) },
    { what: "slow rows", expire: hold(operations.vitals.ownHeldMs + 100) },
  ]);
  const faults = lines.filter((line) => incidentOf(line)?.startsWith("gc|"));
  assert.equal(faults.length, 1, lines.join("\n"));
  assert.match(faults[0], /slow rows/);
});

test("a seat archived is forgotten as a step of the room's own: a forgetting that holds the event loop past its bound is said as a fault of the gc district, and one that fails is logged, its mail bounced all the same", async () => {
  const paseo = { agents: { list: async () => ({ entries: [] }) } };
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, { mailChars: MAIL_CHARS });
  const policy = { idleHoursBeforeArchive: {}, tellParent: false, runtimes: {} };
  const bounced: string[] = [];
  mock.method(engine, "deliver", async (agentId: string) => void bounced.push(agentId));
  const archived = async (agentId: string, forget: () => void) => {
    engine.rememberSeat({
      agentId,
      parentAgentId: null,
      role: "lead",
      provider: "claude-lead",
      title: null,
      project: null,
    });
    const lines: string[] = [];
    await new Collector(
      hostOf(paseo),
      engine,
      policy as never,
      (line) => lines.push(line),
      forget,
      () => [],
      scratchOf(),
    ).onArchived(agentId);
    return lines;
  };
  try {
    const slow = await archived("lead-slow-forget", () => {
      for (const until = Date.now() + operations.vitals.ownHeldMs + 100; Date.now() < until;);
    });
    assert.deepEqual(
      slow.map((line) => incidentOf(line)?.split("|")[0]),
      ["gc"],
      slow.join("\n"),
    );
    assert.match(slow[0], /^gc: forgetting lead-slow-forget was slow: the room's own code held the event loop \d+ ms/);
    const failed = await archived("lead-failed-forget", () => {
      throw new Error("the record store is locked");
    });
    assert.deepEqual(failed, ["gc: forgetting lead-failed-forget failed: the record store is locked"]);
    assert.deepEqual(bounced, ["lead-slow-forget", "lead-failed-forget"]);
    assert.deepEqual(await archived("lead-quick-forget", () => {}), [], "a quick forgetting said something");
  } finally {
    mock.restoreAll();
  }
});

test("the sweep of session files takes nothing at the end of a link: one put in a folder's place between two deletes or before it is read, or an ACP agent's session folder that is one", async (t) => {
  const old = new Date(Date.now() - (KEEP_LOG_DAYS + 1) * 86_400_000);
  const aged = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    for (const name of ["one", "two"]) {
      writeFileSync(join(dir, name), "x");
      utimesSync(join(dir, name), old, old);
    }
    return dir;
  };
  const table = { codex: { rebuilt: [], sessions: ["sessions"] } };
  for (const moment of ["deleted in", "read"] as const) {
    const runtimes = join(ROOM_HOME, `runtimes-swapped-${moment.slice(0, 4)}`);
    const day = aged(join(runtimes, "codex", "peer", "sessions", "day"));
    const target = aged(join(ROOM_HOME, `sessions-elsewhere-${moment.slice(0, 4)}`));
    let swapped = false;
    const swap = () => {
      if (swapped) return;
      swapped = true;
      renameSync(day, `${target}-away`);
      symlinkSync(target, day, "junction");
    };
    if (moment === "deleted in") {
      const unlink = fs.promises.unlink;
      t.mock.method(fs.promises, "unlink", async (path: string) => {
        await unlink(path);
        swap();
      });
    } else {
      const realpath = fs.promises.realpath;
      t.mock.method(fs.promises, "realpath", async (path: string) => {
        // its parent was read, and names it a folder
        if (path === day) swap();
        return realpath(path);
      });
    }
    const lines = await sweepRuntimes(runtimes, () => new Set(), table, SWEEP);
    if (moment === "read") assert.deepEqual(lines, [], "a link where a folder was is left, not a fault");
    t.mock.restoreAll();
    assert.equal(swapped, true, `${moment}: the test proves nothing`);
    assert.deepEqual(readdirSync(target), ["one", "two"], moment);
    assert.deepEqual(await sweepRuntimes(runtimes, () => new Set(), table, SWEEP), [], moment);
    assert.deepEqual(readdirSync(target), ["one", "two"], moment);
  }
  const target = aged(join(ROOM_HOME, "conversations-elsewhere"));
  const acp = join(ROOM_HOME, "acp-linked");
  const [folder] = ACP_AGENTS.agy.sessions!;
  mkdirSync(dirname(join(acp, "agy", folder)), { recursive: true });
  symlinkSync(target, join(acp, "agy", folder), "junction");
  assert.deepEqual(await sweepAcpLogs(acp, Date.now() - KEEP_LOG_DAYS * 86_400_000, () => new Set(), SWEEP), []);
  assert.deepEqual(readdirSync(target), ["one", "two"]);
});

test("a seat that opens on a CLI home while a session file's folder is looked at keeps that file and its folder", async (t) => {
  const old = new Date(Date.now() - (KEEP_LOG_DAYS + 1) * 86_400_000);
  const table = { codex: { rebuilt: [], sessions: ["sessions"] } };
  for (const files of [1, 0]) {
    const runtimes = join(ROOM_HOME, `runtimes-looked-${files}`);
    const sessions = join(runtimes, "codex", "peer", "sessions");
    const day = join(sessions, "day");
    mkdirSync(day, { recursive: true });
    if (files) writeFileSync(join(day, "one"), "x");
    if (files) utimesSync(join(day, "one"), old, old);
    const open = new Set<string>();
    const realpath = fs.promises.realpath;
    // the second look at the entry's folder is the one its delete follows
    const looked = files ? day : sessions;
    let looks = 0;
    t.mock.method(fs.promises, "realpath", async (path: string) => {
      const real = await realpath(path);
      if (path === looked && (looks += 1) === 2) open.add("codex-peer");
      return real;
    });
    await sweepRuntimes(runtimes, () => open, table, SWEEP);
    t.mock.restoreAll();
    assert.equal(open.size, 1, "the folder was not looked at twice: the test proves nothing");
    assert.deepEqual(readdirSync(sessions), ["day"]);
    assert.equal(readdirSync(day).length, files);
  }
});

test("GC deletes the log files an ACP agent's home keeps once unwritten past the keep, and its sessions' files only while no seat of the agent is open; the home's sign-in and newer files stay", async () => {
  const acp = join(ROOM_HOME, "acp-swept");
  const old = new Date(Date.now() - (KEEP_LOG_DAYS + 1) * 86_400_000);
  const put = (path: string, aged: boolean) => {
    mkdirSync(join(acp, path, ".."), { recursive: true });
    writeFileSync(join(acp, path), "x");
    if (aged) utimesSync(join(acp, path), old, old);
  };
  // a made-up agent that keeps a logs folder, as no shipped profile does
  (ACP_AGENTS as Record<string, AcpAgent>).kite = {
    ...ACP_AGENTS.agy,
    program: "made-up-kite",
    logs: "logs",
    sessions: [],
  };
  try {
    put("kite/logs/old.log", true);
    put("kite/logs/new.log", false);
    put("agy/antigravity-cli/antigravity-oauth-token", true);
    put("agy/antigravity-cli/brain/s1/task.md", true);
    put("agy/antigravity-cli/brain/s2/task.md", false);
    put("agy/antigravity-cli/conversations/s1.pb", true);
    // links to the user's own login, old as it is, at the token's place and inside a session the sweep ends
    const own = join(ROOM_HOME, "user-home", ".gemini", "antigravity-cli", "antigravity-oauth-token");
    mkdirSync(dirname(own), { recursive: true });
    writeFileSync(own, "the user's own login");
    utimesSync(own, old, old);
    const ownWas = () => [readFileSync(own, "utf8"), statSync(own).mtimeMs, statSync(own).ino];
    const was = ownWas();
    symlinkSync(own, join(acp, "agy", "antigravity-cli", "antigravity-oauth-token.link"), "file");
    symlinkSync(own, join(acp, "agy", "antigravity-cli", "brain", "s1", "login"), "file");
    const before = Date.now() - KEEP_LOG_DAYS * 86_400_000;
    await sweepAcpLogs(acp, before, () => new Set(["claude-lead", "agy-peer", "kite-lead"]), SWEEP);
    assert.deepEqual(readdirSync(join(acp, "kite", "logs")), ["new.log"]);
    assert.ok(
      existsSync(join(acp, "agy", "antigravity-cli", "brain", "s1", "task.md")),
      "a session was swept under an open seat",
    );
    await sweepAcpLogs(acp, before, () => new Set(["claude-lead"]), SWEEP);
    assert.ok(!existsSync(join(acp, "agy", "antigravity-cli", "brain", "s1", "task.md")));
    assert.ok(!existsSync(join(acp, "agy", "antigravity-cli", "conversations", "s1.pb")));
    assert.ok(existsSync(join(acp, "agy", "antigravity-cli", "brain", "s2", "task.md")));
    assert.ok(existsSync(join(acp, "agy", "antigravity-cli", "antigravity-oauth-token")));
    assert.deepEqual(ownWas(), was, "the sweep reached through a link into the user's own login");
  } finally {
    delete (ACP_AGENTS as Record<string, AcpAgent>).kite;
  }
});
