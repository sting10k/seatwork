import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { beyondRoom, missingSeats, projectModels } from "./models";
import {
  dropSwitchesCache,
  homeFile,
  folded,
  loadRegistry,
  OWN,
  projectHome,
  PROJECTS_MOST,
  readRegistryFile,
  readSettings,
  roomProjectDir,
  switchesOf,
  settingsFault,
  twinFault,
  writeRegistryFile,
  type OwnSwitches,
  type ProjectEntry,
} from "./registry";
import { ROOM_VALUE, type ProjectSwitches, type SwitchChoices } from "../../shared/project-switches";
import { rolesWhere } from "../../shared/workflow";
import { isObject } from "../../shared/json";
import { isInside, realOrSelf, samePath } from "../files";
import { enabledSeats } from "./seats";
import { availableLawPresets, lawPresetIds, lawPresets, lawPresetsFault } from "./packs";

/** Registering projects with the room: the registry, and in each project's home its project.json, law, law presets and own model table. */

/** The projects the app knows, by name and folder. */
type ProjectList = () => Promise<{ name: string; path: string }[]>;

const enabledProviders = () => enabledSeats().map((seat) => seat.provider);

/** The app's projects, without the room's own. */
async function appProjects(list: ProjectList) {
  const own = roomProjectDir();
  return (await list()).map((p) => ({ name: p.name, path: realOrSelf(p.path) })).filter((p) => !samePath(p.path, own));
}

/** The project of the app a registration's `path` names, by folder or by its name there; undefined for none, or the room's own. */
export async function appProjectOf(
  list: ProjectList,
  path: string,
): Promise<{ name: string; path: string } | undefined> {
  const wanted = realOrSelf(path.trim());
  return (await appProjects(list)).find((p) => samePath(p.path, wanted) || p.name === path.trim());
}

