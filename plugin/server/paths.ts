import { homedir } from "node:os";
import path, { join } from "node:path";
import { ROOM_PROJECT } from "../shared/workflow";
import { isInside } from "./files";

/** Where the room keeps its files: under one room home (SEATWORK_ROOM_HOME overrides it), each registered project's in a home of its own there (PROJECT_FILES names what one holds), beside the harness homes it shares from. */

export const USER_HOME = homedir();

/** The room home SEATWORK_ROOM_HOME names, else the default under `home`; throws for one that is not rooted by a drive and a separator or a share on Windows (D:foo and \\foo hang on the current place), a drive or share root, `home` or a folder above it: the room deletes and replaces folders in it. */
export function roomHomeOf(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform): string {
  const win = platform === "win32";
  const p = win ? path.win32 : path.posix;
  const named = env.SEATWORK_ROOM_HOME?.trim();
  const dir = named || p.join(home, ".config", "seatwork");
  const refuse = (why: string) =>
    new Error(
      `seatwork: the room home ${JSON.stringify(dir)}${named ? " that SEATWORK_ROOM_HOME names" : ""} ${why}; the room deletes and replaces folders in its home, so name a folder of the room's own, such as ${p.join(home, ".config", "seatwork")}`,
    );
  const rooted = win ? /^[A-Za-z]:[\\/]|^[\\/]{2}[^\\/?.][^\\/]*[\\/][^\\/]+/.test(dir) : p.isAbsolute(dir);
  if (!rooted) throw refuse("is not a full path");
  const full = p.resolve(dir);
  if (full === p.parse(full).root) throw refuse("is the root of a drive or share");
  if (home && p.isAbsolute(home) && isInside(home, full, p)) throw refuse("is the user's home or a folder above it");
  return full;
}

export const ROOM_HOME = roomHomeOf(process.env, USER_HOME, process.platform);

export const ROOM_DIR = join(ROOM_HOME, "room");
export const SQL_DIR = join(ROOM_DIR, "sql");
export const RUNTIMES_DIR = join(ROOM_HOME, "runtimes");
export const ACP_DIR = join(ROOM_HOME, "acp");
export const ROLE_SKILLS_DIR = join(ROOM_HOME, "role-skills");
export const LOCAL_SKILLS_DIR = join(ROOM_HOME, "skills-local");
export const PACKS_DIR = join(ROOM_HOME, "packs");
export const LOCAL_LAWS_DIR = join(ROOM_HOME, "laws-local");
export const CONTROLS_DIR = join(ROOM_HOME, "controls");
export const SEATS_FILE = join(ROOM_HOME, "seats.json");
export const REGISTRY_FILE = join(ROOM_HOME, "projects.json");
export const ROOM_PROJECT_DIR = join(ROOM_HOME, ROOM_PROJECT);
export const REGISTRY_LOG = join(ROOM_HOME, "registry-log.jsonl");
export const SEAT_TMP_DIR = join(ROOM_HOME, "tmp");
export const SCRATCH_FILE = join(ROOM_HOME, "scratch.json");
export const PROJECTS_DIR = join(ROOM_HOME, "projects");
export const ROOM_HANDOFFS = join(ROOM_HOME, "handoffs");
export const PROJECT_FILES = {
  settings: "project.json",
  law: "law.md",
  mail: "mail",
  knowledge: "knowledge",
  work: "work",
  handoffs: "handoffs",
  reviews: "reviews",
  timeline: "timeline",
  narrator: "narrator",
  harnessConfig: "harness-config.json",
} as const;

export const ROOM_REVIEWS = join(SEAT_TMP_DIR, PROJECT_FILES.reviews);

export const PASEO_HOME = process.env.PASEO_HOME?.trim() || join(USER_HOME, ".paseo");

export const CLAUDE_HOME = process.env.CLAUDE_CONFIG_DIR?.trim() || join(USER_HOME, ".claude");
export const CODEX_HOME = process.env.CODEX_HOME?.trim() || join(USER_HOME, ".codex");
export const PI_HOME = process.env.PI_CODING_AGENT_DIR?.trim() || join(USER_HOME, ".pi", "agent");
export const OPENCODE_CONFIG_HOME = process.env.OPENCODE_CONFIG_DIR?.trim() || join(USER_HOME, ".config", "opencode");
export const USER_AGENTS_SKILLS = join(USER_HOME, ".agents", "skills");

export const ACCEPTANCE_DIR = join(ROOM_HOME, "acceptance");
export const HOOK_DIR = join(ROOM_HOME, "hook");
export const KNOWLEDGE_DIR = join(ROOM_HOME, "knowledge");
export const DECISIONS_DIR = join(ROOM_HOME, "decisions");
export const OPERATIONS_DIR = join(ROOM_HOME, "operations");
