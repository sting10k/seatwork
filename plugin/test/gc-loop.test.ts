import { deferred, hostOf, MAIL_CHARS, MAIL_POLICY, PROJECT, ROOM_HOME, shipSql } from "./support/room";
import { closedSeats, scratchOf } from "./support/scratch";
import { until } from "./support/until";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import operations from "../shared/operations.json";
import { collectFiles, Collector, KEEP_LOG_DAYS, sweepRuntimes, type DistrictRecords } from "../server/gc";
import { stamp } from "../server/stamp";
import { MailEngine } from "../server/coordination/engine";
import { incidentOf } from "../server/operations/lines";
import { Vitals } from "../server/operations/vitals";
import { RUNTIMES_DIR, SEAT_TMP_DIR } from "../server/paths";

shipSql();

const OLD = new Date(Date.now() - (KEEP_LOG_DAYS + 1) * 86_400_000);
const POLL_MS = 10;

/** Waits for a file-system claim with a short pause between checks so polling yields to asynchronous deletes. */
function untilFs(what: string, holds: () => boolean): Promise<void> {
  return until(what, async () => {
    if (holds()) return true;
    await sleep(POLL_MS);
    return false;
  });
}

/** How many entries sit directly in `dir`, none when it is gone. */
function entryCount(dir: string): number {
  try {
    return readdirSync(dir).length;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

/** Empties `dir` of any files or folders left behind by a test. */
function clearDir(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) rmSync(join(dir, name), { recursive: true, force: true });
}

/** Fills `dir` with `files` small files, fifty a folder, and dates the tree before the keep; with `aged`, each file too. */
function bigTree(dir: string, files: number, aged = false): void {
  for (let index = 0; index < files; index += 1) {
    const part = Math.floor(index / 50);
    const folder = join(dir, `pack${part % 40}`, `part${part}`);
    if (index % 50 === 0) mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `asset${index}.meta`), "x");
    if (aged) utimesSync(join(folder, `asset${index}.meta`), OLD, OLD);
  }
  utimesSync(dir, OLD, OLD);
}

/** How many files lie under `dir`, none when it is gone; counted again where a folder went while they were counted. */
function filesUnder(dir: string): number {
  for (;;)
    try {
      if (!existsSync(dir)) return 0;
      return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).length;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
}

/** A room with no seat open, its GC's log kept, its CLI homes cleared by `runtimes`, `districts` expired after the leftovers, and the seats' temporary folders of `seats`. */
function room(runtimes: object = {}, districts: readonly DistrictRecords[] = [], seats = closedSeats()) {
  const paseo = {
    agents: { list: async () => ({ entries: [] }) },
    config: { get: async () => ({ config: { providers: {} } }) },
  };
  const engine = new MailEngine(hostOf(paseo), MAIL_POLICY, () => {}, { mailChars: MAIL_CHARS });
  const said: string[] = [];
  const forgot: string[] = [];
  const policy = { idleHoursBeforeArchive: {}, tellParent: false, runtimes };
  const gc = new Collector(
    hostOf(paseo),
    engine,
    policy as never,
    (line) => said.push(line),
    (id) => void forgot.push(id),
    () => [],
    seats.scratch,
    undefined,
    undefined,
    districts,
  );
  /** The folder of a seat closed for its keep, of `files` files. */
  const closed = (seat: string, files: number): string => {
    const dir = seats.opens(seat, 0);
    bigTree(dir, files);
    seats.closes(seat);
    return dir;
  };
  return { engine, gc, said, forgot, seats, closed };
}

