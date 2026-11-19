import { isDeepStrictEqual } from "node:util";
import type { PaseoApi } from "../api";
import { isRoomProvider } from "../../orchestration/seats";
import type { RoomPlan } from "./plan";
import { isObject } from "../../../shared/json";
import { ACP_AGENTS } from "../../../shared/harness";

/** Whether a profile is the room's own, by the id prefixes the room has written. */
const isOwnProfile = (id: string) => id.startsWith("agent_profile_seatwork_");

type Json = Record<string, any>;
/** Whether `before` holds a key, at any depth of plain objects, that `after` no longer has. */
function dropsKeys(before: unknown, after: unknown): boolean {
  if (!isObject(before)) return false;
  if (!isObject(after)) return true;
  return Object.keys(before).some((key) => !(key in after) || dropsKeys(before[key], after[key]));
}

/** What the room set in the daemon at a setup, which an update sets again and Remove gives back only where Paseo still holds it: browser tools and terminal hooks on or off, whether it keeps dictation and voice mode off, and the Paseo tools it gave each of the owner's agent CLIs. */
export interface RoomSet {
  browserTools: boolean;
  terminalHooks: boolean;
  voiceOff: boolean;
  ownTools: Record<string, unknown>;
}

/** An own agent CLI's Paseo tools as Paseo reads them: off, or on but for a set of tools; null where it names none. */
function toolsValue(tools: unknown): { on: false } | { on: true; off: string[] } | null {
  if (!isObject(tools)) return null;
  if (tools.enabled === false) return { on: false };
  return {
    on: true,
    off: [...new Set(Array.isArray(tools.disabledTools) ? (tools.disabledTools as string[]) : [])].sort(),
  };
}

/** Whether Paseo still holds an own agent CLI's Paseo tools as the room set them, by what they give its agents: Paseo merges them into the owner's entry, which keeps its order of keys, and the owner may list the same tools otherwise. */
export const holdsTools = (paseoTools: unknown, set: unknown) =>
  isDeepStrictEqual(toolsValue(paseoTools), toolsValue(set));

const PART_NAMES: Record<string, string> = {
  browserTools: "browser tools",
  terminalHooks: "terminal agent hooks",
  dictation: "dictation",
  voiceMode: "voice mode",
};
/** What the owner reads for a part of what the room sets: a switch, or `ownTools.<cli>`. */
const partName = (part: string) =>
  PART_NAMES[part] ?? `the Paseo tools of ${part.replace(/^ownTools\./, "")} agents of the owner's`;

/** Paseo's own providers that run the program of an ACP agent this policy names, which the room keeps off. */
export function paseoProvidersOff(policy: Json): string[] {
  const named = (policy.acp?.agents ?? {}) as Record<string, { command?: unknown }>;
  return Object.entries(ACP_AGENTS).flatMap(([agent, profile]) => {
    const command = named[agent]?.command;
    return profile.paseoProvider && typeof command === "string" && command.trim() ? [profile.paseoProvider] : [];
  });
}

/** What the room's plan sets in the daemon by its policy. */
export function roomSetOf(plan: RoomPlan): RoomSet {
  const daemon = (plan.policy.daemon ?? {}) as Json;
  return {
    browserTools: daemon.browserTools ?? false,
    terminalHooks: daemon.enableTerminalAgentHooks ?? false,
    voiceOff: daemon.voice === false,
    ownTools: plan.ownTools,
  };
}

/** The parts the room sets now and set last that Paseo holds otherwise, as the owner changed them by hand: by switch, and by `ownTools.<cli>`. */
function changedByHand(config: Json, last: RoomSet | null, room: RoomSet): Set<string> {
  if (!last) return new Set();
  const voice = (key: "dictation" | "voiceMode") =>
    room.voiceOff && last.voiceOff && config.features?.[key]?.enabled !== false;
  return new Set([
    ...(config.browserTools?.enabled !== last.browserTools ? ["browserTools"] : []),
    ...(config.enableTerminalAgentHooks !== last.terminalHooks ? ["terminalHooks"] : []),
    ...(["dictation", "voiceMode"] as const).filter(voice),
    ...Object.entries(last.ownTools)
      .filter(([cli, tools]) => cli in room.ownTools && !holdsTools(config.providers?.[cli]?.paseoTools, tools))
      .map(([cli]) => `ownTools.${cli}`),
  ]);
}

