import { ROOM_HOME, shipSql } from "./support/room";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { basename, dirname, join, sep } from "node:path";
import { test } from "node:test";
import vocabulary from "../shared/work.json";
import { SQL_DIR } from "../server/paths";
import { Sqlite } from "../server/sqlite";
import { WorkError, WorkStore, type FollowupKind } from "../server/work/store";
import { WorkStores } from "../server/work/stores";
import { plansOf } from "./support/plans";

shipSql();

const TIMING = { busyTimeoutMs: 5000 };
const CLOSE = { minReasonChars: 20 };
const RULES = { busyTimeoutMs: 5000, close: CLOSE };
const REASON = "done in 4f2a91c, npm test green";
const KINDS = Object.keys(vocabulary.kinds) as FollowupKind[];
let made = 0;
const dirFor = (name: string) => join(ROOM_HOME, `work-${name}-${(made += 1)}`);

/** A store of its own, with a clock that moves a second at every reading. */
function fresh(): { store: WorkStore; dir: string } {
  const dir = dirFor("store");
  let tick = Date.parse("2026-11-05T09:00:00Z");
  return { store: new WorkStore(dir, TIMING, () => new Date((tick += 1000))), dir };
}
const refuses = (code: string, work: () => unknown) =>
  assert.throws(work, (error: unknown) => error instanceof WorkError && error.code === code);
const note = (store: WorkStore, title: string, kind: FollowupKind = "next") =>
  store.create({
    title,
    text: `${title}: what and why`,
    kind,
    fromTask: "lead-1",
    fromName: "Curie",
    fromLabel: "Lead",
    card: 7,
    by: "lead-1",
  });

test("a follow-up holds what it was made with, is found by its id or a unique start of it, and closes once with a reason", () => {
  const { store } = fresh();
  const one = store.create({
    title: "drop the retry shim",
    text: "the shim in src/net.ts waits on upstream 2.4",
    kind: "workaround",
    fromTask: "peer-chain",
    fromName: "Turing",
    fromLabel: "Peer",
    card: 12,
    by: "lead-1",
  });
  assert.match(one.id, new RegExp(`^${vocabulary.idPrefix}-[0-9a-z]{3,}$`));
  assert.deepEqual(
    { ...one, id: "", created_at: "" },
    {
      id: "",
      title: "drop the retry shim",
      text: "the shim in src/net.ts waits on upstream 2.4",
      kind: "workaround",
      from_task: "peer-chain",
      from_name: "Turing",
      from_label: "Peer",
      card: 12,
      created_by: "lead-1",
      created_at: "",
      closed_at: null,
      closed_by: null,
      closed_card: null,
      close_reason: null,
    },
  );
  assert.equal(store.get(one.id.slice(vocabulary.idPrefix.length + 1)).id, one.id);
  refuses("NOT_FOUND", () => store.get(`${vocabulary.idPrefix}-nope`));
  refuses("VALIDATION_FAILED", () => store.get(" "));

  refuses("POLICY_VIOLATION", () =>
    store.closeFollowup(one.id, { reason: "x".repeat(CLOSE.minReasonChars - 1), by: "sup", card: null }, CLOSE),
  );
  const closed = store.closeFollowup(one.id, { reason: ` ${REASON} `, by: "sup", card: 13 }, CLOSE);
  assert.deepEqual([closed.closed_by, closed.closed_card, closed.close_reason], ["sup", 13, REASON]);
  assert.ok(closed.closed_at);
  refuses("VALIDATION_FAILED", () => store.closeFollowup(one.id, { reason: REASON, by: "sup", card: null }, CLOSE));
});

