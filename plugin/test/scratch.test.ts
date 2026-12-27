import { hostOf, MAIL_CHARS, MAIL_POLICY, ROOM_HOME, shipSql } from "./support/room";
import { ago, ahead, editRecord, fill, KEEP_MS, recorded } from "./support/scratch";
import assert from "node:assert/strict";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { afterEach, beforeEach, mock, test, type TestContext } from "node:test";
import { MailEngine } from "../server/coordination/engine";
import { collectFiles, Collector, KEEP_LOG_DAYS } from "../server/gc";
import { stamp } from "../server/stamp";
import { incidentOf } from "../server/operations/lines";
import { SCRATCH_FILE, SEAT_TMP_DIR } from "../server/paths";
import { Scratch, type ScratchDeps } from "../server/scratch";
import settings from "../shared/settings.json";
import { until } from "./support/until";

/** The seats' temporary folders over a room's life: which of them go, when, and what stays whatever happens, by passes of the room's own collector. */

shipSql();

const MINUTE = 60_000;
const GIB = 2 ** 30;
const OLD = new Date(Date.now() - (KEEP_LOG_DAYS + 1) * 86_400_000);

/** An app that holds these seats open, those archived at these times, what an answer on one seat does first, and the id it answers under where not the one asked for. */
interface App {
  answersAs?: string;
  open: Set<string>;
  archives: Map<string, string>;
  asked: string[];
  before?: (seat: string) => unknown;
}

const appOf = (): App => ({ open: new Set(), archives: new Map(), asked: [] });

const engines: MailEngine[] = [];

/** A room on `app`, as the plugin starts one: its collector, its seats' folders, its log and its verbs. */
function roomOn(app: App, over: Partial<ScratchDeps> = {}) {
  const host = hostOf({
    agents: {
      list: async () => ({ entries: [...app.open].map((id) => ({ agent: { id, provider: "codex-peer" } })) }),
      ref: (id: string) => ({
        refresh: async () => {
          app.asked.push(id);
          await app.before?.(id);
        },
        current: () =>
          app.open.has(id) || app.archives.has(id)
            ? { id: app.answersAs ?? id, archivedAt: app.archives.get(id) }
            : null,
      }),
    },
    config: { get: async () => ({ config: { providers: {} } }) },
  });
  const engine = new MailEngine(host, MAIL_POLICY, () => {}, { mailChars: MAIL_CHARS });
  engines.push(engine);
  const said: string[] = [];
  const log = (line: string) => void said.push(line);
  const scratch = new Scratch({ host, awaitsVerdict: () => false, floorGiB: 0, log, ...over });
  const policy = { idleHoursBeforeArchive: {}, tellParent: false, runtimes: {} };
  const gc = new Collector(
    host,
    engine,
    policy as never,
    log,
    () => {},
    () => [],
    scratch,
  );
  return {
    gc,
    said,
    /** The seat opens, as the room hears it, and its programs write `files` files; its folder. */
    opens(seat: string, files = 1): string {
      app.archives.delete(seat);
      app.open.add(seat);
      gc.seatOpens(seat, "codex-peer");
      const dir = scratch.folderFor(seat);
      fill(dir, files);
      return dir;
    },
    /** The app archives the seat `ms` ago and tells the room. */
    closes(seat: string, ms = KEEP_MS): void {
      ago(ms, () => {
        archive(app, seat);
        scratch.archived(seat, app.archives.get(seat));
      });
    },
    /** What the room said of folders that stay. */
    stays: () => said.filter((line) => line.includes(" stays: ")),
  };
}

/** The app archives a seat now, while no room hears it. */
function archive(app: App, seat: string): void {
  app.open.delete(seat);
  app.archives.set(seat, new Date().toISOString());
}

/** What stands directly in the scratch root. */
const left = () => readdirSync(SEAT_TMP_DIR).sort();

const asideOf = (row: { id: string }) => join(SEAT_TMP_DIR, `.seatwork-gone-${row.id}`);

/** The free space the volume reads as, by call: each answer is GiB free to the room, or an error; the volume's own free blocks are plenty. */
function volume(t: TestContext, free: (call: number) => number | Error) {
  let calls = 0;
  t.mock.method(fs.promises, "statfs", async () => {
    const answer = free((calls += 1));
    if (answer instanceof Error) throw answer;
    return { bavail: (answer * GIB) / 4096, bsize: 4096, bfree: 1e12 };
  });
}

beforeEach(() => {
  rmSync(SEAT_TMP_DIR, { recursive: true, force: true });
  rmSync(SCRATCH_FILE, { recursive: true, force: true });
  mkdirSync(SEAT_TMP_DIR);
});
afterEach(() => {
  for (const engine of engines.splice(0)) engine.close();
});

test("a closed seat's folder of many files goes six hours after the room saw it archived, not before, over a restart of the room", async () => {
  const app = appOf();
  const first = roomOn(app);
  const dir = first.opens("d9a3785d-1", 500);
  first.closes("d9a3785d-1", settings.keepScratchHours * 3_600_000 - MINUTE);
  await first.gc.run();
  assert.equal(existsSync(dir), true, "it went before its keep");
  const next = roomOn(app);
  await ahead(2 * MINUTE, () => next.gc.run());
  assert.deepEqual(left(), []);
  assert.deepEqual(recorded(), []);
  assert.deepEqual(next.said, [`gc: deleted ${dir}, a closed seat's`]);
});

test("a folder that was there before its seat opened stays, as one of an earlier version is, also once its seat opened again and was archived", async (t) => {
  volume(t, () => 0);
  const dir = join(SEAT_TMP_DIR, "12345678");
  fill(dir, 3);
  utimesSync(dir, OLD, OLD);
  const app = appOf();
  const room = roomOn(app, { floorGiB: 30 });
  await room.gc.run();
  assert.equal(room.opens("12345678-seat"), dir, "the seat works in another folder than its own");
  room.closes("12345678-seat");
  await room.gc.run();
  await roomOn(app, { floorGiB: 30 }).gc.run();
  assert.deepEqual(left(), ["12345678"]);
});

test("what no record names stays whatever its age and however short the volume: an aside of another sweep, the reviews, a bridge's folder, an eight-character name, a file", async (t) => {
  volume(t, () => 0);
  const names = [".seatwork-gone-aaaaaaaa-1", "bridge-1", "deadbeef", "reviews"];
  for (const name of names) {
    fill(join(SEAT_TMP_DIR, name), 1);
    utimesSync(join(SEAT_TMP_DIR, name), OLD, OLD);
  }
  writeFileSync(join(SEAT_TMP_DIR, "note"), "x");
  const app = appOf();
  const room = roomOn(app, { floorGiB: 30 });
  room.opens("cafebabe-1");
  room.closes("cafebabe-1");
  await room.gc.run();
  assert.deepEqual(left(), [...names, "note"].sort());
});

