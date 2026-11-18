import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginClientContext, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { roomChanges, roomFollowupClose, roomFollowups } from "../shared/room";
import { Btn, tint, useWorkspaceFolder, type Colors } from "./kit";

/** What a workspace's project has left for later, as a tab of the right panel: its open follow-ups, each opened whole and closed with a reason or none, and the closed ones on request. */

type Followups = RpcOutput<typeof roomFollowups>;
type Shown = Followups["open"][number];

/** Day and month on this device's calendar. */
const day = (at: string) => new Date(at).toLocaleDateString([], { day: "numeric", month: "short" });

/** An error as one line a person reads. */
const failed = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A kind as a small mark; a closed one muted. */
function Mark(props: { kind: string; closed: boolean; colors: Colors }) {
  const c = props.colors;
  const color = props.closed ? c.foregroundMuted : c.accent;
  return (
    <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: tint(color, 0.16) }}>
      <Text style={{ color, fontSize: 11, lineHeight: 15, fontWeight: "500" }}>{props.kind}</Text>
    </View>
  );
}

/** One follow-up: its title and kind, where it came from and when; opened, its whole text and, while open, a close with a reason or none. */
function Item(props: { followup: Shown; close?: (reason: string) => Promise<unknown>; colors: Colors; key?: string }) {
  const { followup: f, close, colors: c } = props;
  const [opened, setOpened] = useState(false);
  const [closing, setClosing] = useState(false);
  const [reason, setReason] = useState("");
  const done = useMutation({ mutationFn: (why: string) => close!(why) });
  const from = f.from ? `from ${f.from} · ` : "";
  const by = f.byPerson ? " by a person" : f.closedBy ? ` by ${f.closedBy}` : "";
  const muted = { color: c.foregroundMuted, fontSize: 11.5, lineHeight: 16 };
  return (
    <View
      style={{
        gap: 4,
        paddingVertical: 9,
        paddingHorizontal: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: c.border,
        backgroundColor: c.surface1,
        opacity: f.closedAt ? 0.7 : 1,
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={opened ? `Fold ${f.title}` : `Open ${f.title}`}
        onPress={() => setOpened(!opened)}
        style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
      >
        <Text style={{ flex: 1, color: c.foreground, fontSize: 13, lineHeight: 18, fontWeight: "600" }}>{f.title}</Text>
        <Mark kind={f.kind} closed={f.closedAt !== null} colors={c} />
      </Pressable>
      <Text style={muted}>
        {from}
        {day(f.at)}
      </Text>
      {opened ? <Text style={{ color: c.foreground, fontSize: 12.5, lineHeight: 18 }}>{f.text}</Text> : null}
      {f.closedAt ? (
        <Text style={muted}>
          Closed {day(f.closedAt)}
          {by}
          {f.reason ? `: ${f.reason}` : ""}
        </Text>
      ) : null}
      {opened && close && !closing ? (
        <View style={{ flexDirection: "row", paddingTop: 4 }}>
          <Btn label="Close…" onPress={() => setClosing(true)} colors={c} />
        </View>
      ) : null}
      {opened && close && closing ? (
        <View style={{ gap: 6, paddingTop: 4 }}>
          <TextInput
            accessibilityLabel="Why it is closed"
            placeholder="Why it is closed, if you want to say: done, or no longer wanted"
            placeholderTextColor={c.foregroundMuted}
            multiline
            value={reason}
            onChangeText={setReason}
            style={{
              color: c.foreground,
              fontSize: 12.5,
              minHeight: 54,
              padding: 8,
              borderRadius: 8,
              borderWidth: 1,
              borderColor: c.border,
            }}
          />
          {done.error ? (
            <Text style={{ ...muted, color: c.statusDanger }}>Not closed: {failed(done.error)}</Text>
          ) : null}
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Btn
              label="Close it"
              kind="primary"
              disabled={done.isPending}
              onPress={() => done.mutate(reason.trim())}
              colors={c}
            />
            <Btn label="Cancel" onPress={() => setClosing(false)} colors={c} />
          </View>
        </View>
      ) : null}
    </View>
  );
}

const FOLLOWUPS: "followups"[] = ["followups"];

/** The panel for one workspace, for its folder. */
export function followupsPanel(client: PluginClientContext) {
  return function FollowupsPanel({ theme, workspaceId }: PluginWorkspacePanelProps) {
    const c = theme.colors;
    const read = useRpc(roomFollowups);
    const write = useRpc(roomFollowupClose);
    const queries = useQueryClient();
    const folder = useWorkspaceFolder(client, workspaceId);
    const [showClosed, setShowClosed] = useState(false);
    const key = ["seatwork", "room.followups", folder];
    const followups = useQuery({
      queryKey: [...key, showClosed],
      queryFn: () => read({ folder: folder!, closed: showClosed }),
      enabled: folder !== null,
    });
    // read again at each mark the room pushes for this folder's project, at once on subscribing too
    useSubscription(
      roomChanges,
      useMemo(() => ({ shows: FOLLOWUPS, ...(folder ? { folder } : {}) }), [folder]),
      () => {
        void queries.invalidateQueries({ queryKey: key });
      },
    );
    const close = (id: string) => async (reason: string) => {
      await write({ folder: folder!, id, reason });
      await queries.invalidateQueries({ queryKey: key });
    };
    const muted = { color: c.foregroundMuted, fontSize: 12, lineHeight: 17 };
    const data = followups.data as Followups | undefined;
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 8 }}>
        <View style={{ gap: 2 }}>
          <Text style={{ color: c.foreground, fontSize: 13, lineHeight: 18, fontWeight: "600" }}>
            {data?.project ? `Follow-ups for ${data.project}` : "Follow-ups"}
          </Text>
          {data && !data.project ? (
            <Text style={muted}>Follow-ups belong to a project: open this tab in a project's workspace.</Text>
          ) : (
            <Text style={muted}>What the seats left for later. To add one or change one, tell a seat.</Text>
          )}
        </View>
        {followups.isError ? (
          <Text style={muted}>The follow-ups could not be read: {String(followups.error)}</Text>
        ) : null}
        {data?.project && data.openTotal === 0 ? <Text style={muted}>Nothing open.</Text> : null}
        {data?.open.map((f) => (
          <Item key={f.id} followup={f} close={close(f.id)} colors={c} />
        ))}
        {data && data.openTotal > data.open.length ? (
          <Text style={muted}>
            {data.openTotal} open; the oldest {data.open.length} are shown.
          </Text>
        ) : null}
        {data && data.closedTotal > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={showClosed ? "Hide the closed follow-ups" : "Show the closed follow-ups"}
            onPress={() => setShowClosed(!showClosed)}
            style={{ flexDirection: "row", alignItems: "center", paddingTop: 2 }}
          >
            <Text style={{ flex: 1, ...muted }}>{data.closedTotal} closed</Text>
            <Text style={muted}>{showClosed ? "Hide" : "Show"}</Text>
          </Pressable>
        ) : null}
        {showClosed ? data?.closed.map((f) => <Item key={f.id} followup={f} colors={c} />) : null}
      </ScrollView>
    );
  };
}
