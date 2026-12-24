import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginClientContext, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import bounds from "../shared/knowledge.json";
import { roomChanges, roomDecisionMessages, roomDecisions, roomDecisionStrike } from "../shared/room";
import { Btn, Link, tint, useWorkspaceFolder, type Colors } from "./kit";

/** The decisions a workspace's seats follow, as a tab of the right panel: its project's and the room's in force, the person's own apart from those a seat added, each struck there or, the person's, shown with the messages it was recorded on; and the ended ones on request. */

type Decisions = RpcOutput<typeof roomDecisions>;
type Shown = Decisions["inForce"][number];
type Messages = RpcOutput<typeof roomDecisionMessages>;

/** Day and month on this device's calendar. */
const day = (at: string) => new Date(at).toLocaleDateString([], { day: "numeric", month: "short" });

/** Day, month and time of day on this device's clock. */
const time = (at: string) =>
  new Date(at).toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** An error as one line a person reads. */
const failed = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Whether a decision is one a seat added, not the person's word. */
const added = (d: Shown) => d.whose === bounds.decide.byRecorder;

/** A role's label as a sentence names it, an all-capital one as it is. */
const roleWords = (label: string) => (/^[A-Z]+$/.test(label) ? label : `the ${label}`);

/** Why a decision has no message to show, as the person reads it. */
const NO_MESSAGES: Record<Extract<Messages, { none: string }>["none"], string> = {
  open: "The turn that recorded this has not ended yet. Once it has, hide this and show it again to read your messages.",
  off: "The knowledge record is off for the seat that recorded this, so your messages were not kept.",
  gone: "Your messages are no longer on record: that turn is past the days the record keeps, or was never kept.",
  closed: "The turn that recorded this cannot be shown here.",
  silent: "There is no message of yours in the turn that recorded this.",
  unread: "The record could not be read just now. Hide this and show it again to try once more.",
};

/** Why one message a decision names cannot be shown, as the person reads it. */
const NO_MESSAGE: Record<"off" | "gone" | "closed", string> = {
  off: "One of your messages is not at hand: the knowledge record is off where it is kept.",
  gone: "One of your messages is no longer on record: its turn is past the days the record keeps, or was never kept.",
  closed: "One of your messages cannot be shown here.",
};

/** A state as a small mark: in force, or ended. */
function Mark(props: { state: string; colors: Colors }) {
  const c = props.colors;
  const [text, color] = props.state === "active" ? ["in force", c.statusSuccess] : [props.state, c.foregroundMuted];
  return (
    <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: tint(color, 0.16) }}>
      <Text style={{ color, fontSize: 11, lineHeight: 15, fontWeight: "500" }}>{text}</Text>
    </View>
  );
}