/** A registry name: lower-case letters, digits and dashes, as it names the project's home. */
function slug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Writes a project's project.json atomically, its home made first, and has its switches read again from it. */
function writeSettings(home: string, content: Record<string, unknown>): void {
  mkdirSync(home, { recursive: true });
  const file = homeFile(home, "settings");
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(content, null, 2)}\n`);
  renameSync(tmp, file);
  dropSwitchesCache(file);
}

/** The home of a registered project; throws for a name that cannot be a folder's. */
function homeOf(name: string): string {
  const home = projectHome(name);
  if (!home) throw new Error(`the project name ${JSON.stringify(name.slice(0, 100))} cannot name a folder; rename it`);
  return home;
}

/** The projects of the registry file as written. */
function registryEntries(raw: Record<string, unknown>): ProjectEntry[] {
  return (Array.isArray(raw.projects) ? raw.projects : []) as ProjectEntry[];
}

/** Writes a project's own model table, or takes it out; returns the seats set up for it, and whether it names a model the room's table does not; the table is checked before it is written, since one naming a seat the room lacks would refuse every seat, and project.json is read again after the seats are set up, so a write made meanwhile stays. */
async function writeModels(
  home: string,
  models: unknown,
  setUpSeats: (providers: string[]) => Promise<void>,
): Promise<{ added: string[]; beyond: boolean }> {
  if (noTable(models)) {
    const content = readSettings(home);
    delete content.models;
    writeSettings(home, content);
    return { added: [], beyond: false };
  }
  const added = missingSeats(models, enabledProviders(), "models");
  if (added.length) await setUpSeats(added);
  const table = projectModels(models, enabledProviders(), "models");
  const content = readSettings(home);
  writeSettings(home, { ...content, models });
  return { added, beyond: beyondRoom(table).length > 0 };
}

/** Whether `models` takes a project's own table out: null, or an object with no key. */
function noTable(models: unknown): boolean {
  return (
    models === null ||
    (typeof models === "object" && !Array.isArray(models) && Object.keys(models as object).length === 0)
  );
}

/** The own model table of each registered project that has one, with the file it is in; one that cannot be read is left out, as the setup screen names it. */
export function ownTables(): { file: string; models: unknown }[] {
  let projects: ProjectEntry[];
  try {
    projects = loadRegistry()?.projects ?? [];
  } catch {
    return [];
  }
  return projects.flatMap(({ name }) => {
    try {
      const home = homeOf(name);
      const { models } = readSettings(home);
      return models === undefined ? [] : [{ file: homeFile(home, "settings"), models }];
    } catch {
      return [];
    }
  });
}

/** A registered project as the setup screen lists it; `file` is the project.json in its home that holds its own table, switches and law presets, `lawPresets` those it names, installed or not. */
interface ProjectTable {
  name: string;
  root: string;
  file: string;
  own: boolean;
  models: Record<string, unknown>;
  switches: ProjectSwitches;
  lawPresets: string[];
  error: string | null;
}

/** The room's switches a project's settings give, flat, those of a shape the room reads. */
function flatSwitches(settings: Record<string, unknown>): ProjectSwitches {
  const own = switchesOf(settings);
  const flat = {
    timeline: own.timeline?.mode,
    acceptance: own.acceptance?.mode,
    knowledge: own.knowledge?.mode,
    decisions: own.decisions?.mode,
  };
  return Object.fromEntries(Object.entries(flat).filter(([, value]) => value !== undefined));
}

/** Every registered project with the model table, switches and law presets of its own, if it has them, and what to fix where they cannot be read. */
export function projectTables(): ProjectTable[] {
  const providers = enabledProviders();
  const registry = loadRegistry();
  return (registry?.projects ?? []).map((entry): ProjectTable => {
    const { name, cwd: root } = entry;
    const twin = twinFault(registry!, entry);
    if (twin)
      return { name, root, file: "project.json", own: false, models: {}, switches: {}, lawPresets: [], error: twin };
    let settings: Record<string, unknown>;
    let file = "project.json";
    try {
      const home = homeOf(name);
      file = homeFile(home, "settings");
      settings = readSettings(home);
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      const unread = `${file} cannot be read: ${why}`;
      return { name, root, file, own: true, models: {}, switches: {}, lawPresets: [], error: unread };
    }
    const { models } = settings;
    let error: string | null = null;
    try {
      projectModels(models, providers, file);
    } catch (thrown) {
      error = thrown instanceof Error ? thrown.message : String(thrown);
    }
    error ??= settingsFault(settings, file);
    const table = typeof models === "object" && models !== null && !Array.isArray(models) ? models : {};
    return {
      name,
      root,
      file,
      own: models !== undefined,
      models: table as Record<string, unknown>,
      switches: flatSwitches(settings),
      lawPresets: lawPresetIds(settings),
      error,
    };
  });
}

/** What a write of a project's settings changed that the running room follows: its model table, its timeline's mode, its law presets, and its knowledge and decisions switches before and after, from which the room tells whether either turned. */
export interface SettingsChanged {
  models: boolean;
  timeline: boolean;
  lawPresets: boolean;
  beforeKnowledge: OwnSwitches["knowledge"];
  afterKnowledge: OwnSwitches["knowledge"];
  beforeDecisions: OwnSwitches["decisions"];
  afterDecisions: OwnSwitches["decisions"];
}

/** A project's settings naming these law presets, none where the list is empty; as they are where none is given. */
function withPresets(settings: Record<string, unknown>, ids: readonly string[] | undefined): Record<string, unknown> {
  if (ids === undefined) return settings;
  const { lawPresets: _was, ...rest } = settings;
  return ids.length ? { ...rest, lawPresets: ids } : rest;
}

/** A project's settings with the screen's choices laid in: its own table, or none, and the switches and law presets given, those not given left as they are. */
function withChoices(
  settings: Record<string, unknown>,
  models: Record<string, unknown> | null,
  switches: OwnWords | undefined,
  presets: readonly string[] | undefined,
): Record<string, unknown> {
  const laid = { ...withPresets(switches ? withOwn(settings, switches) : settings, presets) };
  if (noTable(models)) delete laid.models;
  else laid.models = models;
  return laid;
}

/** The setup screen's way to a project's own table, switches and law presets, written into its project.json or taken out of it: every check is made before a seat is set up for the table, and the file is read again after, so a write made meanwhile stays; the answer says what changed. */
export async function writeProjectModels(
  name: string,
  models: Record<string, unknown> | null,
  setUpSeats: (providers: string[]) => Promise<void>,
  switches?: OwnWords,
  presets?: readonly string[],
): Promise<{ own: boolean; seats: string[]; root: string; changed: SettingsChanged }> {
  const registry = loadRegistry();
  const entry = registry?.projects.find((project) => project.name === name);
  if (!registry || !entry) throw new Error(`${name} is not a registered project`);
  const twin = twinFault(registry, entry);
  if (twin) throw new Error(twin);
  const home = homeOf(entry.name);
  const file = homeFile(home, "settings");
  const fault = settingsFault(withChoices(readSettings(home), models, switches, presets), file);
  if (fault) throw new Error(fault);
  const none = noTable(models);
  const added = none ? [] : missingSeats(models, enabledProviders(), "models");
  if (added.length) await setUpSeats(added);
  const table = none ? null : projectModels(models, enabledProviders(), "models");
  const before = readSettings(home);
  const next = withChoices(before, models, switches, presets);
  const late = settingsFault(next, file);
  if (late) throw new Error(late);
  writeSettings(home, next);
  // a model the room's table does not name joins its seat's list in Paseo as the room's seats are set up again with this table
  if (table && beyondRoom(table).length > 0) await setUpSeats([]);
  const [was, now] = [switchesOf(before), switchesOf(next)];
  return {
    own: next.models !== undefined,
    seats: added,
    root: entry.cwd,
    changed: {
      models:
        (before.models !== undefined) !== (next.models !== undefined) ||
        JSON.stringify(before.models ?? null) !== JSON.stringify(next.models ?? null),
      timeline: was.timeline?.mode !== now.timeline?.mode,
      lawPresets: lawPresetIds(before).join() !== lawPresetIds(next).join(),
      beforeKnowledge: was.knowledge,
      afterKnowledge: now.knowledge,
      beforeDecisions: was.decisions,
      afterDecisions: now.decisions,
    },
  };
}

/** "default" or "custom", and the seats of one model the table in a project's home names, and the room's switches and the law presets its own settings give, a preset not installed marked so; `default` for a project with no home. */
function modelsLine(home: string | null): string {
  try {
    const marker = home ? readSettings(home) : {};
    const models = projectModels(marker.models, enabledProviders(), home ? homeFile(home, "settings") : "project.json");
    const seats = rolesWhere((role) => role.models === "one" && role.home !== "room").flatMap((role) => {
      const seat = models.seats[role];
      return seat ? [`${role}: ${seat.provider} thinking ${seat.thinking}`] : [];
    });
    const switches = Object.entries(flatSwitches(marker)).map(([key, value]) => `${key}: ${value}`);
    const ids = lawPresetIds(marker);
    const installed = new Set(lawPresets(ids).map((preset) => preset.id));
    const named = ids.map((id) => (installed.has(id) ? id : `${id} (not installed)`));
    const presets = named.length ? [`lawPresets: ${named.join(", ")}`] : [];
    return [`models: ${marker.models === undefined ? "default" : "custom"}`, ...seats, ...switches, ...presets].join(
      " | ",
    );
  } catch (error) {
    return `models: INVALID (${error instanceof Error ? error.message : String(error)})`;
  }
}

/** Whether a project's home holds a law: its own, or presets its settings name. */
const hasLaw = (home: string): boolean =>
  existsSync(homeFile(home, "law")) || lawPresetIds(readSettings(home)).length > 0;

/** Every project of the app with what the room knows about it, one line each, then the law presets installed, if any. */
export async function describeProjects(list: ProjectList): Promise<string> {
  const registry = loadRegistry();
  const projects = await appProjects(list);
  if (projects.length === 0)
    return "Paseo has no project besides the room's own: a workspace on a folder adds it to Paseo as a project.";
  const presets = availableLawPresets().map(({ id, description }) => `${id}: ${description}`);
  return [
    ...projects.map((p) => {
      const entry = registry?.projects.find((e) => samePath(e.cwd, p.path));
      const name = entry?.name ?? slug(p.name);
      // an unregistered project's home is the one it left, unless another project holds its name now
      const home = entry || !registry?.projects.some((e) => folded(e.name) === folded(name)) ? projectHome(name) : null;
      const law = home && hasLaw(home) ? "yes" : "no";
      return `${entry ? `registered as ${entry.name}` : "NOT registered"} | ${p.name} | ${p.path} | law: ${law} | ${modelsLine(home)}`;
    }),
    ...(presets.length ? ["Law presets a project may take (`lawPresets`):", ...presets] : []),
  ].join("\n");
}

/** Refuses a project whose name another holds, case aside, that is listed under another name, or that the registry has no room for; returns its own entry, if any. */
function claimOf(entries: readonly ProjectEntry[], name: string, path: string): { known: ProjectEntry | undefined } {
  const clash = entries.find((e) => folded(e.name) === folded(name) && !samePath(realOrSelf(e.cwd), path));
  if (clash) throw new Error(`the name ${name} already belongs to ${clash.cwd}; give another name`);
  const known = entries.find((e) => samePath(realOrSelf(e.cwd), path));
  if (known && known.name !== name) throw new Error(`${path} is already registered as ${known.name}`);
  if (!known && entries.length >= PROJECTS_MOST)
    throw new Error(`the room reads at most ${PROJECTS_MOST} projects; unregister one first`);
  return { known };
}

/** The words HQ or the screen gives for a project's own switches. */
export type OwnWords = SwitchChoices;

/** Where each word goes in a project's settings: the section and key of the room's policy it replaces. */
const OWN_WORDS = [
  { word: "timeline", section: "timeline", key: "mode" },
  { word: "acceptance", section: "acceptance", key: "mode" },
  { word: "knowledge", section: "knowledge", key: "mode" },
  { word: "decisions", section: "decisions", key: "mode" },
] as const;

/** A project's settings with the words given laid in: a value set in its section, `room` taking it out, a key of a section given that the room does not read dropped, and a section left empty taken out; throws for a word the key does not take. */
function withOwn(settings: Record<string, unknown>, words: OwnWords): Record<string, unknown> {
  const laid = { ...settings };
  for (const { word, section, key } of OWN_WORDS) {
    const given: unknown = words[word];
    if (given === undefined) continue;
    const takes = OWN[section][key];
    if (given !== ROOM_VALUE && !takes.includes(given as string))
      throw new Error(
        `${word} takes ${[...takes, ROOM_VALUE].map((one) => `"${one}"`).join(", ")}, not ${JSON.stringify(given)?.slice(0, 60)}`,
      );
    const was = isObject(laid[section]) ? laid[section] : {};
    const own = Object.fromEntries(
      Object.entries(was).filter(([name, value]) => OWN[section][name]?.includes(value as string)),
    );
    if (given === ROOM_VALUE) delete own[key];
    else own[key] = given;
    if (Object.keys(own).length) laid[section] = own;
    else delete laid[section];
  }
  return laid;
}

/** Registers a project the app knows (its home's project.json, law, law presets, own table and switches, then its registry line), repeatably, `registered` told its root once it is in the registry; a name clash is refused before anything is written, and the registry is read and written in one step so concurrent registrations all stay; the answer says whether this registration turned the project guard on, which the registry's first write does. */
export async function registerProject(
  list: ProjectList,
  args: { path: string; name?: string; law?: string; lawPresets?: string[]; models?: unknown } & OwnWords,
  setUpSeats: (providers: string[]) => Promise<void>,
  registered?: (root: string) => Promise<void>,
): Promise<string> {
  const unfit = args.lawPresets === undefined ? null : lawPresetsFault(args.lawPresets, "`lawPresets`");
  if (unfit) throw new Error(unfit);
  const project = await appProjectOf(list, args.path);
  if (!project)
    throw new Error(`${args.path} names no project in Paseo (or is the room's own): give its folder's absolute path`);
  const name = slug(args.name?.trim() || project.name);
  if (!name) throw new Error("give a name made of letters, digits or dashes");
  const home = projectHome(name);
  if (!home) throw new Error("give a name of at most 100 letters, digits or dashes");
  claimOf(registryEntries(readRegistryFile()), name, project.path);

  const { added, beyond } =
    args.models !== undefined ? await writeModels(home, args.models, setUpSeats) : { added: [], beyond: false };
  if (args.lawPresets !== undefined || OWN_WORDS.some(({ word }) => args[word] !== undefined))
    writeSettings(home, withPresets(withOwn(readSettings(home), args), args.lawPresets));
  if (!existsSync(homeFile(home, "settings"))) writeSettings(home, {});
  const law = args.law?.trim();
  if (law) writeFileSync(homeFile(home, "law"), `${law}\n`);
  const guarded = loadRegistry() !== null;
  const raw = readRegistryFile();
  const { known } = claimOf(registryEntries(raw), name, project.path);
  if (!known) writeRegistryFile({ ...raw, projects: [...registryEntries(raw), { name, cwd: project.path }] });
  // set up again once the project is registered, since setup reads the tables of the registered projects
  if (beyond) await setUpSeats([]);
  await registered?.(project.path);
  const seats = added.length ? ` Seats set up for this table: ${added.join(", ")}.` : "";
  const lawLine = hasLaw(home)
    ? "Its law is in place."
    : `Still missing: law (${homeFile(home, "law")}: give \`law\`).`;
  const guard = guarded
    ? "The room's project guard was on already."
    : "This registration turned the room's project guard on: from now on, project seats start only inside registered projects.";
  return `${known ? "already registered" : "registered"}: ${name} at ${project.path}, its home ${home}. ${modelsLine(home)}.${seats} ${lawLine} ${guard}`;
}

/** Takes a project out of the registry, refused while a seat of it is open; the file is read and written after the open seats are asked, then `left` is told the project's root, as the room resolves it, and name, and what it says is added. */
export async function unregisterProject(
  project: string,
  openSeats: () => Promise<{ title: string; cwd: string }[]>,
  left: (root: string, name: string) => Promise<string>,
): Promise<string> {
  const wanted = project.trim();
  const entry = registryEntries(readRegistryFile()).find(
    (e) => folded(e.name) === folded(wanted) || samePath(realOrSelf(e.cwd), realOrSelf(wanted)),
  );
  if (!wanted || !entry) throw new Error(`${project} is not a registered project (seatwork_projects lists them)`);
  const root = realOrSelf(entry.cwd);
  const open = (await openSeats()).filter((seat) => isInside(realOrSelf(seat.cwd), root));
  if (open.length)
    throw new Error(
      `${open.length} seat${open.length === 1 ? "" : "s"} of ${entry.name} ${open.length === 1 ? "is" : "are"} still open (${open
        .slice(0, 3)
        .map((seat) => seat.title)
        .join(", ")}${open.length > 3 ? ", …" : ""}); archive ${open.length === 1 ? "it" : "them"} first`,
    );
  const raw = readRegistryFile();
  const rest = registryEntries(raw).filter((e) => !(e.name === entry.name && e.cwd === entry.cwd));
  writeRegistryFile({ ...raw, projects: rest });
  const after = await left(root, entry.name);
  return `unregistered: ${entry.name} at ${root}. Its home stays as it is${projectHome(entry.name) ? ` (${projectHome(entry.name)})` : ""}, and seatwork_register_project brings it back. Registered now: ${rest.map((e) => e.name).join(", ") || "no project, so no project seat can start"}.${after}`;
}