test("a pass that deletes a closed seat's large temporary folder leaves the room's event loop free: the room's own vitals see no hold of heldMs", async (t) => {
  const { engine, gc, said, closed } = room();
  const tree = closed("d9a3785d-1", 20_000);
  const vitals = new Vitals(
    () => [],
    () => ({}),
    undefined,
    () => 0,
  );
  try {
    await gc.run();
    // the vitals' timer ticks every tenth of a second, late behind a hold: one has come by then
    await sleep(250);
    const lines = vitals.minute().map((one) => one.line);
    const held = (vitals.reading().loop as { maxMs: number }).maxMs;
    t.diagnostic(`the pass held the loop up to ${held} ms`);
    assert.equal(existsSync(tree), false, "the folder stayed");
    assert.ok(said.includes(`gc: deleted ${tree}, a closed seat's`), said.join("\n"));
    assert.deepEqual(
      lines.filter((line) => line.includes("event loop")),
      [],
      `held ${held} ms against the room's ${operations.vitals.heldMs}`,
    );
  } finally {
    vitals.close();
    engine.close();
  }
  assert.deepEqual(
    readdirSync(SEAT_TMP_DIR).filter((name) => name.startsWith(".")),
    [],
    "something was left aside",
  );
});

test("a closed seat that opens while the sweep deletes another's folder keeps its own, and one that opens just after its folder was judged finds a new folder whose files stay", async () => {
  const [first, again, after] = ["aaaaaaaa-1", "bbbbbbbb-1", "cccccccc-1"];
  const seats = closedSeats({
    host: {
      archivedAt: async (seat) => {
        // the seat opens the moment after the folder asked about was judged and set aside
        if (seat === first) setImmediate(() => opens(again));
        if (seat === after) setImmediate(() => opens(after));
        return seats.archives.get(seat) ?? null;
      },
    },
  });
  const { engine, gc, said, closed } = room({}, [], seats);
  const opens = (seat: string) => {
    gc.seatOpens(seat, "codex-peer");
    writeFileSync(join(seats.scratch.folderFor(seat), "new.txt"), "x");
  };
  const folders = [closed(first, 2_000), closed(again, 1), closed(after, 1)];
  try {
    await gc.run();
    assert.equal(existsSync(folders[0]), false);
    assert.equal(filesUnder(folders[1]), 2, "the folder of the seat that opened went");
    assert.deepEqual(readdirSync(folders[2]), ["new.txt"], "what the seat wrote went with its old folder");
    assert.deepEqual(readdirSync(SEAT_TMP_DIR).sort(), ["bbbbbbbb", "cccccccc"], said.join("\n"));
  } finally {
    engine.close();
    clearDir(SEAT_TMP_DIR);
  }
});

test("a seat that opens on a CLI home while the pass clears it keeps what its CLI writes there and the home's sessions", async () => {
  const home = (role: string) => join(RUNTIMES_DIR, "codex", role);
  bigTree(join(home("lens"), "tmp"), 2_000);
  bigTree(join(home("lens"), "sessions"), 200, true);
  bigTree(join(home("peer"), "sessions"), 200, true);
  const { engine, gc, said } = room({ codex: { rebuilt: ["tmp"], sessions: ["sessions"] } });
  let pass: Promise<unknown> | undefined;
  try {
    pass = gc.run();
    await untilFs(
      "the deletion of the lens home's scratch folder",
      () => !existsSync(join(home("lens"), "tmp")) || entryCount(join(home("lens"), "tmp")) < 40,
    );
    // a seat opens on each home, and the lens seat's CLI makes its scratch folder again
    gc.seatOpens("lens-seat", "codex-lens");
    gc.seatOpens("peer-seat", "codex-peer");
    mkdirSync(join(home("lens"), "tmp"), { recursive: true });
    writeFileSync(join(home("lens"), "tmp", "fresh"), "x");
    await pass;
    assert.deepEqual(readdirSync(join(home("lens"), "tmp")), ["fresh"], "what the new CLI wrote went");
    assert.deepEqual(readdirSync(home("lens")).sort(), ["sessions", "tmp"], "something was left aside");
    assert.equal(filesUnder(join(home("lens"), "sessions")), 200, "a session of an open seat's home went");
    assert.equal(filesUnder(join(home("peer"), "sessions")), 200, "a session of an open seat's home went");
    assert.ok(said.includes(`gc: deleted ${join(home("lens"), "tmp")}, which codex makes again`), said.join("\n"));
  } finally {
    await gc.stop();
    await pass?.catch(() => undefined);
    engine.close();
    rmSync(join(RUNTIMES_DIR, "codex"), { recursive: true, force: true });
  }
});

