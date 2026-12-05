import { execFile } from "node:child_process";
import { ACP_AGENTS, acpAgent } from "../../../shared/harness";
import { parseSeat } from "../../orchestration/seats";
import {
  acpModelsRead,
  acpProgramHere,
  acpRefusal,
  acpStanding,
  signInLinkPending,
  signedInWords,
  signInOf,
  signInUnknownWords,
  signInWayNote,
  signInWayOf,
} from "../../orchestration/runtimes";
import { loadPolicy } from "../../policy";
import { join } from "node:path";
import { readJson } from "../../persisted";
import type { PaseoApi } from "../api";
import { findProgram, launchOf } from "../../programs";
import { ROOM_HOME } from "../../paths";
import type { Setup } from "./plan";
import type { SetupCheck } from "../../../shared/setup";

/** Whether a dotted version (a suffix after `-` ignored) is at least `wanted`. */
const atLeast = (version: string, wanted: number[]): boolean => {
  const parts = version.split("-")[0].split(".").map(Number);
  if (parts.some(Number.isNaN)) return false;
  for (let i = 0; i < wanted.length; i += 1) {
    if ((parts[i] ?? 0) !== wanted[i]) return (parts[i] ?? 0) > wanted[i];
  }
  return true;
};

/** What `pi --version` prints, or "" when there is no pi to run. */
function piVersion(): Promise<string> {
  return new Promise((resolve) => {
    const pi = findProgram("pi");
    if (!pi) return resolve("");
    const { file, args, options } = launchOf(pi, ["--version"]);
    execFile(file, args, { ...options, timeout: 10_000, encoding: "utf8" }, (error, stdout) =>
      resolve(error ? "" : stdout.split("\n")[0].trim()),
    );
  });
}

/** What is wrong with this machine's Pi, or null: a Pi seat needs Pi's built-in MCP, there from 0.99. */
async function piProblem(): Promise<string | null> {
  const found = await piVersion();
  return atLeast(found, [0, 99])
    ? null
    : `a Pi seat needs Pi 0.99 or later to get the room's tools; found ${found || "no pi on PATH"}`;
}

/** Whether Paseo's skill selection keeps any of its bundled skills: one it names none of is every one, Paseo's default. */
const skillsOn = (selection: { mode?: string; skills?: unknown[] } | undefined): boolean =>
  selection?.mode !== "custom" || (selection.skills?.length ?? 0) > 0;

/** The room's seats and the profiles its plugin ships that Paseo's config lacks, as an uninstall cut off midway or a hand edit leaves it. */
function missingInPaseo(config: Record<string, unknown>, seats: string[], pluginDir: string): string[] {
  const providers = (config.providers ?? {}) as Record<string, unknown>;
  const profiles = new Set(((config.agentProfiles ?? []) as { id: string }[]).map((profile) => profile.id));
  const shipped = readJson<{ id: string; name: string }[]>(join(pluginDir, "paseo", "profiles.json"), []);
  return [
    ...seats.filter((seat) => !(seat in providers)),
    ...shipped.filter((profile) => !profiles.has(profile.id)).map((profile) => `the ${profile.name} profile`),
  ];
}

/** The room's laid seats whose provider in Paseo's config does not disable in-chat provider switching. */
function unlockedInPaseo(
  providers: Record<string, { allowProviderSwitch?: boolean } | undefined> | undefined,
  seats: string[],
): string[] {
  if (!providers) return [];
  return seats.filter((seat) => seat in providers && providers[seat]?.allowProviderSwitch !== false);
}

