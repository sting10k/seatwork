import { hostOf, MAIL_CHARS, MAIL_POLICY, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { readControls } from "../server/acceptance/copy";
import { MailEngine, ROOM_MAIL } from "../server/coordination/engine";
import { incidentOf } from "../server/operations/lines";
import { Recovery } from "../server/orchestration/recovery";
import { Rotations } from "../server/orchestration/rotation";
import { Rounds, SeatRounds } from "../server/orchestration/rounds";
import { TaskKeys } from "../server/orchestration/task-keys";
import { CONTROLS_DIR } from "../server/paths";
import { Finishes, type EndedTurn } from "../server/room/finishes";
import { HeardTurns } from "../server/room/heard";
import { OwedList } from "../server/room/status";
import { stampedAt } from "../server/stamp";

/** What each store the room keeps across restarts makes of a file that is damaged, holds damaged entries or cannot be read. */

type Log = (line: string) => void;

const AT = "2026-10-15T00:00:00.000Z";
const run = {
  startedAt: AT,
  turnId: "t1",
  text: "Kept.",
  texts: ["Kept."],
  outcome: { kind: "completed" },
  records: [],
  task: "",
  wake: [],
  turns: 1,
};
const place = { epoch: "e", seq: 4, turn: "t4", earlier: [] };
const retry = { agentId: "good", at: 5, attempt: 1, of: 3, kind: "service", message: "529" };
const asked = { by: "sup", mailId: 7, at: 5, state: "asked" };
const owed = { key: "k", agentId: "good", title: null, what: "FAILED", at: AT };
const slot = {
  id: "good",
  repoKey: "r",
  ownerKey: "w",
  slotDir: join(CONTROLS_DIR, "good"),
  commonDir: "/x/.git",
  at: AT,
  state: "active",
  linked: [],
};
const turn: EndedTurn = {
  turnId: "t9",
  text: "Later.",
  outcome: { kind: "completed" },
  record: null,
  task: "",
  wake: [],
  cutIn: false,
  cutInFrom: [],
  briefed: false,
  unheard: false,
  events: [],
};

/** The room's mail engine on what its files in the room home hold. */
const engine = (log: Log) => new MailEngine(hostOf({}), MAIL_POLICY, log, { mailChars: MAIL_CHARS });

/** The finishes kept in `file`, their two other files beside it. */
const finishes = (file: string, log: Log) =>
  new Finishes(
    ...(["finishes.json", "finishes-at-work.json", "finishes-left.json"].map((name) => join(dirname(file), name)) as [
      string,
      string,
      string,
    ]),
    log,
  );

/** A store's file, its entries, whole ones by the id `good` or by theirs beside damaged ones, and the ids of the whole ones it goes by once it is read. */
interface Kept {
  name: string;
  dir?: string;
  holds: object;
  read(file: string, log: Log): string[];
  whole?: string[];
}

const ids = ["good", "none", "bad", "worse", "torn"];

const STORES: Kept[] = [
  {
    name: "finishes.json",
    holds: {
      good: run,
      bad: null,
      worse: {},
      torn: { ...run, texts: "Kept." },
      a: { ...run, texts: [1] },
      b: { ...run, records: undefined },
      c: { ...run, wake: [null] },
      d: { ...run, outcome: null },
      e: { ...run, before: 7 },
    },
    read: (file, log) => {
      const kept = finishes(file, log);
      const open = kept.open();
      for (const id of [...open, "bad"]) kept.ended(id, turn);
      for (const id of open) assert.deepEqual(kept.peek(id)?.texts, ["Kept.", "Later."]);
      return open;
    },
  },
  {
    name: "finishes-at-work.json",
    holds: ["good", null, 7],
    read: (file, log) => {
      const kept = finishes(file, log);
      return ids.filter((id) => (kept.ended(id, turn), kept.take(id)?.before.atWork));
    },
  },
  {
    name: "finishes-left.json",
    holds: { good: { signal: "DONE" }, bad: null, worse: 7 },
    read: (file, log) => {
      const kept = finishes(file, log);
      return ids.filter((id) => kept.lastSignal(id) !== undefined);
    },
  },
  {
    name: "heard-turns.json",
    holds: { good: place, none: null, bad: 7, worse: {}, torn: { ...place, earlier: undefined } },
    whole: ["good", "none"],
    read: (file, log) => {
      const heard = new HeardTurns(file, log);
      const seats = heard.seats();
      for (const seat of seats) heard.ended(seat, { epoch: "e", seq: 9, turn: "t9" });
      return seats;
    },
  },
  {
    name: "recovery.json",
    holds: {
      good: { attempts: 1, retry },
      bad: null,
      worse: {},
      torn: { attempts: 1, retry: null },
      a: { attempts: 1, checking: 7 },
      b: { attempts: 1, retry, cut: {} },
      c: { attempts: 1, retry, told: "sup" },
      d: { attempts: 1, stopped: null },
    },
    read: (file, log) => {
      const policy = { delaysSeconds: [1], readMinutes: [1], limitedMaxHours: 1 };
      const recovery = new Recovery(file, policy, () => {}, undefined, log);
      return recovery.due(10).map((one) => one.agentId);
    },
  },
  {
    name: "owed.json",
    holds: [owed, null, 7, { ...owed, agentId: undefined }, { ...owed, question: "1" }],
    read: (file, log) => {
      const list = new OwedList(file, () => {}, undefined, log);
      return ids.filter((id) => list.hasFailedTurn(id) || list.asked(id).length > 0);
    },
  },
  {
    name: "task-keys.json",
    holds: { good: { key: "first", before: ["first"] }, bad: null, worse: { key: 7 } },
    read: (file, log) => {
      const keys = new TaskKeys(file, log);
      return ids.filter((id) => keys.of(id) !== id);
    },
  },
  {
    name: "rounds.json",
    holds: { good: { rejected: 1, at: 5 }, bad: null, worse: { rejected: 1 } },
    read: (file, log) => {
      const rounds = new Rounds(file, log);
      return ids.filter((id) => rounds.open(id));
    },
  },
  {
    name: "seat-rounds.json",
    holds: { good: { rejected: 1, at: 5 }, bad: null, worse: { at: 5 } },
    read: (file, log) => {
      const rounds = new SeatRounds(file, log);
      return ids.filter((id) => rounds.count(id) > 0);
    },
  },
  {
    name: "rotations.json",
    holds: { good: asked, bad: null, worse: { ...asked, at: "now" }, torn: { ...asked, state: "over" } },
    read: (file, log) => new Rotations(file, log).expired((at) => at, 0).map(([seat]) => seat),
  },
  {
    name: "controls.json",
    holds: [slot, null, 7, { ...slot, linked: 1 }],
    read: (file, log) => readControls(dirname(file), log).map((one) => one.id),
  },
  {
    name: "tasks.json",
    dir: ROOM_MAIL,
    holds: { good: { handIns: [7] }, bad: null, worse: { handIns: "7" } },
    read: (file, log) => {
      const mail = engine(log);
      for (const id of ids) mail.inheritHandIns(id, `${id} after`);
      const after = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
      return ids.filter((id) => `${id} after` in after);
    },
  },
  {
    name: "adoptions.json",
    dir: ROOM_MAIL,
    holds: { good: "lead", bad: null, worse: 7 },
    read: (_file, log) => {
      const mail = engine(log);
      return ids.filter((id) => mail.parentOf(id) !== null);
    },
  },
];

/** A store's file in its own folder, or in the one the room keeps it in, holding `text`. */
function fileOf(store: Pick<Kept, "name" | "dir">, text: string): string {
  const dir = store.dir ?? mkdtempSync(join(ROOM_HOME, "persisted-"));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, store.name);
  writeFileSync(file, text);
  return file;
}

