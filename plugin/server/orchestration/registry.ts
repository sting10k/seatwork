import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { CONTROLS_DIR, PROJECT_FILES, PROJECTS_DIR, REGISTRY_FILE, ROOM_PROJECT_DIR } from "../paths";
import { inRoom, narrates, ROOM_PROJECT } from "../../shared/workflow";
import { isObject } from "../../shared/json";
import { isInside, readBounded, realOrSelf, realPath, sameName, samePath } from "../files";
import { CONTROLS_BESIDE } from "../acceptance/copy";
import { parseJson } from "../persisted";
import { ON_OFF, TIMELINE_MODES, type OnOff, type TimelineMode } from "../../shared/project-switches";
import { effectiveLaw, lawPresetIds, lawPresets, lawPresetsFault, type LawPreset } from "./packs";

/** The registry of projects (projects.json) and what each project keeps in its home in the room home. */

const SETTINGS_BYTES = 256 * 1024;
export const HOME_TEXT_BYTES = 64 * 1024;
const REGISTRY_BYTES = 256 * 1024;
export const PROJECTS_MOST = 256;
const GIT_FILE_BYTES = 4096;
const SETTLED_MS = 1000;
const HOME_NAME =
  /^(?!\.{1,2}$)(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$)[^\\/:*?"<>|\p{Cc}]{1,100}(?<![ .])$/iu;

export interface ProjectEntry {
  name: string;
  cwd: string;
}

export interface Registry {
  roomProject?: string;
  projects: ProjectEntry[];
}

/** What a project keeps in its home: `home` is null where its name cannot be a folder's or another project's is the same; `settings` is empty and `broken` says what to fix where its project.json cannot be read, `broken` also where its `timeline` is not the room's shape, null where all is read; `presets` are the installed law presets its settings name, and `law` their rules and its own. */
interface ProjectFiles {
  home: string | null;
  settings: Record<string, unknown>;
  broken: string | null;
  presets: LawPreset[];
  law: string | null;
}

interface ProjectMatch extends ProjectFiles {
  entry: ProjectEntry;
  root: string;
}

/** The home in the room home of the project registered under `name`; null for a name that cannot be one folder's on every system, Windows' device names too. */
export function projectHome(name: string): string | null {
  return HOME_NAME.test(name) ? join(PROJECTS_DIR, name) : null;
}

/** One of the files a project's home holds, by what it is. */
export const homeFile = (home: string, what: keyof typeof PROJECT_FILES): string => join(home, PROJECT_FILES[what]);

/** A project's law, trimmed; null where there is none; throws where it is longer than HOME_TEXT_BYTES. */
function lawText(home: string): string | null {
  return readBounded(homeFile(home, "law"), HOME_TEXT_BYTES)?.trim() ?? null;
}

/** A project's project.json; empty where it has none; throws where it is too large or no JSON object. */
export function readSettings(home: string): Record<string, unknown> {
  const text = readBounded(homeFile(home, "settings"), SETTINGS_BYTES);
  if (text === null) return {};
  const parsed: unknown = parseJson(text);
  if (!isObject(parsed)) throw new Error("it is not a JSON object");
  return parsed;
}

/** A name as two projects' homes would clash on a system that ignores case. */
export const folded = (name: string): string => name.normalize("NFC").toLowerCase();

/** Another entry registered under the same name, case aside, at any root: the two would share one home. */
function twinOf(registry: Registry, entry: ProjectEntry): ProjectEntry | undefined {
  return registry.projects.find((p) => p !== entry && folded(p.name) === folded(entry.name));
}

/** What to fix where another entry is registered under the same name, case aside, as `entry`; null where none is. */
export function twinFault(registry: Registry, entry: ProjectEntry): string | null {
  const twin = twinOf(registry, entry);
  return twin
    ? `its name in ${REGISTRY_FILE}, ${JSON.stringify(entry.name.slice(0, 100))}, is also, case aside, the name of the project at ${twin.cwd}, and two projects cannot share one home: rename one`
    : null;
}

/** What a registered project keeps in its home, for a seat's start: where any of it cannot be read, `broken` says what to fix. */
function readProjectFiles(registry: Registry, entry: ProjectEntry): ProjectFiles {
  const { name } = entry;
  const twin = twinFault(registry, entry);
  const home = twin ? null : projectHome(name);
  if (!home)
    return {
      home,
      settings: {},
      broken:
        twin ??
        `its name in ${REGISTRY_FILE}, ${JSON.stringify(name.slice(0, 100))}, cannot name a folder (no slash, colon or control character, no device name such as CON or NUL, at most 100 characters)`,
      presets: [],
      law: null,
    };
  let broken: string | null = null;
  const read = <T>(what: "settings" | "law", get: () => T, none: T): T => {
    try {
      return get();
    } catch (error) {
      broken ??= `${homeFile(home, what)} could not be read (${error instanceof Error ? error.message : String(error)})`;
      return none;
    }
  };
  const settings = read("settings", () => readSettings(home), {});
  broken ??= settingsFault(settings, homeFile(home, "settings"));
  const presets = lawPresets(lawPresetIds(settings));
  const law = effectiveLaw(
    presets,
    read("law", () => lawText(home), null),
  );
  return { home, settings, broken, presets, law };
}

/** The keys of the room's policy a project may give in its project.json, in the policy's shape: each a part of the room's section, with the words each key takes. */
export const OWN: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  timeline: { mode: TIMELINE_MODES },
  acceptance: { mode: ON_OFF },
  knowledge: { mode: ON_OFF },
  decisions: { mode: ON_OFF },
};

