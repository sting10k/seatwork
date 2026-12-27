import type { RpcOutput } from "@getpaseo/plugin";
import type { PluginScreenProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useRpc, useSettings } from "@getpaseo/plugin/client";
import { Icon, ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  changedRoles,
  merge,
  mergeProject,
  sameChoices,
  otherSeats,
  SEAT_ROLES,
  seatChoice,
  tierChoices,
  TIER_ROLES,
  type ModelChoice,
  type Table,
} from "../shared/model-choices";
import settings from "../shared/settings.json";
import { isRole, narrates, ROLES, ROOM_PROJECT, ROOM_ROLE, traits } from "../shared/workflow";
import { roomClean } from "../shared/room";
import { shownOf } from "../shared/harness";
import {
  diffSwitches,
  draftSwitches,
  ownerPath as short,
  roomSettings,
  setupAcpModels,
  setupInit,
  setupProject,
  setupRemove,
  setupState,
  type RoomChoices,
} from "../shared/setup";
import {
  ON_OFF,
  ROOM_VALUE,
  TIMELINE_MODES,
  type ProjectSwitches,
  type RoomSwitches,
} from "../shared/project-switches";
import {
  Badge,
  Btn,
  Card,
  CardHead,
  Chip,
  Dot,
  IconTile,
  KeyValue,
  Link,
  MONO,
  Seg,
  Tabs,
  tint,
  Toggle,
  type Colors,
  type Inside,
} from "./kit";
import { ModelChip, RoleTree, type Harness } from "./models";

type State = RpcOutput<typeof setupState>;
type Project = State["projects"][number];
type Check = State["checks"][number];
type LawPreset = State["lawPresets"][number];
type Choices = Record<string, unknown>;

const STATE_KEY = ["seatwork", "setup.state"];
const ROOM_ROLES = [...SEAT_ROLES, ...TIER_ROLES];
const OWN = ROOM_ROLE ? traits(ROOM_ROLE).label : "the room's own seat";

/** What went wrong, in the room's words: Paseo wraps a refused request in its own prefix. */
const failed = (error: unknown) =>
  error
    ? (error instanceof Error ? error.message : String(error))
        .replace(/^Request failed: /, "")
        .replace(/ requestType=\S+( code=\S+)?$/, "")
    : null;

/** The sidebar row: it opens the screen, and says when the room is not set up or a check needs the Owner. */
export function SetupItem({ theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const read = useRpc(setupState);
  const state = useQuery({ queryKey: STATE_KEY, queryFn: () => read({}) });
  const data = state.data as State | undefined;
  const word = !data
    ? null
    : !data.applied
      ? "Set up"
      : data.checks.some((check) => check.ok === false)
        ? "Needs you"
        : null;
  return (
    <SidebarRow
      icon="Armchair"
      label="Seatwork"
      active={currentScreen?.screenId === "setup"}
      onPress={() => openScreen({ screenId: "setup" })}
      trailing={word ? <Text style={{ color: theme.colors.statusWarning, fontSize: 12 }}>{word}</Text> : undefined}
    />
  );
}

/** How the page lays itself out at the width it was given. */
interface Fit {
  rail: boolean;
  narrow: boolean;
}

/** The room screen's two parts. */
type Part = "settings" | "projects";
/** Opens the screen: on a project's own models, or on one of its parts. */
export type Open = (to?: { project?: string; part?: Part }) => void;

/** Seatwork's screen: the room's setup in two parts, or one project's own models. */
export function SetupScreen({ theme, layout, params, open }: PluginScreenProps & { open: Open }) {
  const c = theme.colors;
  const readState = useRpc(setupState);
  const state = useQuery({ queryKey: STATE_KEY, queryFn: () => readState({}) });
  const data = state.data as State | undefined;
  const [width, setWidth] = useState(0);
  const fit: Fit = { rail: width >= 1000, narrow: layout.compact || (width > 0 && width < 700) };
  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: c.surface0 }}
      contentContainerStyle={{
        paddingVertical: layout.compact ? 16 : 28,
        paddingHorizontal: layout.compact ? 16 : 28,
        alignItems: "center",
      }}
    >
      <View
        onLayout={(event: { nativeEvent: { layout: { width: number } } }) => setWidth(event.nativeEvent.layout.width)}
        style={{ width: "100%", maxWidth: 1088, gap: fit.narrow ? 16 : 24 }}
      >
        {!data ? (
          <Text style={{ color: state.error ? c.statusDanger : c.foregroundMuted }}>
            {failed(state.error) ?? "Reading this host…"}
          </Text>
        ) : params.project ? (
          <View key={params.project} style={{ gap: fit.narrow ? 16 : 24 }}>
            <ProjectModels
              data={data}
              name={params.project}
              open={open}
              fit={fit}
              compact={layout.compact}
              colors={c}
            />
          </View>
        ) : (
          <RoomSetup
            data={data}
            open={open}
            start={params.part === "projects" ? "projects" : "settings"}
            fit={fit}
            colors={c}
          />
        )}
      </View>
    </ScrollView>
  );
}

/** A role's place in a table: one seat, or the models of a role of several. */
const rolePart = (table: Table, role: string) => (TIER_ROLES.includes(role) ? table[role] : table.seats[role]);
/** The room's table with what was last applied laid over it: what the room runs on now. */
const runningTable = (data: State): Table => merge(data.table, data.applied?.models ?? {}) as Table;

/** The main column beside the rail of cards about the room; one column when there is no room for two. */
function Columns(props: { fit: Fit; top?: Inside; main: Inside; rail: Inside }) {
  if (!props.fit.rail) {
    return (
      <View style={{ gap: props.fit.narrow ? 12 : 16 }}>
        {props.top}
        {props.main}
        {props.rail}
      </View>
    );
  }
  return (
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 20 }}>
      <View style={{ flex: 1, gap: 20 }}>{props.main}</View>
      <View style={{ width: 296, gap: 12 }}>
        {props.top}
        {props.rail}
      </View>
    </View>
  );
}