/** The files set aside beside `file`, by what each holds; the file is taken out of the way of the next case with them. */
function setAsideOf(file: string): string[] {
  const mark = `${basename(file)}.corrupt-`;
  return readdirSync(dirname(file))
    .filter((name) => name.startsWith(mark) && stampedAt(name.slice(mark.length)) !== null)
    .map((name) => {
      const text = readFileSync(join(dirname(file), name), "utf8");
      rmSync(join(dirname(file), name));
      return text;
    });
}

/** What the log says of a file is one line, trouble its operator hears of, and names the file without its folder. */
function saidOnce(lines: string[], file: string): void {
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.ok(lines[0].includes(basename(file)) && !lines[0].includes(dirname(file)), lines[0]);
  assert.notEqual(incidentOf(lines[0]), null, lines[0]);
}

for (const store of STORES) {
  test(`a damaged ${store.name} is set aside as it was and said once, and its store starts empty`, () => {
    const otherKind = Array.isArray(store.holds) ? "{}" : "[]";
    for (const text of ["{ not json", "", "null", "7", otherKind]) {
      const lines: string[] = [];
      const file = fileOf(store, text);
      assert.deepEqual(
        store.read(file, (line) => lines.push(line)),
        [],
        text,
      );
      assert.deepEqual(setAsideOf(file), [text]);
      saidOnce(lines, file);
    }
  });

  test(`the whole entries of ${store.name} are kept beside damaged ones, which are said once`, () => {
    const lines: string[] = [];
    const file = fileOf(store, JSON.stringify(store.holds));
    assert.deepEqual(
      store.read(file, (line) => lines.push(line)),
      store.whole ?? ["good"],
    );
    assert.deepEqual(setAsideOf(file), []);
    saidOnce(lines, file);
    rmSync(file, { force: true });
  });
}

