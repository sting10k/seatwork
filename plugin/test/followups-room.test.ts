import assert from "node:assert/strict";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { rmSync, writeFileSync } from "node:fs";
import { mock, test } from "node:test";
import settings from "../shared/settings.json";
import vocabulary from "../shared/work.json";
import { WorkStore } from "../server/work/store";
import { above, ROLES, traits } from "../shared/workflow";
import { cardsOf } from "./support/cards";
import { pluginRoom } from "./support/plugin";
import { registerProject } from "./support/room";
import { projectFolder, type TestSeat } from "./support/seats";

/** Follow-ups through the room's tool and the app's tab: where the room notes each came from and closed, what a list shows a seat, what a person sees and closes, how long a closed one is kept, what a seat is told after a compaction, and that none is mailed. */

const { seat, rotatable, turnEnds, endTurn, call, context, shownAs, agents } = pluginRoom([
  "claude-supervisor",
  "claude-lead",
]);

/** The roles above a Lead and their labels, which no text the room hands a Lead names. */
const ABOVE_LEAD = ROLES.filter((role) => above(role, "lead")).flatMap((role) => [role, traits(role).label]);

const HANDOFF = "HANDOFF\nCURRENT TASK: the import\nPROGRESS: done 2ea3368\nBLOCKERS: none";
const DAY_MS = 86_400_000;

type Shown = {
  id: string;
  title: string;
  text: string;
  kind: string;
  from: string | null;
  at: string;
  closedAt: string | null;
  closedBy: string | null;
  byPerson: boolean;
  reason: string | null;
};
type Tab = { project: string | null; open: Shown[]; openTotal: number; closedTotal: number; closed: Shown[] };

const tab = async (folder: string, closed = false) =>
  (await call("rpc room.followups", { folder, closed }, context)) as Tab;

const named = async (id: string, folder?: string) =>
  (await call("rpc room.followup", { id, ...(folder ? { folder } : {}) }, context)) as {
    project: string | null;
    found: { project: string; folder: string; followup: Shown }[];
  };

const file = async (who: TestSeat, title: string, kind = "finding", from?: string) =>
  JSON.parse(
    await who.call("seatwork_followups", {
      do: "create",
      kind,
      title,
      text: `${title}: what is left, whole.`,
      ...(from ? { from } : {}),
    }),
  ) as { id: string };

/** The name the app shows a named seat by, before its task's words. */
const nameOf = (who: TestSeat) => shownAs(who.agent.id).title.split(" - ")[0];

/** What the room tells a seat beside the answer to its next call of the knowledge tool. */
const told = async (who: TestSeat): Promise<string[]> =>
  (JSON.parse(await who.call("seatwork_knowledge", { do: "search", q: "parser" })) as { notices?: string[] }).notices ??
  [];

const compacts = (who: TestSeat) =>
  endTurn(who, [
    { type: "compaction", status: "completed" },
    { type: "assistant_message", text: "still working" },
  ]);

test("a follow-up a Supervisor files from its Lead is under that Lead's task and open run card, a close under the closer's card, and no seat is mailed", async () => {
  const dir = projectFolder("followups-from");
  const sup = await seat("sup-followups", "claude-supervisor", null, "[Supervisor] followups", dir);
  const first = await seat("lead-followups", "claude-lead", sup.agent.id, "[Lead] import", dir);
  const successor = rotatable(first, dir);
  await sup.call("seatwork_rotate", { agent_id: first.agent.id });
  await turnEnds(first, HANDOFF);
  const lead = successor()!;
  const [card] = cardsOf(first.agent.id);
  const before = [sup.inbox.length, lead.inbox.length];

  const made = await file(sup, "Export to CSV", "owner", lead.agent.id);
  const shown = JSON.parse(await sup.call("seatwork_followups", { do: "show", id: made.id })) as {
    from_task: string;
    card: number | null;
    created_by: string;
  };
  assert.deepEqual(
    [shown.from_task, shown.card, shown.created_by],
    [first.agent.id, card.id, sup.agent.id],
    "the follow-up is not under the Lead's task and card",
  );
  await assert.rejects(
    sup.call("seatwork_followups", { do: "create", kind: "next", title: "x", text: "y", from: "nobody-here" }),
    /VALIDATION_FAILED/,
  );

  await lead.call("seatwork_followups", { do: "close", id: made.id, reason: "the CSV export landed in 9c1e2f0" });
  const closed = JSON.parse(await sup.call("seatwork_followups", { do: "show", id: made.id })) as {
    closed_by: string;
    closed_card: number | null;
  };
  assert.deepEqual([closed.closed_by, closed.closed_card], [lead.agent.id, card.id]);
  assert.deepEqual([sup.inbox.length, lead.inbox.length], before, "a follow-up was mailed to a seat");
});