/** How things stand, in a dot and two lines: the head of a card that carries the one button. */
function Standing(props: { tone: "ok" | "warn" | "idle"; title: string; sub: string; colors: Colors }) {
  const c = props.colors;
  const color = props.tone === "ok" ? c.statusSuccess : props.tone === "warn" ? c.statusWarning : c.foregroundMuted;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
      <View
        style={{
          width: 18,
          height: 18,
          borderRadius: 9,
          backgroundColor: tint(color, 0.18),
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Dot color={color} size={10} />
      </View>
      <View style={{ flex: 1, gap: 1 }}>
        <Text style={{ color: c.foreground, fontSize: 14, lineHeight: 19, fontWeight: "600" }}>{props.title}</Text>
        <Text style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 16 }}>{props.sub}</Text>
      </View>
    </View>
  );
}

/** A rail card's name beside its icon. */
function RailHead(props: { icon: string; title: string; colors: Colors }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 9 }}>
      <Icon name={props.icon} size={15} color={props.colors.foreground} />
      <Text
        accessibilityRole="header"
        style={{ color: props.colors.foreground, fontSize: 13, lineHeight: 18, fontWeight: "600" }}
      >
        {props.title}
      </Text>
    </View>
  );
}

const RAIL = { padding: 16, gap: 12 };
const small = (c: Colors) => ({ color: c.foregroundMuted, fontSize: 12, lineHeight: 17 });

/** The line under a table: when a change reaches a seat. */
function TableFoot(props: { text: string; right?: Inside; colors: Colors }) {
  const c = props.colors;
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        flexWrap: "wrap",
        gap: 8,
        paddingVertical: 12,
        paddingHorizontal: 20,
        borderTopWidth: 1,
        borderTopColor: c.border,
      }}
    >
      <Icon name="Info" size={14} color={c.foregroundMuted} />
      <Text style={{ ...small(c), flex: 1, minWidth: 220 }}>{props.text}</Text>
      {props.right}
    </View>
  );
}

/** The agent CLIs a table puts a role on, each with its mark. */
function Legend(props: { table: Table; harnesses: Harness[]; colors: Colors }) {
  const { table, harnesses, colors: c } = props;
  const used = new Set([
    ...SEAT_ROLES.flatMap((role) => [seatChoice(table, role), ...otherSeats(table, role)].map((seat) => seat.harness)),
    ...TIER_ROLES.flatMap((role) => tierChoices(table, role).map((tier) => tier.harness)),
  ]);
  return (
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 14, paddingTop: 2 }}>
      {harnesses
        .filter((h) => used.has(h.id))
        .map((h) => (
          <View key={h.id} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Dot color={shownOf(h.id)?.color ?? c.foregroundMuted} />
            <Text style={small(c)}>{h.label}</Text>
          </View>
        ))}
    </View>
  );
}

/** What Remove did: where the room went with its projects' notes, and what it could not do. */
function removedLine(done: RpcOutput<typeof setupRemove>): string {
  return [
    `The room was removed. Its folder, with its notes on every project, is kept at ${short(done.movedTo)} for ${settings.keepRemovedDays} days.`,
    ...done.notes,
  ].join(" ");
}

/** Where a skill or a law preset comes from, as its badge says it. */
const sourceLabel = (source: string): string =>
  source.startsWith("pack:") ? `Pack ${source.slice("pack:".length)}` : source === "local" ? "Local" : "Room";

/** A skill or a law preset: its name, its badges and what it is for, with what stands at the right of it. */
function Described(props: {
  name: string;
  id?: string;
  badges: { text: string; tone?: "own" | "warn" }[];
  about: string;
  right?: Inside;
  colors: Colors;
  key?: string;
}) {
  const c = props.colors;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
      <View style={{ flex: 1, gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
          <Text style={{ color: c.foreground, fontSize: 13.5, lineHeight: 19, fontWeight: "500" }}>{props.name}</Text>
          {props.id && props.id !== props.name ? (
            <Text {...MONO} style={{ ...MONO.style, color: c.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}>
              {props.id}
            </Text>
          ) : null}
          {props.badges.map((badge) => (
            <Badge key={badge.text} text={badge.text} tone={badge.tone} colors={c} />
          ))}
        </View>
        {props.about ? <Text style={small(c)}>{props.about}</Text> : null}
      </View>
      {props.right}
    </View>
  );
}

/** The skills the room gives its seats and the law presets a project may take, each with where it comes from and what it is for. */
function InstalledCard(props: { skills: State["skills"]; lawPresets: LawPreset[]; pad: number; colors: Colors }) {
  const { skills, lawPresets, pad, colors: c } = props;
  const heading = { color: c.foregroundMuted, fontSize: 12, lineHeight: 17, fontWeight: "600" as const };
  return (
    <Card colors={c}>
      <CardHead
        title="Skills & Law presets"
        sub="Skills load when a seat's work calls for one. A law preset holds in the projects that turn it on."
        colors={c}
      />
      <View style={{ paddingHorizontal: pad, paddingBottom: 18, gap: 12 }}>
        <Text style={heading}>Skills</Text>
        {skills.map((skill) => (
          <Described
            key={`${skill.source}/${skill.roles.join()}/${skill.name}`}
            name={skill.name}
            badges={[
              ...skill.roles.map((role) => ({ text: isRole(role) ? traits(role).label : role })),
              { text: sourceLabel(skill.source), tone: skill.source === "room" ? undefined : ("own" as const) },
            ]}
            about={skill.description}
            colors={c}
          />
        ))}
        <Text style={heading}>Law presets</Text>
        {lawPresets.map((preset) => (
          <Described
            key={preset.id}
            name={preset.name}
            id={preset.id}
            badges={[{ text: sourceLabel(preset.source), tone: "own" }]}
            about={preset.description}
            colors={c}
          />
        ))}
        {lawPresets.length === 0 ? <Text style={small(c)}>No law preset is installed.</Text> : null}
      </View>
    </Card>
  );
}

/** The projects the room works in, each with what it changes in the room's table; a press opens one's models. */
function ProjectsCard(props: {
  projects: Project[];
  running: Table;
  harnesses: Harness[];
  open: Open;
  fit: Fit;
  colors: Colors;
}) {
  const { projects, running, harnesses, open, fit, colors: c } = props;
  return (
    <Card colors={c}>
      <CardHead
        title="Projects"
        count={projects.length}
        sub="A project follows the room's models and switches unless you set its own. Press one to configure it."
        colors={c}
      />
      <View style={{ paddingHorizontal: 8, paddingBottom: 8 }}>
        {projects.map((project, index) => (
          <Pressable
            key={project.name}
            accessibilityRole="button"
            accessibilityLabel={`${project.name}: its settings`}
            onPress={() => open({ project: project.name })}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 14,
              paddingVertical: 11,
              paddingHorizontal: 12,
              borderTopWidth: index > 0 ? 1 : 0,
              borderTopColor: c.border,
            }}
          >
            <View style={{ gap: 1, ...(fit.narrow ? { flex: 1 } : { width: 208 }) }}>
              <Text numberOfLines={1} style={{ color: c.foreground, fontSize: 14, lineHeight: 19, fontWeight: "600" }}>
                {project.name}
              </Text>
              <Text
                {...MONO}
                numberOfLines={1}
                style={{ ...MONO.style, color: c.foregroundMuted, fontSize: 11.5, lineHeight: 16 }}
              >
                {short(project.root)}
              </Text>
            </View>
            <ProjectChanges project={project} running={running} harnesses={harnesses} brief={fit.narrow} colors={c} />
            <Icon name="ChevronRight" size={16} color={c.foregroundMuted} />
          </Pressable>
        ))}
        {projects.length === 0 ? (
          <Text style={{ ...small(c), paddingVertical: 10, paddingHorizontal: 12 }}>
            No project is in the room yet. Open {OWN} in the {ROOM_PROJECT} project and write: set up project X.
          </Text>
        ) : null}
      </View>
    </Card>
  );
}

