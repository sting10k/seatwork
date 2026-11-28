import { PROJECT, registerProject, ROOM_HOME } from "./support/room";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { test } from "node:test";
import { handoffOf } from "../server/orchestration/rotation";
import { Rounds } from "../server/orchestration/rounds";
import { MailEngine } from "../server/coordination/engine";
import { parserRepo, projectFolder, turnOf, type TestSeat } from "./support/seats";
import { decisionsOn, pluginRoom } from "./support/plugin";
import { startsNoted } from "./support/start";
import { roomProjectDir } from "../server/orchestration/registry";
import { linkTo } from "../server/files";

const { call, agents, context, seat, endTurn, turnEnds, handsIn, startsSeats } = pluginRoom(
  ["claude-hq", "claude-supervisor", "claude-lead", "claude-peer"],
  { policy: decisionsOn },
);

test("a report still goes up when the room cannot add its own lines under it", async () => {
  const repo = parserRepo("lines-repo");
  const lead = await seat("lead-lines", "claude-lead", null, "[Lead] lines", repo);
  const peer = await seat("peer-lines", "claude-peer", lead.agent.id, "[Peer] lines", repo);
  await startsNoted(lead.agent.id, peer.agent.id);
  const real = Rounds.prototype.handedIn;
  Rounds.prototype.handedIn = () => {
    throw new Error("ENOSPC: no space left on device");
  };
  try {
    await handsIn(peer, "abc1 is in.", repo);
  } finally {
    Rounds.prototype.handedIn = real;
  }
  assert.equal(lead.inbox.length, 1);
  assert.match(lead.inbox[0], /subject="reply: peer/);
});

test("a rotation whose successor stands is not reported as failed when a later step of it does not work", async () => {
  const supervisor = await seat("sup-late", "claude-supervisor", null, "[Supervisor] late");
  const lead = await seat("lead-late", "claude-lead", supervisor.agent.id, "[Lead] late");
  const starts = startsSeats();
  Object.assign(agents[lead.agent.id], {
    current: () => ({ status: "idle", provider: "claude-lead", model: "claude-opus-5-5", cwd: PROJECT }),
    archive: async () => {},
  });
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id });

  const real = MailEngine.prototype.move;
  MailEngine.prototype.move = async () => {
    throw new Error("store busy");
  };
  try {
    await turnEnds(lead, "HANDOFF\nCURRENT TASK: the store\nPROGRESS: done 2ea3368\nBLOCKERS: none");
  } finally {
    MailEngine.prototype.move = real;
  }
  assert.equal(starts.length, 1);
  assert.doesNotMatch(
    supervisor.inbox.join("\n"),
    /ROTATION FAILED/,
    "a successor stands and its Owner was told it does not",
  );
  assert.match(await supervisor.call("seatwork_inbox", {}), /ROTATED: lead \[Lead\] late continues in a fresh seat/);
});

test("the reason a seat is asked for its handoff is a clause, whatever length it was given: whole up to the owner's 600 characters, cut past them", async () => {
  const most = 600;
  const supervisor = await seat("sup-why", "claude-supervisor", null, "[Supervisor] why");
  const lead = await seat("lead-why", "claude-lead", supervisor.agent.id, "[Lead] why");
  const other = await seat("lead-why-2", "claude-lead", supervisor.agent.id, "[Lead] why two");
  const longest = `w${"x".repeat(most - 1)}`;
  await supervisor.call("seatwork_rotate", { agent_id: lead.agent.id, why: longest });
  assert.ok(lead.inbox[0].includes(`(${longest})`), lead.inbox[0]);
  await supervisor.call("seatwork_rotate", { agent_id: other.agent.id, why: `${longest}y${" more".repeat(5000)}` });
  assert.ok(other.inbox[0].includes(`(${longest}…)`), other.inbox[0].slice(0, 2000));
  assert.ok(other.inbox[0].length < 4000, `the request was ${other.inbox[0].length} characters`);
});

