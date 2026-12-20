import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type {
  PluginActionContribution,
  PluginClientContext,
  PluginCommandCenterItemContribution,
  PluginComposerPillItemContribution,
  PluginKeybindingContribution,
  PluginOpenScreenInput,
} from "@getpaseo/plugin/client";
import type { RpcOutput } from "@getpaseo/plugin";
import type { roomWaiting } from "../shared/room";
import { until } from "./support/until";

/** Owning-boundary tests for Seatwork's client entrypoint (`index.client.tsx`) and pill controller (`roomPills`) without simulating React. */

type Waiting = RpcOutput<typeof roomWaiting>;

const uiHost: Record<string, unknown> = {
  ComposerPill: () => null,
  Icon: () => null,
  ScrollView: () => null,
  Shortcut: () => null,
  SidebarRow: () => null,
  TextInput: () => null,
};

const VIRTUAL: Record<string, unknown> = {
  react: {},
  "react/jsx-runtime": {},
  "react-native": {},
  "@tanstack/react-query": {},
  "@getpaseo/plugin/client": {},
  "@getpaseo/plugin/client/ui": uiHost,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in VIRTUAL) return { url: `seatwork-host:${specifier}`, format: "commonjs", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.startsWith("seatwork-host:")) return nextLoad(url, context);
    const key = url.slice("seatwork-host:".length);
    return {
      format: "commonjs",
      source: `module.exports = globalThis.__seatworkClientHost[${JSON.stringify(key)}];`,
      shortCircuit: true,
    };
  },
});

(globalThis as { __seatworkClientHost?: Record<string, unknown> }).__seatworkClientHost = VIRTUAL;

/** Minimal Paseo client boundary recording registrations, subscriptions, RPCs, screen navigation, and agent API calls. */
function fakeClient() {
  let nextAnswer: Waiting = { waiting: [], seats: [] };
  let deferWaiting = false;
  let waitingResolver: ((answer: Waiting) => void) | null = null;

  const subscriptions: Array<{ name: string; input: unknown; onEvent: () => void; active: boolean }> = [];
  const pillItems: Array<{ item: PluginComposerPillItemContribution; active: boolean }> = [];
  const actions: Array<{ action: PluginActionContribution; active: boolean }> = [];
  const keybindings: Array<{ binding: PluginKeybindingContribution; active: boolean }> = [];
  const commands: Array<{ item: PluginCommandCenterItemContribution; active: boolean }> = [];
  const screens: Array<{ id: string; active: boolean }> = [];
  const panels: Array<{ id: string; active: boolean }> = [];
  const sidebarItems: Array<{ id: string; active: boolean }> = [];
  const openedScreens: PluginOpenScreenInput[] = [];
  const agentCalls: string[] = [];
  let rpcCount = 0;

  const client: Record<string, unknown> = {
    subscribe(definition: { name: string }, input: unknown, onEvent: () => void) {
      const entry = { name: definition.name, input, onEvent, active: true };
      subscriptions.push(entry);
      return () => {
        entry.active = false;
      };
    },
    async rpc(definition: { name: string }) {
      if (definition.name !== "room.waiting") throw new Error(`Unexpected rpc: ${definition.name}`);
      rpcCount += 1;
      if (deferWaiting) {
        deferWaiting = false;
        return new Promise<Waiting>((resolve) => {
          waitingResolver = resolve;
        });
      }
      return nextAnswer;
    },
    openScreen(input: PluginOpenScreenInput) {
      openedScreens.push(input);
    },
    addScreen(contribution: { id: string }) {
      const entry = { id: contribution.id, active: true };
      screens.push(entry);
      return () => {
        entry.active = false;
      };
    },
    addWorkspacePanel(contribution: { id: string }) {
      const entry = { id: contribution.id, active: true };
      panels.push(entry);
      return () => {
        entry.active = false;
      };
    },
    addSidebarHeaderItem(contribution: { id: string }) {
      const entry = { id: contribution.id, active: true };
      sidebarItems.push(entry);
      return () => {
        entry.active = false;
      };
    },
    addCommandCenterItem(contribution: PluginCommandCenterItemContribution) {
      if ("action" in contribution) {
        const exists = actions.some((entry) => entry.active && entry.action.id === contribution.action);
        if (!exists) throw new Error(`Unknown action "${contribution.action}"`);
      }
      const entry = { item: contribution, active: true };
      commands.push(entry);
      return () => {
        entry.active = false;
      };
    },
    addComposerPillItem(contribution: PluginComposerPillItemContribution) {
      const entry = { item: contribution, active: true };
      pillItems.push(entry);
      return () => {
        entry.active = false;
      };
    },
    addAction(contribution: PluginActionContribution) {
      const entry = { action: contribution, active: true };
      actions.push(entry);
      return () => {
        entry.active = false;
      };
    },
    addKeybinding(contribution: PluginKeybindingContribution) {
      const exists = actions.some((entry) => entry.active && entry.action.id === contribution.action);
      if (!exists) throw new Error(`Unknown action "${contribution.action}"`);
      const entry = { binding: contribution, active: true };
      keybindings.push(entry);
      return () => {
        entry.active = false;
      };
    },
    paseo: {
      agents: {
        async list() {
          agentCalls.push("agents.list");
          return { entries: [] };
        },
        async create() {
          agentCalls.push("agents.create");
          throw new Error("unexpected agent create");
        },
        ref() {
          agentCalls.push("agents.ref");
          throw new Error("unexpected agent ref");
        },
      },
    },
  };

  return {
    client: client as unknown as PluginClientContext,
    subscriptions,
    pillItems,
    actions,
    keybindings,
    commands,
    screens,
    panels,
    sidebarItems,
    openedScreens,
    agentCalls,
    rpcCount: () => rpcCount,
    async pushWaiting(answer: Waiting) {
      nextAnswer = answer;
      const before = rpcCount;
      const active = subscriptions.filter((sub) => sub.active);
      assert.equal(active.length, 1, "expected one shared room.changes waiting subscription");
      active[0].onEvent();
      await until("room.waiting fetched", () => rpcCount > before);
      await new Promise((resolve) => setImmediate(resolve));
    },
    deferNextWaiting() {
      deferWaiting = true;
      const before = rpcCount;
      const active = subscriptions.filter((sub) => sub.active);
      assert.equal(active.length, 1);
      active[0].onEvent();
      return {
        async started() {
          await until("deferred room.waiting started", () => rpcCount > before && waitingResolver !== null);
        },
        resolve(answer: Waiting) {
          const resolve = waitingResolver;
          waitingResolver = null;
          resolve?.(answer);
        },
      };
    },
  };
}