/** Keys a project's settings may not give, as they are the machine's: the room's hook, laid for every seat on the machine or for none, by the name its policy gives it now and the one it had before. */
const ROOM_ONLY = ["hook", "safety"];

/** The room's switches a project's settings give for that project alone, each in the policy's shape; a key absent where they give none. */
export interface OwnSwitches {
  timeline?: { mode: TimelineMode };
  acceptance?: { mode: OnOff };
  knowledge?: { mode: OnOff };
  decisions?: { mode: OnOff };
}

/** Whether a project's settings give `key` in the shape the room reads: an object of some of its keys, each one of its words. */
function readable(key: string, value: unknown): boolean {
  const shape = OWN[key];
  if (!isObject(value)) return false;
  const given = Object.entries(value);
  return given.length > 0 && given.every(([name, word]) => shape[name]?.includes(word as string) === true);
}

/** The room's switches a project's settings give, those of a shape the room reads. */
export function switchesOf(settings: Record<string, unknown>): OwnSwitches {
  return Object.fromEntries(
    Object.keys(OWN).flatMap((key) => (readable(key, settings[key]) ? [[key, settings[key]]] : [])),
  );
}

/** What to fix where a project's settings give one of the room's switches or law presets in a shape the room does not read; null where none. */
export function settingsFault(settings: Record<string, unknown>, file: string): string | null {
  const machine = ROOM_ONLY.find((one) => settings[one] !== undefined);
  if (machine)
    return `\`${machine}\` in ${file} is the room's hook, which is laid for every seat on the machine and is the room's policy's alone (\`hook\` in its policy.json): take it out`;
  if (settings.lawPresets !== undefined) {
    const fault = lawPresetsFault(settings.lawPresets, `\`lawPresets\` in ${file}`);
    if (fault) return `${fault}: set it so or take it out`;
  }
  const key = Object.keys(OWN).find((one) => settings[one] !== undefined && !readable(one, settings[one]));
  if (!key) return null;
  const names = Object.entries(OWN[key]);
  const shape = names
    .map(([name, words]) => `"${name}"${names.length > 1 ? "?" : ""}: ${words.map((word) => `"${word}"`).join(" | ")}`)
    .join(", ");
  return `\`${key}\` in ${file} is ${JSON.stringify(settings[key]).slice(0, 60)}, and only { ${shape} } is read there: set it so or take it out`;
}

let switchesKept = new Map<string, { key: string; readAt: number; own: OwnSwitches }>();

/** Forgets the switches read from the project.json at `file`, which the room has just written: a write within the clock's step of the last read could keep its time and size. */
export function dropSwitchesCache(file: string): void {
  switchesKept.delete(file);
}