test("a list answer holds each follow-up's id, title, kind, the seat it came from by name and its day, and no null, run card, seat id or time of day", async () => {
  const dir = projectFolder("followups-glance");
  const sup = await seat("sup-glance", "claude-supervisor", null, "[Supervisor] glance", dir);
  const lead = await seat("lead-glance", "claude-lead", sup.agent.id, "[Lead] glance", dir);
  const made = await file(sup, "The parser drops a trailing comma", "finding", lead.agent.id);
  const answer = await sup.call("seatwork_followups", { do: "list" });
  const listed = JSON.parse(answer) as { followups: Record<string, unknown>[]; total: number };
  assert.equal(listed.total, 1);
  const [item] = listed.followups;
  assert.equal(item.id, made.id);
  assert.equal(item.title, "The parser drops a trailing comma");
  assert.equal(item.kind, "finding");
  assert.equal(item.from, nameOf(lead), "the seat it came from is named as the app names it");
  assert.match(String(item.day), /^\d{4}-\d{2}-\d{2}$/);
  assert.doesNotMatch(answer, /null/);
  for (const id of [sup.agent.id, lead.agent.id]) assert.ok(!answer.includes(id), `a seat id is in the list: ${id}`);
  assert.doesNotMatch(answer, /T\d{2}:\d{2}/, "a time of day is in the list");
  assert.ok(!("card" in item) && !("text" in item), "a run card or the text is in the list");

  await sup.call("seatwork_followups", { do: "close", id: made.id, reason: "fixed in 4f2a91c, npm test passed" });
  const closed = JSON.parse(await sup.call("seatwork_followups", { do: "list", state: "closed" })) as {
    followups: Record<string, unknown>[];
  };
  assert.equal(closed.followups[0].reason, "fixed in 4f2a91c, npm test passed");
  assert.match(String(closed.followups[0].closed), /^\d{4}-\d{2}-\d{2}$/);
});

test("the Follow-ups tab shows a project's open follow-ups oldest first, each whole with its kind, its seat by name and its time; its closed ones on request; and none in a folder of no project", async () => {
  const dir = projectFolder("followups-tab");
  const sup = await seat("sup-tab", "claude-supervisor", null, "[Supervisor] tab", dir);
  const lead = await seat("lead-tab", "claude-lead", sup.agent.id, "[Lead] tab", dir);
  const first = await file(sup, "Pause the simulation", "owner");
  const second = await file(sup, "The APK never ran on a phone", "finding", lead.agent.id);
  const third = await file(lead, "Unity rewrites its settings", "workaround");
  await sup.call("seatwork_followups", { do: "close", id: third.id, reason: "the settings are pinned in ff34ac2" });

  const shown = await tab(dir);
  assert.equal(shown.project, "followups-tab");
  assert.deepEqual(
    shown.open.map((one) => one.id),
    [first.id, second.id],
  );
  assert.deepEqual([shown.openTotal, shown.closedTotal, shown.closed], [2, 1, []]);
  const [paused, apk] = shown.open;
  assert.deepEqual([paused.kind, paused.text], ["owner", "Pause the simulation: what is left, whole."]);
  assert.ok(Object.keys(vocabulary.kinds).includes(apk.kind));
  assert.equal(apk.from, nameOf(lead), "a follow-up filed from a Lead is shown as from that Lead, by its name");
  assert.ok(paused.from && !paused.from.includes(sup.agent.id), "a seat is shown by the name the app shows");
  assert.ok(!Number.isNaN(Date.parse(paused.at)));

  const withClosed = await tab(dir, true);
  assert.deepEqual(
    withClosed.closed.map((one) => [one.id, one.reason, one.byPerson]),
    [[third.id, "the settings are pinned in ff34ac2", false]],
  );
  assert.ok(withClosed.closed[0].closedBy && withClosed.closed[0].closedAt);

  const nowhere = await tab(join(dir, "..", "no-project-here"));
  assert.deepEqual([nowhere.project, nowhere.open, nowhere.openTotal], [null, [], 0]);
});