test("a mail names a bounded number of recipients, files and a bounded thread", async () => {
  const lead = await seat("lead-bounds", "claude-lead", null, "[Lead] bounds");
  const peer = await seat("peer-bounds", "claude-peer", lead.agent.id, "[Peer] bounds");
  const note = { subject: "start", body: "Go.", needs: "nothing" };
  const refused = (args: Record<string, unknown>) =>
    lead.call("seatwork_mail", { ...note, ...args }).then(
      () => "sent",
      (error: Error) => (JSON.parse(error.message) as { error: { code: string } }).error.code,
    );

  assert.equal(await refused({ to: Array(60).fill(peer.agent.id) }), "INVALID_ARGUMENT");
  assert.equal(await refused({ to: peer.agent.id, cc: Array(60).fill(peer.agent.id) }), "INVALID_ARGUMENT");
  assert.equal(await refused({ to: peer.agent.id, files: Array(60).fill(PROJECT) }), "INVALID_ARGUMENT");
  assert.equal(await refused({ to: peer.agent.id, thread: "t".repeat(300) }), "INVALID_ARGUMENT");
  assert.deepEqual(peer.inbox, [], "a refused mail was sent");
  assert.equal(await refused({ to: [peer.agent.id, peer.agent.id] }), "sent");
});

test("seatwork_seats lists the seats under a seat in tree order, each nested under its Owner", async () => {
  const supervisor = await seat("sup-tree", "claude-supervisor", null, "[Supervisor] tree");
  const lead = await seat("lead-tree", "claude-lead", supervisor.agent.id, "[Lead] tree");
  const other = await seat("lead-tree-2", "claude-lead", supervisor.agent.id, "[Lead] tree two");
  await seat("peer-tree-a", "claude-peer", lead.agent.id, "[Peer] a");
  await seat("peer-tree-b", "claude-peer", other.agent.id, "[Peer] b");
  await seat("peer-tree-c", "claude-peer", lead.agent.id, "[Peer] c");

  const view = await supervisor.call("seatwork_seats", {});
  const rows = view
    .split("\n")
    .slice(1)
    // each seat is shown by the name it drew, which the test cannot know
    .map((line) => line.replace(/ · .*/, "").replace(/^(\s*- \w+) \p{Lu}\w*(?: \d+)? /u, "$1 "));
  assert.deepEqual(rows, [
    "- lead [Lead] tree",
    "  - peer [Peer] a",
    "  - peer [Peer] c",
    "- lead [Lead] tree two",
    "  - peer [Peer] b",
  ]);
  assert.match(view, /^5 open seats under you, 0 at work\./);
});

test("HQ records a registered project's purpose before the project has a seat, and its first Supervisor starts with it", async () => {
  const folder = projectFolder("purpose-shop");
  const hq = await seat("hq-purpose", "claude-hq", null, "[HQ] room", roomProjectDir());
  await call("agent.turn.before", { agent: hq.agent, turnId: "purpose-t1", turn: turnOf("purpose-t1") }, context);
  const decided = JSON.parse(
    await hq.call("seatwork_knowledge", {
      do: "decide",
      scope: "project",
      project: "purpose-shop",
      kind: "purpose",
      statement: "The shop sells hand-made tea cups; done is a checkout that takes a card.",
    }),
  );
  assert.equal(decided.state, "active");
  await endTurn(
    hq,
    [
      { type: "user_message", text: "cửa hàng bán chén trà làm tay; xong là thanh toán được bằng thẻ" },
      { type: "assistant_message", text: "Recorded." },
    ],
    "purpose-t1",
  );
  // the project is the room's before any seat sits in it: what HQ reads of it is empty, not refused
  const searched = JSON.parse(
    await hq.call("seatwork_knowledge", { do: "search", q: "tea cups", project: "purpose-shop" }),
  );
  assert.deepEqual([searched.store, searched.hits], ["none yet", []]);
  await hq.call("seatwork_inbox", { view: "search", q: "tea cups", project: "purpose-shop" });
  assert.ok(JSON.parse(await hq.call("seatwork_timeline", { do: "read", project: "purpose-shop" })));
  const supervisor = await seat("sup-purpose", "claude-supervisor", hq.agent.id, "[Supervisor] purpose", folder);
  assert.match(supervisor.prompt, /\] purpose: The shop sells hand-made tea cups/);
});