/** The room's switches the project registered at `root` gives in its project.json; read again only when that file changes, none where it cannot be read. */
export function projectSwitches(root: string): OwnSwitches {
  const home = projectHomeOf(root);
  if (!home) return {};
  const file = homeFile(home, "settings");
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(file, { throwIfNoEntry: false });
  } catch {
    return {};
  }
  if (!stat) return {};
  const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  const kept = switchesKept.get(file);
  // a file written within the clock's step of its read may have changed again under the same time
  if (kept?.key === key && kept.readAt - Number(stat.mtimeMs) > SETTLED_MS) return kept.own;
  const readAt = Date.now();
  let own: OwnSwitches = {};
  try {
    own = switchesOf(readSettings(home));
  } catch {
    // a file that cannot be read gives no switch; the project's next seat start says what to fix
  }
  if (!kept && switchesKept.size >= PROJECTS_MOST) switchesKept = new Map();
  switchesKept.set(file, { key, readAt, own });
  return own;
}

/** projects.json as written, read whole; throws where it is larger than REGISTRY_BYTES or lists more than PROJECTS_MOST projects. */
function parseRegistryFile(): Record<string, unknown> {
  if (statSync(REGISTRY_FILE).size > REGISTRY_BYTES)
    throw new Error(`${REGISTRY_FILE} is larger than ${REGISTRY_BYTES} bytes, more than the room reads: shorten it`);
  const parsed = parseJson(readFileSync(REGISTRY_FILE, "utf8")) as Record<string, unknown>;
  if (Array.isArray(parsed?.projects) && parsed.projects.length > PROJECTS_MOST)
    throw new Error(
      `${REGISTRY_FILE} lists ${parsed.projects.length} projects, more than the ${PROJECTS_MOST} the room reads: take some out`,
    );
  return parsed;
}

let cached: { key: string; readAt: number; registry: Registry; homes: Map<string, string | null> } | null = null;

/** projects.json is optional: without it the room is in open mode, and seats may be created anywhere. Read again only when the file changes; throws where it cannot be read or is beyond the room's bounds. */
export function loadRegistry(): Registry | null {
  const stat = statSync(REGISTRY_FILE, { throwIfNoEntry: false });
  if (!stat) {
    cached = null;
    return null;
  }
  const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  // a file written within the clock's step of its read may have changed again under the same time
  if (cached?.key === key && cached.readAt - stat.mtimeMs > SETTLED_MS) return cached.registry;
  const readAt = Date.now();
  const parsed = parseRegistryFile() as Partial<Registry>;
  const projects = Array.isArray(parsed.projects) ? parsed.projects : [];
  const registry: Registry = {
    ...(typeof parsed.roomProject === "string" ? { roomProject: realOrSelf(parsed.roomProject) } : {}),
    projects: projects
      .filter((p): p is ProjectEntry => typeof p?.cwd === "string" && typeof p?.name === "string")
      .map((p) => ({ name: p.name, cwd: realOrSelf(p.cwd) })),
  };
  const homes = new Map(registry.projects.map((p) => [p.cwd, twinOf(registry, p) ? null : projectHome(p.name)]));
  cached = { key, readAt, registry, homes };
  return registry;
}

/** The folders of the projects registered, each once: the projects of the room, whether a seat sits in them or not. */
export function registeredRoots(): string[] {
  return [...new Set(loadRegistry()?.projects.map((project) => project.cwd) ?? [])];
}

/** The folders of the registered projects a word names: by folder in any form its platform takes for the same one, by the name it is registered under in any case, else by its folder's name as its platform compares it; the first that names any decides. */
export function projectsNamed(word: string): string[] {
  const projects = loadRegistry()?.projects ?? [];
  const named = word.trim();
  const folder = isAbsolute(named) ? realOrSelf(named) : null;
  for (const match of [
    (project: ProjectEntry) => folder !== null && samePath(project.cwd, folder),
    (project: ProjectEntry) => folded(project.name) === folded(named),
    (project: ProjectEntry) => sameName(basename(project.cwd), named),
  ]) {
    const roots = [...new Set(projects.filter(match).map((project) => project.cwd))];
    if (roots.length) return roots;
  }
  return [];
}