test("a follow-up is looked up by its whole id in its folder's project alone, open or closed and past what the tab lists; an id the project does not hold, a start of one among them, finds none", async () => {
  const dir = projectFolder("followups-named");
  const other = projectFolder("followups-named-other");
  const sup = await seat("sup-named", "claude-supervisor", null, "[Supervisor] named", dir);
  const elsewhere = await seat("sup-named-other", "claude-supervisor", null, "[Supervisor] other", other);
  const closed = await file(sup, "Pause the simulation", "owner");
  await sup.call("seatwork_followups", { do: "close", id: closed.id, reason: "the pause landed in 9c1e2f0" });
  const made: string[] = [];
  for (let i = 0; i <= vocabulary.listMost; i += 1) made.push((await file(sup, `Step ${i}`)).id);
  const theirs = await file(elsewhere, "Export to CSV");

  const last = made.at(-1)!;
  assert.ok(!(await tab(dir)).open.some((one) => one.id === last), "the tab lists the follow-up looked up");
  const open = await named(last, dir);
  assert.equal(open.project, "followups-named");
  assert.deepEqual(
    open.found.map((one) => [one.project, one.folder, one.followup.id, one.followup.text, one.followup.closedAt]),
    [["followups-named", dir, last, `Step ${vocabulary.listMost}: what is left, whole.`, null]],
  );
  const [ended] = (await named(closed.id, dir)).found;
  assert.deepEqual([ended.followup.id, ended.followup.reason], [closed.id, "the pause landed in 9c1e2f0"]);
  assert.ok(ended.followup.closedAt);

  for (const id of [theirs.id, closed.id.slice(0, -1), `${vocabulary.idPrefix}-dev-none`])
    assert.deepEqual(await named(id, dir), { project: "followups-named", found: [] }, id);
});

test("with no folder, or one in no project, a follow-up is looked up in every project of the room, and one id two projects hold finds both, each with the folder it is closed by", async () => {
  const dirs = [projectFolder("followups-any-one"), projectFolder("followups-any-two")];
  const homes = dirs.map((dir) => registerProject(dir, basename(dir)));
  const [one, two] = [await seat("sup-any-1", "claude-supervisor", null, "[Supervisor] any 1", dirs[0]), dirs[1]];
  const made = await file(one, "Rename the currency");
  assert.deepEqual(
    (await named(made.id)).found.map((found) => [found.project, found.folder, found.followup.title]),
    [["followups-any-one", dirs[0], "Rename the currency"]],
  );
  assert.deepEqual((await named(made.id, join(dirs[0], "..", "no-project-here"))).found.length, 1);

  // another project draws the same id by chance
  const store = new WorkStore(join(homes[1], "work"), { busyTimeoutMs: 5000 });
  const drawn = store.create({
    title: "Pin the settings",
    text: "the other project's",
    kind: "next",
    fromTask: null,
    fromName: null,
    fromLabel: null,
    card: null,
    by: "sup-any-2",
  });
  store.close();
  const db = new DatabaseSync(join(homes[1], "work", "work.db"));
  db.prepare("UPDATE followups SET id = ? WHERE id = ?").run(made.id, drawn.id);
  db.close();
  const both = await named(made.id);
  assert.equal(both.project, null);
  assert.deepEqual(both.found.map((found) => found.folder).sort(), [...dirs].sort());
  await call("rpc room.followup-close", { folder: two, id: made.id, reason: "" }, context);
  assert.deepEqual(
    (await named(made.id)).found.map((found) => [found.folder, found.followup.closedAt !== null]).sort(),
    [
      [dirs[0], false],
      [two, true],
    ].sort(),
  );
});

test("a project whose follow-ups cannot be read hides no other's from a lookup in every project; a lookup in that project says why", async () => {
  const [good, bad] = [projectFolder("followups-good"), projectFolder("followups-bad")];
  const sup = await seat("sup-good", "claude-supervisor", null, "[Supervisor] good", good);
  const other = await seat("sup-bad", "claude-supervisor", null, "[Supervisor] bad", bad);
  const made = await file(sup, "Rename the currency");
  const theirs = await file(other, "Pin the settings");
  const policy = join(registerProject(bad, "followups-bad"), "work", "policy.json");
  writeFileSync(policy, "{ not json");
  try {
    assert.deepEqual(
      (await named(made.id)).found.map((found) => found.folder),
      [good],
    );
    await assert.rejects(named(theirs.id, bad), /policy\.json/);
  } finally {
    rmSync(policy);
  }
});