/** What this host can run: its checks, and which agent CLIs are ready. */
function HostCard(props: { checks: State["checks"]; harnesses: Harness[]; colors: Colors }) {
  const { checks, harnesses, colors: c } = props;
  return (
    <Card colors={c} style={RAIL}>
      <RailHead icon="Monitor" title="This host" colors={c} />
      {checks.map((check) => (
        <View key={check.id} style={{ flexDirection: "row", alignItems: "flex-start", gap: 9 }}>
          <View style={{ paddingTop: 2 }}>
            <Icon
              name={check.ok ? "Check" : check.ok === false ? "TriangleAlert" : "CircleHelp"}
              size={14}
              color={check.ok ? c.statusSuccess : check.ok === false ? c.statusWarning : c.foregroundMuted}
            />
          </View>
          <View style={{ flex: 1 }}>
            <Text style={{ color: c.foreground, fontSize: 12.5, lineHeight: 18 }}>{check.label}</Text>
            {check.ok ? null : <Text style={small(c)}>{check.detail}</Text>}
          </View>
        </View>
      ))}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, paddingTop: 2 }}>
        {harnesses.map((h) => (
          <View
            key={h.id}
            accessibilityLabel={h.available ? `${h.label}: ready` : `${h.label}: not ready. ${h.why}`}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              height: 24,
              paddingHorizontal: 9,
              borderRadius: 999,
              borderWidth: 1,
              borderColor: c.border,
              backgroundColor: c.surface2,
            }}
          >
            <Dot color={h.available ? (shownOf(h.id)?.color ?? c.foregroundMuted) : tint(c.foreground, 0.25)} />
            <Text style={{ color: h.available ? c.foreground : c.foregroundMuted, fontSize: 12, lineHeight: 16 }}>
              {h.label}
            </Text>
          </View>
        ))}
      </View>
    </Card>
  );
}

/** An ACP agent the screen tells of, on its check: its seats' state in a short line; a press that shows the check's full words, with the command that signs in on a line of its own; the models its seats are offered and whence; and, while a seat of it can run, a press that reads them from the agent anew. */
function AcpAgentCard(props: { check: Check; harness: Harness | undefined; colors: Colors; key?: string }) {
  const { check, harness, colors: c } = props;
  const card = check.acp!;
  const label = check.label;
  const [open, setOpen] = useState(false);
  const run = useRpc(setupAcpModels);
  const queries = useQueryClient();
  const read = useMutation({
    mutationFn: () => run({ agent: card.agent }),
    onSuccess: () => void queries.invalidateQueries({ queryKey: STATE_KEY }),
  });
  const done = read.data as RpcOutput<typeof setupAcpModels> | undefined;
  const count = harness?.models.length ?? 0;
  const from = !card.modelsRead
    ? "the plugin's own list"
    : done && !read.error
      ? `read from ${label} at ${new Date(done.at).toLocaleString()}`
      : `read from ${label}`;
  return (
    <Card colors={c} style={RAIL}>
      <RailHead icon="Plugin" title={label} colors={c} />
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 9 }}>
        <View style={{ paddingTop: 2 }}>
          <Icon
            name={check.ok ? "Check" : check.ok === false ? "TriangleAlert" : "CircleHelp"}
            size={14}
            color={check.ok ? c.statusSuccess : check.ok === false ? c.statusWarning : c.foregroundMuted}
          />
        </View>
        <Text style={{ flex: 1, color: c.foreground, fontSize: 12.5, lineHeight: 18 }}>{card.line}</Text>
      </View>
      <Btn label={open ? "Hide" : card.press} onPress={() => setOpen(!open)} colors={c} />
      {open ? (
        <Text selectable style={small(c)}>
          {check.detail}
        </Text>
      ) : null}
      {open && card.command ? (
        <Text selectable {...MONO} style={{ ...MONO.style, color: c.foreground, fontSize: 12, lineHeight: 18 }}>
          {card.command}
        </Text>
      ) : null}
      <Text style={small(c)}>
        Models offered: {count}, {from}.
      </Text>
      {harness?.available ? (
        <>
          <Text style={small(c)}>
            Updates the models you can pick for {label} seats. Starts {label} once on its sign-in.
          </Text>
          <Btn
            label={read.isPending ? "Refreshing…" : "Refresh model list"}
            disabled={read.isPending}
            onPress={() => read.isPending || read.mutate()}
            colors={c}
          />
          {read.error ? <Text style={{ ...small(c), color: c.statusDanger }}>{failed(read.error)}</Text> : null}
        </>
      ) : null}
    </Card>
  );
}