test("what a follow-up holds is checked against the vocabulary: every kind it names, a title and a text of their lengths", () => {
  const { store } = fresh();
  for (const kind of KINDS) assert.equal(note(store, kind, kind).kind, kind);
  refuses("VALIDATION_FAILED", () => note(store, "x", "saga" as FollowupKind));
  refuses("VALIDATION_FAILED", () => note(store, " "));
  refuses("VALIDATION_FAILED", () =>
    store.create({
      title: "x",
      text: " ",
      kind: "next",
      fromTask: null,
      fromName: null,
      fromLabel: null,
      card: null,
      by: "l",
    }),
  );
  const longest = { title: "t".repeat(vocabulary.titleChars), text: "w".repeat(vocabulary.textChars) };
  store.create({ ...longest, kind: "next", fromTask: null, fromName: null, fromLabel: null, card: null, by: "l" });
  refuses("VALIDATION_FAILED", () =>
    store.create({
      ...longest,
      title: `${longest.title}t`,
      kind: "next",
      fromTask: null,
      fromName: null,
      fromLabel: null,
      card: null,
      by: "l",
    }),
  );
  refuses("VALIDATION_FAILED", () =>
    store.create({
      ...longest,
      text: `${longest.text}w`,
      kind: "next",
      fromTask: null,
      fromName: null,
      fromLabel: null,
      card: null,
      by: "l",
    }),
  );
});

test("open follow-ups list oldest first and closed ones newest closed first, by kind if asked, a page at most listMost long with the count of all", () => {
  const { store } = fresh();
  const [a, b, c] = ["a", "b", "c"].map((title, i) => note(store, title, i === 1 ? "finding" : "next"));
  assert.deepEqual(
    store.list().followups.map((one) => one.title),
    ["a", "b", "c"],
  );
  assert.deepEqual(
    store.list({ kind: "finding" }).followups.map((one) => one.title),
    ["b"],
  );
  assert.deepEqual([store.list({ limit: 2 }).followups.length, store.list({ limit: 2 }).total], [2, 3]);
  store.closeFollowup(c.id, { reason: REASON, by: "lead-1", card: null }, CLOSE);
  store.closeFollowup(a.id, { reason: REASON, by: "lead-1", card: null }, CLOSE);
  assert.deepEqual(
    store.list({ open: false }).followups.map((one) => one.title),
    ["a", "c"],
  );
  assert.deepEqual(
    store.list().followups.map((one) => one.id),
    [b.id],
  );
  for (let n = 0; n < vocabulary.listMost + 1; n += 1) note(store, `more ${n}`);
  const page = store.list({ limit: vocabulary.listMost * 10 });
  assert.deepEqual([page.followups.length, page.total], [vocabulary.listMost, vocabulary.listMost + 2]);
});

test("past openMost open follow-ups a new one is refused, naming the five oldest; closing one makes room", () => {
  const { store } = fresh();
  const first = Array.from({ length: vocabulary.openMost }, (_, n) => note(store, `item ${n}`));
  assert.throws(
    () => note(store, "one too many"),
    (error: unknown) =>
      error instanceof WorkError &&
      error.code === "LIMIT_REACHED" &&
      first.slice(0, 5).every((one) => error.message.includes(one.id)) &&
      !error.message.includes(first[5].id),
  );
  store.closeFollowup(first[50].id, { reason: REASON, by: "lead-1", card: null }, CLOSE);
  assert.equal(note(store, "now it fits").title, "now it fits");
  assert.equal(store.list().total, vocabulary.openMost);
});

test("closed follow-ups past their keep leave the store; open ones stay however old", () => {
  const { store } = fresh();
  const old = note(store, "old and open");
  const done = note(store, "done");
  store.closeFollowup(done.id, { reason: REASON, by: "lead-1", card: null }, CLOSE);
  assert.equal(store.expire(new Date("2026-11-05T08:00:00Z")), 0, "nothing closed before the keep began");
  assert.equal(store.expire(new Date("2099-01-01T00:00:00Z")), 1);
  assert.deepEqual(
    store.list().followups.map((one) => one.id),
    [old.id],
  );
  assert.equal(store.list({ open: false }).total, 0);
});