const { default: contribute } = require("../index.client") as typeof import("../index.client");

test("registers one Room pill item on the composer, fed by one subscription to the room's waiting", async () => {
  const host = fakeClient();
  const dispose = contribute(host.client);
  try {
    assert.equal(host.pillItems.length, 1);
    assert.equal(host.pillItems[0].item.id, "room");
    assert.equal(host.pillItems[0].item.title, "Room");
    assert.equal(typeof host.pillItems[0].item.Component, "function");
    assert.equal(host.subscriptions.length, 1);
    assert.deepEqual(host.subscriptions[0].input, { shows: ["waiting"] });
  } finally {
    await dispose();
  }
});

test("exposes a global Room action, configurable shortcut, and Command Center entry without starting a model turn", async () => {
  const host = fakeClient();
  const dispose = contribute(host.client);
  try {
    assert.equal(host.actions.length, 1);
    const roomAction = host.actions[0].action;
    assert.equal(roomAction.id, "room.open");
    assert.equal(roomAction.title, "Open Room");
    assert.equal(roomAction.context, "global");
    assert.equal(typeof roomAction.run, "function");

    assert.equal(host.keybindings.length, 1);
    assert.equal(host.keybindings[0].binding.action, "room.open");
    assert.equal(host.keybindings[0].binding.combo, "Mod+Alt+R");

    const roomCmd = host.commands.find((entry) => entry.item.id === "room");
    const setupCmd = host.commands.find((entry) => entry.item.id === "setup");
    assert.ok(roomCmd && "action" in roomCmd.item && roomCmd.item.action === "room.open");
    assert.ok(setupCmd, "existing Seatwork setup Command Center item must remain registered");

    const actionScreens: PluginOpenScreenInput[] = [];
    await (roomAction.run as (ctx: { context: "global"; openScreen(input: PluginOpenScreenInput): void }) => unknown)({
      context: "global",
      openScreen: (input) => actionScreens.push(input),
    });
    assert.deepEqual(actionScreens, [{ screenId: "room" }]);
    assert.deepEqual(host.agentCalls, [], "opening Room via action/shortcut must never start a model turn");
  } finally {
    await dispose();
  }
});