test("a seat opens with its folder though the record cannot be written, and that folder stays", async () => {
  const app = appOf();
  const room = roomOn(app);
  // a folder at the name the record is written under first
  mkdirSync(`${SCRATCH_FILE}.tmp`);
  const dir = room.opens("aaaaaaaa-1");
  assert.equal(existsSync(join(dir, "part0", "file0")), true);
  rmSync(`${SCRATCH_FILE}.tmp`, { recursive: true });
  room.closes("aaaaaaaa-1");
  await room.gc.run();
  await roomOn(app).gc.run();
  assert.deepEqual(left(), ["aaaaaaaa"]);
  assert.deepEqual(room.said.map(incidentOf), [null], room.said.join("\n"));
});

test("a removal that cannot be put on record first is not begun, and is once it can be", async () => {
  const app = appOf();
  const room = roomOn(app);
  room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1");
  mkdirSync(`${SCRATCH_FILE}.tmp`);
  await room.gc.run();
  assert.deepEqual(left(), ["aaaaaaaa"]);
  rmSync(`${SCRATCH_FILE}.tmp`, { recursive: true });
  await room.gc.run();
  assert.deepEqual(left(), []);
});

test("another directory at the name of a recorded folder stays, and what the record named is not looked for elsewhere", async () => {
  const app = appOf();
  const room = roomOn(app);
  const dir = room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1");
  rmSync(dir, { recursive: true });
  // its file number may be the one just freed
  fill(dir, 2);
  for (let pass = 0; pass < 2; pass += 1) await room.gc.run();
  assert.equal(readdirSync(join(dir, "part0")).length, 2);
  assert.equal(room.stays().length, 1, room.said.join("\n"));
  assert.equal(incidentOf(room.stays()[0]), null);
});

test("a folder on record goes only while its device, its number and its birth are each the recorded ones", async () => {
  const app = appOf();
  const first = roomOn(app);
  first.opens("aaaaaaaa-1");
  first.closes("aaaaaaaa-1");
  const [whole] = recorded();
  for (const part of ["dev", "ino", "born"]) {
    editRecord(([row]) => Object.assign(row, whole, { [part]: `${BigInt(whole[part]) + 1n}` }));
    await roomOn(app).gc.run();
    assert.deepEqual(left(), ["aaaaaaaa"], part);
  }
  editRecord(([row]) => Object.assign(row, whole));
  await roomOn(app).gc.run();
  assert.deepEqual(left(), []);
});

test("nothing is set aside onto what already stands at that name", async () => {
  const app = appOf();
  const room = roomOn(app);
  room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1");
  const aside = asideOf(recorded()[0]);
  mkdirSync(aside);
  await room.gc.run();
  assert.deepEqual(left(), [basename(aside), "aaaaaaaa"].sort());
});

test("a seat that opens again after its folder was taken away has one entry, of the folder it opened with", async () => {
  const app = appOf();
  const room = roomOn(app);
  rmSync(room.opens("aaaaaaaa-1"), { recursive: true });
  room.opens("aaaaaaaa-1");
  assert.equal(recorded().length, 1);
  room.closes("aaaaaaaa-1");
  await room.gc.run();
  assert.deepEqual(left(), []);
});

test("a link at the name of a recorded folder stays with what it leads to, though the record names the link itself", async () => {
  const app = appOf();
  const target = join(ROOM_HOME, "linked-to");
  fill(target, 1);
  const dir = roomOn(app).opens("aaaaaaaa-1");
  rmSync(dir, { recursive: true });
  symlinkSync(target, dir, "junction");
  const { dev, ino, birthtimeNs } = fs.lstatSync(dir, { bigint: true });
  editRecord(([row]) => Object.assign(row, { dev: `${dev}`, ino: `${ino}`, born: `${birthtimeNs}` }));
  const room = roomOn(app);
  room.closes("aaaaaaaa-1");
  await room.gc.run();
  assert.equal(fs.lstatSync(dir).isSymbolicLink(), true);
  assert.equal(existsSync(join(target, "part0", "file0")), true);
});

test("a folder whose name two seats share stays once both are closed, said once over restarts", async () => {
  const app = appOf();
  const room = roomOn(app);
  room.opens("aaaaaaaa-1");
  room.opens("aaaaaaaa-2");
  for (const seat of ["aaaaaaaa-1", "aaaaaaaa-2"]) room.closes(seat);
  await room.gc.run();
  const next = roomOn(app);
  await next.gc.run();
  assert.deepEqual(left(), ["aaaaaaaa"]);
  assert.deepEqual([...room.stays(), ...next.stays()].map(incidentOf), [null]);
});

test("a folder a second seat of the name made anew, the first's taken away while it was open, stays too", async () => {
  const app = appOf();
  const room = roomOn(app);
  rmSync(room.opens("aaaaaaaa-1"), { recursive: true });
  room.opens("aaaaaaaa-2");
  room.closes("aaaaaaaa-1", MINUTE);
  room.closes("aaaaaaaa-2");
  await room.gc.run();
  assert.deepEqual(left(), ["aaaaaaaa"]);
});

test("another seat of the name that opens while the app is asked about a folder keeps it, once closed too", async () => {
  const app = appOf();
  const room = roomOn(app);
  const dir = room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1");
  app.before = () => {
    app.before = undefined;
    room.opens("aaaaaaaa-2", 3);
  };
  await room.gc.run();
  assert.equal(readdirSync(join(dir, "part0")).length, 3);
  room.closes("aaaaaaaa-2", MINUTE);
  await room.gc.run();
  assert.equal(existsSync(dir), true, "the second seat's files went by the hours of the first");
});

test("a folder Windows holds for a moment is judged again before the next try: another seat of its name that opened meanwhile keeps it", async (t) => {
  const app = appOf();
  const room = roomOn(app);
  const dir = room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1");
  const { platform } = process;
  t.after(() => Object.defineProperty(process, "platform", { value: platform }));
  Object.defineProperty(process, "platform", { value: "win32" });
  const rename = fs.renameSync;
  let held = false;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (held || !basename(to).startsWith(".seatwork-gone-")) return rename(from, to);
    held = true;
    setImmediate(() => room.opens("aaaaaaaa-2", 3));
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  });
  await room.gc.run();
  assert.equal(held, true, "the folder was not tried: the test proves nothing");
  assert.equal(existsSync(dir), true, "the folder went at the next try, with what the second seat wrote");
  assert.equal(readdirSync(join(dir, "part0")).length, 3);
});