test("the stores of the projects a room names expire their closed follow-ups; a project with no store gets none", () => {
  const stores = new WorkStores(
    RULES,
    (root) => root,
    () => {},
    () => null,
    () => {},
  );
  const [one, two, none] = ["one", "two", "none"].map(dirFor);
  for (const root of [one, two]) {
    const { store } = stores.of(root);
    const done = note(store, "finished");
    note(store, "going on");
    store.closeFollowup(done.id, { reason: REASON, by: "lead-1", card: null }, CLOSE);
  }
  mkdirSync(none, { recursive: true });
  assert.equal(stores.expire(new Date("2099-01-01T00:00:00Z"), [one, two, none]), 2);
  assert.equal(stores.of(one).store.list().total, 1);
  assert.equal(existsSync(join(none, "work")), false);
  assert.equal(stores.existing(none), null);
  stores.close();
  assert.throws(() => stores.of(one));
});

test("a project's policy.json beside its store overrides the room's work rules, and one of the wrong kind is refused", () => {
  const stores = new WorkStores(
    RULES,
    (root) => root,
    () => {},
    () => null,
    () => {},
  );
  const root = dirFor("policy");
  mkdirSync(join(root, "work"), { recursive: true });
  writeFileSync(join(root, "work", "policy.json"), JSON.stringify({ close: { minReasonChars: 40 } }));
  assert.deepEqual(stores.of(root).rules, { ...RULES, close: { minReasonChars: 40 } });
  writeFileSync(join(root, "work", "policy.json"), JSON.stringify({ close: { minReasonChars: "forty" } }));
  assert.throws(
    () => stores.of(root),
    (error: unknown) => error instanceof WorkError && error.code === "VALIDATION_FAILED",
  );
  stores.close();
});

test("a worktree is found by its folder named in any form its platform takes for the same one, and not by another folder", () => {
  const { store } = fresh();
  const folder = join(ROOM_HOME, "trees", "ApiTree");
  store.placeWorktree({ folder, name: "api", branch: "seatwork/api", workspace: "ws-1", madeBy: "lead-1" });
  const windows = process.platform === "win32";
  const same = [
    folder + sep,
    dirname(folder) + sep + "." + sep + basename(folder),
    folder + sep + ".." + sep + basename(folder),
    ...(windows ? [folder.toUpperCase(), folder.toLowerCase(), folder.replaceAll("\\", "/")] : []),
  ];
  const other = [join(ROOM_HOME, "trees", "ApiTree2"), ...(windows ? [] : [folder.toUpperCase()])];
  assert.deepEqual(
    [...same, ...other].filter((key) => store.worktreeOf(key)?.name !== "api"),
    other,
  );
});

test("a worktree is found by its name, its folder or the seat that started in it, and a successor that starts in it takes it", () => {
  const { store } = fresh();
  const tree = { folder: "/trees/api", name: "api", branch: "seatwork/api", workspace: "ws-1", madeBy: "lead-1" };
  assert.deepEqual(store.placeWorktree(tree), {
    folder: "/trees/api",
    name: "api",
    branch: "seatwork/api",
    workspace: "ws-1",
    made_by: "lead-1",
    seat: null,
  });
  refuses("VALIDATION_FAILED", () => store.placeWorktree({ ...tree, folder: "/trees/other" }));
  assert.equal(store.worktreeOf("peer-a"), null);
  assert.equal(store.bindSeat("/trees/api", "peer-a"), true);
  assert.equal(store.bindSeat("/trees/none", "peer-a"), false);
  for (const key of ["api", "/trees/api", "peer-a"]) assert.equal(store.worktreeOf(key)?.folder, "/trees/api", key);
  store.bindSeat("/trees/api", "peer-a2");
  assert.equal(store.worktreeOf("peer-a"), null);
  assert.equal(store.worktreeOf("peer-a2")?.name, "api");
  assert.deepEqual(
    store.listWorktrees(10).worktrees.map((one) => one.name),
    ["api"],
  );
});

test("a worktree the app removed is gone; one it left on disk waits under no maker until its folder goes", () => {
  const { store } = fresh();
  const place = (name: string) =>
    store.placeWorktree({
      folder: `/trees/${name}`,
      name,
      branch: `seatwork/${name}`,
      workspace: `ws-${name}`,
      madeBy: "lead-1",
    });
  place("removed");
  place("left");
  store.releaseWorktree("/trees/removed");
  assert.equal(store.worktreeOf("removed"), null);
  store.leaveWorktree("/trees/left");
  assert.deepEqual(
    store.worktreesOnDisk("", 5).map((one) => [one.folder, one.workspace, one.made_by]),
    [["/trees/left", "ws-left", null]],
  );
  assert.deepEqual(
    store.worktreesLeft("lead-1", () => true, 5, 10),
    { left: [], unchecked: false },
  );
  refuses("VALIDATION_FAILED", () => place("left"));
  store.forgetWorktree("/trees/left");
  assert.deepEqual(store.worktreesOnDisk("", 5), []);
  assert.equal(place("left").name, "left", "the name is free once its folder is gone");
});