/** One message of the person's as typed, a long one by its first line. */
function Typed(props: { text: string; chars: number; whole: boolean; colors: Colors }) {
  const c = props.colors;
  return (
    <View style={{ gap: 2 }}>
      <Text style={{ color: c.foreground, fontSize: 12, lineHeight: 17 }}>{props.text}</Text>
      {props.whole ? null : (
        <Text style={{ color: c.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}>
          The start of a message of {props.chars} characters
        </Text>
      )}
    </View>
  );
}

/** The person's messages a decision's words come from, read when opened: those it names, each under when its turn began, else those in the turn that recorded it, or one line on why there are none. */
function Said(props: { queryKey: unknown[]; read: () => Promise<Messages>; colors: Colors }) {
  const c = props.colors;
  const said = useQuery({ queryKey: props.queryKey, queryFn: props.read, staleTime: 0 });
  const muted = { color: c.foregroundMuted, fontSize: 11.5, lineHeight: 16 };
  const data = said.data as Messages | undefined;
  if (said.isError) return <Text style={muted}>Your messages could not be read: {failed(said.error)}</Text>;
  if (!data) return <Text style={muted}>Reading…</Text>;
  if ("none" in data) return <Text style={muted}>{NO_MESSAGES[data.none]}</Text>;
  const quoted = { gap: 6, paddingLeft: 10, borderLeftWidth: 2, borderLeftColor: c.border };
  if ("named" in data)
    return (
      <View style={quoted}>
        {data.named.map((one, at) =>
          "none" in one ? (
            <Text key={at} style={muted}>
              {NO_MESSAGE[one.none]}
            </Text>
          ) : (
            <View key={at} style={{ gap: 2 }}>
              <Text style={muted}>In the turn that began {time(one.began)}</Text>
              <Typed text={one.text} chars={one.chars} whole={one.whole} colors={c} />
            </View>
          ),
        )}
      </View>
    );
  return (
    <View style={quoted}>
      <Text style={muted}>In the turn that began {time(data.began)}</Text>
      {data.messages.map((one, at) => (
        <View key={at}>
          <Typed text={one.text} chars={one.chars} whole={one.whole} colors={c} />
        </View>
      ))}
      {data.more > 0 ? <Text style={muted}>{data.more} more in that turn</Text> : null}
    </View>
  );
}

/** The strike of a decision, asked once more before it is done, with a reason or none. */
function Strike(props: {
  decision: Shown;
  strike: (reason: string) => Promise<unknown>;
  cancel(): void;
  colors: Colors;
}) {
  const { decision: d, strike, cancel, colors: c } = props;
  const [reason, setReason] = useState("");
  const done = useMutation({ mutationFn: (why: string) => strike(why) });
  const muted = { color: c.foregroundMuted, fontSize: 11.5, lineHeight: 16 };
  return (
    <View style={{ gap: 6, paddingTop: 4 }}>
      <Text style={muted}>
        {d.scope === "room"
          ? "It ends now for the whole room, every project that follows the room's decisions too."
          : "It ends now for this project."}{" "}
        The seats that follow it are told it no longer holds, not why.
      </Text>
      <TextInput
        accessibilityLabel="Why it is struck"
        placeholder="Why, if you want to say: kept with the ended decision"
        placeholderTextColor={c.foregroundMuted}
        multiline
        maxLength={bounds.decide.statementChars}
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
      {done.error ? <Text style={{ ...muted, color: c.statusDanger }}>Not struck: {failed(done.error)}</Text> : null}
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Btn
          label="Strike it"
          kind="danger"
          disabled={done.isPending}
          onPress={() => done.mutate(reason.trim())}
          colors={c}
        />
        <Btn label="Cancel" onPress={cancel} colors={c} />
      </View>
    </View>
  );
}

/** One decision: its topic and state, what it says, its detail in force or the size of an ended one's, since when, whose it is and how it ended; the person's messages on request, and a strike while it is in force. */
function Item(props: {
  decision: Shown;
  mixed: boolean;
  saidKey: unknown[];
  said: () => Promise<Messages>;
  strike?: (reason: string) => Promise<unknown>;
  colors: Colors;
  key?: number;
}) {
  const { decision: d, mixed, strike, colors: c } = props;
  const [opened, setOpened] = useState(false);
  const [striking, setStriking] = useState(false);
  const seat = d.toldTo ? roleWords(d.toldTo) : null;
  const whose = added(d)
    ? `added by ${seat ?? "a seat"}`
    : [...(d.state === "active" ? [] : ["decided by you"]), ...(seat ? [`told to ${seat}`] : [])].join(", ");
  const meta = [`since ${day(d.since)}`, whose, `v${d.version}`].filter(Boolean).join(" · ");
  const muted = { color: c.foregroundMuted, fontSize: 11.5, lineHeight: 16 };
  const end = d.withdrawn;
  const by = end?.byPerson ? "Struck by you" : `Withdrawn${end?.by ? ` by ${end.by}` : ""}`;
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
        opacity: d.state === "active" ? 1 : 0.7,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Text style={{ flex: 1, color: c.foreground, fontSize: 13, lineHeight: 18, fontWeight: "600" }}>
          {d.topic}
          {mixed && d.scope === "room" ? (
            <Text style={{ color: c.foregroundMuted, fontWeight: "400" }}> · room</Text>
          ) : null}
        </Text>
        <Mark state={d.state} colors={c} />
      </View>
      <Text style={{ color: c.foreground, fontSize: 12.5, lineHeight: 18 }}>{d.statement}</Text>
      {d.detail ? (
        <Text style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{d.detail}</Text>
      ) : d.detailSize > 0 ? (
        <Text style={muted}>detail of {d.detailSize} characters</Text>
      ) : null}
      <Text style={muted}>{meta}</Text>
      {end ? (
        <Text style={muted}>
          {by} {day(end.at)}
          {end.reason ? `: ${end.reason}` : ""}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", gap: 16 }}>
        {added(d) ? null : (
          <Link
            label={opened ? "Hide your messages" : "Show your messages"}
            onPress={() => setOpened(!opened)}
            colors={c}
          />
        )}
        {strike && !striking ? <Link label="Strike…" onPress={() => setStriking(true)} colors={c} /> : null}
      </View>
      {opened ? <Said queryKey={props.saidKey} read={props.said} colors={c} /> : null}
      {strike && striking ? <Strike decision={d} strike={strike} cancel={() => setStriking(false)} colors={c} /> : null}
    </View>
  );
}

const DECISIONS: "decisions"[] = ["decisions"];

/** The panel for one workspace, for its folder. */
export function decisionsPanel(client: PluginClientContext) {
  return function DecisionsPanel({ theme, workspaceId }: PluginWorkspacePanelProps) {
    const c = theme.colors;
    const read = useRpc(roomDecisions);
    const messages = useRpc(roomDecisionMessages);
    const write = useRpc(roomDecisionStrike);
    const folder = useWorkspaceFolder(client, workspaceId);
    const [ended, setEnded] = useState(false);
    const queries = useQueryClient();
    const key = ["seatwork", "room.decisions", folder];
    const decisions = useQuery({
      queryKey: [...key, ended],
      queryFn: () => read({ folder: folder!, earlier: ended }),
      enabled: folder !== null,
    });
    // read again at each mark the room pushes for this folder's project or the room, at once on subscribing too
    useSubscription(
      roomChanges,
      useMemo(() => ({ shows: DECISIONS, ...(folder ? { folder } : {}) }), [folder]),
      () => {
        void queries.invalidateQueries({ queryKey: key });
      },
    );
    const strike = (id: number) => async (reason: string) => {
      await write({ folder: folder!, id, reason });
      await queries.invalidateQueries({ queryKey: key });
    };
    const muted = { color: c.foregroundMuted, fontSize: 12, lineHeight: 17 };
    const data = decisions.data as Decisions | undefined;
    const item = (d: Shown) => (
      <Item
        key={d.id}
        decision={d}
        mixed={data?.project != null}
        saidKey={[...key, "messages", d.id]}
        said={() => messages({ folder: folder!, id: d.id })}
        strike={d.state === "active" ? strike(d.id) : undefined}
        colors={c}
      />
    );
    const groups = [
      { title: "What you decided", sub: null, of: data?.inForce.filter((d) => !added(d)) ?? [] },
      {
        title: "What a seat added",
        sub: "Conditions a seat set for itself and the seats below it, within what you decided. It may change them; you may strike them.",
        of: data?.inForce.filter(added) ?? [],
      },
    ].filter((group) => group.of.length > 0);
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 8 }}>
        <View style={{ gap: 2 }}>
          <Text style={{ color: c.foreground, fontSize: 13, lineHeight: 18, fontWeight: "600" }}>
            {data?.project ? `Decisions for ${data.project}` : "Decisions for the room"}
          </Text>
          {data?.off ? null : (
            <Text style={muted}>
              What the seats follow. To end one, strike it here; to change one, tell the seat you decided it with.
            </Text>
          )}
        </View>
        {decisions.isError ? (
          <Text style={muted}>The decisions could not be read: {String(decisions.error)}</Text>
        ) : null}
        {data?.off && data.offBy ? (
          <Text style={muted}>
            Decisions are off in this project, by its own settings ({data.offBy}): no seat of it records one and no
            prompt carries them. Those recorded are kept. To turn them on or follow the room again, open Seatwork →
            Projects.
          </Text>
        ) : data?.off && data.project ? (
          <Text style={muted}>
            Decisions are off in this room: no seat records one and no prompt carries them. Those recorded are kept. To
            turn them on for this project, open Seatwork → Projects; for every project, open Seatwork → Settings.
          </Text>
        ) : data?.off ? (
          <Text style={muted}>
            Decisions are off in this room: no seat records one and no prompt carries them. Those recorded are kept. To
            turn them on, open Seatwork → Settings.
          </Text>
        ) : null}
        {data && !data.off && data.inForce.length === 0 ? <Text style={muted}>Nothing decided yet.</Text> : null}
        {groups.map((group) => (
          <View key={group.title} style={{ gap: 8, paddingTop: 4 }}>
            <View style={{ gap: 2 }}>
              <Text
                accessibilityRole="header"
                style={{ color: c.foreground, fontSize: 12.5, lineHeight: 17, fontWeight: "600" }}
              >
                {group.title}
              </Text>
              {group.sub ? <Text style={muted}>{group.sub}</Text> : null}
            </View>
            {group.of.map(item)}
          </View>
        ))}
        {data && data.earlier > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={ended ? "Hide the earlier decisions" : "Show the earlier decisions"}
            onPress={() => setEnded(!ended)}
            style={{ flexDirection: "row", alignItems: "center", paddingTop: 2 }}
          >
            <Text style={{ flex: 1, ...muted, color: c.foregroundMuted }}>
              {data.earlier} earlier, replaced or withdrawn
            </Text>
            <Text style={muted}>{ended ? "Hide" : "Show"}</Text>
          </Pressable>
        ) : null}
        {ended ? data?.closed.map(item) : null}
      </ScrollView>
    );
  };
}