/** The way out of the room: a link, then a confirmation that says what Remove takes and keeps. */
/** GC on demand: the pass the room runs on its own schedule, run now, and what it cleared. */
function CleanCard(props: { colors: Colors }) {
  const { colors: c } = props;
  const run = useRpc(roomClean);
  const clean = useMutation({ mutationFn: () => run({}) });
  const done = clean.data as RpcOutput<typeof roomClean> | undefined;
  const lines = done?.lines ?? [];
  const shown = lines.slice(0, 12).join("\n") + (lines.length > 12 ? `\n… and ${lines.length - 12} more` : "");
  return (
    <Card colors={c} style={RAIL}>
      <RailHead icon="Sparkles" title="Clean up" colors={c} />
      <Text style={small(c)}>
        The room clears what it no longer needs on its own schedule: idle seats, what closed seats left, finished mail,
        old logs and records, and folders set aside by Remove after {settings.keepRemovedDays} days.
      </Text>
      <Btn
        label={clean.isPending ? "Cleaning…" : "Clean up now"}
        disabled={clean.isPending}
        onPress={() => clean.mutate()}
        colors={c}
      />
      {clean.error ? <Text style={{ ...small(c), color: c.statusDanger }}>{failed(clean.error)}</Text> : null}
      {done ? (
        <Text style={small(c)}>
          {done.running ? "A pass was already running; what it clears goes to the log. " : ""}
          {lines.length === 0 ? "Nothing to clear." : shown}
        </Text>
      ) : null}
    </Card>
  );
}

function RemoveCard(props: {
  confirming: boolean;
  setConfirming(on: boolean): void;
  busy: boolean;
  pending: boolean;
  error: unknown;
  onRemove(): void;
  colors: Colors;
}) {
  const { confirming, setConfirming, busy, pending, error, onRemove, colors: c } = props;
  return confirming ? (
    <Card colors={c} style={{ ...RAIL, borderColor: tint(c.statusDanger, 0.5) }}>
      <Text style={{ color: c.foreground, fontSize: 13, lineHeight: 18, fontWeight: "600" }}>Remove the room?</Text>
      <Text style={small(c)}>
        Its seats, its profiles, the {ROOM_PROJECT} project and the records of its archived seats leave Paseo, and the
        switches Init set for every agent go back to what they were. The room's folder is moved aside with its mail,
        logs and its seats' Claude sessions, the sign-in of each ACP agent its seats ran on (a home you signed in
        yourself you sign in again in a room set up again; where the room linked it to your own login, the link goes,
        your login stays, and a room set up again links it again), and with it the notes the room kept on each project
        (its law); it is deleted {settings.keepRemovedDays} days later. Your projects and their code stay as they are.
        Archive the room's agents first.
      </Text>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <Btn
          label={pending ? "Removing…" : "Remove"}
          kind="danger"
          grow
          disabled={busy}
          onPress={() => onRemove()}
          colors={c}
        />
        <Btn label="Cancel" disabled={busy} onPress={() => setConfirming(false)} colors={c} />
      </View>
      {error ? <Text style={{ ...small(c), color: c.statusDanger }}>{failed(error)}</Text> : null}
    </Card>
  ) : (
    <View style={{ paddingVertical: 6, paddingHorizontal: 4 }}>
      <Link
        label="Remove the room…"
        icon="Trash2"
        color={c.statusDanger}
        onPress={() => setConfirming(true)}
        colors={c}
      />
    </View>
  );
}

/** How the room stands: not set up, changes not applied, something Apply sets right (files older than the plugin, seats Paseo lacks), or running; and the one button for it. */
function RoomStanding(props: {
  applied: State["applied"];
  waiting: string[];
  stale: { label: string; detail: string } | null;
  version: string;
  home: string;
  pending: boolean;
  busy: boolean;
  onApply(): void;
  onDiscard(): void;
  error: unknown;
  notes: string[];
  moved: string | null;
  colors: Colors;
}) {
  const {
    applied,
    waiting,
    stale,
    version,
    home,
    pending,
    busy,
    onApply,
    onDiscard,
    error,
    notes,
    moved,
    colors: c,
  } = props;
  return (
    <Card colors={c} style={RAIL}>
      {!applied ? (
        <>
          <Standing tone="idle" title="Not set up yet" sub="Nothing exists before Init." colors={c} />
          <Text style={small(c)}>
            Init creates the room's folder, its seats and profiles in Paseo, and the {ROOM_PROJECT} project.
          </Text>
          <Btn label={pending ? "Working…" : "Init"} kind="primary" disabled={busy} onPress={onApply} colors={c} />
        </>
      ) : waiting.length > 0 ? (
        <>
          <Standing
            tone="warn"
            title={`${waiting.length} ${waiting.length === 1 ? "change" : "changes"} not applied`}
            sub={waiting.join(" · ")}
            colors={c}
          />
          <View style={{ flexDirection: "row", gap: 8 }}>
            <Btn
              label={pending ? "Working…" : "Apply changes"}
              kind="primary"
              grow
              disabled={busy}
              onPress={onApply}
              colors={c}
            />
            <Btn label="Discard" disabled={busy} onPress={onDiscard} colors={c} />
          </View>
        </>
      ) : stale ? (
        <>
          <Standing tone="warn" title={stale.label} sub={stale.detail} colors={c} />
          <Btn label={pending ? "Working…" : "Apply"} kind="primary" disabled={busy} onPress={onApply} colors={c} />
        </>
      ) : (
        <Standing tone="ok" title={`Running · ${applied.seats.length} seats`} sub="Everything is applied" colors={c} />
      )}
      {error ? <Text style={{ ...small(c), color: c.statusDanger }}>{failed(error)}</Text> : null}
      {notes.length > 0 ? <Text style={small(c)}>{notes.join(" ")}</Text> : null}
      {moved ? <Text style={small(c)}>{moved}</Text> : null}
      <KeyValue name="Plugin" value={version} colors={c} />
      {applied ? <KeyValue name="Folder" value={short(home)} mono colors={c} /> : null}
    </Card>
  );
}