/** What the Owner should know before trusting the room on this machine; `ok: null` is "cannot tell", and `applies` marks what Apply sets right. */
export async function setupChecks(
  paseo: PaseoApi,
  room: {
    pluginDir: string;
    setup: Setup | null;
    seats: string[];
    chosen: string[];
    version: string;
    olderSeats: string[];
    behind: string | undefined;
    ownSeat: { label: string; ok: boolean | null; detail: string } | null;
    projectConfig: { project: string; lines: string[] }[];
  },
): Promise<SetupCheck[]> {
  const { pluginDir, setup, seats, chosen, version, olderSeats, behind, ownSeat, projectConfig } = room;
  const { config } = await paseo.config.get();
  const tools = config.mcp?.enabled === false || config.mcp?.injectIntoAgents === false ? false : config.mcp?.enabled;
  const checks: SetupCheck[] = [
    {
      id: "paseo-tools",
      label: "Paseo's tools for agents",
      ok: tools ?? null,
      detail:
        tools === false
          ? "Off: seats get none of the room's tools and cannot create or reach each other. Turn it on in Paseo's settings."
          : "The room's tools come to seats with Paseo's: seats mail, create and reach each other through them.",
    },
  ];
  if (ownSeat) checks.push({ id: "own-seat", ...ownSeat });
  if (skillsOn(config.skills?.selection))
    checks.push({
      id: "paseo-skills",
      label: "Paseo's orchestration skills",
      ok: false,
      detail:
        "On for this host: once installed, Paseo keeps them in ~/.claude/skills and ~/.agents/skills, where your own Claude and Codex agents are offered them; no seat is. To turn them off: Paseo's settings, this host's Agents page, Orchestration skills, Choose skills, none ticked.",
    });
  for (const { project, lines } of projectConfig)
    checks.push({
      id: `project-config:${project}`,
      label: `${project}'s own harness config`,
      ok: false,
      detail: `Their agent CLI reads the project's files; the room only warns. ${lines.join(". ")}.`,
    });
  if (setup && setup.version !== version) {
    checks.push({
      id: "version",
      label: "The room's files are older",
      ok: false,
      applies: true,
      detail: `Set up by ${setup.version ? `version ${setup.version}` : "an earlier version"}; Apply brings them to ${version}.${behind ? ` The plugin tried by itself and could not: ${behind}` : ""} The room does not run until they are.`,
    });
  }
  const missing = setup ? missingInPaseo(config as Record<string, unknown>, seats, pluginDir) : [];
  if (missing.length)
    checks.push({
      id: "paseo-seats",
      label: "Paseo lacks some of the room's seats",
      ok: false,
      applies: true,
      detail: `Paseo's config has none of ${missing.slice(0, 6).join(", ")}${missing.length > 6 ? ", …" : ""}. Apply puts them back.`,
    });
  const unlocked = setup ? unlockedInPaseo(config.providers, seats) : [];
  if (unlocked.length)
    checks.push({
      id: "paseo-switch-guard",
      label: "Seats allow in-chat provider switching",
      ok: false,
      applies: true,
      detail: `Paseo's config does not disable in-chat provider switching on ${unlocked.slice(0, 6).join(", ")}${unlocked.length > 6 ? ", …" : ""}. Apply puts it back.`,
    });
  if (olderSeats.length) {
    const many = olderSeats.length > 1;
    checks.push({
      id: "older-seats",
      label: "Seats on an older prompt",
      ok: false,
      detail: `${olderSeats.length} open seat${many ? "s" : ""} started on a prompt the room has since changed, and ${many ? "keep" : "keeps"} it: ${olderSeats.slice(0, 5).join(", ")}${olderSeats.length > 5 ? ", …" : ""}. The room gives ${many ? "each the new one at its next start, at the price of a cache write each" : "it the new one at its next start, at the price of a cache write"}.`,
    });
  }
  // an agent whose program is here is told of before a seat of it is chosen, failing where the policy names a sign-in way the room does not know, or where it is refused and a seat is chosen on it or the policy asks for the room's link
  const acp = setup ? { acp: loadPolicy().acp } : null;
  const onSeats = new Set(chosen.flatMap((seat) => parseSeat(seat)?.agent ?? []));
  const here = acp ? Object.keys(ACP_AGENTS).filter((agent) => acpProgramHere(agent, acp)) : [];
  for (const agent of new Set([...onSeats, ...here])) {
    const refused = acpRefusal(agent, acp!);
    const signIn = signInOf(agent, acp!);
    const way = signInWayNote(agent, acp!);
    const words = refused
      ? `Its seats are not set up, and a seat of it is refused: ${refused}`
      : signIn === "in"
        ? signedInWords(agent, acp!)
        : signInUnknownWords(agent, acp!);
    const wanted = onSeats.has(agent) || signInWayOf(agent, acp!) === "link";
    checks.push({
      id: `acp-${agent}`,
      label: acpAgent(agent)!.label,
      ok: way || (refused && wanted) ? false : signIn === "in" ? true : null,
      detail: way ? `${way} ${words}` : words,
      acp: { agent, ...acpStanding(agent, acp!), modelsRead: acpModelsRead(agent, acp!) },
      ...(refused && signInLinkPending(agent, acp!) && { applies: true }),
    });
  }
  if (seats.some((seat) => seat.startsWith("pi-"))) {
    const problem = await piProblem();
    checks.push({
      id: "pi",
      label: "Pi",
      ok: !problem,
      detail: problem ?? "Recent enough to give a Pi seat the room's tools.",
    });
  }
  const policy = readJson<{ daemon?: { voice?: unknown } }>(
    setup ? join(ROOM_HOME, "policy.json") : join(pluginDir, "paseo", "policy.json"),
    {},
  );
  for (const [id, label, on] of [
    ["dictation", "Dictation", config.features?.dictation?.enabled],
    ["voice", "Voice mode", config.features?.voiceMode?.enabled],
  ] as const) {
    if (on && policy.daemon?.voice === false)
      checks.push({
        id,
        label,
        ok: false,
        detail:
          "On for every agent on this host; the room keeps it off: Apply turns it off, from the daemon's next restart.",
      });
  }
  return checks;
}
