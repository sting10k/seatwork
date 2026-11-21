import { delivered } from "./support/mail";
import { installRoom, hostOf, MAIL_CHARS, MAIL_POLICY, shipSql } from "./support/room";
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { chime } from "../client/chime";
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

test("the chime is a WAV file whose header agrees with its samples, and it ends in silence", () => {
  const { base64, mimeType } = chime();
  const file = Buffer.from(base64, "base64");
  const samples = (file.length - 44) / 2;

  assert.equal(mimeType, "audio/wav");
  assert.equal(file.toString("base64"), base64, "not base64 a decoder gives back unchanged");
  assert.equal(
    file.toString("latin1", 0, 4) + file.toString("latin1", 8, 16) + file.toString("latin1", 36, 40),
    "RIFFWAVEfmt data",
  );
  assert.deepEqual([file.readUInt32LE(4), file.readUInt32LE(40)], [file.length - 8, samples * 2]);
  // PCM, mono, 16 bits at 16 kHz
  assert.deepEqual(
    [
      file.readUInt16LE(20),
      file.readUInt16LE(22),
      file.readUInt32LE(24),
      file.readUInt32LE(28),
      file.readUInt16LE(32),
      file.readUInt16LE(34),
    ],
    [1, 1, 16000, 32000, 2, 16],
  );
  assert.ok(Math.abs(file.readInt16LE(file.length - 2)) < 100, "the file ends on a click");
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

test("the app asks the room once at each mark it pushes and at no other time: a chime for a turn that newly waits, none for what waited when it opened, and each answer to whoever shows it", async () => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const answers = [
    { chime: true, waiting: [{ key: "a" }] },
    { chime: true, waiting: [{ key: "a" }, { key: "b" }] },
    { chime: true, waiting: [{ key: "b" }] },
    { chime: false, waiting: [{ key: "b" }, { key: "c" }] },
    { chime: true, waiting: [] },
  ];
  let asked = 0;
  let sounds = 0;
  const counts: number[] = [];
  const room = marks();
  const stop = watchWaiting(
    room.follow,
    async () => answers[asked++],
    async () => void (sounds += 1),
    (answer) => void counts.push(answer.waiting.length),
  );
  try {
    // the app asks at a mark as it hears it: a question with no mark would come before the answer to the first mark
    mock.timers.tick(60_000);
    assert.equal(asked, 0, "the app asked the room with no mark from it");
    // the room marks all changed as the subscription is acknowledged
    room.mark();
    await until("the answer to the first mark", () => counts.length > 0);
    assert.deepEqual([asked, sounds, counts.at(-1)], [1, 0, 1], "what waited when the app opened is not news");
    for (const [chimed, count] of [
      [1, 2],
      [1, 1],
      [1, 2],
      [1, 0],
    ]) {
      mock.timers.tick(60_000);
      const seen = counts.length;
      room.mark();
      await until("the answer to the mark", () => counts.length > seen);
      assert.deepEqual([sounds, counts.at(-1)], [chimed, count]);
    }
    assert.equal(asked, 5, "one question to the room for each mark");
    assert.deepEqual(counts, [1, 2, 1, 2, 0]);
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
      new Promise<{ chime: boolean; waiting: { key: string }[] }>((resolve) => {
        asked += 1;
        answer = () => resolve({ chime: false, waiting: [] });
      }),
    async () => {},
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
    // an answer with no chime is told in the step that decides whether to ask again
    answer();
    await until("the second answer told", () => told > 1);
    assert.equal(asked, 2);
  } finally {
    stop();
  }
});

/** Watches a room that gives one of `answers` at each mark; how many questions were asked and sounds made once all were given. */
async function watched(answers: { chime: boolean; waiting: { key: string }[] }[]) {
  let asked = 0;
  let sounds = 0;
  const told: number[] = [];
  const room = marks();
  const stop = watchWaiting(
    room.follow,
    async () => answers[asked++],
    async () => void (sounds += 1),
    (answer) => void told.push(answer.waiting.length),
  );
  try {
    for (let beat = 0; beat < answers.length; beat += 1) {
      room.mark();
      await until("the answer to the mark", () => told.length > beat);
    }
    return { asked, sounds, told };
  } finally {
    stop();
  }
}

test("a room that answers nothing for a moment, as it restarts, does not make the app chime again for what it already told", async () => {
  const { asked, sounds } = await watched([
    { chime: true, waiting: [{ key: "a" }] },
    { chime: true, waiting: [{ key: "a" }, { key: "b" }] },
    { chime: false, waiting: [] },
    { chime: true, waiting: [{ key: "a" }, { key: "b" }] },
  ]);
  assert.deepEqual([asked, sounds], [4, 1]);
});

test("the app does not remember every turn that ever waited: a key long gone is news again", async () => {
  const { asked, sounds } = await watched([
    ...Array.from({ length: 1000 }, (_, n) => ({ chime: true, waiting: [{ key: `k${n}` }] })),
    { chime: true, waiting: [{ key: "k1" }] },
  ]);
  assert.deepEqual([asked, sounds], [1001, 1000]);
});
