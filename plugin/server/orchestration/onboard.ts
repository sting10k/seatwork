import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { beyondRoom, missingSeats, projectModels } from "./models";
import {
  homeFile,
  folded,
  loadRegistry,
  projectHome,
  PROJECTS_MOST,
  readRegistryFile,
  readSettings,
  realOrSelf,
  roomProjectDir,
  ROOM_VALUE,
  switchesOf,
  writeRegistryFile,
  type OnOff,
  type ProjectEntry,
  type TimelineMode,
} from "./registry";
import { rolesWhere } from "../../shared/workflow";
import { isObject } from "../../shared/json";
import { isInside, samePath } from "../files";
import { enabledSeats } from "./seats";

/** Registering projects with the room: the registry, and in each project's home its project.json, law and own model table. */

/** The projects the app knows, by name and folder. */
type ProjectList = () => Promise<{ name: string; path: string }[]>;

const enabledProviders = () => enabledSeats().map((seat) => seat.provider);

/** The app's projects, without the room's own. */
async function appProjects(list: ProjectList) {
  const own = roomProjectDir();
  return (await list()).map((p) => ({ name: p.name, path: realOrSelf(p.path) })).filter((p) => !samePath(p.path, own));
}

/** A registry name: lower-case letters, digits and dashes, as it names the project's home. */
function slug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Writes a project's project.json, its home made first. */
function writeSettings(home: string, content: Record<string, unknown>): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(homeFile(home, "settings"), `${JSON.stringify(content, null, 2)}\n`);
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