test("the worktrees a maker left standing are named however many gone ones sort before them, and a pass that reaches its bound says some were not looked at", () => {
  const { store } = fresh();
  const place = (folder: string, madeBy: string) =>
    store.placeWorktree({ folder, name: folder.slice(1), branch: "b", workspace: "ws", madeBy });
  for (let n = 10; n < 30; n += 1) place(`/a-${n}`, "lead-1");
  for (let n = 0; n < 20; n += 1) place(`/other-${n}`, "lead-2");
  place("/z", "lead-1");
  const stands = (folder: string) => folder === "/z" || folder.startsWith("/other");
  const first = store.worktreesLeft("lead-1", stands, 6, 12);
  assert.deepEqual([first.left, first.unchecked], [[], true]);
  const second = store.worktreesLeft("lead-1", stands, 6, 12);
  assert.deepEqual([second.left.map((one) => one.folder), second.unchecked], [["/z"], false]);
  assert.equal(store.worktreesLeft("lead-2", stands, 6, 60).left.length, 6);
  assert.equal(store.listWorktrees(100).total, 21, "the gone ones of lead-1 are dropped");
});

test("every query the store runs is served by an index", () => {
  const { store } = fresh();
  const a = note(store, "a");
  note(store, "b", "finding");
  store.list();
  store.list({ kind: "finding", limit: 1 });
  store.list({ open: false, kind: "next" });
  store.list({ open: false });
  store.get(a.id.slice(3));
  store.closeFollowup(a.id, { reason: REASON, by: "l", card: null }, CLOSE);
  store.expire(new Date("2099-01-01T00:00:00Z"));
  store.placeWorktree({ folder: "/t", name: "t", branch: "b", workspace: "w", madeBy: "l" });
  store.bindSeat("/t", "p");
  for (const key of ["t", "/t", "p"]) store.worktreeOf(key);
  store.listWorktrees(5);
  store.worktreesLeft("l", () => true, 4, 8);
  store.leaveWorktree("/t");
  store.worktreesOnDisk("", 4);
  store.forgetWorktree("/t");
  store.placeWorktree({ folder: "/u", name: "u", branch: "b", workspace: "w", madeBy: "l" });
  store.releaseWorktree("/u");
  const scans = plansOf(store).filter(({ plan }) => /\bSCAN (followups|worktrees)\b(?! USING)/.test(plan));
  assert.deepEqual(scans, []);
});

test("a write that finds another process writing is refused as one to try again", () => {
  const { store: first, dir } = fresh();
  first.close();
  const store = new WorkStore(dir, { busyTimeoutMs: 50 });
  const other = new DatabaseSync(join(dir, "work.db"));
  other.exec("BEGIN IMMEDIATE");
  assert.throws(
    () => note(store, "waits"),
    (error: unknown) => error instanceof WorkError && error.code === "DATABASE_LOCKED" && error.retryable,
  );
  other.exec("COMMIT");
  other.close();
  assert.equal(note(store, "waits").title, "waits");
  store.close();
});

test("nothing of the store shows in the git of a room home kept in a repository", () => {
  const repo = dirFor("repo");
  mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  const store = new WorkStore(join(repo, "projects", "p", "work"), TIMING);
  note(store, "kept out");
  store.close();
  assert.equal(
    execFileSync("git", ["-C", repo, "status", "--porcelain", "--untracked-files=all"], { encoding: "utf8" }),
    "",
  );
});

