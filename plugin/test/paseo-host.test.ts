import { MAIL_CHARS, MAIL_POLICY, PROJECT, shipSql } from "./support/room";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import callLimits from "../shared/host.json";
import { MailEngine } from "../server/coordination/engine";
import { PASEO_HOME } from "../server/paths";
import { PaseoHost } from "../server/paseo/host";
import { StandInApp } from "./support/stand-in-app";

shipSql();

const QUICK = { readSeconds: 0.03, historySeconds: 0.03, writeSeconds: 0.03, startSeconds: 0.03 };
const never = () => new Promise<never>(() => {});
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

test("lint: shared/host.json gives each kind of call a time shorter than the app's own minute, a read the shortest", () => {
  for (const key of ["readSeconds", "historySeconds", "writeSeconds"] as const) {
    assert.ok(callLimits[key] > 0 && callLimits[key] < 60, key);
  }
  assert.ok(callLimits.readSeconds <= callLimits.historySeconds && callLimits.readSeconds <= callLimits.writeSeconds);
});

test(
  "an answer in time is passed on whole, leaves no timer behind, and a late answer to a call given up on is dropped",
  { timeout: 5000 },
  async () => {
    const live = new Set<unknown>();
    const { setTimeout: set, clearTimeout: clear } = globalThis;
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      const timer: NodeJS.Timeout = set(() => {
        live.delete(timer);
        fn();
      }, ms);
      live.add(timer);
      return timer;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((timer: NodeJS.Timeout) => {
      live.delete(timer);
      clear(timer);
    }) as typeof clearTimeout;
    const stray: unknown[] = [];
    const noted = (reason: unknown) => void stray.push(reason);
    process.on("unhandledRejection", noted);
    try {
      const host = new PaseoHost(
        {
          agents: {
            ref: (id: string) => ({
              refresh: () =>
                id === "slow" ? wait(80).then(() => Promise.reject(new Error("too late"))) : Promise.resolve(),
              current: () => (id === "slow" ? null : { id, status: "idle" }),
            }),
          },
        } as never,
        QUICK,
      );
      assert.equal(await host.state("quick"), "idle");
      assert.equal(live.size, 0, "the limit's timer is cleared when the app answers");
      assert.equal(await host.state("slow"), "unknown");
      await wait(150);
      assert.deepEqual(stray, [], "the late failure is nobody's to handle");
    } finally {
      globalThis.setTimeout = set;
      globalThis.clearTimeout = clear;
      process.off("unhandledRejection", noted);
    }
  },
);

test("the mail sweep goes on to the next seat when the app does not answer for one", { timeout: 5000 }, async () => {
  const dir = mkdtempSync(join(PROJECT, "host-"));
  const sent: string[] = [];
  const hanging = new Set(["seat-a", "seat-b"]);
  const host = new PaseoHost(
    {
      agents: {
        ref: (id: string) => ({
          deliver: async () => {
            if (hanging.has(id)) return never();
            sent.push(id);
            return { messageId: "m", status: "dispatched" };
          },
        }),
      },
    } as never,
    QUICK,
  );
  const engine = new MailEngine(host, MAIL_POLICY, () => {}, {
    mailChars: MAIL_CHARS,
    homeOf: (root: string) => root,
    rootOf: () => dir,
  });
  for (const id of ["seat-a", "seat-b"])
    engine.rememberSeat({
      agentId: id,
      parentAgentId: null,
      role: "lead",
      provider: "claude-lead",
      title: id,
      cwd: dir,
      project: dir,
    });
  const note = (to: string) => ({
    from: { agentId: "room", role: "system" },
    to,
    priority: "action" as const,
    signal: "",
    subject: "hello",
    body: "hello",
    needs: "nothing" as const,
  });
  await engine.post(note("seat-a"));
  await engine.post(note("seat-b"));
  assert.deepEqual(sent, [], "both wait: the app answers for neither");
  hanging.delete("seat-b");
  await engine.sweep();
  assert.deepEqual(sent, ["seat-b"], "seat-a's unanswered state costs the sweep its limit, not the rest of its pass");
  engine.close();
});

/** A lead seat at rest on a stand-in app, with a mail engine of its own over the folder `dir`. */
function mailOver(app: StandInApp, dir: string) {
  app.put({ id: "seat-a", status: "idle" });
  const engine = new MailEngine(new PaseoHost(app.client(), QUICK), MAIL_POLICY, () => {}, {
    mailChars: MAIL_CHARS,
    homeOf: (root: string) => root,
    rootOf: () => dir,
  });
  engine.rememberSeat({
    agentId: "seat-a",
    parentAgentId: null,
    role: "lead",
    provider: "claude-lead",
    title: "a",
    cwd: dir,
    project: dir,
  });
  return engine;
}