/** Writes a project's own model table, or takes it out; returns the seats set up for it, and whether it names a model the room's table does not; the table is checked before it is written, since one naming a seat the room lacks would refuse every seat. */
async function writeModels(
  home: string,
  models: unknown,
  setUpSeats: (providers: string[]) => Promise<void>,
): Promise<{ added: string[]; beyond: boolean }> {
  const content = readSettings(home);
  const none =
    models === null ||
    (typeof models === "object" && !Array.isArray(models) && Object.keys(models as object).length === 0);
  if (none) {
    delete content.models;
    writeSettings(home, content);
    return { added: [], beyond: false };
  }
  const added = missingSeats(models, enabledProviders(), "models");
  if (added.length) await setUpSeats(added);
  const table = projectModels(models, enabledProviders(), "models");
  writeSettings(home, { ...content, models });
  return { added, beyond: beyondRoom(table).length > 0 };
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

/** A registered project as the setup screen lists it; `file` is the project.json in its home that holds its own table. */
interface ProjectTable {
  name: string;
  root: string;
  file: string;
  own: boolean;
  models: Record<string, unknown>;
  error: string | null;
}

/** Every registered project with the model table of its own, if it has one. */
export function projectTables(): ProjectTable[] {
  const providers = enabledProviders();
  return (loadRegistry()?.projects ?? []).map(({ name, cwd: root }): ProjectTable => {
    let models: unknown;
    let file = "project.json";
    try {
      const home = homeOf(name);
      file = homeFile(home, "settings");
      models = readSettings(home).models;
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      return { name, root, file, own: true, models: {}, error: `${file} cannot be read: ${why}` };
    }
    let error: string | null = null;
    try {
      projectModels(models, providers, file);
    } catch (thrown) {
      error = thrown instanceof Error ? thrown.message : String(thrown);
    }
    const table = typeof models === "object" && models !== null && !Array.isArray(models) ? models : {};
    return { name, root, file, own: models !== undefined, models: table as Record<string, unknown>, error };
  });
}

/** The setup screen's way to a project's own table: written into its project.json, or taken out of it. */
export async function writeProjectModels(
  name: string,
  models: Record<string, unknown> | null,
  setUpSeats: (providers: string[]) => Promise<void>,
): Promise<{ own: boolean; seats: string[] }> {
  const entry = loadRegistry()?.projects.find((project) => project.name === name);
  if (!entry) throw new Error(`${name} is not a registered project`);
  const home = homeOf(entry.name);
  const { added, beyond } = await writeModels(home, models, setUpSeats);
  // a model the room's table does not name joins its seat's list in Paseo as the room's seats are set up again with this table
  if (beyond) await setUpSeats([]);
  return { own: readSettings(home).models !== undefined, seats: added };
}

/** "default" or "custom", and the seats of one model the table in a project's home names, and the room's switches its own settings give; `default` for a project with no home. */
function modelsLine(home: string | null): string {
  try {
    const marker = home ? readSettings(home) : {};
    const models = projectModels(marker.models, enabledProviders(), home ? homeFile(home, "settings") : "project.json");
    const seats = rolesWhere((role) => role.models === "one" && role.home !== "room").flatMap((role) => {
      const seat = models.seats[role];
      return seat ? [`${role}: ${seat.provider} thinking ${seat.thinking}`] : [];
    });
    const own = switchesOf(marker);
    const switches = Object.entries({
      timeline: own.timeline?.mode,
      acceptance: own.acceptance?.mode,
      knowledge: own.knowledge?.mode,
      decisions: own.knowledge?.decisions,
    }).flatMap(([key, value]) => (value ? [`${key}: ${value}`] : []));
    return [`models: ${marker.models === undefined ? "default" : "custom"}`, ...seats, ...switches].join(" | ");
  } catch (error) {
    return `models: INVALID (${error instanceof Error ? error.message : String(error)})`;
  }
}

/** Every project of the app with what the room knows about it, one line each. */
export async function describeProjects(list: ProjectList): Promise<string> {
  const registry = loadRegistry();
  const projects = await appProjects(list);
  if (projects.length === 0)
    return "Paseo has no project besides the room's own: a workspace on a folder adds it to Paseo as a project.";
  return projects
    .map((p) => {
      const entry = registry?.projects.find((e) => samePath(e.cwd, p.path));
      const name = entry?.name ?? slug(p.name);
      // an unregistered project's home is the one it left, unless another project holds its name now
      const home = entry || !registry?.projects.some((e) => e.name === name) ? projectHome(name) : null;
      const law = home && existsSync(homeFile(home, "law")) ? "yes" : "no";
      return `${entry ? `registered as ${entry.name}` : "NOT registered"} | ${p.name} | ${p.path} | law: ${law} | ${modelsLine(home)}`;
    })
    .join("\n");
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

/** The words HQ gives for a project's own switches: each a value of the room's key, or `room` for the room's again. */
export interface OwnWords {
  timeline?: TimelineMode | typeof ROOM_VALUE;
  acceptance?: OnOff | typeof ROOM_VALUE;
  knowledge?: OnOff | typeof ROOM_VALUE;
  decisions?: OnOff | typeof ROOM_VALUE;
}

/** Where each word goes in a project's settings: the section and key of the room's policy it replaces. */
const OWN_WORDS = [
  { word: "timeline", section: "timeline", key: "mode" },
  { word: "acceptance", section: "acceptance", key: "mode" },
  { word: "knowledge", section: "knowledge", key: "mode" },
  { word: "decisions", section: "knowledge", key: "decisions" },
] as const;

/** A project's settings with the words given laid in: a value set in its section, `room` taking it out, and a section left empty taken out. */
function withOwn(settings: Record<string, unknown>, words: OwnWords): Record<string, unknown> {
  const laid = { ...settings };
  for (const { word, section, key } of OWN_WORDS) {
    const given = words[word];
    if (given === undefined) continue;
    const own = { ...(isObject(laid[section]) ? laid[section] : {}) };
    if (given === ROOM_VALUE) delete own[key];
    else own[key] = given;
    if (Object.keys(own).length) laid[section] = own;
    else delete laid[section];
  }
  return laid;
}

/** Registers a project the app knows (its home's project.json, law, own table and switches, then its registry line), repeatably; a name clash is refused before anything is written, and the registry is read and written in one step so concurrent registrations all stay; the answer says whether this registration turned the project guard on, which the registry's first write does. */
export async function registerProject(
  list: ProjectList,
  args: { path: string; name?: string; law?: string; models?: unknown } & OwnWords,
  setUpSeats: (providers: string[]) => Promise<void>,
): Promise<string> {
  const wanted = realOrSelf(args.path.trim());
  const project = (await appProjects(list)).find((p) => samePath(p.path, wanted) || p.name === args.path.trim());
  if (!project)
    throw new Error(`${args.path} names no project in Paseo (or is the room's own): give its folder's absolute path`);
  const name = slug(args.name?.trim() || project.name);
  if (!name) throw new Error("give a name made of letters, digits or dashes");
  const home = projectHome(name);
  if (!home) throw new Error("give a name of at most 100 letters, digits or dashes");
  claimOf(registryEntries(readRegistryFile()), name, project.path);

  const { added, beyond } =
    args.models !== undefined ? await writeModels(home, args.models, setUpSeats) : { added: [], beyond: false };
  if (OWN_WORDS.some(({ word }) => args[word] !== undefined)) writeSettings(home, withOwn(readSettings(home), args));
  if (!existsSync(homeFile(home, "settings"))) writeSettings(home, {});
  const law = args.law?.trim();
  if (law) writeFileSync(homeFile(home, "law"), `${law}\n`);
  const guarded = loadRegistry() !== null;
  const raw = readRegistryFile();
  const { known } = claimOf(registryEntries(raw), name, project.path);
  if (!known) writeRegistryFile({ ...raw, projects: [...registryEntries(raw), { name, cwd: project.path }] });
  // set up again once the project is registered, since setup reads the tables of the registered projects
  if (beyond) await setUpSeats([]);
  const seats = added.length ? ` Seats set up for this table: ${added.join(", ")}.` : "";
  const lawLine = existsSync(homeFile(home, "law"))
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
  left: (root: string, name: string) => Promise<string> = async () => "",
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
