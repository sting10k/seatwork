import { ROOM_HOME, shipSql } from "./support/room";
import { readFileSync } from "node:fs";
import { REGISTRY_LOG } from "../server/paths";
import { BRIEF } from "./support/timeline";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { Awake } from "../server/awake";
import { join } from "node:path";
import { nextTitle, handoffOf, rotate, Rotations, successorPrompt } from "../server/orchestration/rotation";
import type { Host, NewSeat } from "../server/host";
import type { MailEngine } from "../server/coordination/engine";
import { sendMail } from "../server/room/mail-tools";
import { briefInForce } from "../server/orchestration/brief";
import mailConfig from "../shared/mail.json";
import { engineOver, IDLE, mailRoom, namesOf, openList, seatRecord } from "./support/mail";

test("a handoff is the reply whole, as the seat wrote it, whatever its headings; an empty reply is none", () => {
  const said =
    "Where I stand\nI am in the middle of the review of the store: rounds one to three are done, the fourth reads mixed states.";
  assert.equal(handoffOf(said)?.text, said);
  const headed = "HANDOFF\n\n## CURRENT TASK\nround four of the store\n\n- PROGRESS: done 2ea3368";
  assert.equal(handoffOf(headed)?.text, headed);
  assert.equal(handoffOf("  \n "), null);
});

shipSql();

/** A room over a Lead and a Peer under it, each at rest, whose mail tools the Lead calls. */
function leadAndPeer() {
  const id = namesOf("rot", "lead", "peer");
  const handles: Record<string, object> = { [id.lead]: IDLE, [id.peer]: IDLE };
  const engine = engineOver(handles);
  engine.rememberSeat(seatRecord(id.lead, "lead"));
  engine.rememberSeat(seatRecord(id.peer, "peer", id.lead));
  const room = mailRoom(engine, {
    host: { live: async () => openList(Object.keys(handles))() },
    taskKeys: { of: (seat: string) => seat, before: () => [] },
    acceptance: {
      accepted: async () => {},
      judged: () => {},
    },
    timeline: { accepted: async () => {}, noted: () => {}, named: (seat: string) => ({ name: seat }) },
  });
  const mails = (to: string) => (args: Record<string, unknown>) => sendMail(room, id.lead, { to, ...args });
  return { id, handles, engine, mails };
}

/** Rotates `seat`, whose history holds `prompts`, on `handoff`: the successor's id and the prompt it starts on. */
async function rotated(
  engine: MailEngine,
  handles: Record<string, object>,
  seat: string,
  prompts: string[],
  handoff: string,
): Promise<{ id: string; prompt: string }> {
  const made: NewSeat[] = [];
  const deps = {
    host: {
      seat: async () => ({ cwd: "/work/p", model: "opus", thinking: null, workspaceId: null }),
      prompts: async () => prompts,
      create: async (one: NewSeat) => {
        made.push(one);
        handles[`${seat}-next`] = IDLE;
        return `${seat}-next`;
      },
      archive: async () => {},
    } as unknown as Host,
    engine,
    mark: () => ({}),
    stands: () => {},
    fit: () => ({ ok: true }) as never,
    up: () => undefined,
    row: () => [],
    handOver: () => {},
  };
  const { id } = await rotate(deps, engine.seat(seat)!, handoffOf(handoff)!);
  return { id, prompt: made[0].prompt! };
}

test("a rotated seat's brief is its first prompt and every mail from above that started its turns, in order: a partial revision and a STOP's words are kept, an ACCEPT that started none is not", async () => {
  // #214: a revision that patched one point replaced the whole brief of a rotated Peer, and the STOPs that carried the brief were lost
  const { id, handles, engine, mails } = leadAndPeer();
  const toPeer = mails(id.peer);
  await toPeer({ subject: "point 5", body: "Point 5: offsets stay 32-bit." });
  await toPeer({ signal: "STOP", subject: "the import", body: "Stop the import; points 1 to 4 stand." });
  await toPeer({ signal: "ACCEPT", subject: "abc1", body: "The reader holds." });
  await toPeer({ signal: "REJECT", subject: "abc2", body: "The labels are wrong." });
  const { prompt } = await rotated(engine, handles, id.peer, [BRIEF], "the store is half done");
  const brief = prompt.slice(prompt.indexOf("## My request"), prompt.indexOf("## The handoff"));
  const at = ["Outcome:", "offsets stay 32-bit", "Stop the import", "The labels are wrong."].map((words) =>
    brief.indexOf(words),
  );
  assert.ok(
    at.every((one, index) => one >= 0 && (index === 0 || one > at[index - 1])),
    `the brief holds each in order: ${brief}`,
  );
  assert.ok(!brief.includes("The reader holds."), "an ACCEPT, which started no turn, is in the brief");
});

