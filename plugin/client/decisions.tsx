import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginClientContext, PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { roomChanges, roomDecisions } from "../shared/room";
import { tint, useWorkspaceFolder, type Colors } from "./kit";

/** The decisions a workspace's seats follow, as a tab of the right panel: its project's and the room's in force, and the ended ones on request. */

type Decisions = RpcOutput<typeof roomDecisions>;
type Shown = Decisions["inForce"][number];

/** Day and month on this device's calendar. */
const day = (at: string) => new Date(at).toLocaleDateString([], { day: "numeric", month: "short" });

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

/** One decision: its topic and state, what it says, its detail in force or the size of an ended one's, since when and whom it was told to. */
function Item(props: { decision: Shown; mixed: boolean; colors: Colors; key?: number }) {
  const { decision: d, mixed, colors: c } = props;
  const told = d.toldTo ? ` · told to ${/^[A-Z]+$/.test(d.toldTo) ? d.toldTo : `the ${d.toldTo}`}` : "";
  const meta = `since ${day(d.since)}${told} · v${d.version}`;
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
        <Text style={{ color: c.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}>
          detail of {d.detailSize} characters
        </Text>
      ) : null}
      <Text style={{ color: c.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}>{meta}</Text>
    </View>
  );
}

const DECISIONS: "decisions"[] = ["decisions"];

/** The panel for one workspace, for its folder. */
export function decisionsPanel(client: PluginClientContext) {
  return function DecisionsPanel({ theme, workspaceId }: PluginWorkspacePanelProps) {
    const c = theme.colors;
    const read = useRpc(roomDecisions);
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
    const muted = { color: c.foregroundMuted, fontSize: 12, lineHeight: 17 };
    const data = decisions.data as Decisions | undefined;
    const mixed = data?.project != null;
    return (
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 8 }}>
        <View style={{ gap: 2 }}>
          <Text style={{ color: c.foreground, fontSize: 13, lineHeight: 18, fontWeight: "600" }}>
            {data?.project ? `Decisions for ${data.project}` : "Decisions for the room"}
          </Text>
          {data?.off ? null : (
            <Text style={muted}>
              What you decided; the seats follow it. To change one, tell the seat you decided it with.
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
        {data?.inForce.map((d) => (
          <Item key={d.id} decision={d} mixed={mixed} colors={c} />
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
        {ended ? data?.closed.map((d) => <Item key={d.id} decision={d} mixed={mixed} colors={c} />) : null}
      </ScrollView>
    );
  };
}