const note = (subject: string) => ({
  from: { agentId: "room", role: "system" },
  to: "seat-a",
  priority: "action" as const,
  signal: "",
  subject,
  body: subject,
  needs: "nothing" as const,
});

test("mail the app took but did not answer for in time is handed again as it was, under its id, until the app answers: the seat reads it once, and mail posted meanwhile after it", async () => {
  const dir = mkdtempSync(join(PROJECT, "host-"));
  const app = new StandInApp(join(dir, "app"));
  const engine = mailOver(app, dir);
  app.late.set("deliver", [80]);
  const lost = await engine.post(note("lost"));
  assert.equal(app.received().length, 1, "the app took it, but answered after the room gave up");
  const next = await engine.post(note("next"));
  for (let tries = 0; tries < 100 && engine.storeOf("seat-a")!.queued("seat-a").length > 0; tries += 1) await wait(10);
  const [first, again] = app.deliveries;
  assert.deepEqual(again, first, "the same text under the same id");
  app.settle("seat-a");
  assert.deepEqual(
    app.received().map((arrival) => [...arrival.text.matchAll(/<mail id="(\d+)"/g)].map((match) => Number(match[1]))),
    [[lost.id], [next.id]],
  );
  assert.equal(engine.storeOf("seat-a")!.queued("seat-a").length, 0, "and the mail is delivered");
  engine.close();
});

test("the daemon's address is read from a Paseo config.json saved with a byte order mark", () => {
  const listen = process.env.PASEO_LISTEN;
  delete process.env.PASEO_LISTEN;
  mkdirSync(PASEO_HOME, { recursive: true });
  writeFileSync(join(PASEO_HOME, "config.json"), `\uFEFF${JSON.stringify({ daemon: { listen: "127.0.0.1:7171" } })}`);
  try {
    const app = new StandInApp(join(mkdtempSync(join(PROJECT, "host-")), "app"));
    assert.equal(new PaseoHost(app.client()).address(), "127.0.0.1:7171");
  } finally {
    rmSync(join(PASEO_HOME, "config.json"), { force: true });
    if (listen !== undefined) process.env.PASEO_LISTEN = listen;
  }
});

test("a change of the app's providers waits for the reads under way, and a read asked during a change, or between two queued, waits for the last: none sees the app between a change's two parts", async () => {
  const providers: Record<string, object> = { "claude-peer": {}, "codex-peer": {} };
  const asked: (() => void)[] = [];
  const paseo = {
    agents: { list: () => new Promise((answer) => asked.push(() => answer({ entries: [] }))) },
    config: {
      get: () => new Promise((answer) => asked.push(() => answer({ config: { providers: { ...providers } } }))),
    },
  };
  const host = new PaseoHost(paseo as never, { ...QUICK, readSeconds: 5 });
  const opened = () => {
    let open = () => {};
    const shut = new Promise<void>((done) => (open = done));
    return { shut, open };
  };
  /** A change in two parts, as a rewritten provider is taken out and laid again, with the app between them until `between` opens. */
  const change = (between: Promise<void>) =>
    host.whileConfiguring(async () => {
      delete providers["codex-peer"];
      await between;
      providers["codex-peer"] = {};
    });
  const read = (providers: ReadonlySet<string> | null) => [...(providers ?? [])].sort();

  const first = host.configuredProviders();
  const one = opened();
  const changed = change(one.shut);
  await wait(5);
  assert.ok(providers["codex-peer"], "the change waits for the read under way");
  asked.shift()!();
  assert.deepEqual(read(await first), ["claude-peer", "codex-peer"]);
  await wait(5);
  assert.equal(providers["codex-peer"], undefined, "the change begins once the read ends");

  const second = host.configuredProviders();
  const listed = host.live();
  await wait(5);
  assert.equal(asked.length, 0, "a read of providers or open seats asked during the change is not sent");
  const two = opened();
  const changedAgain = change(two.shut);
  one.open();
  await changed;
  await wait(5);
  assert.equal(asked.length, 0, "nor between the change and the one queued after it");
  two.open();
  await changedAgain;
  await wait(5);
  for (const answer of asked.splice(0)) answer();
  assert.deepEqual(read(await second), ["claude-peer", "codex-peer"]);
  assert.equal((await listed).size, 0);
});

test("a daemon that gives the plugin no notifications sends none, and the room's call to notify ends without an error", async () => {
  const app = new StandInApp(mkdtempSync(join(PROJECT, "host-")));
  await new PaseoHost(app.client(), QUICK).notify({ title: "t", body: "b", key: "k", agentId: "a" });
  assert.deepEqual(app.notified, []);
});