test("a seat that opens on a folder whose removal was put on record but not begun, its name another's too, shares it: it stays", async () => {
  const app = appOf();
  const first = roomOn(app);
  first.opens("aaaaaaaa-1");
  first.closes("aaaaaaaa-1");
  editRecord(([row]) => (row.state = "removing"));
  const room = roomOn(app);
  room.opens("aaaaaaaa-2");
  room.closes("aaaaaaaa-2", MINUTE);
  await room.gc.run();
  assert.deepEqual(left(), ["aaaaaaaa"]);
});

test("a closed seat's folder stays while an open seat uses its name, though the room never heard that one open", async () => {
  const app = appOf();
  const room = roomOn(app);
  room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1");
  app.open.add("aaaaaaaa-2");
  await room.gc.run();
  assert.deepEqual(left(), ["aaaaaaaa"]);
  app.open.delete("aaaaaaaa-2");
  await room.gc.run();
  assert.deepEqual(left(), []);
});

test("past the record's bound a seat opens with a folder that is not on record, and stays", async () => {
  const app = appOf();
  roomOn(app).opens("aaaaaaaa-1");
  editRecord((rows) => {
    for (let index = 1; index < settings.scratchRecordMost; index += 1)
      rows.push({ ...rows[0], id: index.toString(16).padStart(16, "0"), seat: `b${index}` });
  });
  const room = roomOn(app);
  room.opens("cccccccc-1");
  room.closes("cccccccc-1");
  await room.gc.run();
  assert.deepEqual(left(), ["aaaaaaaa", "cccccccc"]);
  assert.deepEqual(
    recorded().map((row) => row.seat),
    ["aaaaaaaa-1"],
    "the rows of folders that are gone stayed",
  );
});

test("a row of the record that names a place outside the scratch root, or holds no whole close, takes nothing", async () => {
  const app = appOf();
  const outside = join(ROOM_HOME, "outsi");
  fill(outside, 1);
  roomOn(app).opens("aaaaaaaa-1");
  roomOn(app).closes("aaaaaaaa-1");
  const { dev, ino, birthtimeNs } = fs.lstatSync(outside, { bigint: true });
  const own = { dev: `${dev}`, ino: `${ino}`, born: `${birthtimeNs}` };
  editRecord((rows) => {
    const [row] = rows;
    rows.push({ ...structuredClone(row), ...own, id: "0".repeat(16), seat: "../outsi" });
    rows.push({ ...structuredClone(row), ...own, id: "/../../outsi", seat: "eeeeeeee-1", state: "removing" });
    row.closed.seen = null;
  });
  app.archives.set("../outsi", app.archives.get("aaaaaaaa-1")!);
  const room = roomOn(app);
  await room.gc.run();
  assert.equal(existsSync(join(outside, "part0", "file0")), true);
  assert.deepEqual(left(), ["aaaaaaaa"]);
  assert.deepEqual(room.said, [], "a row that names no folder of the room's stopped the pass");
});

test("a record that cannot be read for a while is not begun anew: its folders go once it can be; one that holds no JSON leaves its folders and takes new ones", async () => {
  const app = appOf();
  const before = roomOn(app);
  before.opens("aaaaaaaa-1");
  before.closes("aaaaaaaa-1");
  renameSync(SCRATCH_FILE, `${SCRATCH_FILE}.held`);
  mkdirSync(SCRATCH_FILE);
  const room = roomOn(app);
  room.opens("bbbbbbbb-1");
  await room.gc.run();
  assert.deepEqual(left(), ["aaaaaaaa", "bbbbbbbb"]);
  rmSync(SCRATCH_FILE, { recursive: true });
  renameSync(`${SCRATCH_FILE}.held`, SCRATCH_FILE);
  await room.gc.run();
  assert.deepEqual(left(), ["bbbbbbbb"]);

  const said = [...room.said];
  for (const text of ["[{", "{}", "null"]) {
    writeFileSync(SCRATCH_FILE, text);
    const anew = roomOn(app);
    anew.opens("cccccccc-1");
    anew.closes("cccccccc-1");
    await anew.gc.run();
    assert.deepEqual(left(), ["bbbbbbbb"]);
    const aside = readdirSync(ROOM_HOME).filter((name) => name.startsWith("scratch.json.corrupt-"));
    assert.deepEqual(
      aside.map((name) => readFileSync(join(ROOM_HOME, name), "utf8")),
      [text],
    );
    assert.equal(anew.said.filter((line) => aside.some((name) => line.includes(name))).length, 1, text);
    for (const name of aside) rmSync(join(ROOM_HOME, name));
    said.push(...anew.said);
  }
  assert.deepEqual(said.map(incidentOf).filter(Boolean), []);
});

test("an archive the room did not hear counts from the pass that first reads it", async () => {
  const app = appOf();
  const room = roomOn(app);
  room.opens("aaaaaaaa-1");
  ago(10 * KEEP_MS, () => archive(app, "aaaaaaaa-1"));
  await room.gc.run();
  await ahead(KEEP_MS - MINUTE, () => room.gc.run());
  assert.deepEqual(left(), ["aaaaaaaa"], "the hours before the room saw it were counted");
  await ahead(KEEP_MS + MINUTE, () => room.gc.run());
  assert.deepEqual(left(), []);
});

test("a seat opened and archived again while the room was down has its hours anew", async () => {
  const app = appOf();
  const room = roomOn(app);
  room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1", 10 * KEEP_MS);
  archive(app, "aaaaaaaa-1");
  const next = roomOn(app);
  await next.gc.run();
  await ahead(KEEP_MS - MINUTE, () => next.gc.run());
  assert.deepEqual(left(), ["aaaaaaaa"]);
  await ahead(KEEP_MS + MINUTE, () => next.gc.run());
  assert.deepEqual(left(), []);
});

test("a close the app dates anew just before an early removal puts it off to the next pass", async (t) => {
  volume(t, () => 0);
  const app = appOf();
  const room = roomOn(app, { floorGiB: 30 });
  room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1", MINUTE);
  archive(app, "aaaaaaaa-1");
  await room.gc.run();
  assert.deepEqual(left(), ["aaaaaaaa"]);
  await room.gc.run();
  assert.deepEqual(left(), []);
});