test("a seat that opens on a CLI home while its old session files are deleted keeps those not deleted yet", async () => {
  const runtimes = join(ROOM_HOME, "runtimes-opening");
  const sessions = join(runtimes, "codex", "peer", "sessions");
  bigTree(sessions, 1_000, true);
  let asked = 0;
  const open = () => new Set((asked += 1) > 300 ? ["codex-peer"] : []);
  await sweepRuntimes(runtimes, open, { codex: { rebuilt: [], sessions: ["sessions"] } }, new AbortController().signal);
  const kept = filesUnder(sessions);
  assert.ok(kept > 0 && kept < 1_000, `the home kept ${kept} of its sessions' files`);
});

test("a pass asked for while one deletes does not start, and a seat archived meanwhile is forgotten without waiting for the deletes", async () => {
  const { engine, gc, forgot, closed } = room();
  const tree = closed("eeeeeeee-1", 3_000);
  engine.rememberSeat({
    agentId: "gone-seat",
    parentAgentId: null,
    role: "peer",
    provider: "codex-peer",
    title: null,
    cwd: PROJECT,
    project: PROJECT,
  });
  let pass: Promise<unknown> | undefined;
  try {
    let ended = false;
    pass = gc.run().finally(() => (ended = true));
    await untilFs("the deletion of the folder", () => !existsSync(tree) || entryCount(tree) < 40);
    assert.equal(await gc.run(), null, "a second pass started beside the first");
    await gc.onArchived("gone-seat");
    assert.deepEqual(forgot, ["gone-seat"]);
    assert.equal(ended, false, "the folder went before the archived seat was forgotten: the test proves nothing");
    await pass;
    assert.equal(existsSync(tree), false);
  } finally {
    await gc.stop();
    await pass?.catch(() => undefined);
    engine.close();
    clearDir(SEAT_TMP_DIR);
  }
});

test("the room's stop ends a pass before its next call on the file system and runs no step after it; the next room's pass deletes what it left set aside", async () => {
  // one folder of many files: the stop comes between two deletes in it, not at the next folder
  const seats = closedSeats();
  const tree = seats.opens("ffffffff-1", 0);
  for (let index = 0; index < 5_000; index += 1) writeFileSync(join(tree, `asset${index}`), "x");
  seats.closes("ffffffff-1");
  let expired = 0;
  const later: DistrictRecords = { what: "records of a later step", expire: () => ((expired += 1), 0) };
  const { engine, gc, said } = room({}, [later], seats);
  try {
    let left: string[];
    let pass: Promise<unknown> | undefined;
    try {
      let ended = false;
      pass = gc.run().finally(() => (ended = true));
      await untilFs("the deletion of the folder set aside", () => {
        const names = readdirSync(SEAT_TMP_DIR);
        return names.length === 1 && names[0] !== "ffffffff" && entryCount(join(SEAT_TMP_DIR, names[0])) < 5_000;
      });
      await gc.stop();
      assert.equal(ended, true, "the stop came back before the pass ended");
      await pass;
      left = readdirSync(SEAT_TMP_DIR);
      assert.equal(left.length, 1, `the folder is not set aside: ${left.join(", ")}`);
      const kept = entryCount(join(SEAT_TMP_DIR, left[0]));
      assert.ok(kept > 0, "the delete ran to its end after the stop");
      // no call of the pass is still under way: its walk would take files on
      await readdir(join(SEAT_TMP_DIR, left[0]), { recursive: true });
      assert.equal(entryCount(join(SEAT_TMP_DIR, left[0])), kept, "a delete went on after the stop");
      assert.equal(expired, 0, "a step after the stop ran");
      assert.deepEqual(
        said.filter((line) => line.includes("failed")),
        [],
      );
      assert.equal(await gc.run(), null, "a pass started after the stop");
    } finally {
      await gc.stop();
      await pass?.catch(() => undefined);
      engine.close();
    }
    const next = room();
    let nextPass: Promise<unknown> | undefined;
    try {
      nextPass = next.gc.run();
      await nextPass;
      assert.deepEqual(readdirSync(SEAT_TMP_DIR), [], next.said.join("\n"));
      assert.ok(
        next.said.some((line) => line.startsWith("gc: deleted") && line.includes(tree)),
        next.said.join("\n"),
      );
    } finally {
      await next.gc.stop();
      await nextPass?.catch(() => undefined);
      next.engine.close();
    }
  } finally {
    clearDir(SEAT_TMP_DIR);
  }
});