/** Writes the plan's seats and profiles into a running daemon through the SDK, the user's own staying; with `daemonPolicy`, also the daemon-wide switches, the Paseo tools of the owner's own agents and Paseo's own providers the room keeps off, whatever was set by hand, `set` being what the room holds set after it. At an update `last` is what the room set before: a part of it Paseo no longer holds the owner changed by hand, and it stays theirs, named in `byHand`, with `set` keeping the room's earlier value for it. `voice` is whether a voice switch changed, which waits for the daemon's next start. */
export async function applyWithSdk(
  paseo: PaseoApi,
  plan: RoomPlan,
  options: { daemonPolicy: boolean; last?: RoomSet | null },
): Promise<{ removed: string[]; voice: boolean; set: RoomSet | null; byHand: string[] }> {
  const { config } = await paseo.config.get();
  const current = (config.providers ?? {}) as Record<string, unknown>;
  const removed = Object.keys(current).filter((id) => isRoomProvider(id) && !(id in plan.providers));
  // Paseo merges a patched provider into the one it has: one that dropped a key is removed first
  const rewritten = Object.keys(current).filter(
    (id) => id in plan.providers && dropsKeys(current[id], plan.providers[id]),
  );
  if (removed.length || rewritten.length) await paseo.config.patch({ removeProviders: [...removed, ...rewritten] });

  const owned = new Set(plan.profiles.map((profile) => profile.id));
  const kept = ((config.agentProfiles ?? []) as { id: string }[]).filter(
    (profile) => !isOwnProfile(profile.id) && !owned.has(profile.id),
  );
  const seats = {
    providers: plan.providers as never,
    agentProfiles: [...kept, ...plan.profiles] as never,
    mcp: { injectIntoAgents: true },
  };
  if (!options.daemonPolicy) {
    await paseo.config.patch(seats);
    return { removed, voice: false, set: null, byHand: [] };
  }
  const last = options.last ?? null;
  const room = roomSetOf(plan);
  const hand = changedByHand(config, last, room);
  const set: RoomSet = {
    ...room,
    ...(hand.has("browserTools") ? { browserTools: last!.browserTools } : {}),
    ...(hand.has("terminalHooks") ? { terminalHooks: last!.terminalHooks } : {}),
    ownTools: Object.fromEntries(
      Object.entries(room.ownTools).map(([cli, tools]) => [
        cli,
        hand.has(`ownTools.${cli}`) ? last!.ownTools[cli] : tools,
      ]),
    ),
  };
  const features = Object.fromEntries(
    (["dictation", "voiceMode"] as const)
      .filter((key) => room.voiceOff && !hand.has(key) && config.features?.[key]?.enabled !== false)
      .map((key) => [key, { enabled: false }]),
  );
  // Paseo merges each into the owner's own entry for that agent CLI
  const ownTools = Object.fromEntries(
    Object.entries(room.ownTools)
      .filter(([cli]) => !hand.has(`ownTools.${cli}`))
      .map(([cli, paseoTools]) => [cli, { paseoTools }]),
  );
  const off = Object.fromEntries(paseoProvidersOff(plan.policy).map((id) => [id, { enabled: false }]));
  await paseo.config.patch({
    ...seats,
    providers: { ...ownTools, ...off, ...plan.providers } as never,
    ...(hand.has("browserTools") ? {} : { browserTools: { enabled: room.browserTools } }),
    ...(hand.has("terminalHooks") ? {} : { enableTerminalAgentHooks: room.terminalHooks }),
    ...(Object.keys(features).length ? { features } : {}),
  });
  return { removed, voice: Object.keys(features).length > 0, set, byHand: [...hand].map(partName) };
}

/** Takes the room's seats and profiles out of a running daemon. */
export async function removeWithSdk(paseo: PaseoApi): Promise<{ removed: string[] }> {
  const { config } = await paseo.config.get();
  const removed = Object.keys((config.providers ?? {}) as Json).filter(isRoomProvider);
  const kept = ((config.agentProfiles ?? []) as { id: string }[]).filter((profile) => !isOwnProfile(profile.id));
  await paseo.config.patch({ removeProviders: removed, agentProfiles: kept as never });
  return { removed };
}