test("disposal cleans up every registration during an in-flight RPC, and reconnect re-fetches on one shared subscription", async () => {
  const host = fakeClient();
  const disposeFirst = contribute(host.client);

  await host.pushWaiting({ waiting: [], seats: ["seat-a"] });
  await host.pushWaiting({
    waiting: [
      { key: "ask:seat-a", agentId: "seat-a", title: "[Supervisor] alpha", what: "asks", at: "2026-12-07T10:15:00Z" },
    ],
    seats: ["seat-a"],
  });
  assert.equal(host.subscriptions.length, 1, "reconnect marks must reuse one shared subscription");
  assert.equal(host.rpcCount(), 2);

  const pending = host.deferNextWaiting();
  await pending.started();
  await disposeFirst();
  pending.resolve({
    waiting: [
      { key: "late:seat-a", agentId: "seat-a", title: "[Supervisor] late", what: "asks", at: "2026-12-07T10:30:00Z" },
    ],
    seats: ["seat-a"],
  });
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(
    host.subscriptions.every((sub) => !sub.active),
    true,
  );
  assert.equal(
    host.pillItems.every((entry) => !entry.active),
    true,
  );
  assert.equal(
    host.actions.every((entry) => !entry.active),
    true,
  );
  assert.equal(
    host.keybindings.every((entry) => !entry.active),
    true,
  );
  assert.equal(
    host.commands.every((entry) => !entry.active),
    true,
  );
  assert.equal(
    host.screens.every((entry) => !entry.active),
    true,
  );
  assert.equal(
    host.panels.every((entry) => !entry.active),
    true,
  );
  assert.equal(
    host.sidebarItems.every((entry) => !entry.active),
    true,
  );

  const disposeSecond = contribute(host.client);
  try {
    assert.equal(host.subscriptions.filter((sub) => sub.active).length, 1);
    await host.pushWaiting({ waiting: [], seats: ["seat-a"] });
    assert.equal(host.pillItems.filter((entry) => entry.active).length, 1);
  } finally {
    await disposeSecond();
  }
});

/** Renders `hook` as React does for one component: its state kept from render to render, its effect run again when its dependencies change and the one before cleaned up; `value` the state as it stands. */
function oneComponent<P, T>(hook: (props: P) => T) {
  let state: unknown;
  let started = false;
  let deps: unknown[] | null = null;
  let cleanup: (() => void) | void;
  Object.assign(VIRTUAL.react as Record<string, unknown>, {
    useState: (initial: unknown) => {
      if (!started) [state, started] = [initial, true];
      return [state, (next: unknown) => void (state = next)];
    },
    useEffect: (effect: () => (() => void) | void, now: unknown[]) => {
      if (deps && now.every((dep, at) => Object.is(dep, deps![at]))) return;
      cleanup?.();
      deps = now;
      cleanup = effect();
    },
  });
  return { render: (props: P) => hook(props), value: () => state };
}

test("a panel's folder is its workspace's directory, else its project's root; none for a workspace that names neither, one the list does not hold, or a list that fails, and never the folder of the workspace shown before", async () => {
  const { useWorkspaceFolder } = require("../client/kit") as typeof import("../client/kit");
  const entries = [
    { id: "ws-tree", workspaceDirectory: "/made-up/tree", projectRootPath: "/made-up" },
    { id: "ws-root", workspaceDirectory: "", projectRootPath: "/made-up" },
    { id: "ws-none", workspaceDirectory: "", projectRootPath: null },
  ];
  let failing = false;
  let read: Promise<unknown> = Promise.resolve();
  const client = {
    paseo: {
      workspaces: {
        // the hook's own handling of the answer is what `read` settles on
        list: () => ({
          then: (ok: (answer: unknown) => unknown, bad?: (error: unknown) => unknown) =>
            (read = (failing ? Promise.reject(new Error("the list failed")) : Promise.resolve({ entries })).then(
              ok,
              bad,
            )),
        }),
      },
    },
  } as unknown as PluginClientContext;
  const panel = oneComponent((workspaceId: string) => useWorkspaceFolder(client, workspaceId));
  const shown = async (workspaceId: string) => {
    panel.render(workspaceId);
    assert.equal(panel.value(), null, `${workspaceId}: the folder of the workspace shown before was kept`);
    await read.catch(() => undefined);
    return panel.value();
  };
  assert.equal(await shown("ws-tree"), "/made-up/tree");
  assert.equal(await shown("ws-root"), "/made-up");
  assert.equal(await shown("ws-none"), null);
  assert.equal(await shown("ws-tree"), "/made-up/tree");
  assert.equal(await shown("ws-gone"), null);
  assert.equal(await shown("ws-tree"), "/made-up/tree");
  failing = true;
  assert.equal(await shown("ws-root"), null);
});