/** Lets every folder under `dir` be written again. */
function unlock(dir: string): void {
  chmodSync(dir, 0o700);
  for (const entry of readdirSync(dir, { withFileTypes: true })) if (entry.isDirectory()) unlock(join(dir, entry.name));
}

test(
  "a closed seat's folder that cannot be deleted is named once, as no incident, and the other folders and the CLI homes are still cleared; once it can be, the next pass deletes it",
  { skip: process.getuid?.() === 0 && "a root user deletes past any mode" },
  async () => {
    const { engine, gc, said, closed } = room({ codex: { rebuilt: ["tmp"], sessions: [] } });
    const held = closed("a1111111-1", 0);
    const other = closed("b2222222-1", 1);
    const scratch = join(RUNTIMES_DIR, "codex", "lens", "tmp");
    for (const dir of [join(held, "work"), scratch]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "file"), "x");
    }
    // Windows keeps a folder that a program runs in; elsewhere a folder without write leave keeps its files
    const program =
      process.platform === "win32"
        ? spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: join(held, "work"), stdio: "ignore" })
        : null;
    if (!program) chmodSync(join(held, "work"), 0o500);
    try {
      for (let pass = 0; pass < 3; pass += 1) await gc.run();
      const stays = said.filter((line) => line.includes("a1111111"));
      assert.equal(stays.length, 1, `a folder held over several passes is said once: ${said.join("\n")}`);
      assert.equal(incidentOf(stays[0]), null, stays[0]);
      assert.equal(existsSync(other), false, "the folder after it was not deleted");
      assert.equal(existsSync(scratch), false, "the CLI homes were not cleared");
    } finally {
      if (program) {
        program.kill();
        await once(program, "exit");
      }
      for (const name of readdirSync(SEAT_TMP_DIR)) unlock(join(SEAT_TMP_DIR, name));
    }
    try {
      await gc.run();
      assert.deepEqual(readdirSync(SEAT_TMP_DIR), [], said.join("\n"));
      assert.ok(said.at(-1)?.startsWith("gc: deleted") && said.at(-1)?.includes(held), said.join("\n"));
    } finally {
      engine.close();
      rmSync(join(RUNTIMES_DIR, "codex"), { recursive: true, force: true });
    }
  },
);

test("the file sweep stopped while it deletes a folder set aside long ago names nothing of it and leaves the rest of it, and the next sweep deletes it", async () => {
  const removed = join(
    ROOM_HOME,
    "..",
    `${basename(ROOM_HOME)}.removed-${stamp(new Date(Date.now() - 400 * 86_400_000))}`,
  );
  bigTree(removed, 5_000);
  const end = new AbortController();
  const nextEnd = new AbortController();
  const sweep = collectFiles(ROOM_HOME, new Date(), undefined, end.signal);
  let again: Promise<string[]> | undefined;
  try {
    await untilFs("the deletion of the folder", () => entryCount(removed) < 40);
    end.abort();
    assert.deepEqual(
      (await sweep).filter((line) => line.includes(removed)),
      [],
    );
    const kept = filesUnder(removed);
    assert.ok(kept > 0, "the delete ran to its end after the stop");
    await readdir(removed, { recursive: true });
    assert.equal(filesUnder(removed), kept, "a delete went on after the stop");
    again = collectFiles(ROOM_HOME, new Date(), undefined, nextEnd.signal);
    const lines = await again;
    assert.equal(existsSync(removed), false);
    assert.ok(
      lines.some((line) => line.startsWith("deleted") && line.includes(removed)),
      lines.join("\n"),
    );
  } finally {
    end.abort();
    nextEnd.abort();
    await Promise.allSettled([sweep, again]);
    rmSync(removed, { recursive: true, force: true });
  }
});

