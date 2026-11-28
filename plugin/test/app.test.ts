import { delivered } from "./support/mail";
import { installRoom, hostOf, MAIL_CHARS, MAIL_POLICY, shipSql } from "./support/room";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { watchWaiting } from "../client/waiting";
import { MailEngine } from "../server/coordination/engine";
import { withPlugin } from "./support/plugin";
import { until } from "./support/until";

shipSql();

test("mail that was held when the daemon stopped moves at the room's first minute, before any agent runs or the app asks anything", async () => {
  installRoom(["claude-lead"]);
  // before the restart the Lead was in a turn, so its mail waited on disk
  const busy = { agents: { ref: () => ({ refresh: async () => {}, current: () => ({ status: "running" }) }) } };
  const before = new MailEngine(hostOf(busy), MAIL_POLICY, () => {}, { mailChars: MAIL_CHARS });
  before.runs = () => true;
  const held = await before.post({
    from: { agentId: "room", role: "system" },
    to: "lead-restart",
    priority: "action",
    signal: "",
    subject: "seconds",
    body: "seconds",
    needs: "nothing",
  });
  // the daemon stopped: on Windows a store still open would keep the restarted plugin's own from its file
  before.close();

  // after it every seat is closed and no hook has fired: the app's question reaches the plugin first
  const inbox: string[] = [];
  let listed = 0;
  const paseo = {
    agents: {
      list: async () => ({ entries: [], listed: (listed += 1) }),
      ref: () => ({
        refresh: async () => {},
        current: () => ({ status: "closed" }),
        deliver: delivered((text) => void inbox.push(text)),
      }),
    },
  };
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    await withPlugin(
      async ({ call, client }) => {
        mock.timers.tick(60_000);
        await until("the mail of the room's first minute", () => inbox.length > 0);
        const before = listed;
        await call("rpc room.waiting", {}, { paseo: client });
        assert.equal(
          listed,
          before,
          "the app asks at each mark the room pushes: with nothing waiting on the Owner, the daemon's agents are not listed",
        );
      },
      { agents: paseo.agents },
    );
  } finally {
    mock.timers.reset();
  }

  assert.equal(inbox.length, 1);
  assert.ok(inbox[0].includes(`<mail id="${held.id}"`));
});

/** A subscription as `watchWaiting` follows it: each `mark()` is one the room pushed; `held` whether the watch still holds it. */
function marks() {
  let heard = () => {};
  let held = false;
  return {
    follow: (marked: () => void) => {
      heard = marked;
      held = true;
      return () => void (held = false);
    },
    mark: () => heard(),
    held: () => held,
  };
}

test("the app asks the room once at each mark it pushes and at no other time, and tells each answer to whoever shows it", async () => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const answers = [[{ key: "a" }], [{ key: "a" }, { key: "b" }], [{ key: "b" }], []].map((waiting) => ({ waiting }));
  let asked = 0;
  const counts: number[] = [];
  const room = marks();
  const stop = watchWaiting(
    room.follow,
    async () => answers[asked++],
    (answer) => void counts.push(answer.waiting.length),
  );
  try {
    // the app asks at a mark as it hears it: a question with no mark would come before the answer to the first mark
    mock.timers.tick(60_000);
    assert.equal(asked, 0, "the app asked the room with no mark from it");
    for (let beat = 0; beat < answers.length; beat += 1) {
      const seen = counts.length;
      room.mark();
      await until("the answer to the mark", () => counts.length > seen);
      mock.timers.tick(60_000);
    }
    assert.equal(asked, answers.length, "one question to the room for each mark");
    assert.deepEqual(counts, [1, 2, 1, 0]);
  } finally {
    stop();
    mock.timers.reset();
  }
  assert.equal(room.held(), false, "the app kept its subscription after the watch stopped");
});

test("marks that come while a question to the room is unanswered are asked once more when it is answered, not at once", async () => {
  let asked = 0;
  let told = 0;
  let answer = () => {};
  const room = marks();
  const stop = watchWaiting(
    room.follow,
    () =>
      new Promise<{ waiting: { key: string }[] }>((resolve) => {
        asked += 1;
        answer = () => resolve({ waiting: [] });
      }),
    () => void (told += 1),
  );
  try {
    // a mark is asked of the room as it is heard, and one that comes while it is asked waits
    room.mark();
    for (let beat = 0; beat < 4; beat += 1) room.mark();
    assert.equal(asked, 1);
    answer();
    await until("the marks that came while the room was asked, asked once more", () => asked > 1);
    assert.equal(asked, 2, "a mark that came while the room was asked was lost");
    // an answer is told in the step that decides whether to ask again
    answer();
    await until("the second answer told", () => told > 1);
    assert.equal(asked, 2);
  } finally {
    stop();
  }
});

test("a watch stopped while the room is asked tells nobody its answer and asks no more for the marks that came meanwhile", async () => {
  let asked = 0;
  let told = 0;
  let answer = () => {};
  const room = marks();
  const stop = watchWaiting(
    room.follow,
    () =>
      new Promise<{ waiting: { key: string }[] }>((resolve) => {
        asked += 1;
        answer = () => resolve({ waiting: [] });
      }),
    () => void (told += 1),
  );
  room.mark();
  room.mark();
  stop();
  answer();
  // the answer's step and any question after it have run
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(told, 0, "a stopped watch told its answer");
  assert.equal(asked, 1, "a stopped watch asked again");
});