/** The registry file as written, so that keys this plugin does not know survive its changes. */
export function readRegistryFile(): Record<string, unknown> {
  return existsSync(REGISTRY_FILE) ? parseRegistryFile() : {};
}

/** Writes the registry file whole by a rename: a reader sees the old file or the new one. */
export function writeRegistryFile(content: Record<string, unknown>): void {
  writeFileSync(`${REGISTRY_FILE}.tmp`, `${JSON.stringify(content, null, 2)}\n`, { mode: 0o600 });
  renameSync(`${REGISTRY_FILE}.tmp`, REGISTRY_FILE);
}

/** Where the room's own seats sit: `roomProject` in the registry, else the default. */
export function roomProjectIn(registry: Registry | null): string {
  return registry?.roomProject ?? realOrSelf(ROOM_PROJECT_DIR);
}

/** Where the room's own seats sit, by the registry as it is now. */
export function roomProjectDir(): string {
  return roomProjectIn(loadRegistry());
}

/** The project whose narrator folder in the room home holds a folder: its narrator works there, and nothing else does. */
function narratorOwner(registry: Registry | null, cwd: string): ProjectEntry | undefined {
  const real = realOrSelf(cwd);
  if (!registry || !isInside(real, realOrSelf(PROJECTS_DIR))) return undefined;
  return registry.projects.find((entry) => {
    const home = projectHome(entry.name);
    return home !== null && isInside(real, realOrSelf(join(home, PROJECT_FILES.narrator)));
  });
}

/** A seat at home in the room is created in the room's project, and nothing else is created there; a project's narrator is created in its narrator folder, and nothing else is created there; no seat is created in an acceptance control worktree. */
export function checkPlacement(role: string, provider: string, cwd: string): void {
  const real = realOrSelf(cwd);
  if (isInside(real, realOrSelf(CONTROLS_DIR)) || real.split(/[\\/]+/).some((part) => sameName(part, CONTROLS_BESIDE)))
    throw new Error(
      `seatwork: ${provider} refused: ${cwd} is an acceptance control worktree, where the room checks handed-in work and no seat may start`,
    );
  const narrator = narrates(role) || isInside(realOrSelf(cwd), realOrSelf(PROJECTS_DIR));
  const owner = narrator ? narratorOwner(loadRegistry(), cwd) : undefined;
  if (narrates(role) && !owner)
    throw new Error(
      `seatwork: ${provider} refused: the room starts it itself, in a project's narrator folder, not in ${cwd}`,
    );
  if (!narrates(role) && owner)
    throw new Error(
      `seatwork: ${provider} refused: ${cwd} is the narrator folder of ${owner.name}, it holds only its narrator`,
    );
  const dir = roomProjectDir();
  const inside = isInside(realOrSelf(cwd), dir);
  if (inRoom(role) && !inside)
    throw new Error(`seatwork: ${provider} may only be created in the ${ROOM_PROJECT} project (${dir}), not in ${cwd}`);
  if (!inRoom(role) && inside)
    throw new Error(
      `seatwork: ${provider} refused: ${dir} is the ${ROOM_PROJECT} project, it holds only the room's own seats`,
    );
}

/** The registered project a folder lies in, a project's narrator folder its own; a project inside another is the one a folder in it belongs to. */
function entryFor(registry: Registry, cwd: string): ProjectEntry | undefined {
  const real = realOrSelf(cwd);
  const narrator = narratorOwner(registry, real);
  if (narrator) return narrator;
  return registry.projects
    .filter((p) => isInside(real, p.cwd))
    .reduce<ProjectEntry | undefined>((best, p) => (!best || p.cwd.length > best.cwd.length ? p : best), undefined);
}

/** Finds the registered project that contains cwd, and reads its home. */
export function findProject(registry: Registry, cwd: string): ProjectMatch | null {
  const entry = entryFor(registry, cwd);
  return entry ? { entry, root: entry.cwd, ...readProjectFiles(registry, entry) } : null;
}

/** The home of the project registered at `root`; null for a root no project is registered at, and for one whose home another project's name would share. */
export function projectHomeOf(root: string): string | null {
  try {
    if (!loadRegistry()) return null;
  } catch {
    // a registry caught mid-write keeps the homes read before it
  }
  return cached?.homes.get(root) ?? null;
}