test("a project is named by the name it is registered under, though its folder is named otherwise: HQ's decision, knowledge, mail and timeline, and its Supervisor's own decision, take it", async () => {
  const folder = join(PROJECT, "..", "TeaCupsRepo");
  registerProject(folder, "tea-cups");
  const hq = await seat("hq-named", "claude-hq", null, "[HQ] room", roomProjectDir());
  const decision = { do: "decide", scope: "project", project: "tea-cups", kind: "purpose" };
  await call("agent.turn.before", { agent: hq.agent, turnId: "named-t1", turn: turnOf("named-t1") }, context);
  await hq.call("seatwork_knowledge", { ...decision, statement: "The shop sells tea cups." });
  await hq.call("seatwork_knowledge", { do: "search", q: "tea cups", project: "Tea-Cups" });
  await hq.call("seatwork_inbox", { view: "search", q: "tea cups", project: "tea-cups" });
  await hq.call("seatwork_timeline", { do: "read", project: "tea-cups" });
  const supervisor = await seat("sup-named", "claude-supervisor", hq.agent.id, "[Supervisor] tea cups", folder);
  await supervisor.call("seatwork_knowledge", {
    ...decision,
    kind: "rule",
    topic: "stack",
    statement: "The shop is one Node app.",
  });
});

test("a project's folder named in any form its platform takes for the same folder names the project, in HQ's knowledge, mail and timeline and its Supervisor's own decision; another folder does not", async () => {
  const folder = join(PROJECT, "..", "SpoonsRepo");
  registerProject(folder, "spoons");
  const link = join(PROJECT, "..", "SpoonsLink");
  linkTo(folder, link);
  const hq = await seat("hq-forms", "claude-hq", null, "[HQ] room", roomProjectDir());
  const supervisor = await seat("sup-forms", "claude-supervisor", hq.agent.id, "[Supervisor] spoons", folder);
  const windows = process.platform === "win32";
  const same = [
    folder + sep,
    join(dirname(folder), ".") + sep + "." + sep + basename(folder),
    folder + sep + ".." + sep + basename(folder),
    link,
    ...(windows
      ? [folder.toUpperCase(), folder.toLowerCase(), folder.replaceAll("\\", "/"), "spoonsrepo", "SPOONSREPO"]
      : []),
  ];
  const other = windows ? [] : [folder.toUpperCase(), "spoonsrepo"];
  const refused: string[] = [];
  for (const [i, project] of [...same, ...other].entries()) {
    const said = await Promise.all([
      hq.call("seatwork_knowledge", { do: "search", q: "spoons", project }),
      hq.call("seatwork_inbox", { view: "search", q: "spoons", project }),
      hq.call("seatwork_timeline", { do: "read", project }),
      supervisor.call("seatwork_knowledge", {
        do: "decide",
        kind: "rule",
        scope: "project",
        project,
        topic: `spoon size ${i}`,
        statement: "Spoons are 15 cm.",
      }),
    ]).then(
      () => null,
      (error: Error) => error.message,
    );
    if (said !== null) refused.push(project);
  }
  assert.deepEqual(refused, other);
});

/** `owner` asks `old` for its handoff, `old` answers with `handoff`, and the successor is the seat the room made. */
async function rotated(
  owner: TestSeat,
  old: TestSeat,
  project: string,
  handoff: string,
  on = { provider: "claude-lead", model: "claude-opus-5-5" },
): Promise<{ successor: TestSeat; prompt: string; archived: string[] }> {
  const archived: string[] = [];
  const starts = startsSeats();
  Object.assign(agents[old.agent.id], {
    current: () => ({ status: "idle", ...on, cwd: project }),
    archive: async () => void archived.push(old.agent.id),
  });
  await owner.call("seatwork_rotate", { agent_id: old.agent.id });
  await turnEnds(old, handoff);
  const [made] = starts;
  assert.ok(made?.seat, "the room started no successor");
  return { successor: made.seat, prompt: made.request.prompt, archived };
}

const HANDOFF = "HANDOFF\nCURRENT TASK: the store\nPROGRESS: done 2ea3368\nBLOCKERS: none";

