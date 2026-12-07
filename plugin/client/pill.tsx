import type { RpcOutput } from "@getpaseo/plugin";
import {
  openExternalUrl,
  type PluginButton,
  type PluginButtonContentProps,
  type PluginButtonRegistration,
  type PluginClientContext,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginHostProps,
} from "@getpaseo/plugin/client";
import { ComposerPill, ScrollView, Shortcut } from "@getpaseo/plugin/client/ui";
import { useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import { roomWaiting } from "../shared/room";

/** The room on each room seat's composer: a pill that says how much waits on the person and opens on it. */

type Waiting = RpcOutput<typeof roomWaiting>;

interface WaitingSnapshot {
  answer: Waiting | null;
  seats: ReadonlySet<string>;
}

interface WaitingStore {
  subscribe(listener: () => void): () => void;
  get(): WaitingSnapshot;
  set(answer: Waiting): void;
  clear(): void;
}

const LISTED_MOST = 200;
const LOOK_AGAIN_MS = 60_000;
const EMPTY_SEATS: ReadonlySet<string> = new Set();
const EMPTY_SNAPSHOT: WaitingSnapshot = { answer: null, seats: EMPTY_SEATS };

/** Per-instance waiting snapshot shared between the pill and its popover. */
function waitingStore(): WaitingStore {
  let current: WaitingSnapshot = EMPTY_SNAPSHOT;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    get: () => current,
    set(answer) {
      current = { answer, seats: new Set(answer.seats) };
      notify();
    },
    clear() {
      current = EMPTY_SNAPSHOT;
      notify();
      listeners.clear();
    },
  };
}

/** Subscribes a component to the room's latest waiting snapshot. */
function useWaiting(store: WaitingStore): WaitingSnapshot {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

/** Hour and minute on this device's clock. */
const clock = (at: string) =>
  new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false });

/** The pill's words: the room, and how much waits on the person. */
const labelOf = (answer: Waiting | null) => {
  const count = answer?.waiting.length ?? 0;
  return count > 0 ? `Room · ${count} waiting` : "Room";
};

/** An in-app Paseo link to one seat's conversation on this host, or null if either id is blank. */
function agentLink(hostId: string, agentId: string): string | null {
  const server = hostId.trim();
  const agent = agentId.trim();
  return server && agent ? `paseo://h/${encodeURIComponent(server)}/agent/${encodeURIComponent(agent)}` : null;
}

/** Opens one waiting seat's conversation via Paseo's internal link router, falling back to the Room screen. */
function openSeatConversation(hostId: string, agentId: string, fallback: () => void): void {
  const link = typeof openExternalUrl === "function" ? agentLink(hostId, agentId) : null;
  if (!link) {
    fallback();
    return;
  }
  void Promise.resolve(openExternalUrl(link)).catch(() => fallback());
}

/** The list the pill opens on: what waits, each pointing to its seat when supported, and a way to every seat. */
function RoomPopover(props: {
  theme: PluginHostProps["theme"];
  host: PluginHostProps["host"];
  close(): void;
  openRoom(): void;
  openSeat?: (hostId: string, agentId: string, fallback: () => void) => void;
  shortcutAction?: string;
  store: WaitingStore;
}) {
  const { theme, host, close, openRoom, openSeat, shortcutAction, store } = props;
  const c = theme.colors;
  const { answer } = useWaiting(store);
  const muted = { color: c.foregroundMuted, fontSize: 12, lineHeight: 17 };
  const all = () => {
    close();
    openRoom();
  };
  const openItem = (agentId: string) => {
    close();
    if (openSeat) openSeat(host.id, agentId, openRoom);
    else openRoom();
  };
  const waiting: Waiting["waiting"] = answer?.waiting ?? [];
  const Body = ScrollView ?? View;
  return (
    <View style={{ flexShrink: 1, minHeight: 0, minWidth: 260, width: "100%", maxWidth: "100%", padding: 6, gap: 2 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 8, paddingVertical: 4 }}>
        <Text style={{ flex: 1, ...muted }}>Waiting on you</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="All seats"
          onPress={all}
          style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
        >
          <Text style={muted}>All seats</Text>
          {shortcutAction && Shortcut ? <Shortcut action={shortcutAction} /> : null}
        </Pressable>
      </View>
      <Body style={{ flexShrink: 1, minHeight: 0 }}>
        {waiting.length === 0 ? (
          <Text style={{ ...muted, paddingHorizontal: 8, paddingVertical: 7 }}>Nothing waits on you.</Text>
        ) : null}
        {waiting.map((item) => (
          <Pressable
            key={item.key}
            accessibilityRole="button"
            accessibilityLabel={
              openSeat ? `Open ${item.title ?? item.agentId}` : `${item.title ?? item.agentId}: open the room`
            }
            onPress={() => openItem(item.agentId)}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingVertical: 7,
              paddingHorizontal: 8,
              borderRadius: 6,
            }}
          >
            <Text
              numberOfLines={1}
              style={{ flex: 1, minWidth: 0, color: c.foreground, fontSize: 13.5, lineHeight: 19 }}
            >
              {item.title ?? item.agentId}
            </Text>
            <Text style={muted}>{clock(item.at)}</Text>
          </Pressable>
        ))}
      </Body>
    </View>
  );
}

