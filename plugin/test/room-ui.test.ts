import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import type {
  PluginActionContribution,
  PluginClientContext,
  PluginCommandCenterItemContribution,
  PluginComposerPillItemContribution,
  PluginKeybindingContribution,
  PluginMarkdownMatcherContribution,
  PluginMarkdownMatcherPressContext,
  PluginOpenScreenInput,
  PluginScreenProps,
} from "@getpaseo/plugin/client";
import type { RpcOutput } from "@getpaseo/plugin";
import type { roomFollowup, roomWaiting } from "../shared/room";
import work from "../shared/work.json";
import { WorkStore } from "../server/work/store";
import { installRoom } from "./support/room";
import { until } from "./support/until";

/** Owning-boundary tests for Seatwork's client entrypoint (`index.client.tsx`) and pill controller (`roomPills`) without simulating React. */

type Waiting = RpcOutput<typeof roomWaiting>;

const uiHost: Record<string, unknown> = {
  ComposerPill: () => null,
  Icon: () => null,
  ScrollView: (props: { children?: unknown }) => props.children,
  Shortcut: () => null,
  SidebarRow: () => null,
  TextInput: () => null,
};

const VIRTUAL: Record<string, unknown> = {
  react: {},
  "react/jsx-runtime": {
    jsx: (type: unknown, props: object) => ({ type, props }),
    jsxs: (type: unknown, props: object) => ({ type, props }),
  },
  "react-native": { Pressable: "Pressable", Text: "Text", View: "View" },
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
  const matchers: Array<{ matcher: PluginMarkdownMatcherContribution; active: boolean }> = [];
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
    addMarkdownMatcher(contribution: PluginMarkdownMatcherContribution) {
      const entry = { matcher: contribution, active: true };
      matchers.push(entry);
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
    matchers,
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
  assert.deepEqual(
    host.matchers.map((entry) => entry.active),
    [false],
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

type Element = { type: unknown; props: Record<string, unknown> };

/** The elements a component draws, its own components drawn in turn, by a React that keeps no state between draws. */
function drawn(node: unknown): Element[] {
  if (Array.isArray(node)) return node.flatMap(drawn);
  if (typeof node !== "object" || node === null) return [];
  const { type, props } = node as Element;
  if (typeof type === "function") return drawn(type(props));
  return [node as Element, ...drawn(props.children)];
}

test("a waiting seat pressed in the pill's list opens by the app's own navigation, on the pill's host; on an app that gives none, by its link", async () => {
  Object.assign(VIRTUAL.react as object, { useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get() });
  const links: string[] = [];
  Object.assign(VIRTUAL["@getpaseo/plugin/client"] as object, { openExternalUrl: (url: string) => links.push(url) });
  const host = fakeClient();
  const dispose = contribute(host.client);
  try {
    await host.pushWaiting({
      waiting: [{ key: "ask", agentId: "seat-a", title: "Curie", what: "asks", at: "2026-12-07T10:15:00Z" }],
      seats: ["seat-a"],
    });
    let Popover: ((props: object) => unknown) | undefined;
    const Pill = host.pillItems[0].item.Component as (props: object) => Element;
    (Pill({ agentId: "seat-a", openPopover: (content: never) => (Popover = content) }).props.onPress as () => void)();
    const opened: unknown[] = [];
    const press = (navigation?: object) => {
      const props = { theme: { colors: {} }, host: { id: "host-1" }, close() {}, openScreen() {}, navigation };
      const seat = drawn(Popover!(props)).find((one) => one.props.accessibilityLabel === "Open Curie")!;
      (seat.props.onPress as () => void)();
    };
    press({ openAgent: (to: unknown) => opened.push(to) });
    assert.deepEqual([opened, links], [[{ agentId: "seat-a", serverId: "host-1" }], []]);
    press();
    assert.deepEqual([opened.length, links], [1, ["paseo://h/host-1/agent/seat-a"]]);
  } finally {
    await dispose();
  }
});

test("a follow-up's id in a chat is found as the room makes it, and not inside a longer word, a path or a version", () => {
  const host = fakeClient();
  void contribute(host.client)();
  const [{ matcher }] = host.matchers;
  const found = (text: string) => [...text.matchAll(new RegExp(matcher.pattern, "g"))].map(([id]) => id);
  installRoom(["claude-supervisor"]);
  const store = new WorkStore(join(process.env.SEATWORK_TEST_BASE!, "ids"), { busyTimeoutMs: 5000 });
  const seat = { fromTask: null, fromName: null, fromLabel: null, card: null, by: "sup" };
  const { id } = store.create({ title: "Pause", text: "whole", kind: "next", ...seat });
  store.close();
  const longest = `${work.idPrefix}-${"a1b2c3d4e5".slice(0, work.idMost)}`;
  assert.deepEqual(found(`${id} first, then (${longest}), **${id}**.`), [id, longest, id]);
  for (const text of [`x/${id}`, `0.23.2-${id}`, `v1.${id}`, `my-${id}`, `${id}-old`, `${longest}b`, "0.23.2-sw.1"])
    assert.deepEqual(found(text), [], text);
});

test("a follow-up's id pressed in a chat opens the follow-up's screen on that id, in the folder of the chat's workspace where it has one", async () => {
  const host = fakeClient();
  void contribute(host.client)();
  const [{ matcher }] = host.matchers;
  const press = async (place: object) => {
    const opened: PluginOpenScreenInput[] = [];
    const openScreen = (input: PluginOpenScreenInput) => void opened.push(input);
    await matcher.onPress({ ...place, openScreen, match: { text: "sw-a1b" } } as PluginMarkdownMatcherPressContext);
    return opened;
  };
  const tree = { directory: "/work/tree", projectRootPath: "/work" };
  const at = (params: object) => [{ screenId: "followup", params: { id: "sw-a1b", ...params } }];
  assert.deepEqual(await press({ context: "agent", workspace: tree }), at({ folder: "/work/tree" }));
  assert.deepEqual(await press({ context: "workspace", workspace: tree }), at({ folder: "/work/tree" }));
  const bare = { directory: "", projectRootPath: "/work" };
  assert.deepEqual(await press({ context: "agent", workspace: bare }), at({ folder: "/work" }));
  assert.deepEqual(await press({ context: "agent", workspace: { ...bare, projectRootPath: null } }), at({}));
  assert.deepEqual(await press({ context: "global" }), at({}));
  assert.ok(host.screens.some((screen) => screen.id === "followup"));
});

test("an app that takes no text to press on still gets every screen and tab", async () => {
  const host = fakeClient();
  delete (host.client as { addMarkdownMatcher?: unknown }).addMarkdownMatcher;
  const dispose = contribute(host.client);
  assert.deepEqual([host.screens.length, host.panels.length], [3, 2]);
  await dispose();
});

/** The follow-up's screen drawn on `answer`, the room's answer to its lookup, undefined while it is awaited: `asked` each call it makes of the room, `all` what it draws now, its state kept from draw to draw. */
function followupScreen(answer: RpcOutput<typeof roomFollowup> | undefined, params: Record<string, string>) {
  const { FollowupScreen } = require("../client/followups") as typeof import("../client/followups");
  const asked: { name: string; input: unknown }[] = [];
  const state: unknown[] = [];
  let at = 0;
  Object.assign(VIRTUAL.react as object, {
    useMemo: (make: () => unknown) => make(),
    useState: (initial: unknown) => {
      const slot = at++;
      if (!(slot in state)) state[slot] = initial;
      return [state[slot], (next: unknown) => void (state[slot] = next)];
    },
  });
  Object.assign(VIRTUAL["@getpaseo/plugin/client"] as object, {
    useRpc: (rpc: { name: string }) => async (input: unknown) => void asked.push({ name: rpc.name, input }),
    useSubscription: (_contract: unknown, input: { folder?: string }) => void followed.push(input.folder),
  });
  Object.assign(VIRTUAL["@tanstack/react-query"] as object, {
    useQueryClient: () => ({ invalidateQueries: async () => {} }),
    useQuery: ({ queryFn }: { queryFn(): unknown }) => (void queryFn(), { data: answer, isError: false }),
    useMutation: ({ mutationFn }: { mutationFn(input: unknown): unknown }) => ({ mutate: mutationFn }),
  });
  const followed: (string | undefined)[] = [];
  const names = ["surface0", "surface1", "border", "foreground", "foregroundMuted", "accent", "statusDanger"];
  const colors = Object.fromEntries(names.map((name) => [name, "#808080"]));
  const props = { theme: { colors }, layout: { compact: false }, params } as unknown as PluginScreenProps;
  const all = () => {
    at = 0;
    return drawn(FollowupScreen(props));
  };
  return {
    asked,
    followed,
    text: () => JSON.stringify(all().map((one) => one.props.children)),
    press(label: string): boolean {
      const button = all().find((one) => one.props.accessibilityLabel === label);
      (button?.props.onPress as (() => void) | undefined)?.();
      return button !== undefined;
    },
  };
}

const PAUSE = {
  id: "sw-a1b",
  title: "Pause the simulation",
  text: "The clock runs on.",
  kind: "next",
  from: "Curie",
  at: "2026-12-07T10:15:00Z",
  closedAt: null,
  closedBy: null,
  byPerson: false,
  reason: null,
};

test("a follow-up's screen shows it whole and closes an open one in the project it was found in; one closed shows why, with nothing to close", () => {
  const found = { project: "shop", folder: "/work/shop" };
  const open = followupScreen({ project: null, found: [{ ...found, followup: PAUSE }] }, { id: "sw-a1b" });
  const shown = open.text();
  for (const part of [PAUSE.title, PAUSE.text, PAUSE.kind, "Curie", "shop"]) assert.ok(shown.includes(part), part);
  assert.deepEqual(open.asked.at(-1), { name: "room.followup", input: { id: "sw-a1b" } });
  assert.equal(open.followed.at(-1), "/work/shop", "a change of the follow-up's project does not reach its screen");
  assert.ok(open.press("Close…") && open.press("Close it"));
  assert.deepEqual(
    open.asked.filter((one) => one.name === "room.followup-close").map((one) => one.input),
    [{ folder: "/work/shop", id: "sw-a1b", reason: "" }],
  );

  const reason = "landed in 9c1e2f0";
  const ended = { ...PAUSE, closedAt: "2026-12-08T10:15:00Z", closedBy: "Bohr", reason };
  const closed = followupScreen({ project: "shop", found: [{ ...found, followup: ended }] }, { id: "sw-a1b" });
  for (const part of [reason, "Bohr"]) assert.ok(closed.text().includes(part), part);
  assert.equal(closed.press("Close…"), false);
});

test("a word in a chat that only looks like a follow-up's id opens on a plain line that names it, looked up in the folder it was pressed in", () => {
  const none = followupScreen({ project: "shop", found: [] }, { id: "sw-dev", folder: "/work/shop" });
  assert.ok(none.text().includes("sw-dev"));
  assert.equal(none.press("Close…"), false);
  assert.deepEqual(none.asked.at(-1)?.input, { id: "sw-dev", folder: "/work/shop" });
});

test("a follow-up's screen says which one it looks up while the room has not answered", () => {
  assert.ok(followupScreen(undefined, { id: "sw-a1b" }).text().includes("sw-a1b"));
});

test("a follow-up's screen that shows one id of two projects follows the changes of both", () => {
  const found = ["/work/shop", "/work/till"].map((folder) => ({ project: folder.slice(6), folder, followup: PAUSE }));
  const both = followupScreen({ project: null, found }, { id: "sw-a1b" });
  both.text();
  assert.deepEqual(both.followed, ["/work/shop", "/work/till"]);
});