/** The seat ends a turn the room keeps, which names `word`. */
const worked = (who: TestSeat, word: string) =>
  endTurn(
    who,
    [
      { type: "user_message", text: `Look into ${word}.` },
      { type: "assistant_message", text: `${word} comes from the store's fourth step.` },
    ],
    `t-${who.agent.id}`,
  );

/** What a seat reads of `old`'s turns that name `word`: its search by the old seat's id and its pack of the task `task`. */
async function readsOf(reader: TestSeat, old: TestSeat, task: string, word: string) {
  const found = JSON.parse(await reader.call("seatwork_knowledge", { do: "search", q: word, agent: old.agent.id })) as {
    hits: unknown[];
  };
  const packed = JSON.parse(await reader.call("seatwork_knowledge", { do: "pack", task })) as {
    items: unknown[];
  };
  return { searched: found.hits.length, packed: packed.items.length };
}

/** The days a mail says its asker reads the old seat's record, after the record's lines; undefined for none. */
const daysIn = (mail: string): string | undefined =>
  /(\d+) days/.exec(mail.split("## The old seat's record")[1] ?? "")?.[1];

/** The lines of an old seat's record a text gives, from their heading to the blank line after them; null for none. */
const recordBlock = (text: string): string | null =>
  /## The old seat's record\n(?:[^\n]+\n?)*/.exec(text)?.[0].trimEnd() ?? null;

test("each mail by which the room says it did not replace a seat gives the asker the lines a successor the room starts for it is given of the old seat's record, which the asker reads and a seat it briefs itself does not; none where a successor is given none", async () => {
  const project = projectFolder("keys-unreplaced");
  const supervisor = await seat("sup-unreplaced", "claude-supervisor", null, "[Supervisor] unreplaced", project);
  const failed = await seat("lead-failed", "claude-lead", supervisor.agent.id, "[Lead] failed", project);
  const empty = await seat("lead-empty", "claude-lead", supervisor.agent.id, "[Lead] empty", project);
  const peer = await seat("peer-unreplaced", "claude-peer", empty.agent.id, "[Peer] unreplaced", project);
  for (const [one, word] of [
    [failed, "ERR_FAILED_STEP"],
    [empty, "ERR_EMPTY_STEP"],
    [peer, "ERR_PEER_STEP"],
  ] as const)
    await worked(one, word);
  const told = (subject: RegExp) =>
    supervisor.inbox.find((mail) => subject.test(mail)) ?? assert.fail(`no mail ${subject}`);

  await supervisor.call("seatwork_rotate", { agent_id: failed.agent.id });
  await endTurn(failed, [], null, { kind: "failed", error: { message: "socket hang up" } });
  const failedMail = told(/ROTATION FAILED: lead \[Lead\] failed stays as it is/);

  await supervisor.call("seatwork_rotate", { agent_id: empty.agent.id });
  await endTurn(empty, [{ type: "assistant_message", text: "" }], null);
  const emptyMail = told(/ROTATION FAILED: lead \[Lead\] empty stays as it is[\s\S]*its reply was empty/);

  // a seat that is itself the room's successor holds its chain's task, also once it is archived
  const first = await seat("lead-gone", "claude-lead", supervisor.agent.id, "[Lead] gone", project);
  await worked(first, "ERR_GONE_STEP");
  const { successor: gone } = await rotated(supervisor, first, project, HANDOFF);
  await worked(gone, "ERR_GONE_STEP");
  await supervisor.call("seatwork_rotate", { agent_id: gone.agent.id });
  await call("agent.archive.after", { agent: gone.agent }, context);
  const goneMail = told(/ROTATION FAILED: \[Lead\] gone \(2\) was archived before its handoff/);
  const goneLines = recordBlock(goneMail) ?? "";
  assert.ok(goneLines.includes(`task=${first.agent.id}`) && goneLines.includes(`agent=${gone.agent.id}`), goneLines);

  // the asker reads each record; a seat it opens itself reads none of it
  const byHand = await seat("lead-by-hand", "claude-lead", supervisor.agent.id, "[Lead] by hand", project);
  for (const [old, task, word] of [
    [failed, failed.agent.id, "ERR_FAILED_STEP"],
    [gone, first.agent.id, "ERR_GONE_STEP"],
  ] as const) {
    const asker = await readsOf(supervisor, old, task, word);
    assert.ok(asker.searched > 0 && asker.packed > 0, `the asker reads ${old.agent.id}`);
    assert.deepEqual(await readsOf(byHand, old, task, word), { searched: 0, packed: 0 });
  }

  // a Peer's successor is told nothing of the room, so nothing of its record either
  await empty.call("seatwork_rotate", { agent_id: peer.agent.id });
  await endTurn(peer, [], null, { kind: "failed", error: { message: "socket hang up" } });
  const peerFailed =
    empty.inbox.find((mail) => /ROTATION FAILED: peer/.test(mail)) ?? assert.fail("no mail to the Lead");
  assert.match(peerFailed, /brief a new seat yourself and archive this one\./);
  assert.equal(recordBlock(peerFailed), null);

  // the lines are those a successor the room starts for the same seat is given
  for (const [old, mail] of [
    [failed, failedMail],
    [empty, emptyMail],
  ] as const) {
    // a seat whose turn failed works again before it is asked anew
    await endTurn(old, [{ type: "assistant_message", text: "Back at it." }], null);
    const { prompt } = await rotated(supervisor, old, project, HANDOFF);
    assert.ok(recordBlock(prompt), `the successor of ${old.agent.id} is given its record`);
    assert.equal(recordBlock(mail), recordBlock(prompt));
    // the asker of a seat still open reads it for the days the mail for an archived one names (rotation-record-room)
    assert.ok(daysIn(mail), `the mail about ${old.agent.id} names its days`);
    assert.equal(daysIn(mail), daysIn(goneMail));
  }
});