/** The room's setup: each role's model and the projects that follow it; the room changes on Init or Apply. */
function RoomSetup({
  data,
  open,
  start,
  fit,
  colors: c,
}: {
  data: State;
  open: Open;
  start: Part;
  fit: Fit;
  colors: Colors;
}) {
  const [part, setPart] = useState(start);
  const settings = useSettings(roomSettings);
  const runInit = useRpc(setupInit);
  const runRemove = useRpc(setupRemove);
  const queries = useQueryClient();
  const refetch = () => void queries.invalidateQueries({ queryKey: STATE_KEY });
  const [confirming, setConfirming] = useState(false);

  const values: RoomChoices | null = settings.status === "ready" ? settings.values : null;
  const init = useMutation({ mutationFn: () => runInit(values!), onSuccess: refetch });
  const remove = useMutation({
    mutationFn: () => runRemove({}),
    onSuccess: () => {
      init.reset(); // what the last Init reported is no longer there
      setConfirming(false);
      refetch();
    },
  });
  const done = init.data as RpcOutput<typeof setupInit> | undefined;
  const moved = remove.data as RpcOutput<typeof setupRemove> | undefined;

  // a room set up from a terminal: the screen starts from what it runs on
  const applied = data.applied;
  const unsaved = settings.status === "ready" && settings.revision === "missing";
  useEffect(() => {
    if (unsaved && applied && settings.status === "ready")
      void settings.save(
        { models: applied.models, notify: applied.notify, switches: diffSwitches(data.switches, data.shippedSwitches) },
        settings.revision,
      );
  }, [unsaved, applied !== null]);

  if (!values) {
    const problem = settings.status === "error" || settings.status === "invalid" ? settings.error : null;
    return (
      <Text style={{ color: problem ? c.statusDanger : c.foregroundMuted }}>{problem ?? "Reading this host…"}</Text>
    );
  }

  const revision = settings.status === "ready" ? settings.revision : "";
  const save = (next: RoomChoices) => void settings.save(next, revision);
  const shipped = data.table as unknown as Table;
  const table = merge(shipped, values.models) as Table;
  const running = applied ? runningTable(data) : null;
  const busy = init.isPending || remove.isPending;
  const draft = draftSwitches(data.shippedSwitches, values.switches);

  const waiting =
    !applied || !running
      ? []
      : [
          ...ROOM_ROLES.filter((role) => !sameChoices(rolePart(table, role), rolePart(running, role))).map(
            (role) => `${traits(role).label} ${TIER_ROLES.includes(role) ? "models" : "model"}`,
          ),
          ...(values.notify !== applied.notify ? ["Notify"] : []),
          ...SWITCHES.filter(({ key }) => draft[key] !== data.switches[key]).map(({ label }) => label),
        ];
  const stale = data.checks.find((check) => check.applies && check.ok === false) ?? null;
  const sharing = data.projects.filter((project) => !project.own).length;
  const apply = () => {
    remove.reset();
    init.mutate();
  };

  const room = (
    <RoomStanding
      applied={applied}
      waiting={waiting}
      stale={stale}
      version={data.version}
      home={data.home}
      pending={init.isPending}
      busy={busy}
      onApply={apply}
      onDiscard={() =>
        save({
          models: applied!.models,
          notify: applied!.notify,
          switches: diffSwitches(data.switches, data.shippedSwitches),
        })
      }
      error={init.error}
      notes={done?.notes ?? []}
      moved={moved ? removedLine(moved) : null}
      colors={c}
    />
  );

  const pad = fit.narrow ? 12 : 20;
  const models = (
    <Card colors={c}>
      <CardHead
        title="Models"
        sub={
          applied && data.projects.length
            ? `The room's table. ${OWN} and ${sharing} of ${data.projects.length} projects run on it.`
            : `The room's table: what each role runs on. ${OWN} and every project without models of its own follow it.`
        }
        right={fit.narrow ? undefined : <Legend table={table} harnesses={data.harnesses} colors={c} />}
        colors={c}
      />
      <View style={{ paddingHorizontal: pad, paddingBottom: 18 }}>
        <RoleTree
          mode="room"
          base={shipped}
          choices={values.models}
          running={running}
          harnesses={data.harnesses}
          onChange={(models) => save({ ...values, models: models as RoomChoices["models"] })}
          where="the room's table"
          compact={fit.narrow}
          dimRoles={draft.timeline === "off" ? narratorNotes("Unused unless a project turns Timeline on") : undefined}
          colors={c}
        />
      </View>
      <TableFoot
        text={
          applied
            ? "A change reaches seats opened after Apply. Seats already open keep their model."
            : "Press a role to change what it runs on. You can change it again later."
        }
        right={
          Object.keys(values.models).length ? (
            <Link
              label="Back to the shipped table"
              icon="RotateCcw"
              onPress={() => save({ ...values, models: {} })}
              colors={c}
            />
          ) : undefined
        }
        colors={c}
      />
    </Card>
  );

  const switches = (
    <Card colors={c}>
      <CardHead title="Switches" sub="The room's own, which every project follows unless it sets its own." colors={c} />
      <View style={{ paddingHorizontal: pad, paddingBottom: 18, gap: 12 }}>
        {SWITCHES.map((row) => (
          <SwitchRow
            key={row.key}
            row={row}
            options={row.words.map((word) => ({ label: wordLabel(word), value: word }))}
            value={draft[row.key]}
            onChange={(word) =>
              save({ ...values, switches: diffSwitches({ ...draft, [row.key]: word }, data.shippedSwitches) })
            }
            fit={fit}
            colors={c}
          />
        ))}
      </View>
      <TableFoot
        text={
          applied
            ? "Holds on Apply for new and idle seats; a seat in a turn takes a tool change when its turn ends."
            : "Press a switch to change it. You can change it again later."
        }
        right={
          SWITCHES.some(({ key }) => draft[key] !== data.shippedSwitches[key]) ? (
            <Link
              label="Back to the shipped switches"
              icon="RotateCcw"
              onPress={() => save({ ...values, switches: {} })}
              colors={c}
            />
          ) : undefined
        }
        colors={c}
      />
    </Card>
  );

  const main = (
    <>
      {models}
      {switches}
      {applied ? <InstalledCard skills={data.skills} lawPresets={data.lawPresets} pad={pad} colors={c} /> : null}
    </>
  );

  const projects =
    applied && running ? (
      <ProjectsCard
        projects={data.projects}
        running={running}
        harnesses={data.harnesses}
        open={open}
        fit={fit}
        colors={c}
      />
    ) : (
      <Card colors={c} style={RAIL}>
        <Text style={small(c)}>Projects appear here once the room is set up: press Init under Settings.</Text>
      </Card>
    );

  const rail = (
    <>
      <Card colors={c} style={{ ...RAIL, flexDirection: "row", alignItems: "center" }}>
        <Icon name="Bell" size={15} color={c.foreground} />
        <View style={{ flex: 1, gap: 1 }}>
          <Text style={{ color: c.foreground, fontSize: 13, lineHeight: 18, fontWeight: "600" }}>Notify</Text>
          <Text style={small(c)}>When a seat waits on you or work finishes</Text>
        </View>
        <Toggle label="Notify" value={values.notify} onChange={(notify) => save({ ...values, notify })} colors={c} />
      </Card>

      <HostCard
        checks={data.checks.filter((check) => check !== stale && !check.acp)}
        harnesses={data.harnesses}
        colors={c}
      />

      {data.checks.flatMap((check) =>
        check.acp ? (
          <AcpAgentCard
            key={check.id}
            check={check}
            harness={data.harnesses.find((h) => h.id === check.acp!.agent)}
            colors={c}
          />
        ) : (
          []
        ),
      )}

      <CleanCard colors={c} />

      {applied ? (
        <RemoveCard
          confirming={confirming}
          setConfirming={setConfirming}
          busy={busy}
          pending={remove.isPending}
          error={remove.error}
          onRemove={() => remove.mutate()}
          colors={c}
        />
      ) : null}
      {settings.saveError ? <Text style={{ ...small(c), color: c.statusDanger }}>{settings.saveError}</Text> : null}
    </>
  );

  return (
    <>
      <View
        style={{
          flexDirection: "row",
          alignItems: "flex-end",
          flexWrap: "wrap",
          columnGap: 22,
          borderBottomWidth: 1,
          borderBottomColor: c.border,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 9, height: 36 }}>
          <IconTile icon="Armchair" size={22} fill={c.accent} color={c.accentForeground} colors={c} />
          <Text
            accessibilityRole="header"
            style={{ color: c.foreground, fontSize: 16, lineHeight: 21, fontWeight: "600" }}
          >
            Seatwork
          </Text>
        </View>
        <Tabs
          options={[
            { label: "Settings", value: "settings" },
            { label: "Projects", value: "projects", ...(applied ? { count: data.projects.length } : {}) },
          ]}
          value={part}
          onChange={setPart}
          colors={c}
        />
      </View>
      {part === "settings" ? <Columns fit={fit} top={room} main={main} rail={rail} /> : projects}
    </>
  );
}