test("a seat the app no longer says is archived, does not know, dates ahead of the clock or answers nothing about keeps its folder, however short the volume; a restore ends its close", async (t) => {
  volume(t, () => 0);
  const answers: Record<string, (app: App, seat: string) => void> = {
    // restored in the app alone: neither its list nor the room's hook told of it
    restored: (app, seat) => void app.archives.set(seat, null as never),
    unknown: (app, seat) => void app.archives.delete(seat),
    ahead: (app, seat) => void app.archives.set(seat, new Date(Date.now() + 60 * MINUTE).toISOString()),
    undated: (app, seat) => void app.archives.set(seat, "soon"),
    another: (app) => void (app.answersAs = "another-1"),
    silent: (app) => void (app.before = () => Promise.reject(new Error("no answer"))),
  };
  for (const [name, answer] of Object.entries(answers)) {
    const app = appOf();
    const room = roomOn(app, { floorGiB: 30 });
    const seat = `${name}--`.slice(0, 8);
    const dir = room.opens(seat);
    room.closes(seat);
    const at = app.archives.get(seat)!;
    answer(app, seat);
    for (let pass = 0; pass < 2; pass += 1) await room.gc.run();
    assert.equal(existsSync(dir), true, name);
    const stays = room.stays().filter((line) => line.includes(seat));
    assert.deepEqual(stays.map(incidentOf), name === "silent" ? [null] : [], room.said.join("\n"));
    // the same archive again: only the one whose answer did not come still has its close
    app.before = app.answersAs = undefined;
    app.archives.set(seat, at);
    await roomOn(app).gc.run();
    assert.equal(existsSync(dir), name !== "silent", `${name}: its close`);
  }
});

test("a pass asks the app about a bounded number of seats whose archive it has not seen, others at the next", async () => {
  const app = appOf();
  const room = roomOn(app);
  const seats = Array.from({ length: settings.scratchReadsMost + 5 }, (_, index) => `a${index}`);
  for (const seat of seats) room.opens(seat, 0);
  app.open.clear();
  app.asked.length = 0;
  await room.gc.run();
  assert.equal(app.asked.length, settings.scratchReadsMost);
  await room.gc.run();
  assert.deepEqual(new Set(app.asked), new Set(seats), "a seat the app does not know kept another from being asked");
});

test("an open seat is not asked about", async () => {
  const app = appOf();
  const room = roomOn(app);
  room.opens("aaaaaaaa-1");
  app.asked.length = 0;
  await room.gc.run();
  assert.deepEqual(app.asked, []);
});

test("a seat that opens while the app is asked about it, its answer already old, keeps its folder and its files", async () => {
  const app = appOf();
  const room = roomOn(app);
  const dir = room.opens("aaaaaaaa-1", 3);
  room.closes("aaaaaaaa-1");
  const at = app.archives.get("aaaaaaaa-1")!;
  app.before = () => {
    app.before = undefined;
    room.opens("aaaaaaaa-1", 4);
    app.archives.set("aaaaaaaa-1", at);
  };
  await room.gc.run();
  assert.equal(readdirSync(join(dir, "part0")).length, 4);
  assert.equal(recorded()[0].state, "kept");
});

test("an opening that came to nothing gives a closed seat its hours anew", async () => {
  const app = appOf();
  const room = roomOn(app);
  room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1");
  const at = app.archives.get("aaaaaaaa-1")!;
  room.opens("aaaaaaaa-1");
  app.open.delete("aaaaaaaa-1");
  app.archives.set("aaaaaaaa-1", at);
  await room.gc.run();
  assert.deepEqual(left(), ["aaaaaaaa"]);
  await ahead(KEEP_MS + MINUTE, () => room.gc.run());
  assert.deepEqual(left(), []);
});

test("a clock set back while the app is asked keeps a folder whose hours are then not over", async () => {
  const app = appOf();
  const room = roomOn(app);
  room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1", MINUTE);
  await ahead(KEEP_MS, async () => {
    const now = Date.now();
    app.before = () => mock.timers.setTime(now - 2 * MINUTE);
    await room.gc.run();
  });
  assert.deepEqual(left(), ["aaaaaaaa"]);
});

test("a room that stops while the app is asked about a folder leaves it at its name", async () => {
  const app = appOf();
  const room = roomOn(app);
  room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1");
  let stopped: Promise<unknown> | undefined;
  app.before = () => void (stopped = room.gc.stop());
  await room.gc.run();
  await stopped;
  assert.deepEqual(left(), ["aaaaaaaa"]);
  assert.equal(recorded()[0].state, "kept");
  assert.deepEqual(room.said, []);
});

test("a folder Windows holds for a moment is asked about again before the next try: one its app restored meanwhile stays", async (t) => {
  const app = appOf();
  const room = roomOn(app);
  room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1");
  const { platform } = process;
  t.after(() => Object.defineProperty(process, "platform", { value: platform }));
  Object.defineProperty(process, "platform", { value: "win32" });
  const rename = fs.renameSync;
  let held = 0;
  t.mock.method(fs, "renameSync", (from: string, to: string) => {
    if (!basename(to).startsWith(".seatwork-gone-") || (held += 1) > 1) return rename(from, to);
    app.archives.delete("aaaaaaaa-1");
    throw Object.assign(new Error("busy"), { code: "EBUSY" });
  });
  await room.gc.run();
  assert.equal(held, 1, "the folder was tried again");
  assert.deepEqual(left(), ["aaaaaaaa"]);
  archive(app, "aaaaaaaa-1");
  await room.gc.run();
  await ahead(KEEP_MS + MINUTE, () => room.gc.run());
  assert.deepEqual(left(), [], "the next pass does not take it once it can");
});

test("a folder a program has a file open in is whole or set aside after a pass, and gone after one once the program lets go", async () => {
  const app = appOf();
  const room = roomOn(app);
  const dir = room.opens("aaaaaaaa-1", 120);
  room.closes("aaaaaaaa-1");
  const file = fs.openSync(join(dir, "part1", "file60"), "r");
  try {
    await room.gc.run();
    if (existsSync(dir)) assert.equal(readdirSync(dir, { recursive: true }).length, 123, "part of it went");
  } finally {
    fs.closeSync(file);
  }
  await room.gc.run();
  assert.deepEqual(left(), [], room.said.join("\n"));
});