/** A folder set aside beside the room home `days` ago, as Remove leaves one, of `files` files. */
function removedHome(days: number, files: number): string {
  const removed = join(
    ROOM_HOME,
    "..",
    `${basename(ROOM_HOME)}.removed-${stamp(new Date(Date.now() - days * 86_400_000))}`,
  );
  bigTree(removed, files);
  return removed;
}

test("the room's pass and the file sweep delete one tree at a time: a closed seat's folder waits while a removed room home goes", async () => {
  const removed = removedHome(400, 2_000);
  const { engine, gc, closed } = room();
  closed("dddddddd-1", 1_000);
  const end = new AbortController();
  const files = collectFiles(ROOM_HOME, new Date(), undefined, end.signal);
  const seats = gc.run();
  try {
    await untilFs("the deletion of the removed home", () => entryCount(removed) <= 30);
    assert.ok(entryCount(removed) > 0, "the removed home went before the seat's folder was checked");
    assert.equal(filesUnder(SEAT_TMP_DIR), 1_000, "the seat's folder was deleted beside the removed home");
    await Promise.all([files, seats]);
    assert.equal(existsSync(removed), false);
    assert.deepEqual(readdirSync(SEAT_TMP_DIR), []);
  } finally {
    end.abort();
    await gc.stop();
    await Promise.allSettled([files, seats]);
    engine.close();
    rmSync(removed, { recursive: true, force: true });
    clearDir(SEAT_TMP_DIR);
  }
});

test("the room's stop does not wait for the file sweep's tree its pass is queued behind", async () => {
  const removed = removedHome(400, 3_000);
  const { engine, gc, closed } = room();
  const tree = closed("11111111-1", 10);
  const filesEnd = new AbortController();
  const files = collectFiles(ROOM_HOME, new Date(), undefined, filesEnd.signal);
  let pass: Promise<unknown> | undefined;
  try {
    await untilFs("the deletion of the removed home", () => entryCount(removed) < 40);
    pass = gc.run();
    await untilFs("the seat's folder set aside, its delete waiting its turn", () => !existsSync(tree));
    await gc.stop();
    await pass;
    assert.ok(entryCount(removed) > 0, "the stop waited for the file sweep's tree");
    await files;
  } finally {
    await gc.stop();
    await pass?.catch(() => undefined);
    filesEnd.abort();
    await files.catch(() => undefined);
    engine.close();
    clearDir(SEAT_TMP_DIR);
    rmSync(removed, { recursive: true, force: true });
  }
});

test("what the CLI makes again, set aside by a sweep cut short, goes at the next sweep of its home", async () => {
  const runtimes = join(ROOM_HOME, "runtimes-cut");
  const home = join(runtimes, "codex", "lens");
  bigTree(join(home, "tmp"), 2_000);
  const table = { codex: { rebuilt: ["tmp"], sessions: [] } };
  const end = new AbortController();
  const nextEnd = new AbortController();
  const cut = sweepRuntimes(runtimes, () => new Set(), table, end.signal);
  let next: Promise<string[]> | undefined;
  try {
    await untilFs("the scratch folder set aside", () => !existsSync(join(home, "tmp")));
    end.abort();
    assert.deepEqual(await cut, []);
    assert.equal(readdirSync(home).length, 1, "the cut delete left nothing aside: the test proves nothing");
    next = sweepRuntimes(runtimes, () => new Set(), table, nextEnd.signal);
    const done = await next;
    assert.deepEqual(readdirSync(home), []);
    assert.equal(done.length, 1, done.join("\n"));
  } finally {
    end.abort();
    nextEnd.abort();
    await Promise.allSettled([cut, next]);
    rmSync(runtimes, { recursive: true, force: true });
  }
});