test("a rotated Supervisor's brief holds what HQ wrote to it, whichever HQ wrote it: the one that opened it, or a fresh one after it", async () => {
  const id = namesOf("rot-hq", "first", "fresh", "sup");
  const handles: Record<string, object> = { [id.first]: IDLE, [id.fresh]: IDLE, [id.sup]: IDLE };
  const engine = engineOver(handles);
  engine.rememberSeat(seatRecord(id.first, "hq"));
  engine.rememberSeat(seatRecord(id.fresh, "hq"));
  engine.rememberSeat(seatRecord(id.sup, "supervisor", id.first));
  const room = mailRoom(engine, { host: { live: async () => openList(Object.keys(handles))() } });
  await sendMail(room, id.first, { to: id.sup, subject: "budget", body: "The budget is ten dollars a day." });
  await sendMail(room, id.fresh, { to: id.sup, subject: "quota", body: "Your Lead waits on the plan's limit." });
  const { prompt } = await rotated(engine, handles, id.sup, [BRIEF], "the project runs");
  const brief = prompt.slice(prompt.indexOf("## The brief in force"), prompt.indexOf("## The handoff"));
  assert.match(brief, /ten dollars a day[\s\S]*plan's limit/, `the brief leaves out an HQ's mail: ${brief}`);
});

test("a successor rotated again starts from the brief the room built for it, and the handoff before its own is left behind", async () => {
  // in a test project, a Lead rotated three times was briefed on its successor prompt, each handoff piled on the last
  const { id, handles, engine, mails } = leadAndPeer();
  await mails(id.peer)({ subject: "point 5", body: "Point 5: offsets stay 32-bit." });
  const first = await rotated(engine, handles, id.peer, [BRIEF], "the store is half done");
  await mails(first.id)({ subject: "point 6", body: "Point 6: the labels are kept." });
  const second = await rotated(engine, handles, first.id, [first.prompt], "the labels are half done");
  for (const words of ["Outcome:", "offsets stay 32-bit", "the labels are kept", "the labels are half done"])
    assert.ok(second.prompt.includes(words), `${words}: ${second.prompt}`);
  assert.ok(!second.prompt.includes("the store is half done"), "the first handoff came again in the second");
});

test("a seat's brief is the mail from above that started its turns, however much other mail it got: the newest kept within the bound, the rest counted as left out", async () => {
  // the brief read a seat's 200 newest mails and kept those from above: a Lead's Peer replies pushed its Owner's mail out unseen and uncounted
  const { id, engine, mails } = leadAndPeer();
  const sibling = `${id.peer}-sibling`;
  engine.rememberSeat(seatRecord(sibling, "peer", id.lead));
  const owner = 40;
  for (let n = 1; n <= owner; n += 1)
    await mails(id.peer)({ subject: `point ${n}`, body: `Point ${n}: ${"keep it. ".repeat(300)}` });
  for (let n = 1; n <= 200; n += 1)
    await engine.post({
      from: { agentId: sibling, role: "peer" },
      to: id.peer,
      priority: "action",
      signal: "",
      subject: `note ${n}`,
      body: "Nothing for you.",
      needs: "nothing",
    });
  const brief = briefInForce(engine.storeOf(id.peer, false), engine.seat(id.peer)!, [BRIEF])!;
  assert.ok(brief.mails.length > 0, "no mail from above is in the brief");
  assert.ok(brief.left > 0, "every mail from above fit: the bound was not met");
  assert.equal(brief.mails.length + brief.left, owner, "a mail from above is neither in the brief nor counted out");
  assert.match(brief.mails.at(-1)!, new RegExp(`point ${owner}\\b`), "the newest mail from above is not kept");
  assert.ok(!brief.mails.some((one) => one.includes("Nothing for you.")));
  assert.ok(brief.first.length + brief.mails.join("").length <= mailConfig.bodyChars);
});

test("a successor is given its seat's first prompt whole up to the bound a brief has when a seat is opened, then the newest mails from above while the whole stays within it; a first prompt past the bound is cut there and says so", async () => {
  const most = mailConfig.bodyChars;
  const point = (n: number) => `Point ${n}: ${"keep it. ".repeat(110).trim()}`;
  /** The brief a successor of a Peer created with `first` reads, after three mails from its Lead. */
  const successorBrief = async (first: string) => {
    const { id, handles, engine, mails } = leadAndPeer();
    for (const n of [1, 2, 3]) await mails(id.peer)({ subject: `point ${n}`, body: point(n) });
    const { prompt } = await rotated(engine, handles, id.peer, [first], "the store is half done");
    return prompt.slice(
      prompt.indexOf("## My request\n") + "## My request\n".length,
      prompt.indexOf("\n\n## The handoff"),
    );
  };
  const opened = (length: number) => `Outcome: ${"w".repeat(length - "Outcome: ".length)}`;

  const roomy = opened(most - 2 * `### Later: point 1\n${point(1)}`.length);
  const some = await successorBrief(roomy);
  assert.ok(some.startsWith(`${roomy}\n\n`), "the first prompt was not given whole");
  assert.ok(some.includes(point(3)) && some.includes(point(2)), "the newest mails that fit were left out");
  assert.ok(!some.includes(point(1)), "a mail past the bound was given");
  assert.match(some, /\(1 earlier mail from above is left out for length\)/);

  const tight = opened(roomy.length + 1);
  const fewer = await successorBrief(tight);
  assert.ok(fewer.includes(point(3)) && !fewer.includes(point(2)), "the whole went past the bound");
  assert.match(fewer, /\(2 earlier mails from above are left out for length\)/);

  const full = opened(most);
  const whole = await successorBrief(full);
  assert.ok(whole.startsWith(`${full}\n\n`), "a first prompt at the bound was not given whole");
  assert.ok(![1, 2, 3].some((n) => whole.includes(point(n))), "a mail past the bound was given");

  const over = opened(most + 1);
  assert.equal(
    await successorBrief(over).then((one) => one.split("\n\n")[0]),
    `${over.slice(0, most)}\n[cut by the room at ${most} characters]`,
  );
});

test("the brief a rotation built is logged once, on the successor's own record: a later record of the seat does not copy it, and a restart reads it back", async () => {
  // each record of a rotated seat (a reload, a name, an adoption) wrote its whole brief to the registry log again
  const { id, handles, engine, mails } = leadAndPeer();
  await mails(id.peer)({ subject: "point 5", body: "Point 5: offsets stay 32-bit." });
  const next = await rotated(engine, handles, id.peer, [BRIEF], "the store is half done");
  const brief = engine.seat(next.id)!.brief;
  assert.ok(brief?.mails.some((one) => one.includes("offsets stay 32-bit")));
  engine.rememberSeat({ ...engine.seat(next.id)!, name: "Hopper" });
  engine.rememberSeat({ ...engine.seat(next.id)!, prompt: "a newer mark" });
  const lines = readFileSync(REGISTRY_LOG, "utf8")
    .split("\n")
    .filter((line) => line.includes(`"agentId":"${next.id}"`));
  assert.equal(lines.length, 3);
  assert.equal(lines.filter((line) => line.includes('"brief"')).length, 1, "a later record copied the brief");
  assert.deepEqual(engineOver(handles).seat(next.id)?.brief, brief, "the restarted room lost the brief");
});

test("a successor is told its brief, its handoff and to trust the tree; its title counts up", () => {
  const prompt = successorPrompt({
    brief: "Outcome: x",
    handoff: "CURRENT TASK: y",
  });
  assert.match(prompt, /## The brief in force\nOutcome: x\n\n## The handoff\nCURRENT TASK: y\n\n.*trust the tree/);
  assert.match(successorPrompt({ brief: null, handoff: "h" }), /ask your Owner for the brief before you edit/);
  assert.deepEqual(
    [nextTitle("[Lead] store"), nextTitle("[Lead] store (2)"), nextTitle(null)],
    ["[Lead] store (2)", "[Lead] store (3)", "seat (2)"],
  );
});

test("a handoff past its length ends at a sentence and says it was cut", () => {
  const handoff = handoffOf(`HANDOFF\nCURRENT TASK: the store\nPROGRESS: ${"done a step. ".repeat(1200)}`)!;
  assert.ok(handoff.text.length < 10_100);
  assert.match(handoff.text, /step\.\n\[cut by the room at 10000 characters\]$/);
});

test("a rotation asked for outlives a restart; one the room was starting is said once; one never answered runs out", () => {
  const file = join(ROOM_HOME, "rotations-test.json");
  const asked = new Rotations(file);
  asked.ask("lead-a", "sup", 7, 1000);
  asked.ask("lead-b", "sup", 8, 1000);
  asked.starting("lead-b");

  const after = new Rotations(file);
  assert.equal(after.get("lead-a")?.mailId, 7);
  assert.deepEqual(
    after.interrupted.map(([seat]) => seat),
    ["lead-b"],
  );
  assert.equal(after.get("lead-b"), undefined);
  assert.deepEqual(new Rotations(file).interrupted, [], "an interrupted rotation was said twice");
  assert.deepEqual(
    after.expired((at) => 1000 + 119 * 60_000 - at, 120),
    [],
  );
  assert.deepEqual(
    after.expired((at) => 1000 + 121 * 60_000 - at, 120).map(([seat]) => seat),
    ["lead-a"],
  );
  assert.equal(new Rotations(file).get("lead-a"), undefined);
});

test("a handoff asked before the clock was set back is waited for its minutes from there, not until the clock is back at the time it was asked", () => {
  mock.timers.enable({ apis: ["Date"], now: Date.now() });
  try {
    const awake = new Awake();
    const rotations = new Rotations(join(ROOM_HOME, "rotations-set-back.json"));
    rotations.ask("lead-back", "sup-back", 1, Date.now());
    mock.timers.setTime(Date.now() - 3 * 3_600_000);
    const expired = () => rotations.expired((at) => awake.waited(at), 5).map(([seat]) => seat);
    for (let minute = 0; minute < 5; minute += 1) {
      assert.deepEqual(expired(), [], `given up ${minute} minutes after the clock was set back`);
      mock.timers.tick(60_000);
    }
    assert.deepEqual(expired(), ["lead-back"]);
  } finally {
    mock.timers.reset();
  }
});

test("a successor is given what the room kept for its task", () => {
  const prompt = successorPrompt({
    brief: "Outcome: x",
    handoff: "CURRENT TASK: y",
    kept: ["## The old seat's record", "seatwork_knowledge do=pack task=T-1 packs the evidence of the task."],
  });
  assert.ok(prompt.includes("do=pack task=T-1 packs the evidence"), "what the room kept for the task");
  assert.doesNotMatch(successorPrompt({ brief: null, handoff: "h" }), /The old seat's record/);
});

/** What a rotation of a Supervisor under HQ asks the app to start, the old seat in `workspaceId` or none, HQ open in the room's record or not: the seats asked, or the error. */
async function successorAsked(workspaceId: string | null, ownerOpen: boolean): Promise<NewSeat[] | Error> {
  const made: NewSeat[] = [];
  const deps = {
    host: {
      seat: async () => ({ cwd: "/work/p", model: "opus", thinking: null, workspaceId }),
      prompts: async () => ["Brief: run the project."],
      create: async (seat: NewSeat) => (made.push(seat), "supervisor-new"),
      archive: async () => {},
    } as unknown as Host,
    engine: {
      parentOf: () => "hq-1",
      isOpen: (id: string) => id === "hq-1" && ownerOpen,
      projectOf: () => null,
      storeOf: () => null,
      rememberSeat: () => {},
      allSeats: () => [],
      move: async () => {},
      threadsFor: () => [],
    } as never,
    mark: () => ({}),
    stands: () => {},
    fit: () => ({ ok: true }) as never,
    up: () => undefined,
    row: () => [],
    handOver: () => {},
  };
  const old = {
    agentId: "supervisor-old",
    parentAgentId: "hq-1",
    role: "supervisor",
    provider: "claude-supervisor",
    title: "[Supervisor] p",
    cwd: "/work/p",
    project: null,
  };
  const handoff = handoffOf("HANDOFF\nCURRENT TASK: the project\nPROGRESS: waiting\nBLOCKERS: none")!;
  return rotate(deps, old, handoff).then(
    () => made,
    (error: Error) => (assert.deepEqual(made, []), error),
  );
}

test("a successor is asked under its predecessor's owner in its predecessor's workspace, and with no workspace the rotation names none, so a rotation makes no workspace of its own where the old seat had one", async () => {
  assert.deepEqual(
    ((await successorAsked("wks-p", true)) as NewSeat[]).map((seat) => [seat.parent, seat.cwd, seat.workspaceId]),
    [["hq-1", "/work/p", "wks-p"]],
  );
  assert.deepEqual(
    ((await successorAsked(null, true)) as NewSeat[]).map((seat) => [seat.parent, seat.cwd, seat.workspaceId]),
    [["hq-1", "/work/p", undefined]],
  );
});

test("a successor whose owner the room holds archived or gone is not asked of the app: the rotation fails and says so", async () => {
  const refused = await successorAsked("wks-p", false);
  assert.ok(refused instanceof Error && /hq-1 is archived or gone/.test(refused.message), String(refused));
});

test("a rotation leaves out the seats its predecessor launched that are archived: nothing of theirs is left behind, and the old seat goes", async () => {
  const archived: string[] = [];
  const adopted: string[] = [];
  const peer = (agentId: string) => ({
    agentId,
    parentAgentId: "lead-old",
    role: "peer",
    provider: "claude-peer",
    title: `[Peer] ${agentId}`,
    cwd: "/work/p",
    project: null,
  });
  const deps = {
    host: {
      seat: async () => ({ cwd: "/work/p", model: "opus", thinking: null, workspaceId: "wks-p" }),
      prompts: async () => ["Brief: run the request."],
      create: async () => "lead-new",
      archive: async (id: string) => void archived.push(id),
    } as unknown as Host,
    engine: {
      parentOf: (id: string) => (id.startsWith("peer") ? "lead-old" : "supervisor-1"),
      isOpen: () => true,
      projectOf: () => null,
      storeOf: () => null,
      rememberSeat: () => {},
      allSeats: () => [peer("peer-gone"), peer("peer-live")],
      recipientStatus: async (id: string) => (id === "peer-gone" ? "gone" : "idle"),
      adopt: async (to: string, child: string) =>
        child === "peer-gone"
          ? { ok: false, reason: `${child} is archived or gone` }
          : (adopted.push(child), { ok: true, previous: "lead-old", linkMoved: true }),
      move: async () => {},
      threadsFor: () => [],
    } as never,
    mark: () => ({}),
    stands: () => {},
    fit: () => ({ ok: true }) as never,
    up: () => undefined,
    row: () => [],
    handOver: () => {},
  };
  const old = {
    agentId: "lead-old",
    parentAgentId: "supervisor-1",
    role: "lead",
    provider: "claude-lead",
    title: "[Lead] p",
    cwd: "/work/p",
    project: null,
  };
  const next = await rotate(
    deps,
    old,
    handoffOf("HANDOFF\nCURRENT TASK: the request\nPROGRESS: done\nBLOCKERS: none")!,
  );
  assert.deepEqual(next.left, []);
  assert.deepEqual(adopted, ["peer-live"]);
  assert.deepEqual(archived, ["lead-old"]);
});