test("a deep tree of read-only files goes", async () => {
  const app = appOf();
  const room = roomOn(app);
  const deep = join(room.opens("aaaaaaaa-1"), ...Array.from({ length: 12 }, () => "a-folder-of-a-long-name"));
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "file"), "x");
  chmodSync(join(deep, "file"), 0o444);
  room.closes("aaaaaaaa-1");
  await room.gc.run();
  assert.deepEqual(left(), [], room.said.join("\n"));
});

test("a hand-in without a verdict keeps its writer's folder, however short the volume, also one that comes while the app is asked; a record of hand-ins that does not answer puts it off, said once", async (t) => {
  volume(t, () => 0);
  const app = appOf();
  let answer: () => boolean = () => true;
  const room = roomOn(app, { floorGiB: 30, awaitsVerdict: () => answer() });
  room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1");
  room.opens("bbbbbbbb-1");
  room.closes("bbbbbbbb-1", MINUTE);
  const both = ["aaaaaaaa", "bbbbbbbb"];
  await room.gc.run();
  assert.deepEqual(left(), both);
  assert.deepEqual(room.stays(), []);
  answer = () => false;
  app.before = () => void (answer = () => true);
  await room.gc.run();
  assert.deepEqual(left(), both, "a hand-in that came while the app was asked was not seen");
  app.before = undefined;
  answer = () => {
    throw new Error("the record store is locked");
  };
  for (let pass = 0; pass < 2; pass += 1) await room.gc.run();
  assert.deepEqual(left(), both);
  assert.deepEqual(room.stays().map(incidentOf), [null, null], room.said.join("\n"));
  answer = () => false;
  await room.gc.run();
  assert.deepEqual(left(), []);
});

test("a hand-in keeps its writer's folder while a seat that may judge it is open to the pass: one the app lists and the room does not hold, or one that opens while the app is asked", async () => {
  const app = appOf();
  const room = roomOn(app, { awaitsVerdict: (_seat, open) => open.includes("judge-1") });
  room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1");
  app.open.add("judge-1");
  await room.gc.run();
  assert.deepEqual(left(), ["aaaaaaaa"], "the seat the app lists was not counted");
  app.open.delete("judge-1");
  app.before = () => room.gc.seatOpens("judge-1", "codex-peer");
  await room.gc.run();
  assert.deepEqual(left(), ["aaaaaaaa"], "the seat that opened during the pass was not counted");
  app.before = undefined;
  await room.gc.run();
  assert.deepEqual(left(), []);
});

test("a removal put on record but not begun gives no right: its seat open again keeps the folder, and closed again it has its hours", async () => {
  const app = appOf();
  const room = roomOn(app);
  room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1");
  editRecord(([row]) => (row.state = "removing"));
  app.archives.delete("aaaaaaaa-1");
  app.open.add("aaaaaaaa-1");
  const next = roomOn(app);
  await next.gc.run();
  assert.deepEqual(left(), ["aaaaaaaa"]);
  assert.deepEqual(next.stays(), []);
  archive(app, "aaaaaaaa-1");
  await next.gc.run();
  assert.deepEqual(left(), ["aaaaaaaa"]);
  await ahead(KEEP_MS + MINUTE, () => next.gc.run());
  assert.deepEqual(left(), []);
});

/** A room stopped dead just after it set a closed seat's folder aside; the row of its record. */
function cutAfterRename(app: App, seat: string): { id: string } {
  const room = roomOn(app);
  const dir = room.opens(seat, 3);
  room.closes(seat);
  editRecord((rows) => (rows.find((row) => row.seat === seat).state = "removing"));
  const row = recorded().find((one) => one.seat === seat);
  renameSync(dir, asideOf(row));
  return row;
}

test("a folder set aside when the room was cut off is deleted at the next pass, and the folder its seat, or another of its name, opened with since stays whole on a record of its own", async () => {
  const app = appOf();
  for (const [seat, since] of [
    ["aaaaaaaa-1", null],
    ["bbbbbbbb-1", "bbbbbbbb-1"],
    ["cccccccc-1", "cccccccc-2"],
  ] as const) {
    cutAfterRename(app, seat);
    const room = roomOn(app);
    if (since) room.opens(since, 2);
    await room.gc.run();
    const name = seat.slice(0, 8);
    assert.deepEqual(left(), since ? [name] : [], seat);
    if (!since) continue;
    assert.equal(readdirSync(join(SEAT_TMP_DIR, name, "part0")).length, 2);
    room.closes(since);
    await room.gc.run();
    assert.deepEqual(left(), [], `${since}: its new folder is not managed`);
  }
});

test("a removal done but not ended on record ends at the next pass, and takes nothing opened since", async () => {
  const app = appOf();
  rmSync(asideOf(cutAfterRename(app, "aaaaaaaa-1")), { recursive: true });
  rmSync(asideOf(cutAfterRename(app, "bbbbbbbb-1")), { recursive: true });
  const room = roomOn(app);
  room.opens("bbbbbbbb-1");
  await room.gc.run();
  assert.deepEqual(left(), ["bbbbbbbb"]);
  assert.deepEqual(
    recorded().map((row) => [row.seat, row.state]),
    [["bbbbbbbb-1", "kept"]],
  );
});

test("a removal cut short that what stands there does not settle is left, said once: another folder at the set-aside name, or one no record names at the seat's", async () => {
  const app = appOf();
  const replaced = asideOf(cutAfterRename(app, "aaaaaaaa-1"));
  rmSync(replaced, { recursive: true });
  fill(replaced, 1);
  const both = asideOf(cutAfterRename(app, "bbbbbbbb-1"));
  fill(join(SEAT_TMP_DIR, "bbbbbbbb"), 1);
  const names = [basename(replaced), basename(both), "bbbbbbbb"].sort();
  const room = roomOn(app);
  for (let pass = 0; pass < 2; pass += 1) await room.gc.run();
  const next = roomOn(app);
  await next.gc.run();
  assert.deepEqual(left(), names);
  assert.equal(recorded().length, 2, "a folder left went off the record, which alone tells whose it is");
  assert.deepEqual([...room.stays(), ...next.stays()].map(incidentOf), [null, null], room.said.join("\n"));
});

/** Looks at `path` that give no answer while `failing` says so, by the count of looks at it. */
function unreadable(t: TestContext, path: string, failing: (look: number) => boolean) {
  const lstat = fs.lstatSync;
  let looks = 0;
  t.mock.method(fs, "lstatSync", (at: string, options: object) => {
    if (at === path && failing((looks += 1))) throw Object.assign(new Error("i/o error"), { code: "EIO" });
    return lstat(at, options);
  });
}