/** Keeps a Room pill on each room seat's composer, declaratively on Paseo 0.20+ and imperatively on older apps; `sync` takes each answer of the room, `stop` takes every pill off. */
export function roomPills(client: PluginClientContext, openRoom: () => void, options?: { shortcutAction?: string }) {
  const store = waitingStore();
  let stopped = false;

  if (typeof client.addComposerPillItem === "function" && Boolean(ComposerPill)) {
    const Popover = (props: PluginComposerPillPopoverProps) => (
      <RoomPopover
        theme={props.theme}
        host={props.host}
        close={props.close}
        openRoom={() => props.openScreen({ screenId: "room" })}
        openSeat={openSeatConversation}
        shortcutAction={options?.shortcutAction}
        store={store}
      />
    );
    const Pill = ({ agentId, openPopover }: PluginComposerPillItemProps) => {
      const { answer, seats } = useWaiting(store);
      if (!answer || !seats.has(agentId)) return null;
      return <ComposerPill icon="Network" label={labelOf(answer)} onPress={() => openPopover(Popover)} />;
    };
    const remove = client.addComposerPillItem({ id: "room", title: "Room", Component: Pill });
    return {
      async sync(answer: Waiting): Promise<void> {
        if (stopped) return;
        store.set(answer);
      },
      stop(): void {
        if (stopped) return;
        stopped = true;
        void remove();
        store.clear();
      },
    };
  }

  const pills = new Map<string, { pill: PluginButtonRegistration; label: string }>();
  const workspaceOf = new Map<string, string>();
  let lookedAt = 0;
  const Content = (props: PluginButtonContentProps) => (
    <RoomPopover theme={props.theme} host={props.host} close={props.close} openRoom={openRoom} store={store} />
  );
  const button = (label: string): PluginButton => ({
    title: "Room",
    icon: "Network",
    label,
    behavior: { kind: "popover", Content },
  });
  /** The workspace of each open agent the app lists, asked again only when a seat is not among them, at most once a minute. */
  const lookUp = async (seats: readonly string[]) => {
    if (seats.every((seat) => workspaceOf.has(seat)) || Date.now() - lookedAt < LOOK_AGAIN_MS) return;
    lookedAt = Date.now();
    const listed = await client.paseo.agents.list({ filter: { includeArchived: false }, page: { limit: LISTED_MOST } });
    for (const entry of listed.entries as { agent?: { id?: string; workspaceId?: string } }[])
      if (entry.agent?.id && entry.agent.workspaceId) workspaceOf.set(entry.agent.id, entry.agent.workspaceId);
  };
  return {
    async sync(answer: Waiting): Promise<void> {
      if (stopped) return;
      store.set(answer);
      const seats = new Set(answer.seats);
      await lookUp(answer.seats).catch(() => undefined);
      if (stopped) return;
      const label = labelOf(answer);
      for (const seat of seats) {
        const workspaceId = workspaceOf.get(seat);
        const held = pills.get(seat);
        if (!workspaceId) continue;
        if (!held) {
          const pill = client.addComposerPill({
            id: `room-${seat}`,
            workspaceId,
            agentId: seat,
            button: button(label),
          });
          pills.set(seat, { pill, label });
        } else if (held.label !== label) {
          held.pill.update({ label });
          held.label = label;
        }
      }
      for (const [seat, held] of pills)
        if (!seats.has(seat)) {
          held.pill.remove();
          pills.delete(seat);
        }
      for (const seat of workspaceOf.keys()) if (!seats.has(seat)) workspaceOf.delete(seat);
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      for (const held of pills.values()) held.pill.remove();
      pills.clear();
      workspaceOf.clear();
      store.clear();
    },
  };
}
