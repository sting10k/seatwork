import type { PluginClientContext, PluginScreenProps } from "@getpaseo/plugin/client";
import { decisionsPanel } from "./client/decisions";
import { followupsPanel } from "./client/followups";
import { roomPills } from "./client/pill";
import { RoomScreen } from "./client/room";
import { SetupItem, SetupScreen, type Open } from "./client/setup";
import { roomChanges, roomWaiting } from "./shared/room";
import { watchWaiting } from "./client/waiting";

const ROOM_ACTION = "room.open";
const ROOM_SHORTCUT = "Mod+Alt+R";
const ROOM_KEYWORDS = ["seatwork", "waiting", "seats"];

/** Seatwork in the app: its two screens, the room's pill on each seat's composer, its Room action and shortcut, and the decisions and follow-ups tabs of the right panel. */
export default function contribute(client: PluginClientContext) {
  const roomAction =
    typeof client.addAction === "function"
      ? client.addAction({
          id: ROOM_ACTION,
          title: "Open Room",
          icon: "Network",
          context: "global",
          run: ({ openScreen }) => openScreen({ screenId: "room" }),
        })
      : null;
  const roomKey =
    roomAction && typeof client.addKeybinding === "function"
      ? client.addKeybinding({ action: ROOM_ACTION, combo: ROOM_SHORTCUT })
      : null;
  const roomCommand = roomAction
    ? client.addCommandCenterItem({ id: "room", action: ROOM_ACTION, keywords: ROOM_KEYWORDS })
    : client.addCommandCenterItem({
        id: "room",
        title: "Open Room",
        icon: "Network",
        context: "global",
        keywords: ROOM_KEYWORDS,
        onSelect: ({ openScreen }) => openScreen({ screenId: "room" }),
      });
  const pills = roomPills(client, () => client.openScreen({ screenId: "room" }), {
    shortcutAction: roomAction ? ROOM_ACTION : undefined,
  });
  const stopWatching = watchWaiting(
    (marked) => client.subscribe(roomChanges, { shows: ["waiting"] }, marked),
    () => client.rpc(roomWaiting, {}),
    (answer) => void pills.sync(answer).catch(() => undefined),
  );
  const screen = client.addScreen({ id: "room", title: "Room", Component: RoomScreen });
  const panel = client.addWorkspacePanel({
    id: "decisions",
    title: "Decisions",
    icon: "ScrollText",
    locations: ["explorer"],
    Component: decisionsPanel(client),
  });
  const followups = client.addWorkspacePanel({
    id: "followups",
    title: "Follow-ups",
    icon: "ListTodo",
    locations: ["explorer"],
    Component: followupsPanel(client),
  });
  // a project's own models and a part of the room screen open as the same screen, by its params
  const open: Open = (to) =>
    client.openScreen({
      screenId: "setup",
      ...(to?.project || to?.part
        ? { params: { ...(to.project ? { project: to.project } : {}), ...(to.part ? { part: to.part } : {}) } }
        : {}),
    });
  const setup = client.addScreen({
    id: "setup",
    title: ({ project }) => (project ? `Seatwork · ${project}` : "Seatwork"),
    Component: (props: PluginScreenProps) => <SetupScreen {...props} open={open} />,
  });
  const setupItem = client.addSidebarHeaderItem({ id: "setup", title: "Seatwork", Component: SetupItem });
  const command = client.addCommandCenterItem({
    id: "setup",
    title: "Seatwork: set up the room",
    icon: "Armchair",
    context: "global",
    onSelect: ({ openScreen }) => openScreen({ screenId: "setup" }),
  });
  return () => {
    stopWatching();
    pills.stop();
    void roomCommand();
    void roomKey?.();
    void roomAction?.();
    void panel();
    void followups();
    void command();
    void setupItem();
    void setup();
    void screen();
  };
}