test("a file sweep started with an already aborted signal rewrites no registry-log and deletes nothing", async () => {
  const home = join(ROOM_HOME, "pre-aborted-file-sweep");
  const takenOut = join(home, "skills-local", "removed", "20200101-120000", "peer", "flaky");
  mkdirSync(takenOut, { recursive: true });
  const regFile = join(home, "registry-log.jsonl");
  const before =
    JSON.stringify({
      agentId: "old-a",
      role: "peer",
      provider: "claude-peer",
      cwd: PROJECT,
      at: OLD.toISOString(),
      archived: OLD.toISOString(),
    }) +
    "\n" +
    JSON.stringify({
      agentId: "old-b",
      role: "peer",
      provider: "claude-peer",
      cwd: PROJECT,
      at: OLD.toISOString(),
      archived: OLD.toISOString(),
    }) +
    "\n";
  writeFileSync(regFile, before);
  const end = new AbortController();
  end.abort();
  const done = await collectFiles(
    home,
    new Date(),
    { open: new Set(), configured: new Set(["claude-peer"]) },
    end.signal,
  );
  assert.deepEqual(done, []);
  assert.equal(readFileSync(regFile, "utf8"), before, "pre-aborted collectFiles rewrote registry-log.jsonl");
  assert.equal(existsSync(takenOut), true, "pre-aborted collectFiles deleted a local skill taken out long ago");
});

test("the room's stop during idle-seat archiving archives neither the seat being read nor seats after it", async () => {
  const idleAt = new Date(Date.now() - 5 * 3_600_000).toISOString();
  const makeIdleCollector = (holdAt: "seat" | "archive") => {
    const entered = deferred();
    const release = deferred();
    const reads: string[] = [];
    const archived: string[] = [];
    const entry = (id: string) => ({
      id,
      provider: "codex-scribe",
      title: `[Scribe] ${id}`,
      cwd: PROJECT,
      status: "idle",
      updatedAt: idleAt,
    });
    const paseo = {
      agents: {
        list: async () => ({ entries: [{ agent: entry("scribe-1") }, { agent: entry("scribe-2") }] }),
        ref: (id: string) => ({
          refresh: async () => {
            reads.push(id);
            if (holdAt === "seat" && id === "scribe-1") {
              entered.resolve();
              await release.promise;
            }
          },
          current: () => entry(id),
          archive: async () => {
            archived.push(id);
            if (holdAt === "archive" && id === "scribe-1") {
              entered.resolve();
              await release.promise;
            }
          },
        }),
      },
      config: { get: async () => ({ config: { providers: { "codex-scribe": {} } } }) },
    };
    const host = hostOf(paseo);
    const engine = new MailEngine(host, MAIL_POLICY, () => {}, { mailChars: MAIL_CHARS });
    for (const id of ["scribe-1", "scribe-2"])
      engine.rememberSeat({
        agentId: id,
        parentAgentId: null,
        role: "scribe",
        provider: "codex-scribe",
        title: `[Scribe] ${id}`,
        cwd: PROJECT,
        project: PROJECT,
      });
    const gc = new Collector(
      host,
      engine,
      { idleHoursBeforeArchive: { scribe: 1 }, tellParent: false, runtimes: {} } as never,
      () => {},
      () => {},
      () => [],
      scratchOf(),
    );
    return { engine, gc, entered, release, reads, archived };
  };

  // 1. stop while reading the first idle seat: neither seat is archived, and the second is never read
  const onSeat = makeIdleCollector("seat");
  try {
    const pass = onSeat.gc.run();
    await onSeat.entered.promise;
    const stopping = onSeat.gc.stop();
    onSeat.release.resolve();
    await stopping;
    await pass;
    assert.deepEqual(onSeat.archived, [], "a seat was archived after stop aborted during host.seat");
    assert.deepEqual(onSeat.reads, ["scribe-1"], "a second seat was read after stop");
  } finally {
    onSeat.engine.close();
  }

  // 2. stop while archiving the first idle seat: it finishes, and the second seat is neither read nor archived
  const onArchive = makeIdleCollector("archive");
  try {
    const pass = onArchive.gc.run();
    await onArchive.entered.promise;
    const stopping = onArchive.gc.stop();
    onArchive.release.resolve();
    await stopping;
    await pass;
    assert.deepEqual(onArchive.archived, ["scribe-1"], "a second seat was archived after stop");
    assert.deepEqual(onArchive.reads, ["scribe-1"], "a second seat was read after stop during host.archive");
  } finally {
    onArchive.engine.close();
  }
});