test("a removal cut short whose folders cannot be looked at is left and said once, and the next look that answers settles it: finished, back to kept, or a conflict", async (t) => {
  const NAME = join(SEAT_TMP_DIR, "aaaaaaaa");
  const cases: Record<string, { lay(app: App): string; silent: "name" | "aside"; ends: string[] | null }> = {
    "set aside, its set-aside name silent": {
      lay: (app) => asideOf(cutAfterRename(app, "aaaaaaaa-1")),
      silent: "aside",
      ends: [],
    },
    "set aside, its own name silent": {
      lay: (app) => asideOf(cutAfterRename(app, "aaaaaaaa-1")),
      silent: "name",
      ends: [],
    },
    "never set aside": {
      lay(app) {
        const aside = asideOf(cutAfterRename(app, "aaaaaaaa-1"));
        renameSync(aside, NAME);
        return aside;
      },
      silent: "name",
      ends: [],
    },
    "both there": {
      lay(app) {
        const aside = asideOf(cutAfterRename(app, "aaaaaaaa-1"));
        fill(NAME, 1);
        return aside;
      },
      silent: "aside",
      ends: null,
    },
  };
  for (const [name, { lay, silent, ends }] of Object.entries(cases)) {
    rmSync(SEAT_TMP_DIR, { recursive: true });
    mkdirSync(SEAT_TMP_DIR);
    rmSync(SCRATCH_FILE, { force: true });
    const app = appOf();
    const aside = lay(app);
    const before = left();
    let failing = true;
    unreadable(t, silent === "aside" ? aside : NAME, () => failing);
    const room = roomOn(app);
    for (let pass = 0; pass < 3; pass += 1) await room.gc.run();
    const next = roomOn(app);
    await next.gc.run();
    assert.deepEqual(left(), before, name);
    assert.equal(recorded()[0].state, "removing", name);
    assert.deepEqual([...room.said, ...next.said].map(incidentOf), [null], `${name}: ${room.said.join("\n")}`);
    failing = false;
    await next.gc.run();
    assert.deepEqual(left(), ends ?? before, name);
    if (!ends) assert.equal(recorded()[0].state, "conflict", name);
    t.mock.restoreAll();
  }
});

test("a folder set aside whose look gives no answer at its turn to be deleted is left to the next pass, and one gone by then is not said deleted", async (t) => {
  const app = appOf();
  const aside = asideOf(cutAfterRename(app, "aaaaaaaa-1"));
  // the first look settles that it is to be finished, the second is at its turn
  unreadable(t, aside, (look) => look === 2);
  const room = roomOn(app);
  await room.gc.run();
  assert.deepEqual(left(), [basename(aside)]);
  assert.deepEqual(room.stays().map(incidentOf), [null]);
  t.mock.restoreAll();
  const lstat = fs.lstatSync;
  let looks = 0;
  t.mock.method(fs, "lstatSync", (at: string, options: object) => {
    if (at === aside && (looks += 1) === 2) rmSync(aside, { recursive: true });
    return lstat(at, options);
  });
  await room.gc.run();
  await room.gc.run();
  assert.deepEqual(recorded(), []);
  assert.equal(room.said.length, 1, room.said.join("\n"));
});

test("a removal cut short that a look settled is said again where a later one has no answer", async (t) => {
  const app = appOf();
  const dir = roomOn(app).opens("aaaaaaaa-1");
  for (let time = 0; time < 2; time += 1) {
    editRecord(([row]) => (row.state = "removing"));
    let failing = true;
    unreadable(t, dir, () => failing);
    const room = roomOn(app);
    await room.gc.run();
    assert.equal(room.stays().length, 1, `time ${time + 1}`);
    failing = false;
    await room.gc.run();
    assert.equal(recorded()[0].state, "kept");
    t.mock.restoreAll();
  }
});

test("a closed seat's folder that had no answer and then proves another, or its set-aside name taken, is said anew", async (t) => {
  for (const [which, seat] of [
    ["name", "aaaaaaaa-1"],
    ["aside", "bbbbbbbb-1"],
  ] as const) {
    const app = appOf();
    const room = roomOn(app);
    const dir = room.opens(seat);
    room.closes(seat);
    const at = which === "name" ? dir : asideOf(recorded().find((row) => row.seat === seat));
    unreadable(t, at, () => true);
    await room.gc.run();
    t.mock.restoreAll();
    rmSync(at, { recursive: true, force: true });
    fill(at, 1);
    for (let pass = 0; pass < 2; pass += 1) await room.gc.run();
    assert.equal(room.stays().length, 2, `${which}: ${room.said.join("\n")}`);
    assert.equal(existsSync(join(at, "part0", "file0")), true);
  }
});

test("a closed seat's folder that cannot be looked at, at its own name or the one it would go under, stays and goes once it can", async (t) => {
  for (const which of ["name", "aside"]) {
    const app = appOf();
    const room = roomOn(app);
    const dir = room.opens("aaaaaaaa-1");
    room.closes("aaaaaaaa-1");
    unreadable(t, which === "name" ? dir : asideOf(recorded()[0]), () => true);
    for (let pass = 0; pass < 2; pass += 1) await room.gc.run();
    assert.deepEqual(left(), ["aaaaaaaa"], which);
    assert.equal(recorded()[0].state, "kept", which);
    assert.deepEqual(room.said.map(incidentOf), [null], room.said.join("\n"));
    t.mock.restoreAll();
    await room.gc.run();
    assert.deepEqual(left(), [], which);
  }
});

test("a folder set aside that waits its turn is deleted only while it is still the one on record", async () => {
  const removed = join(dirname(ROOM_HOME), `${basename(ROOM_HOME)}.removed-${stamp(new Date(0))}`);
  fill(removed, 3_000);
  const app = appOf();
  const room = roomOn(app);
  const dir = room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1");
  const files = collectFiles(ROOM_HOME, new Date(), undefined, new AbortController().signal);
  const pass = room.gc.run();
  await until("the folder set aside", () => !existsSync(dir));
  assert.equal(existsSync(removed), true, "nothing was deleted before it: the test proves nothing");
  const aside = join(SEAT_TMP_DIR, left()[0]);
  renameSync(aside, join(ROOM_HOME, "taken-away"));
  fill(aside, 2);
  await Promise.all([files, pass]);
  assert.equal(readdirSync(join(aside, "part0")).length, 2);
});