test("the rejections a task has met go with it to the seat that takes the seat over", async () => {
  const project = parserRepo("keys-rounds");
  projectFolder("keys-rounds");
  const lead = await seat("lead-rounds", "claude-lead", null, "[Lead] rounds", project);
  const peer = await seat("peer-rounds", "claude-peer", lead.agent.id, "[Peer] rounds", project);
  await startsNoted(lead.agent.id, peer.agent.id);
  await handsIn(peer, "abc1 is in.", project);
  await lead.call("seatwork_mail", {
    to: peer.agent.id,
    signal: "REJECT",
    subject: "abc1: the cost of small ingests",
    body: "Repair it.",
    needs: "nothing",
  });
  const { successor } = await rotated(lead, peer, project, HANDOFF, {
    provider: "claude-peer",
    model: "claude-sonnet-5-5",
  });
  // the app reports the old seat archived: its rounds are the successor's, and stay
  await call("agent.archive.after", { agent: peer.agent }, context);
  await startsNoted(successor.agent.id);
  await handsIn(successor, "abc2 is in.", project);
  Object.assign(agents[successor.agent.id], {
    current: () => ({ status: "idle", provider: "claude-peer", model: "claude-sonnet-5-5", cwd: project }),
  });
  const receipt = await lead.call("seatwork_mail", {
    to: successor.agent.id,
    signal: "REJECT",
    subject: "abc2: the cost of small ingests",
    body: "Repair it.",
    needs: "nothing",
  });
  assert.match(
    receipt,
    /Sent back twice: a new peer for the repair starts a tier up, on claude-peer\/claude-opus-5-5\./,
  );
});

