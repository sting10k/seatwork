import assert from "node:assert/strict";
import { mock, test } from "node:test";
import settings from "../shared/settings.json";
import { decisionsOn, pluginRoom } from "./support/plugin";
import { projectFolder, turnOf, type TestSeat } from "./support/seats";

/** The room's marks to the app's open screens: one per screen however much changed within the bound, only to a screen that shows what changed, and nothing held once no screen is open or the plugin stopped. */

const { seat, call, context, subscribe, served, restart, stop, turnEnds, agents, shows } = pluginRoom(
  ["claude-supervisor", "claude-lead"],
  {
    policy: decisionsOn,
  },
);

const MARK_MS = settings.markSeconds * 1000;

/** Turns the event loop until `done` holds, at most `turns` times: what a step set going runs in this process, so it needs turns, not time. */
const settled = async (done: () => boolean = () => false, turns = 50) => {
  for (let turn = 0; turn < turns && !done(); turn += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** A seat stops on a permission, which mails the seat above it: what the room screen shows changes. */
const asks = (who: TestSeat, id: string) =>
  call("agent.permission.before", { agent: who.agent, request: { id, kind: "tool", name: "Bash" } }, context);

const changed = (events: unknown[]) => events.map((event) => (event as { changed: string[] }).changed);

/** The timers this process holds. */
const timeouts = () => process.getActiveResourcesInfo().filter((kind) => kind === "Timeout").length;

test("each open screen is told once of what it shows that changed, however many changes came within the bound, and at once again when it subscribes anew; a screen that shows something else, or another project's, is not told", async () => {
  const here = projectFolder("screens-here");
  const there = projectFolder("screens-there");
  const sup = await seat("sup-screens", "claude-supervisor", null, "[Supervisor] screens", here);
  const lead = await seat("lead-screens", "claude-lead", sup.agent.id, "[Lead] screens", here);

  const room = subscribe("room.changes", { shows: ["status"] });
  const pill = subscribe("room.changes", { shows: ["waiting"] });
  const ours = subscribe("room.changes", { shows: ["followups"], folder: here });
  const theirs = subscribe("room.changes", { shows: ["followups"], folder: there });
  const ruled = subscribe("room.changes", { shows: ["decisions"], folder: here });
  const unruled = subscribe("room.changes", { shows: ["decisions"], folder: there });
  const screens = [room, pill, ours, theirs, ruled, unruled];
  try {
    await settled(() => unruled.events.length > 0);
    assert.deepEqual(
      [room, pill, ours, theirs, ruled, unruled].map((one) => changed(one.events)),
      [[["status"]], [["waiting"]], [["followups"]], [["followups"]], [["decisions"]], [["decisions"]]],
      "a screen was not told at its subscription to read what it shows",
    );

    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      for (const id of ["r1", "r2", "r3"]) await asks(lead, id);
      for (const title of ["The parser drops tabs", "The lexer is slow"])
        await sup.call("seatwork_followups", { do: "create", kind: "finding", title, text: `${title}: all of it.` });
      await call("agent.turn.before", { agent: sup.agent, turnId: "t-rule", turn: turnOf("t-rule") }, context);
      await sup.call("seatwork_knowledge", {
        do: "decide",
        kind: "rule",
        topic: "review depth",
        statement: "Every change gets one review from another family.",
      });
      await sup.call("seatwork_owner", { do: "ask", question: "Ship the parser today?" });
      await settled();
      assert.equal(room.events.length, 1, "a change was told before the bound");
      mock.timers.tick(MARK_MS);
      await settled(() => ours.events.length > 1);
      assert.deepEqual(changed(room.events), [["status"], ["status"]]);
      assert.deepEqual(changed(ours.events), [["followups"], ["followups"]]);
      assert.deepEqual(changed(theirs.events), [["followups"]], "another project's follow-ups were told");
      assert.deepEqual(changed(pill.events), [["waiting"], ["waiting"]]);
      assert.deepEqual(changed(ruled.events), [["decisions"], ["decisions"]]);
      assert.deepEqual(changed(unruled.events), [["decisions"]], "another project's decisions were told");

      mock.timers.tick(MARK_MS * 10);
      await settled();
      assert.equal(room.events.length, 2, "a mark came with nothing changed");
    } finally {
      mock.timers.reset();
    }

    // the app subscribes again after a reconnect, and the screen reads afresh
    room.release();
    const again = subscribe("room.changes", { shows: ["status"] });
    screens.push(again);
    await settled(() => again.events.length > 0);
    assert.deepEqual(changed(again.events), [["status"]]);
  } finally {
    for (const one of screens) one.release();
  }
  assert.equal(served(), 0);
});

test("each change an open screen shows reaches it as one mark within the bound, whatever brings it: a seat created, its turn started and ended, a permission asked and answered, its session closed, its archive; a decision withdrawn; a follow-up closed", async () => {
  const folder = projectFolder("screens-each");
  const sup = await seat("sup-each", "claude-supervisor", null, "[Supervisor] each", folder);
  const room = subscribe("room.changes", { shows: ["status"] });
  const ruled = subscribe("room.changes", { shows: ["decisions"], folder });
  const listed = subscribe("room.changes", { shows: ["followups"], folder });
  const screens = [room, ruled, listed];
  try {
    await settled(() => screens.every((one) => one.events.length > 0));
    mock.timers.enable({ apis: ["setTimeout"] });
    try {
      /** `change` alone, then the bound: the screen is told once. */
      const marked = async (what: string, screen: (typeof screens)[number], change: () => Promise<unknown>) => {
        const before = screen.events.length;
        await change();
        await settled();
        mock.timers.tick(MARK_MS);
        await settled(() => screen.events.length > before);
        assert.equal(screen.events.length, before + 1, `${what} did not reach the open screen as one mark`);
      };
      let lead: TestSeat | null = null;
      await marked("a seat the app created", room, async () => {
        lead = await seat("lead-each", "claude-lead", sup.agent.id, "[Lead] each", folder);
      });
      const agent = lead!.agent;
      await marked("a turn started", room, () =>
        call("agent.turn.before", { agent, turnId: "t-each", turn: turnOf("t-each") }, context),
      );
      await marked("a permission asked", room, () => asks(lead!, "r-each"));
      await marked("a permission answered", room, () => call("agent.permission.after", { agent }, context));
      await marked("a turn ended", room, () => turnEnds(lead!, "Done."));
      // the daemon emits the closed agent's state, which its stream of agent updates brings
      await marked("a session the app closed", room, async () => {
        const handle = agents[agent.id] as { current: () => Record<string, unknown> };
        const before = handle.current;
        handle.current = () => ({ ...before(), status: "closed" });
        shows(agent.id);
      });
      await marked("an archive", room, () => call("agent.archive.after", { agent }, context));

      await call(
        "agent.turn.before",
        { agent: sup.agent, turnId: "t-rule-each", turn: turnOf("t-rule-each") },
        context,
      );
      const rule = { kind: "rule", topic: "review each", statement: "Every change gets one review." };
      await marked("a decision recorded", ruled, () => sup.call("seatwork_knowledge", { do: "decide", ...rule }));
      await marked("a decision withdrawn", ruled, () =>
        sup.call("seatwork_knowledge", {
          do: "withdraw",
          kind: "rule",
          topic: rule.topic,
          reason: "The owner dropped it.",
        }),
      );
      const made = JSON.parse(
        await sup.call("seatwork_followups", {
          do: "create",
          kind: "finding",
          title: "Each",
          text: "Each: all of it.",
        }),
      ) as { id: string };
      await settled();
      mock.timers.tick(MARK_MS);
      await settled(() => listed.events.length > 2);
      await marked("a follow-up closed", listed, () =>
        sup.call("seatwork_followups", { do: "close", id: made.id, reason: "fixed in 4f2a91c, npm test passed" }),
      );
    } finally {
      mock.timers.reset();
    }
  } finally {
    for (const one of screens) one.release();
  }
});

test("what the room's clean-up drops reaches an open screen that shows it as one mark: a held mail withdrawn unread, a closed decision and a closed follow-up past their days", async () => {
  const folder = projectFolder("screens-clean");
  const sup = await seat("sup-clean", "claude-supervisor", null, "[Supervisor] clean", folder);
  const lead = await seat("lead-clean", "claude-lead", sup.agent.id, "[Lead] clean", folder);
  await sup.mail({ to: lead.agent.id, signal: "NOTED", subject: "noted", body: "Noted." });
  await call("agent.turn.before", { agent: sup.agent, turnId: "t-clean", turn: turnOf("t-clean") }, context);
  const rule = { kind: "rule", topic: "clean each", statement: "Every change is cleaned." };
  await sup.call("seatwork_knowledge", { do: "decide", ...rule });
  await sup.call("seatwork_knowledge", { do: "withdraw", kind: "rule", topic: rule.topic, reason: "Dropped." });
  const made = JSON.parse(
    await sup.call("seatwork_followups", { do: "create", kind: "finding", title: "Clean", text: "Clean: all." }),
  ) as { id: string };
  await sup.call("seatwork_followups", { do: "close", id: made.id, reason: "fixed in 4f2a91c, npm test passed" });
  const held = async () =>
    (
      (await call("rpc room.status", {}, context)) as {
        projects: { seats: { agentId: string; held: number }[] }[];
      }
    ).projects
      .flatMap((project) => project.seats)
      .find((one) => one.agentId === lead.agent.id)?.held;
  assert.equal(await held(), 1, "the NOTED is not held for the Lead");

  const room = subscribe("room.changes", { shows: ["status"] });
  const ruled = subscribe("room.changes", { shows: ["decisions"], folder });
  const listed = subscribe("room.changes", { shows: ["followups"], folder });
  const screens = [room, ruled, listed];
  try {
    await settled(() => screens.every((one) => one.events.length > 0));
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    try {
      /** The clock moves on by `days` and the room cleans up: `screen` is told once, the others not at all. */
      const dropped = async (what: string, screen: (typeof screens)[number], days: number) => {
        const before = screens.map((one) => one.events.length);
        mock.timers.setTime(Date.now() + days * 86_400_000);
        await call("rpc room.clean", {}, context);
        await settled();
        mock.timers.tick(MARK_MS);
        await settled(() => screen.events.length > before[screens.indexOf(screen)]);
        assert.deepEqual(
          screens.map((one, at) => one.events.length - before[at]),
          screens.map((one) => (one === screen ? 1 : 0)),
          `${what} did not reach the open screen that shows it, alone, as one mark`,
        );
      };
      await dropped("a held mail withdrawn unread", room, 3);
      assert.equal(await held(), 0);
      await dropped("a closed follow-up past its days", listed, 30);
      await dropped("a closed decision past its days", ruled, 30);
    } finally {
      mock.timers.reset();
    }
  } finally {
    for (const one of screens) one.release();
  }
});

test("once the last screen leaves, and once the plugin stops, the room holds no timer for a screen and no change starts one", async () => {
  const folder = projectFolder("screens-left");
  const sup = await seat("sup-left", "claude-supervisor", null, "[Supervisor] left", folder);
  const lead = await seat("lead-left", "claude-lead", sup.agent.id, "[Lead] left", folder);
  await settled();
  const none = timeouts();
  await asks(lead, "r4");
  await settled();
  assert.equal(timeouts(), none, "a change with no screen open started a timer");

  const room = subscribe("room.changes", { shows: ["status"] });
  await asks(lead, "r5");
  await settled();
  assert.equal(timeouts(), none + 1, "the change was not marked for the open screen");
  room.release();
  assert.equal(timeouts(), none, "the screen gone, its mark's timer stayed");
  await asks(lead, "r6");
  await settled();
  assert.equal(timeouts(), none, "a change after the last screen left started a timer");

  // a plugin stopped with no screen open, then one stopped while a screen waits for its mark: they leave the same
  await stop();
  const stopped = timeouts();
  await restart();
  const open = subscribe("room.changes", { shows: ["status"] });
  await asks(lead, "r7");
  await settled();
  await stop();
  assert.equal(timeouts(), stopped, "the plugin stopped with a screen open left a timer behind");
  assert.equal(served(), 0);
  assert.ok(open.events.length > 0);
});