/** On and off in the order the timeline's modes run, from off up to on, as every switch shows its words. */
const OFF_ON: readonly string[] = TIMELINE_MODES.filter((word) => (ON_OFF as readonly string[]).includes(word));

/** The room's four switches as the screen shows them: each its words from off up to on, and a line on what it does. */
const SWITCHES: { key: keyof RoomSwitches; label: string; words: readonly string[]; sub: string }[] = [
  {
    key: "timeline",
    label: "Timeline",
    words: TIMELINE_MODES,
    sub: "Summarizes work for the Supervisor; Shadow records without waking",
  },
  {
    key: "acceptance",
    label: "Acceptance",
    words: OFF_ON,
    sub: "Checks clean git state and evidence before a hand-in",
  },
  { key: "knowledge", label: "Knowledge", words: OFF_ON, sub: "Saves turns and mail so seats can search past work" },
  { key: "decisions", label: "Decisions", words: OFF_ON, sub: "Keeps project goals and rules in seats' prompts" },
];

/** A note for each narrating role, as a role tree dims the roles the switches leave unused. */
const narratorNotes = (note: string): Record<string, string> =>
  Object.fromEntries(ROLES.filter((role) => narrates(role)).map((role) => [role, note]));

/** One switch as a row: its label and what it does, and its words to press. */
function SwitchRow(props: {
  row: (typeof SWITCHES)[number];
  options: { label: string; value: string }[];
  value: string;
  onChange(word: string): void;
  fit: Fit;
  colors: Colors;
  key?: string;
}) {
  const { row, options, value, onChange, fit, colors: c } = props;
  return (
    <View
      style={{
        flexDirection: fit.narrow ? "column" : "row",
        alignItems: fit.narrow ? "flex-start" : "center",
        gap: 10,
      }}
    >
      <View style={{ gap: 1, flex: fit.narrow ? undefined : 1, minWidth: 140 }}>
        <Text style={{ color: c.foreground, fontSize: 13.5, lineHeight: 19, fontWeight: "500" }}>{row.label}</Text>
        <Text style={small(c)}>{row.sub}</Text>
      </View>
      <Seg options={options} value={value} onChange={onChange} colors={c} />
    </View>
  );
}

/** Every switch a project may give, `room` where it gives none of its own. */
type Switches = Record<keyof RoomSwitches, string>;

/** A project's own switches as the screen edits them: each its own word, or `room`. */
const switchesOf = (own: ProjectSwitches): Switches =>
  Object.fromEntries(SWITCHES.map(({ key }) => [key, own[key] ?? ROOM_VALUE])) as Switches;

/** A word as a switch's label shows it. */
const wordLabel = (word: string): string => word.charAt(0).toUpperCase() + word.slice(1);