test("a person's close from the tab closes the follow-up with their reason, as the person's, and mails and wakes no seat", async () => {
  const dir = projectFolder("followups-person");
  const sup = await seat("sup-person", "claude-supervisor", null, "[Supervisor] person", dir);
  const lead = await seat("lead-person", "claude-lead", sup.agent.id, "[Lead] person", dir);
  const made = await file(lead, "The legal question on trade");
  const before = [sup.inbox.length, lead.inbox.length];

  const reason = "Không cần nữa: đã bỏ phần giao dịch";
  await call("rpc room.followup-close", { folder: dir, id: made.id, reason }, context);
  const shown = await tab(dir, true);
  assert.deepEqual(shown.open, []);
  assert.deepEqual(
    shown.closed.map((one) => [one.id, one.reason, one.byPerson]),
    [[made.id, reason, true]],
  );
  const row = JSON.parse(await sup.call("seatwork_followups", { do: "show", id: made.id })) as {
    closed_by: string;
    closed_card: number | null;
    close_reason: string;
  };
  assert.deepEqual([row.closed_by, row.closed_card, row.close_reason], [vocabulary.person, null, reason]);
  await assert.rejects(call("rpc room.followup-close", { folder: dir, id: made.id, reason: "again" }, context));
  assert.deepEqual([sup.inbox.length, lead.inbox.length], before, "a person's close reached a seat");
});

test("a person closes a follow-up with no reason: it is kept as closed by a person with none, the tab shows it so, and a seat's list gives no reason", async () => {
  const dir = projectFolder("followups-no-reason");
  const sup = await seat("sup-no-reason", "claude-supervisor", null, "[Supervisor] no reason", dir);
  const made = await file(sup, "Rename the currency");
  await call("rpc room.followup-close", { folder: dir, id: made.id, reason: "  " }, context);
  const [closed] = (await tab(dir, true)).closed;
  assert.deepEqual([closed.id, closed.byPerson, closed.closedBy, closed.reason], [made.id, true, null, null]);
  assert.ok(closed.closedAt);
  const row = JSON.parse(await sup.call("seatwork_followups", { do: "show", id: made.id })) as {
    closed_by: string;
    close_reason: string | null;
  };
  assert.deepEqual([row.closed_by, row.close_reason], [vocabulary.person, null]);
  const listed = JSON.parse(await sup.call("seatwork_followups", { do: "list", state: "closed" })) as {
    followups: Record<string, unknown>[];
  };
  assert.deepEqual([listed.followups[0].by, "reason" in listed.followups[0]], [vocabulary.person, false]);
  await assert.rejects(
    sup.call("seatwork_followups", { do: "close", id: (await file(sup, "Another")).id, reason: "done" }),
    /POLICY_VIOLATION/,
    "a seat still closes with a reason",
  );
});

test("a follow-up keeps the name of the seat it came from after the room has forgotten that seat", async () => {
  const dir = projectFolder("followups-forgotten");
  const sup = await seat("sup-forgotten", "claude-supervisor", null, "[Supervisor] forgotten", dir);
  const lead = await seat("lead-forgotten", "claude-lead", sup.agent.id, "[Lead] forgotten", dir);
  const name = nameOf(lead);
  const made = await file(sup, "The FBX bytes change on every export", "finding", lead.agent.id);
  // a newer seat in the project, so the Lead is not the one the room keeps for it
  await seat("lead-forgotten-2", "claude-lead", sup.agent.id, "[Lead] after", dir);
  Object.assign(agents[lead.agent.id], { current: () => ({ status: "closed", archivedAt: new Date().toISOString() }) });
  await call("rpc room.clean", {}, context);
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 5 * DAY_MS });
  try {
    const lines = ((await call("rpc room.clean", {}, context)) as { lines: string[] }).lines;
    assert.ok(
      lines.some((line) => /seats gone more than \d+ days left the mail engine/.test(line)),
      "the Lead was not forgotten",
    );
    const [shown] = (await tab(dir)).open;
    assert.deepEqual([shown.id, shown.from], [made.id, name]);
    const listed = JSON.parse(await sup.call("seatwork_followups", { do: "list" })) as {
      followups: Record<string, unknown>[];
    };
    assert.equal(listed.followups[0].from, name);
    const row = JSON.parse(await sup.call("seatwork_followups", { do: "show", id: made.id })) as {
      from_name: string;
      from_label: string;
    };
    assert.deepEqual([row.from_name, row.from_label], [name, "Lead"]);
  } finally {
    mock.timers.reset();
  }
});