test("a damaged wakes.json is set aside and said once", () => {
  for (const text of ["{ not json", "null", "[]"]) {
    const lines: string[] = [];
    const file = fileOf({ name: "wakes.json", dir: ROOM_MAIL }, text);
    engine((line) => lines.push(line));
    assert.deepEqual(setAsideOf(file), [text]);
    saidOnce(lines, file);
  }
});

test("a store whose file is not there yet starts empty and says nothing", () => {
  for (const store of STORES) {
    const file = fileOf(store, "");
    rmSync(file);
    assert.deepEqual(
      store.read(file, (line) => assert.fail(line)),
      [],
    );
  }
});

/** Runs the test as on Windows, where a program that holds a file fails the calls on it. */
function onWindows(t: TestContext): void {
  const { platform } = process;
  t.after(() => Object.defineProperty(process, "platform", { value: platform }));
  Object.defineProperty(process, "platform", { value: "win32" });
}

/** The next `times` calls of `name` on `file` fail with `code`, as while another program holds it. */
function failing(t: TestContext, name: "readFileSync" | "renameSync", file: string, code: string, times: number): void {
  const real = fs[name] as (...args: unknown[]) => unknown;
  let left = times;
  t.mock.method(fs, name, (...args: unknown[]) => {
    if (args[0] === file && (left -= 1) >= 0) throw Object.assign(new Error(code), { code });
    return real(...args);
  });
}

const [ROUNDS] = STORES.filter((store) => store.name === "rounds.json");

for (const code of ["EBUSY", "EPERM", "EACCES"]) {
  test(`a file another program holds for a moment (${code}) is read once it lets go`, (t) => {
    onWindows(t);
    const file = fileOf(ROUNDS, JSON.stringify({ good: { rejected: 1, at: 5 } }));
    failing(t, "readFileSync", file, code, 2);
    assert.deepEqual(
      ROUNDS.read(file, (line) => assert.fail(line)),
      ["good"],
    );
  });

  test(`a file another program goes on holding (${code}) stays in its place and is said once, with that code`, (t) => {
    onWindows(t);
    const lines: string[] = [];
    const text = JSON.stringify({ good: { rejected: 1, at: 5 } });
    const file = fileOf(ROUNDS, text);
    failing(t, "readFileSync", file, code, 100);
    assert.deepEqual(
      ROUNDS.read(file, (line) => lines.push(line)),
      [],
    );
    t.mock.restoreAll();
    assert.deepEqual([readFileSync(file, "utf8"), setAsideOf(file)], [text, []]);
    saidOnce(lines, file);
    assert.ok(lines[0].includes(code), lines[0]);
  });
}

test("a damaged file that cannot be set aside stays as it was and is said once, and its store still starts", (t) => {
  const lines: string[] = [];
  const file = fileOf(ROUNDS, "{ not json");
  failing(t, "renameSync", file, "ENOSPC", 100);
  assert.deepEqual(
    ROUNDS.read(file, (line) => lines.push(line)),
    [],
  );
  assert.equal(readFileSync(file, "utf8"), "{ not json");
  saidOnce(lines, file);
});

test("the task keys know whether their file was read whole: one not there yet was, one held, damaged or short of an entry was not", (t) => {
  onWindows(t);
  const whole = { good: { key: "first", before: ["first"] } };
  const keysOn = (text: string) => fileOf({ name: "task-keys.json" }, text);
  const absent = keysOn("");
  rmSync(absent);
  assert.equal(new TaskKeys(absent).incomplete, false, "absent");
  const file = keysOn(JSON.stringify(whole));
  assert.equal(new TaskKeys(file).incomplete, false, "whole");
  for (const text of ["{ not json", "[]", JSON.stringify({ ...whole, bad: 1 })])
    assert.equal(new TaskKeys(keysOn(text)).incomplete, true, text);
  failing(t, "readFileSync", file, "EBUSY", 100);
  assert.equal(new TaskKeys(file).incomplete, true, "held");
});