/** The one line of a file git writes for a worktree; null where there is none, it is no plain file, is longer than GIT_FILE_BYTES or holds more than one line. */
function gitLine(file: string): string | null {
  let text: string | null;
  try {
    text = readBounded(file, GIT_FILE_BYTES);
  } catch {
    return null;
  }
  const line = text?.replace(/\r?\n$/, "");
  return line && !/[\r\n]/.test(line) ? line : null;
}

/** The same place in the main checkout of the linked git worktree a folder lies in; null for a folder in none. */
export function inMainCheckout(cwd: string): string | null {
  const real = realOrSelf(cwd);
  let dir = real;
  for (let i = 0; i < 64; i += 1) {
    const dotGit = join(dir, ".git");
    if (existsSync(dotGit)) {
      try {
        const named = /^gitdir:\s*(.+)$/.exec(gitLine(dotGit) ?? "")?.[1]?.trim();
        if (!named) return null;
        const own = realPath(resolve(dir, named));
        const listed = gitLine(join(own, "commondir"));
        const common = listed ? realPath(resolve(own, listed.trim())) : null;
        // git keeps a worktree's own folder in the worktrees folder of the repository it names: one elsewhere was written by hand
        if (!common || basename(common) !== ".git" || !samePath(dirname(own), join(common, "worktrees"))) return null;
        // git keeps, for each worktree it made, the path of that worktree's .git file: a folder it does not name back is no worktree of it
        const back = gitLine(join(own, "gitdir"))?.trim();
        if (!back || !samePath(realOrSelf(dirname(resolve(own, back))), dir)) return null;
        return join(dirname(common), relative(dir, real));
      } catch {
        return null;
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/** What `find` finds at a folder, or else at the same place in the main checkout of the git worktree it lies in, and the root the seat works in: a seat's start and its record find its project by this one rule. */
export function atOrMain<T extends { root: string }>(
  cwd: string,
  find: (folder: string) => T | null,
): (T & { here: string }) | null {
  const own = find(cwd);
  if (own) return { ...own, here: own.root };
  const main = inMainCheckout(cwd);
  const found = main ? find(main) : null;
  return found ? { ...found, here: cwd } : null;
}

/** The root of the registered project a folder lies in, or of the one its git worktree's main checkout lies in; null in open mode. */
export function projectRootOf(cwd: string): string | null {
  const registry = loadRegistry();
  if (!registry) return null;
  return (
    atOrMain(cwd, (folder) => {
      const entry = entryFor(registry, folder);
      return entry ? { root: entry.cwd } : null;
    })?.root ?? null
  );
}

/** The skills of a role that a law names in backticks. */
function lawSkills(law: string | null, roleSkills: readonly string[]): string[] {
  return roleSkills.filter((skill) => (law ?? "").includes(`\`${skill}\``));
}

/** A project seat's block: project, its home in the room home, law, and its own skills the law names; `presets` are the presets the law opens with; `plain` for a seat told nothing of the room, which is not told of the home. */
export function projectBlock(
  name: string,
  root: string,
  home: string,
  law: string | null,
  roleSkills: string[] = [],
  plain = false,
  presets: readonly LawPreset[] = [],
): string {
  const lines = [
    "# Project",
    `Project: ${name}`,
    `Root: ${root}`,
    ...(plain ? [] : [`Home: ${home} (the project's files the room keeps: law, long review reports)`]),
    plain
      ? "Work in this project only."
      : "You belong to this project only. Do not read, edit, or message agents of any other project.",
  ];
  lines.push(
    "",
    plain
      ? "## Law"
      : `## Law (from ${presets.length ? `the presets ${presets.map((preset) => preset.id).join(", ")}, then ` : ""}${homeFile(home, "law")})`,
    law ?? "No law recorded for this project yet.",
  );
  const named = lawSkills(law, roleSkills);
  if (named.length)
    lines.push(
      "",
      `${plain ? "Skills" : "Skills of your seat"} this law names: ${named.map((skill) => `\`${skill}\``).join(", ")}. Load each before your first edit.`,
    );
  return lines.join("\n");
}