test("a Lead's list names a Supervisor's follow-ups and closes as owner, never by its role, title or id, also once the room has forgotten that Supervisor's seat", async () => {
  const dir = projectFolder("followups-owner");
  const sup = await seat("sup-owner-words", "claude-supervisor", null, "[Supervisor] Quillmere", dir);
  const lead = await seat("lead-owner-words", "claude-lead", sup.agent.id, "[Lead] owner words", dir);
  const ours = await file(sup, "Pause the simulation", "owner");
  const theirs = await file(lead, "The parser drops a trailing comma");
  const filedFor = await file(sup, "Export to CSV", "next", lead.agent.id);
  await sup.call("seatwork_followups", { do: "close", id: theirs.id, reason: "fixed in 4f2a91c, npm test passed" });
  const listed = async (reader: TestSeat) => {
    const answers = await Promise.all(
      ["open", "closed"].map((state) => reader.call("seatwork_followups", { do: "list", state })),
    );
    for (const answer of answers)
      for (const word of ["Quillmere", sup.agent.id])
        assert.ok(!answer.includes(word), `the Lead's list names a Supervisor as ${word}: ${answer}`);
    const [open, closed] = answers.map(
      (answer) => (JSON.parse(answer) as { followups: Record<string, unknown>[] }).followups,
    );
    for (const one of [...open, ...closed])
      for (const seat of [one.from, one.by])
        assert.ok(
          !ABOVE_LEAD.some((word) => new RegExp(`\\b${word}\\b`, "i").test(String(seat ?? ""))),
          `the Lead's list names a seat by a role above it: ${JSON.stringify(one)}`,
        );
    return { open, closed };
  };
  const seen = await listed(lead);
  assert.deepEqual(
    [seen.open.find((one) => one.id === ours.id)?.from, seen.closed.find((one) => one.id === theirs.id)?.by],
    ["owner", "owner"],
  );
  assert.deepEqual(
    [seen.closed.find((one) => one.id === theirs.id)?.from, seen.open.find((one) => one.id === filedFor.id)?.from],
    [nameOf(lead), nameOf(lead)],
    "a follow-up from the Lead is not by its name",
  );

  // the first Supervisor and its Lead go, and the project goes on under a new pair
  for (const gone of [sup, lead])
    Object.assign(agents[gone.agent.id], {
      current: () => ({ status: "closed", archivedAt: new Date().toISOString() }),
    });
  const next = await seat("sup-owner-words-2", "claude-supervisor", null, "[Supervisor] Quillmere again", dir);
  const reader = await seat("lead-owner-words-2", "claude-lead", next.agent.id, "[Lead] owner words again", dir);
  await call("rpc room.clean", {}, context);
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 5 * DAY_MS });
  try {
    const lines = ((await call("rpc room.clean", {}, context)) as { lines: string[] }).lines;
    assert.ok(
      lines.some((line) => /seats gone more than \d+ days left the mail engine/.test(line)),
      "the first Supervisor was not forgotten",
    );
    const after = await listed(reader);
    assert.equal(after.open.find((one) => one.id === ours.id)?.from, "owner");
    const shown = JSON.parse(await reader.call("seatwork_followups", { do: "show", id: ours.id })) as Record<
      string,
      unknown
    >;
    assert.deepEqual([shown.from_label, shown.created_by, "from_task" in shown], ["owner", "owner", false]);
  } finally {
    mock.timers.reset();
  }
});

test("a Lead's show of a follow-up names a Supervisor as owner, never by its id, title or role, gives the task key only of a seat it knows by role, and the rest of the follow-up as kept", async () => {
  const dir = projectFolder("followups-show-owner");
  const sup = await seat("sup-show-owner", "claude-supervisor", null, "[Supervisor] Quillmere", dir);
  const lead = await seat("lead-show-owner", "claude-lead", sup.agent.id, "[Lead] show owner", dir);
  const ours = await file(sup, "Pause the simulation", "owner");
  const filedFor = await file(sup, "Export to CSV", "next", lead.agent.id);
  const theirs = await file(lead, "The parser drops a trailing comma");
  await sup.call("seatwork_followups", { do: "close", id: theirs.id, reason: "fixed in 4f2a91c, npm test passed" });
  const show = async (id: string) => {
    const answer = await lead.call("seatwork_followups", { do: "show", id });
    for (const word of ["Quillmere", sup.agent.id])
      assert.ok(!answer.includes(word), `the Lead's show names a Supervisor as ${word}: ${answer}`);
    const one = JSON.parse(answer) as Record<string, unknown>;
    for (const field of ["from_name", "from_label", "created_by", "closed_by"])
      assert.ok(
        !ABOVE_LEAD.some((word) => new RegExp(`\\b${word}\\b`, "i").test(String(one[field] ?? ""))),
        `the Lead's show names a seat by a role above it in ${field}: ${answer}`,
      );
    return one;
  };

  const mine = await show(ours.id);
  assert.deepEqual(
    [mine.id, mine.title, mine.kind, mine.text, mine.from_label, mine.created_by],
    [ours.id, "Pause the simulation", "owner", "Pause the simulation: what is left, whole.", "owner", "owner"],
  );
  assert.ok(!("from_task" in mine), "the Lead is given a task key of its Owner's");
  assert.match(String(mine.created_at), /^\d{4}-\d{2}-\d{2}T/);

  const forLead = await show(filedFor.id);
  assert.deepEqual([forLead.from_name, forLead.from_task, forLead.created_by], [nameOf(lead), lead.agent.id, "owner"]);

  const closed = await show(theirs.id);
  assert.deepEqual(
    [closed.from_name, closed.from_task, closed.created_by, closed.closed_by, closed.close_reason],
    [nameOf(lead), lead.agent.id, lead.agent.id, "owner", "fixed in 4f2a91c, npm test passed"],
  );
  assert.ok(closed.closed_at, "the close is not in the Lead's show");
});