test("a successor is given the old seat's exact strings and where the old seat's record is read, and can read it", async () => {
  const project = projectFolder("keys-record");
  const supervisor = await seat("sup-record", "claude-supervisor", null, "[Supervisor] record", project);
  const lead = await seat("lead-record", "claude-lead", supervisor.agent.id, "[Lead] record", project);
  // the old seat's turns are kept as the room sees them end
  await endTurn(
    lead,
    [
      { type: "user_message", text: "Fix the flaky migration in the store." },
      { type: "assistant_message", text: "The migration fails with ERR_CHECKSUM_MISMATCH at step four." },
    ],
    "t1",
  );
  const exact = "$ npm run migrate -- --step 4\nError: ERR_CHECKSUM_MISMATCH 0x7fff_ffff";
  const { successor, prompt } = await rotated(supervisor, lead, project, `${HANDOFF}\nVERBATIM:\n${exact}`);

  assert.ok(
    prompt.includes(`${HANDOFF}\nVERBATIM:\n${exact}`),
    "the strings reach the successor as the seat wrote them",
  );
  assert.match(prompt, /seatwork_knowledge do=pack task=lead-record/);
  assert.match(prompt, /do=search agent=lead-record/);
  const [file] = readdirSync(join(ROOM_HOME, "projects", "keys-record", "handoffs")).filter((name) =>
    name.endsWith(".md"),
  );
  assert.ok(
    readFileSync(join(ROOM_HOME, "projects", "keys-record", "handoffs", file), "utf8").includes(`\n${exact}\n`),
    "the copy for people holds them too",
  );
  assert.equal(prompt.split(exact).length, 2, "the strings are given once");

  // the successor is told nothing beside its prompt, and reads what the old seat did
  const answer = JSON.parse(
    await successor.call("seatwork_knowledge", { do: "search", q: "ERR_CHECKSUM_MISMATCH", agent: lead.agent.id }),
  ) as { hits: { agent: string; text: string }[]; notices?: string[] };
  assert.ok(answer.hits.length > 0 && answer.hits.every((hit) => hit.agent === lead.agent.id));
  assert.equal(answer.notices, undefined);
  const packed = JSON.parse(await successor.call("seatwork_knowledge", { do: "pack", task: "lead-record" })) as {
    items: { agent: string }[];
  };
  assert.ok(packed.items.some((item) => item.agent === lead.agent.id));
  // a seat of another line of work does not
  const other = await seat("lead-other", "claude-lead", supervisor.agent.id, "[Lead] other", project);
  assert.equal(
    (
      JSON.parse(await other.call("seatwork_knowledge", { do: "search", q: "ERR_CHECKSUM_MISMATCH" })) as {
        hits: unknown[];
      }
    ).hits.length,
    0,
  );
});

/** Gives a seat the context its agent CLI reports at the end of its next turn. */
const holds = (who: TestSeat, tokens: number) =>
  Object.assign(agents[who.agent.id], {
    current: () => ({ status: "idle", lastUsage: { contextWindowUsedTokens: tokens } }),
  });

const told = async (who: TestSeat): Promise<string[] | undefined> =>
  (JSON.parse(await who.call("seatwork_knowledge", { do: "list" })) as { notices?: string[] }).notices;

test("a context that falls between two turns is read as a compaction: the seat is told its mail threads again, once", async () => {
  const project = projectFolder("keys-fall");
  const supervisor = await seat("sup-fall", "claude-supervisor", null, "[Supervisor] fall", project);
  const lead = await seat("lead-fall", "claude-lead", supervisor.agent.id, "[Lead] fall", project);
  await supervisor.mail({
    to: lead.agent.id,
    subject: "the store",
    body: "Keep the store in SQLite.",
    needs: "nothing",
  });
  assert.equal(await told(lead), undefined, "nothing is told before a compaction");

  holds(lead, 150_000);
  await turnEnds(lead, "still working");
  assert.equal(await told(lead), undefined, "the first reading has nothing to fall from");
  holds(lead, 190_000);
  await turnEnds(lead, "still working");
  holds(lead, 120_000);
  await turnEnds(lead, "still working");
  assert.equal(await told(lead), undefined, "a smaller context is not a compaction");

  holds(lead, 25_000);
  await turnEnds(lead, "still working");
  const again = await told(lead);
  assert.match(again?.join("\n") ?? "", /The mail threads you are in[\s\S]*the store/);
  assert.equal(await told(lead), undefined, "told once");
  holds(lead, 30_000);
  await turnEnds(lead, "still working");
  assert.equal(await told(lead), undefined, "growth after a compaction is not another");

  // the timeline showed this compaction: the context falling with it is the same one
  holds(lead, 190_000);
  await turnEnds(lead, "still working");
  holds(lead, 20_000);
  await endTurn(lead, [
    { type: "compaction", status: "completed" },
    { type: "assistant_message", text: "still working" },
  ]);
  const shown = (await told(lead))?.filter((line) => line.includes("The mail threads you are in"));
  assert.equal(shown?.length, 1);
  assert.equal(await told(lead), undefined);
});
