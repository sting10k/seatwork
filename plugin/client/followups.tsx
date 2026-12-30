import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginClientContext, PluginScreenProps, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { roomChanges, roomFollowup, roomFollowupClose, roomFollowups } from "../shared/room";
import work from "../shared/work.json";
import { Btn, tint, useWorkspaceFolder, type Colors } from "./kit";

/** What a workspace's project has left for later, as a tab of the right panel: its open follow-ups, each opened whole and closed with a reason or none, and the closed ones on request; and one follow-up whole on its own screen, which its id in a chat opens. */

type Followups = RpcOutput<typeof roomFollowups>;
type Shown = Followups["open"][number];
type Named = RpcOutput<typeof roomFollowup>;

/** Day and month on this device's calendar. */
const day = (at: string) => new Date(at).toLocaleDateString([], { day: "numeric", month: "short" });

/** Day, year and time on this device's calendar and clock. */
const moment = (at: string) => new Date(at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });

/** Who closed a follow-up, as the words after "Closed". */
const closer = (f: Shown) => (f.byPerson ? " by a person" : f.closedBy ? ` by ${f.closedBy}` : "");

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

/** Closes an open follow-up with a reason or none, asked for on a press; what is typed is kept while it is not `shown`. */
function Closing(props: { shown: boolean; close(reason: string): Promise<unknown>; colors: Colors }) {
  const { shown, close, colors: c } = props;
  const [closing, setClosing] = useState(false);
  const [reason, setReason] = useState("");
  const done = useMutation({ mutationFn: (why: string) => close(why) });
  if (!shown) return null;
  if (!closing)
    return (
      <View style={{ flexDirection: "row", paddingTop: 4 }}>
        <Btn label="Close…" onPress={() => setClosing(true)} colors={c} />
      </View>
    );
  return (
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
        <Text style={{ color: c.statusDanger, fontSize: 11.5, lineHeight: 16 }}>Not closed: {failed(done.error)}</Text>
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
  );
}

/** One follow-up: its title and kind, where it came from and when; opened, its whole text and, while open, a close with a reason or none. */
function Item(props: { followup: Shown; close?: (reason: string) => Promise<unknown>; colors: Colors; key?: string }) {
  const { followup: f, close, colors: c } = props;
  const [opened, setOpened] = useState(false);
  const from = f.from ? `from ${f.from} · ` : "";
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
          {closer(f)}
          {f.reason ? `: ${f.reason}` : ""}
        </Text>
      ) : null}
      {close ? <Closing shown={opened} close={close} colors={c} /> : null}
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

/** One follow-up whole: its title and kind, whether it is open, where it came from and when, its text, and its close, to make or as it was made. */
function Whole(props: {
  found: Named["found"][number];
  close(reason: string): Promise<unknown>;
  colors: Colors;
  key?: string;
}) {
  const { found, close, colors: c } = props;
  const f = found.followup;
  const muted = { color: c.foregroundMuted, fontSize: 12.5, lineHeight: 18 };
  const facts = [f.closedAt ? "Closed" : "Open", ...(f.from ? [`from ${f.from}`] : []), moment(f.at), found.project];
  return (
    <View style={{ gap: 14 }}>
      <View style={{ gap: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
          <Text selectable style={{ flex: 1, color: c.foreground, fontSize: 17, lineHeight: 24, fontWeight: "600" }}>
            {f.title}
          </Text>
          <View style={{ paddingTop: 3 }}>
            <Mark kind={f.kind} closed={f.closedAt !== null} colors={c} />
          </View>
        </View>
        <Text style={muted}>{facts.join(" · ")}</Text>
      </View>
      <Text selectable style={{ color: c.foreground, fontSize: 14, lineHeight: 21 }}>
        {f.text}
      </Text>
      {f.closedAt ? (
        <View style={{ gap: 4, paddingTop: 12, borderTopWidth: 1, borderColor: c.border }}>
          <Text style={muted}>
            Closed {moment(f.closedAt)}
            {closer(f)}
          </Text>
          {f.reason ? (
            <Text selectable style={{ color: c.foreground, fontSize: 13, lineHeight: 19 }}>
              {f.reason}
            </Text>
          ) : null}
        </View>
      ) : (
        <Closing shown close={close} colors={c} />
      )}
    </View>
  );
}

/** Draws nothing: tells `changed` each time the follow-ups of the project of `folder` change, and at once on subscribing. */
function Follow({ folder, changed }: { folder: string | undefined; changed(): void; key?: string }) {
  useSubscription(
    roomChanges,
    useMemo(() => ({ shows: FOLLOWUPS, ...(folder ? { folder } : {}) }), [folder]),
    changed,
  );
  return null;
}

/** The screen of the follow-up its params name by `id`, looked up in the project of `folder`, or in every project where they give none; an id no follow-up has, as any word of that shape in a chat may be, is said to be on no record. */
export function FollowupScreen({ theme, layout, params }: PluginScreenProps) {
  const c = theme.colors;
  const { id = "", folder } = params as { id?: string; folder?: string };
  const read = useRpc(roomFollowup);
  const write = useRpc(roomFollowupClose);
  const queries = useQueryClient();
  const key = ["seatwork", "room.followup", id, folder ?? null];
  const named = useQuery({ queryKey: key, queryFn: () => read({ id, ...(folder ? { folder } : {}) }) });
  const data = named.data as Named | undefined;
  const again = () => void queries.invalidateQueries({ queryKey: key });
  // the room marks a change only to who follows its project, so each project one was found in is followed
  const followed = data?.found.length ? data.found.map((one) => one.folder) : [folder];
  const close = (project: string) => async (reason: string) => {
    await write({ folder: project, id, reason });
    await queries.invalidateQueries({ queryKey: key });
  };
  const muted = { color: c.foregroundMuted, fontSize: 13, lineHeight: 19 };
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: c.surface0 }}
      contentContainerStyle={{ padding: layout.compact ? 16 : 24, gap: 28, width: "100%", maxWidth: 760 }}
    >
      {followed.map((one) => (
        <Follow key={one ?? ""} folder={one} changed={again} />
      ))}
      {!data && !named.isError ? <Text style={muted}>Looking up {id}…</Text> : null}
      {named.isError ? <Text style={muted}>The follow-up could not be read: {failed(named.error)}</Text> : null}
      {data?.found.length === 0 ? (
        <Text style={muted}>
          Follow-up {id} is not on record in {data.project ? "this project" : "any project"}.
        </Text>
      ) : null}
      {data?.found.map((one) => (
        <Whole key={one.folder} found={one} close={close(one.folder)} colors={c} />
      ))}
    </ScrollView>
  );
}

const FOLLOWUP_ID = new RegExp(`(?<![\\w./-])${work.idPrefix}-[a-z0-9]{${work.idLeast},${work.idMost}}(?![\\w-])`);

/** Makes a follow-up's id in any chat a press that opens it on its screen, in the project of the chat's workspace where it has one; nothing on an app that takes no such text. Returns what takes it back. */
export function followupIds(client: PluginClientContext): ReturnType<PluginClientContext["addMarkdownMatcher"]> {
  if (typeof client.addMarkdownMatcher !== "function") return () => {};
  return client.addMarkdownMatcher({
    id: "followup",
    pattern: FOLLOWUP_ID,
    onPress(context) {
      const folder =
        context.context === "global" ? null : context.workspace.directory || context.workspace.projectRootPath;
      context.openScreen({
        screenId: "followup",
        params: { id: context.match.text, ...(folder ? { folder } : {}) },
      });
    },
  });
}