test("a closed follow-up is kept past the logs' days and goes after its own keep; an open one stays", async () => {
  const dir = projectFolder("followups-keep");
  const sup = await seat("sup-keep", "claude-supervisor", null, "[Supervisor] keep", dir);
  const home = registerProject(dir, "followups-keep");
  /** A follow-up made and closed `days` ago, by the store on a clock set back. */
  const closedAgo = (days: number, title: string) => {
    const store = new WorkStore(
      join(home, "work"),
      { busyTimeoutMs: 5000 },
      () => new Date(Date.now() - days * DAY_MS),
    );
    const made = store.create({
      title,
      text: "old",
      kind: "finding",
      fromTask: null,
      fromName: null,
      fromLabel: null,
      card: null,
      by: "sup-keep",
    });
    store.closeFollowup(
      made.id,
      { reason: "done in 4f2a91c, npm test passed", by: "sup-keep", card: null },
      { minReasonChars: 1 },
    );
    store.close();
    return made.id;
  };
  const recent = closedAgo(settings.keepLogDays + 1, "closed past the logs' days");
  const old = closedAgo(settings.keepClosedFollowupsDays + 1, "closed past its keep");
  const open = await file(sup, "still open");

  await call("rpc room.clean", {}, context);
  const shown = await tab(dir, true);
  assert.deepEqual(
    shown.closed.map((one) => one.id),
    [recent],
  );
  assert.ok(!shown.closed.some((one) => one.id === old));
  assert.deepEqual(
    shown.open.map((one) => one.id),
    [open.id],
  );
});

test("after a compaction a seat with the follow-ups tool is told how many are open, once; one whose project has none open is told nothing of them", async () => {
  const busy = projectFolder("followups-told");
  const sup = await seat("sup-told", "claude-supervisor", null, "[Supervisor] told", busy);
  const lead = await seat("lead-told", "claude-lead", sup.agent.id, "[Lead] told", busy);
  await file(sup, "Pause the simulation", "owner");
  await file(sup, "The APK never ran on a phone");
  const idle = await seat(
    "sup-quiet",
    "claude-supervisor",
    null,
    "[Supervisor] quiet",
    projectFolder("followups-quiet"),
  );
  const seats = [sup, lead, idle];
  const read = new Map(seats.map((who) => [who, who.inbox.length]));
  /** What a seat was told of follow-ups since last asked: on the mail that opened a turn of it, and beside its next tool answer. */
  const heard = async (who: TestSeat) => {
    const mail = who.inbox.slice(read.get(who));
    read.set(who, who.inbox.length);
    return [...mail.flatMap((text) => text.split("\n")), ...(await told(who))].filter((line) =>
      line.includes("seatwork_followups"),
    );
  };

  for (const who of seats) assert.deepEqual(await heard(who), [], "nothing is told before a compaction");
  for (const who of seats) await compacts(who);
  for (const who of [sup, lead]) {
    const said = await heard(who);
    assert.equal(said.length, 1, who.agent.id);
    assert.match(said[0], /\b2 open follow-ups\b[\s\S]*seatwork_followups do=list/);
    assert.deepEqual(await heard(who), [], "told once");
  }
  assert.deepEqual(await heard(idle), [], "a seat whose project has none open is told of follow-ups");
});