test("a folder on record that is gone ends its entry, but not while the scratch root is gone", async () => {
  const app = appOf();
  const room = roomOn(app);
  room.opens("aaaaaaaa-1");
  const dir = room.opens("bbbbbbbb-1");
  for (const seat of ["aaaaaaaa-1", "bbbbbbbb-1"]) room.closes(seat);
  renameSync(SEAT_TMP_DIR, `${SEAT_TMP_DIR}-away`);
  await room.gc.run();
  assert.equal(recorded().length, 2);
  renameSync(`${SEAT_TMP_DIR}-away`, SEAT_TMP_DIR);
  rmSync(dir, { recursive: true });
  await room.gc.run();
  assert.deepEqual(left(), []);
  assert.deepEqual(recorded(), []);
});

/** Makes a directory link of `kind`, skipping only a Windows directory symlink refused without Developer Mode. */
function tryDirLink(target: string, link: string, kind: "dir" | "junction"): boolean {
  try {
    symlinkSync(target, link, kind);
    return true;
  } catch (error) {
    if (process.platform === "win32" && kind === "dir" && (error as NodeJS.ErrnoException).code === "EPERM")
      return false;
    throw error;
  }
}

test("directory symlinks and Windows junctions inside a closed seat's folder go, and what they lead to stays", async () => {
  const app = appOf();
  const room = roomOn(app);
  const dir = room.opens("aaaaaaaa-1");
  const kinds: ("dir" | "junction")[] = process.platform === "win32" ? ["junction", "dir"] : ["dir"];
  const targets: string[] = [];
  for (const kind of kinds) {
    const target = join(ROOM_HOME, `led-to-${kind}`);
    fill(target, 1);
    if (tryDirLink(target, join(dir, "part0", `link-${kind}`), kind)) targets.push(target);
  }
  assert.ok(targets.length > 0, "no directory link could be created");
  room.closes("aaaaaaaa-1");
  await room.gc.run();
  assert.deepEqual(left(), [], room.said.join("\n"));
  for (const target of targets) {
    const file = join(target, "part0", "file0");
    assert.equal(existsSync(file), true, `${file} was deleted through a link`);
    assert.equal(readFileSync(file, "utf8"), "x");
  }
});

test("a folder a program replaces by a link while its tree is deleted is not entered", async (t) => {
  const app = appOf();
  const room = roomOn(app);
  const target = join(ROOM_HOME, "swapped-to");
  mkdirSync(target);
  writeFileSync(join(target, "file0"), "x");
  room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1");
  const lstat = fs.promises.lstat;
  t.mock.method(fs.promises, "lstat", async (path: string) => {
    const found = await lstat(path);
    if (basename(path) === "part0" && found.isDirectory()) {
      renameSync(path, join(ROOM_HOME, "part0-away"));
      symlinkSync(target, path, "junction");
    }
    return found;
  });
  await room.gc.run();
  assert.equal(existsSync(join(target, "file0")), true, "what the link leads to went");
  assert.deepEqual(left(), [], room.said.join("\n"));
});

test("a folder a program replaces by a link between two deletes in it loses nothing at the link's end, whatever call comes next, and the next pass deletes the rest", async (t) => {
  const { platform } = process;
  t.after(() => Object.defineProperty(process, "platform", { value: platform }));
  const failure = (code: string) => Object.assign(new Error(code), { code });
  const moments: Record<string, (swap: () => void) => void> = {
    "the next file": (swap) => {
      const unlink = fs.promises.unlink;
      t.mock.method(fs.promises, "unlink", async (path: string) => {
        await unlink(path);
        swap();
      });
    },
    "a folder emptied": (swap) => {
      const opendir = fs.promises.opendir;
      t.mock.method(fs.promises, "opendir", async (path: string, options: object) => {
        const entries = await opendir(path, options);
        if (basename(path) !== "empty") return entries;
        const listed: fs.Dirent[] = [];
        for await (const entry of entries) listed.push(entry);
        swap();
        return listed;
      });
    },
    "the same file again, held for a moment": (swap) => {
      Object.defineProperty(process, "platform", { value: "win32" });
      const unlink = fs.promises.unlink;
      let held = 0;
      t.mock.method(fs.promises, "unlink", async (path: string) => {
        if ((held += 1) > 1) return unlink(path);
        swap();
        throw failure("EBUSY");
      });
    },
    "a read-only file made writable": (swap) => {
      Object.defineProperty(process, "platform", { value: "win32" });
      const unlink = fs.promises.unlink;
      let held = 0;
      t.mock.method(fs.promises, "unlink", async (path: string) => {
        if ((held += 1) > 1) return unlink(path);
        swap();
        throw failure("EPERM");
      });
    },
    "a read-only file, once writable": (swap) => {
      Object.defineProperty(process, "platform", { value: "win32" });
      const { chmod, unlink } = fs.promises;
      let held = 0;
      t.mock.method(fs.promises, "unlink", async (path: string) => {
        if ((held += 1) > 1) return unlink(path);
        throw failure("EPERM");
      });
      t.mock.method(fs.promises, "chmod", async (path: string, mode: number) => {
        await chmod(path, mode);
        swap();
      });
    },
  };
  let index = 0;
  for (const [name, moment] of Object.entries(moments)) {
    const app = appOf();
    const room = roomOn(app);
    const part = join(room.opens("aaaaaaaa-1", 0), "part");
    const target = join(ROOM_HOME, `swapped-between-${(index += 1)}`);
    for (const dir of [part, target]) {
      mkdirSync(name === "a folder emptied" ? join(dir, "empty") : dir, { recursive: true });
      if (name === "a folder emptied") continue;
      for (const file of ["one", "two"]) {
        writeFileSync(join(dir, file), "x");
        chmodSync(join(dir, file), 0o444);
      }
    }
    const was = () => readdirSync(target).map((entry) => [entry, statSync(join(target, entry)).mode]);
    const whole = was();
    room.closes("aaaaaaaa-1");
    let swapped = false;
    moment(() => {
      if (swapped) return;
      const inside = join(SEAT_TMP_DIR, left()[0], "part");
      renameSync(inside, `${target}-away`);
      symlinkSync(target, inside, "junction");
      swapped = true;
    });
    await room.gc.run();
    assert.equal(swapped, true, `${name}: no link was put there, the test proves nothing`);
    assert.deepEqual(was(), whole, name);
    t.mock.restoreAll();
    Object.defineProperty(process, "platform", { value: platform });
    await room.gc.run();
    assert.deepEqual(was(), whole, name);
    assert.deepEqual(left(), [], `${name}: ${room.said.join("\n")}`);
    assert.deepEqual(room.said.map(incidentOf).filter(Boolean), [], room.said.join("\n"));
  }
});