/** A work store left at layout 9, as 2.2.0 left it, with `fill` run on its file. */
/** A store laid out up to layout `upTo`, filled by `fill`, as an older room left it; its folder. */
function storeAt(upTo: number, fill: (db: DatabaseSync) => void, dir = dirFor(`at-${upTo}`)): string {
  const scripts = join(dir, "scripts");
  mkdirSync(scripts, { recursive: true });
  for (const name of readdirSync(join(SQL_DIR, "work")))
    if (Number(/^V(\d+)__/.exec(name)?.[1]) <= upTo) cpSync(join(SQL_DIR, "work", name), join(scripts, name));
  new Sqlite(join(dir, "work.db"), { busyTimeoutMs: 5000, scripts, name: `the store at ${upTo}` }).close();
  const db = new DatabaseSync(join(dir, "work.db"));
  fill(db);
  db.close();
  return dir;
}

const storeAtNine = (fill: (db: DatabaseSync) => void): string => storeAt(9, fill);

test("a store from 2.2.0 opens with each issue not closed as an open follow-up of the same id, and each worktree under its issue's name", () => {
  const issue = (
    db: DatabaseSync,
    id: string,
    status: string,
    type: string,
    extra: Record<string, string | null> = {},
  ) => {
    const row: Record<string, string | number | null> = {
      id,
      title: `title of ${id}`,
      description: "",
      design: "",
      acceptance_criteria: "",
      notes: "",
      status,
      priority: 2,
      issue_type: type,
      created_at: `2026-10-0${id.length % 9}T09:00:00.000Z`,
      created_by: "lead-0",
      updated_at: "2026-10-20T09:00:00.000Z",
      closed_at: status === "closed" ? "2026-10-21T09:00:00.000Z" : null,
      ...extra,
    };
    const keys = Object.keys(row);
    db.prepare(`INSERT INTO issues (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(
      ...Object.values(row),
    );
  };
  const dir = storeAtNine((db) => {
    issue(db, "sw-open", "open", "task", {
      description: "what",
      notes: "[t lead] half way",
      acceptance_criteria: "npm test",
    });
    issue(db, "sw-held", "in_progress", "feature", { assignee: "peer-1", design: "a hash index" });
    issue(db, "sw-later", "deferred", "bug");
    issue(db, "sw-found", "open", "chore");
    issue(db, "sw-done", "closed", "task");
    db.prepare("INSERT INTO dependencies VALUES ('sw-found', 'sw-done', 'discovered-from', ?, 'lead-0')").run(
      "2026-10-20T09:00:00.000Z",
    );
    db.prepare(
      "UPDATE issues SET worktree = '/trees/held', worktree_by = 'lead-0', worktree_workspace = 'ws-1' WHERE id = 'sw-held'",
    ).run();
    db.prepare(
      "UPDATE issues SET worktree = '/trees/done', worktree_by = NULL, worktree_workspace = 'ws-2' WHERE id = 'sw-done'",
    ).run();
    const comment = db.prepare("INSERT INTO comments (issue_id, author, text, created_at) VALUES (?, ?, ?, ?)");
    comment.run("sw-open", "peer-1", "the index is half built", "2026-10-12T09:00:00.000Z");
    comment.run("sw-open", "lead-0", "keep the v2 reader", "2026-10-11T09:00:00.000Z");
    comment.run("sw-done", "lead-0", "a word on finished work", "2026-10-12T09:00:00.000Z");
  });
  const store = new WorkStore(dir, TIMING);
  const open = store.list({ limit: 10 }).followups;
  assert.deepEqual(open.map((one) => [one.id, one.kind]).sort(), [
    ["sw-found", "finding"],
    ["sw-held", "next"],
    ["sw-later", "finding"],
    ["sw-open", "next"],
  ]);
  const carried = store.get("sw-open");
  assert.deepEqual(
    [carried.title, carried.text, carried.from_task, carried.card, carried.created_by, carried.created_at],
    [
      "title of sw-open",
      "what\n\nNotes:\n[t lead] half way\n\nAcceptance criteria:\nnpm test\n\nComments:\n" +
        "[2026-10-11T09:00:00.000Z lead-0] keep the v2 reader\n[2026-10-12T09:00:00.000Z peer-1] the index is half built",
      null,
      null,
      "lead-0",
      "2026-10-07T09:00:00.000Z",
    ],
  );
  assert.equal(store.get("sw-held").text, "Design:\na hash index");
  refuses("NOT_FOUND", () => store.get("sw-done"));
  assert.ok(
    open.every((one) => !one.text.includes("finished work")),
    "a closed issue's comment goes with it",
  );
  assert.deepEqual(store.worktreeOf("sw-held"), {
    folder: "/trees/held",
    name: "sw-held",
    branch: null,
    workspace: "ws-1",
    made_by: "lead-0",
    seat: null,
  });
  assert.deepEqual(
    store.worktreesOnDisk("", 5).map((one) => one.name),
    ["sw-done"],
  );
  store.close();
});

test("a store with the rows a room keeps today opens with each row as it was, and the follow-ups whose seat the room still holds get its name and role label, once, as the layout is laid", () => {
  const root = dirFor("today");
  storeAt(
    11,
    (db) => {
      const insert = db.prepare(
        "INSERT INTO followups (id, title, text, kind, from_task, card, created_by, created_at, closed_at, closed_by, closed_card, close_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      insert.run(...rowAtEleven("sw-lead", "lead-1", null));
      insert.run(...rowAtEleven("sw-gone", "gone-1", null));
      insert.run(...rowAtEleven("sw-closed", null, REASON));
      db.prepare(
        "INSERT INTO worktrees (folder, name, branch, workspace, made_by, seat) VALUES (?, ?, ?, ?, ?, ?)",
      ).run("/trees/t", "t", "b", "w", "lead-1", null);
    },
    join(root, "work"),
  );
  const asked: string[] = [];
  const shown = (seat: string) => {
    asked.push(seat);
    return seat === "lead-1"
      ? { name: "Gauss", label: "Lead" }
      : seat === "sup-1"
        ? { name: null, label: "Supervisor" }
        : null;
  };
  const open = () =>
    new WorkStores(
      RULES,
      (at) => at,
      () => {},
      shown,
      () => {},
    );
  const stores = open();
  const { store } = stores.of(root);
  const by = (id: string) => store.get(id);
  assert.deepEqual(
    ["sw-lead", "sw-gone", "sw-closed"].map((id) => [id, by(id).from_name, by(id).from_label]),
    [
      ["sw-lead", "Gauss", "Lead"],
      ["sw-gone", null, null],
      ["sw-closed", null, "Supervisor"],
    ],
  );
  const kept = by("sw-closed");
  assert.deepEqual(
    [kept.title, kept.text, kept.kind, kept.from_task, kept.card, kept.created_by, kept.created_at],
    ["title of sw-closed", "text of sw-closed", "finding", null, 3, "sup-1", "2026-11-07T05:08:07.078Z"],
  );
  assert.deepEqual(
    [kept.closed_at, kept.closed_by, kept.closed_card, kept.close_reason],
    ["2026-11-08T05:08:07.078Z", "sup-1", 4, REASON],
  );
  assert.equal(store.worktreeOf("t")?.folder, "/trees/t");
  assert.deepEqual([store.list().total, store.list({ open: false }).total], [2, 1]);
  const closed = store.closeFollowup(
    "sw-gone",
    { reason: "", by: vocabulary.person, card: null },
    { minReasonChars: 0 },
  );
  assert.equal(closed.close_reason, null, "a close with no reason holds none");
  stores.close();
  asked.length = 0;
  const again = open();
  again.of(root);
  assert.deepEqual(asked, [], "the names are looked for again at a later opening");
  again.close();
});

/** A follow-up row as layout 11 holds it: open, or closed by the Supervisor with `reason`. */
function rowAtEleven(id: string, fromTask: string | null, reason: string | null): (string | number | null)[] {
  return [
    id,
    `title of ${id}`,
    `text of ${id}`,
    "finding",
    fromTask,
    3,
    fromTask ?? "sup-1",
    "2026-11-07T05:08:07.078Z",
    reason ? "2026-11-08T05:08:07.078Z" : null,
    reason ? "sup-1" : null,
    reason ? 4 : null,
    reason,
  ];
}