/** What a project changes against the room's table and switches, as chips: the roles it puts on a model of its own, then the switches it gives itself and its law presets. */
function ProjectChanges(props: {
  project: Project;
  running: Table;
  harnesses: Harness[];
  brief: boolean;
  colors: Colors;
}) {
  const { project, running, harnesses, brief, colors: c } = props;
  if (project.error) return <Badge text="Needs you" tone="warn" colors={c} />;
  const roles = project.own ? changedRoles(project.models) : [];
  const own = mergeProject(running, project.models) as Table;
  const items: { key: string; role: string; chip: Inside }[] = [];
  for (const role of roles) {
    if (TIER_ROLES.includes(role)) {
      const changed = ((project.models[role] as { tiers?: Record<string, unknown> } | undefined)?.tiers ??
        {}) as Record<string, unknown>;
      const now = new Map(tierChoices(own, role).map((tier) => [tier.label, tier as ModelChoice]));
      for (const [label, value] of Object.entries(changed)) {
        const tier = now.get(label);
        items.push({
          key: `${role}.${label}`,
          role: `${traits(role).label} ${label}`,
          chip:
            value === null || !tier ? (
              <Chip model="removed" tone="gone" colors={c} />
            ) : (
              <ModelChip choice={tier} harnesses={harnesses} colors={c} />
            ),
        });
      }
    } else {
      items.push({
        key: role,
        role: traits(role).label,
        chip: <ModelChip choice={seatChoice(own, role)} harnesses={harnesses} colors={c} />,
      });
    }
  }
  const switched = SWITCHES.flatMap(({ key, label }) => {
    const word = project.switches[key];
    return word ? [{ key: `switch.${key}`, role: label, chip: <Chip model={wordLabel(word)} colors={c} /> }] : [];
  });
  const presets = project.lawPresets.length;
  items.push(...switched);
  if (presets)
    items.push({
      key: "lawPresets",
      role: "Law",
      chip: <Chip model={`${presets} ${presets === 1 ? "preset" : "presets"}`} colors={c} />,
    });
  if (items.length === 0)
    return brief ? (
      <Badge text="Room defaults" colors={c} />
    ) : (
      <View style={{ flex: 1, flexDirection: "row" }}>
        <Badge text="Room defaults" colors={c} />
      </View>
    );
  if (brief)
    return (
      <Badge
        text={
          roles.length && !switched.length && !presets
            ? `Own · ${roles.length} ${roles.length === 1 ? "role" : "roles"}`
            : `Own · ${items.length}`
        }
        tone="own"
        colors={c}
      />
    );
  const shown = items.slice(0, 2);
  return (
    <View style={{ flex: 1, flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
      <Badge text="Own" tone="own" colors={c} />
      {shown.map((item) => (
        <View key={item.key} style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
          <Text style={small(c)}>{item.role}</Text>
          {item.chip}
        </View>
      ))}
      {items.length > shown.length ? <Text style={small(c)}>+{items.length - shown.length} more</Text> : null}
    </View>
  );
}

/** One project's own settings: the switches it gives itself, its law presets and its differences from the room's table, written to its project.json on Save; while nothing is edited, a change made elsewhere is shown as it comes. */
function ProjectModels({
  data,
  name,
  open,
  fit,
  compact,
  colors: c,
}: {
  data: State;
  name: string;
  open: Open;
  fit: Fit;
  compact: boolean;
  colors: Colors;
}) {
  const project = data.projects.find((entry) => entry.name === name);
  const write = useRpc(setupProject);
  const queries = useQueryClient();
  const server = {
    models: (project?.models ?? {}) as Choices,
    switches: switchesOf(project?.switches ?? {}),
    lawPresets: project?.lawPresets ?? [],
  };
  const [base, setBase] = useState(server);
  const [draft, setDraft] = useState(server.models);
  const [switches, setSwitches] = useState(server.switches);
  const [lawPresets, setLawPresets] = useState(server.lawPresets);
  const save = useMutation({
    mutationFn: (choices: { models: Choices; switches: Switches; lawPresets: string[] }) =>
      write({
        name,
        models: choices.models as never,
        switches: choices.switches as never,
        lawPresets: choices.lawPresets,
      }),
    onSuccess: () => queries.invalidateQueries({ queryKey: STATE_KEY }),
  });
  const sameSwitches = (a: Switches, b: Switches) => SWITCHES.every(({ key }) => a[key] === b[key]);
  const drafted = { models: draft, switches, lawPresets };
  const same = (a: typeof server, b: typeof server) =>
    sameChoices(a.models, b.models) &&
    sameSwitches(a.switches, b.switches) &&
    a.lawPresets.join() === b.lawPresets.join();
  const dirty = !same(drafted, server);
  const edited = !same(drafted, base);
  // the project changed elsewhere, as HQ registering it again: shown at once unless the owner is editing it here
  if (!same(base, server) && (!dirty || !edited)) {
    setBase(server);
    setDraft(server.models);
    setSwitches(server.switches);
    setLawPresets(server.lawPresets);
  }
  const editDraft = (next: Choices) => {
    save.reset();
    setDraft(next);
  };
  const editSwitches = (next: Switches) => {
    save.reset();
    setSwitches(next);
  };
  const editPreset = (id: string, on: boolean) => {
    save.reset();
    setLawPresets((current: string[]) => {
      if (!on) return current.filter((one) => one !== id);
      return current.includes(id) ? current : [...current, id];
    });
  };
  // on a compact screen the app's own header holds the way back
  const back = compact ? null : (
    <Link label="Projects" icon="ArrowLeft" onPress={() => open({ part: "projects" })} colors={c} />
  );
  if (!project || !data.applied) {
    return (
      <>
        {back}
        <Text style={{ color: c.foregroundMuted }}>
          {name} is not a project of the room. Open {OWN} in the {ROOM_PROJECT} project and write: set up project {name}
          .
        </Text>
      </>
    );
  }
  const table = runningTable(data);
  const roles = changedRoles(draft).map((role) => traits(role).label);
  const ownSwitches = SWITCHES.filter(({ key }) => switches[key] !== ROOM_VALUE).map(({ label }) => label);
  const owned = [...ownSwitches, ...(lawPresets.length ? ["Law presets"] : []), ...roles];
  const saved = save.data as RpcOutput<typeof setupProject> | undefined;
  const pad = fit.narrow ? 12 : 20;
  const timelineOff = (switches.timeline === ROOM_VALUE ? data.switches.timeline : switches.timeline) === "off";
  const useRoomSwitches = ownSwitches.length ? (
    <Link label="Use the room's switches" icon="RotateCcw" onPress={() => editSwitches(switchesOf({}))} colors={c} />
  ) : undefined;

  const switchCard = (
    <Card colors={c}>
      <CardHead
        title="Switches for this project"
        sub="Each follows the room's policy unless you set this project's own."
        colors={c}
      />
      <View style={{ paddingHorizontal: pad, paddingBottom: 18, gap: 12 }}>
        {SWITCHES.map((row) => (
          <SwitchRow
            key={row.key}
            row={row}
            options={[
              { label: `Room (${data.switches[row.key]})`, value: ROOM_VALUE },
              ...row.words.map((word) => ({ label: wordLabel(word), value: word })),
            ]}
            value={switches[row.key]}
            onChange={(word) => editSwitches({ ...switches, [row.key]: word })}
            fit={fit}
            colors={c}
          />
        ))}
      </View>
      <TableFoot
        text="Holds at once for new and idle seats; a seat in a turn takes a tool change when its turn ends."
        right={useRoomSwitches}
        colors={c}
      />
    </Card>
  );

  const installed = new Set(data.lawPresets.map((preset) => preset.id));
  const missing = [...new Set([...server.lawPresets, ...lawPresets])].filter((id) => !installed.has(id));
  const presetToggle = (id: string, label: string) => (
    <Toggle label={label} value={lawPresets.includes(id)} onChange={(on) => editPreset(id, on)} colors={c} />
  );
  const lawCard = (
    <Card colors={c}>
      <CardHead
        title="Law presets for this project"
        sub="Rules its seats read before the project's own law, in the order you turn them on."
        colors={c}
      />
      <View style={{ paddingHorizontal: pad, paddingBottom: 18, gap: 12 }}>
        {data.lawPresets.map((preset) => (
          <Described
            key={preset.id}
            name={preset.name}
            id={preset.id}
            badges={[{ text: sourceLabel(preset.source), tone: "own" }]}
            about={preset.description}
            right={presetToggle(preset.id, preset.name)}
            colors={c}
          />
        ))}
        {missing.map((id) => (
          <Described
            key={id}
            name={id}
            badges={[{ text: "Not installed", tone: "warn" }]}
            about="No seat reads it: install it again, or turn it off."
            right={presetToggle(id, id)}
            colors={c}
          />
        ))}
        {installed.size + missing.length === 0 ? <Text style={small(c)}>No law preset is installed.</Text> : null}
      </View>
      <TableFoot
        text="Holds at once for new and idle seats; a seat in a turn reads the change when its turn ends."
        colors={c}
      />
    </Card>
  );

  const modelCard = (
    <Card colors={c}>
      <CardHead
        title="Models for this project"
        sub={
          roles.length
            ? `The room's table, with what this project changes. ${roles.length} ${roles.length === 1 ? "role is" : "roles are"} its own.`
            : "The room's table. Change a role to make it this project's own."
        }
        right={
          fit.narrow ? undefined : (
            <Legend table={mergeProject(table, draft) as Table} harnesses={data.harnesses} colors={c} />
          )
        }
        colors={c}
      />
      <View style={{ paddingHorizontal: pad, paddingBottom: 18 }}>
        <RoleTree
          mode="project"
          base={table}
          choices={draft}
          running={table}
          harnesses={data.harnesses}
          onChange={editDraft}
          where={name}
          compact={fit.narrow}
          dimRoles={timelineOff ? narratorNotes("Unused while Timeline is off") : undefined}
          colors={c}
        />
      </View>
      <TableFoot
        text="Reaches the seats opened in this project from now on. Seats already open keep their model."
        right={
          roles.length ? (
            <Link
              label="Use the room's table for every role"
              icon="RotateCcw"
              onPress={() => editDraft({})}
              colors={c}
            />
          ) : undefined
        }
        colors={c}
      />
    </Card>
  );

  const main = (
    <>
      {switchCard}
      {lawCard}
      {modelCard}
    </>
  );

  const state = (
    <Card colors={c} style={RAIL}>
      {dirty ? (
        <Standing
          tone="warn"
          title="Not saved yet"
          sub={owned.length ? `${owned.join(" · ")} will be this project's own` : "Everything will follow the room"}
          colors={c}
        />
      ) : project.error ? (
        /which the room has not enabled/.test(project.error) ? (
          <Standing
            tone="warn"
            title="Its table cannot be used"
            sub="Saving it again sets up a seat it lacks."
            colors={c}
          />
        ) : (
          <Standing
            tone="warn"
            title="Its settings have an issue"
            sub="Fix what is named below, or save to rewrite its switches."
            colors={c}
          />
        )
      ) : (
        <Standing
          tone="ok"
          title={saved ? "Saved" : owned.length ? "Own settings" : "On the room's defaults"}
          sub={
            owned.length
              ? `${owned.join(" · ")} ${owned.length === 1 ? "is" : "are"} this project's own`
              : "Every switch and role follows the room"
          }
          colors={c}
        />
      )}
      <View style={{ flexDirection: "row", gap: 8 }}>
        {/* a table edited by hand may name a seat the room lacks: saving it as it is sets that seat up */}
        <Btn
          label={save.isPending ? "Saving…" : "Save"}
          kind="primary"
          grow
          disabled={(!dirty && !project.error) || save.isPending}
          onPress={() => save.mutate(drafted)}
          colors={c}
        />
        {dirty ? (
          <Btn
            label="Discard"
            disabled={save.isPending}
            onPress={() => {
              save.reset();
              setDraft(server.models);
              setSwitches(server.switches);
              setLawPresets(server.lawPresets);
            }}
            colors={c}
          />
        ) : null}
      </View>
      {save.error ? <Text style={{ ...small(c), color: c.statusDanger }}>{failed(save.error)}</Text> : null}
      {!dirty && project.error ? <Text style={{ ...small(c), color: c.statusWarning }}>{project.error}</Text> : null}
      {!dirty && saved && saved.seats.length ? (
        <Text style={small(c)}>Seats set up for it: {saved.seats.join(", ")}.</Text>
      ) : null}
    </Card>
  );

  const rail = (
    <Card colors={c} style={RAIL}>
      <RailHead icon="Info" title="How it works" colors={c} />
      <Text style={small(c)}>
        A switch or role set here applies to this project alone. Anything left on Room follows the room's policy or
        table, also when that changes later.
      </Text>
    </Card>
  );

  const hasOwn = project.own || Object.keys(project.switches).length > 0 || project.lawPresets.length > 0;
  return (
    <>
      <View style={{ gap: 6 }}>
        {back}
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
          <Text
            accessibilityRole="header"
            style={{
              color: c.foreground,
              fontSize: fit.narrow ? 18 : 22,
              lineHeight: fit.narrow ? 24 : 28,
              fontWeight: "600",
            }}
          >
            {name}
          </Text>
          <Badge text={hasOwn ? "Own settings" : "Room defaults"} tone={hasOwn ? "own" : undefined} colors={c} />
        </View>
        <Text {...MONO} style={{ ...MONO.style, color: c.foregroundMuted, fontSize: 12, lineHeight: 17 }}>
          {short(project.file)}
        </Text>
      </View>
      <Columns fit={fit} top={state} main={main} rail={rail} />
    </>
  );
}