test("a room that stops while a folder's place is looked at deletes nothing more in it", async (t) => {
  const app = appOf();
  const room = roomOn(app);
  room.opens("aaaaaaaa-1", 3);
  room.closes("aaaaaaaa-1");
  const realpath = fs.promises.realpath;
  let stopped: Promise<unknown> | undefined;
  let looks = 0;
  t.mock.method(fs.promises, "realpath", async (path: string) => {
    // the first look at that folder is before it is read, the second before its first file
    if (basename(path) === "part0" && (looks += 1) === 2) stopped = room.gc.stop();
    return realpath(path);
  });
  await room.gc.run();
  assert.ok(stopped, "the folder was not looked at twice: the test proves nothing");
  await stopped;
  assert.equal(readdirSync(join(SEAT_TMP_DIR, left()[0], "part0")).length, 3);
});

test("a link Windows refuses to delete is not made writable, as that would change what it leads to", async (t) => {
  const app = appOf();
  const room = roomOn(app);
  const target = join(ROOM_HOME, "read-only-file");
  writeFileSync(target, "x");
  chmodSync(target, 0o444);
  const dir = room.opens("aaaaaaaa-1", 0);
  try {
    symlinkSync(target, join(dir, "link"), "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return t.skip("Windows links a file only with Developer Mode on");
  }
  room.closes("aaaaaaaa-1");
  const { platform } = process;
  t.after(() => Object.defineProperty(process, "platform", { value: platform }));
  Object.defineProperty(process, "platform", { value: "win32" });
  t.mock.method(fs.promises, "unlink", async () => {
    throw Object.assign(new Error("not permitted"), { code: "EPERM" });
  });
  await room.gc.run();
  assert.equal(statSync(target).mode & 0o222, 0);
});

test("while the volume is under the machine's floor the closed seats' folders go before their keep, the longest closed first, until as much is free; one past its keep goes whatever is free", async (t) => {
  const app = appOf();
  const room = roomOn(app, { floorGiB: 30 });
  // closed longest, and last by its name
  const older = room.opens("ffffffff-1", 3);
  const younger = room.opens("00000000-1", 3);
  room.opens("88888888-1");
  room.opens("99999999-1");
  room.closes("ffffffff-1", 60 * MINUTE);
  room.closes("00000000-1", MINUTE);
  room.closes("88888888-1");
  const files = () => readdirSync(SEAT_TMP_DIR, { recursive: true }).filter((path) => /file2$/.test(String(path)));
  // the older folder's data is what the volume lacks: set aside alone, it frees nothing
  volume(t, () => (files().length > 1 ? 30 - 1 / 1024 : 30));
  await room.gc.run();
  assert.equal(existsSync(older), false);
  assert.equal(readdirSync(join(younger, "part0")).length, 3);
  assert.deepEqual(left(), ["00000000", "99999999"], "one past its keep stayed, or an open seat's went");
});

test("an early removal stops where the volume has enough again just before the rename, and none goes early once a reading does not come", async (t) => {
  const answers: Record<string, (call: number) => number | Error> = {
    "freed by another meanwhile": (call) => (call === 1 ? 0 : 30),
    "no reading": () => new Error("gone"),
    "no reading just before the rename": (call) => (call === 2 ? new Error("gone") : 0),
  };
  const app = appOf();
  for (const [name, answer] of Object.entries(answers)) {
    volume(t, answer);
    const room = roomOn(app, { floorGiB: 30 });
    for (const seat of ["aaaaaaaa-1", "bbbbbbbb-1"]) {
      room.opens(seat);
      room.closes(seat, MINUTE);
    }
    await room.gc.run();
    assert.deepEqual(left(), ["aaaaaaaa", "bbbbbbbb"], name);
    if (name === "no reading") {
      await room.gc.run();
      assert.equal(room.said.length, 1, `a reading that does not come is said once: ${room.said.join("\n")}`);
    }
    assert.deepEqual(room.said.map(incidentOf).filter(Boolean), [], room.said.join("\n"));
    t.mock.restoreAll();
  }
  volume(t, (call) => (call < 3 ? 0 : new Error("gone")));
  await roomOn(app, { floorGiB: 30 }).gc.run();
  assert.equal(left().length, 1, "a removal followed the reading that did not come after a delete");
});

test("a close dated ahead of the clock takes nothing early", async (t) => {
  volume(t, () => 0);
  const app = appOf();
  const room = roomOn(app);
  room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1", MINUTE);
  editRecord(([row]) => (row.closed.seen += 60 * MINUTE));
  await roomOn(app, { floorGiB: 30 }).gc.run();
  assert.deepEqual(left(), ["aaaaaaaa"]);
});

test("a floor of 0, or one that is no number from 0 up, takes nothing early; the second is said once as the room starts", async (t) => {
  volume(t, () => -1);
  const app = appOf();
  const first = roomOn(app);
  first.opens("aaaaaaaa-1");
  first.closes("aaaaaaaa-1", MINUTE);
  for (const floorGiB of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "30", null, undefined]) {
    const room = roomOn(app, { floorGiB });
    for (let pass = 0; pass < 2; pass += 1) await room.gc.run();
    assert.deepEqual(left(), ["aaaaaaaa"], String(floorGiB));
    assert.deepEqual(room.said.map(incidentOf), floorGiB === 0 ? [] : [null], String(floorGiB));
  }
});

test("the floor is held against what this machine's own volume has free", async () => {
  const { bavail, bsize } = statfsSync(SEAT_TMP_DIR);
  const free = (bavail * bsize) / GIB;
  assert.ok(free > 0);
  const app = appOf();
  const room = roomOn(app, { floorGiB: free / 2 });
  room.opens("aaaaaaaa-1");
  room.closes("aaaaaaaa-1", MINUTE);
  const { ino } = statSync(SCRATCH_FILE);
  await room.gc.run();
  assert.deepEqual(left(), ["aaaaaaaa"]);
  assert.equal(statSync(SCRATCH_FILE).ino, ino, "a pass that changes nothing wrote the record");
  await roomOn(app, { floorGiB: free * 2 }).gc.run();
  assert.deepEqual(left(), []);
});
