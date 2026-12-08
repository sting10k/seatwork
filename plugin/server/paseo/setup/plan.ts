import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import {
  allowed,
  checkModels,
  layModels,
  layProjectModels,
  modeOf,
  tiersOf,
  type Models,
} from "../../orchestration/models";
import { PASEO_HOME } from "../../paths";
import { claudeDisallowed, type RuntimePolicy } from "../../policy";
import { cliOf, HARNESSES, parseSeat, type BuiltIn, type Harness, type Seat } from "../../orchestration/seats";
import { acpCommand, acpHome, acpModels, acpRefusal } from "../../orchestration/runtimes";
import { ACP_AGENTS, acpAgent, capabilitiesOf, shownOf } from "../../../shared/harness";
import { claudeRoomPlugins } from "../../orchestration/runtimes";
import { ownTables } from "../../orchestration/onboard";
import { toolNamesOf } from "../../room/tool-table";
import PASEO_TOOLS from "../../../shared/paseo-tools.json";
import TOOLLESS from "../../../shared/toolless.json";
import { toollessRow } from "../../../shared/toolless";
import SECRETS from "../../../shared/secrets.json";
import { ROLES, toolless, traits } from "../../../shared/workflow";
import { keptChanges, layOver, putBackRequired } from "./policy-changes";
import { parseJson } from "../../persisted";
import { ON_OFF, TIMELINE_MODES, type ProjectSwitches } from "../../../shared/project-switches";

/** This machine's own choices, kept in ROOM_HOME/setup.json and never in the repo; the room's own seat is in `models` like any seat. */
export interface Setup {
  seats?: string[];
  models?: Record<string, unknown>;
  notify?: boolean;
  switches?: ProjectSwitches;
  mailPort?: number;
  version?: string;
}

/** One model of a harness, as Paseo's catalog lists it. */
export interface CatalogModel {
  label: string;
  description?: string;
  thinking: string[];
  defaultThinking?: string;
}

/** A harness's live model catalog by model id, or null when it cannot be read. */
export type Catalog = (harness: Harness) => Promise<Record<string, CatalogModel> | null>;

/** The Paseo tools a provider gives its agents: all of them but `disabledTools`, or none when not `enabled`. */
type PaseoTools = { enabled: boolean; disabledTools?: string[] };

/** A seat's provider as Paseo's config holds it; `command` and `modes` only for an ACP agent's, whose `options` carry the fork's S10 session options and whose `modes` the fork's S11 takes; `holdBackgroundCommands` and `holdRunningTools`, the fork's S6 hold on a Codex and on an ACP agent's seat; `allowProviderSwitch`, the fork's S12 guard keeping seats out of in-chat provider switching. */
interface ProviderEntry {
  extends: string;
  label: string;
  description: string;
  command?: string[];
  allowProviderSwitch: boolean;
  paseoTools: PaseoTools;
  env?: Record<string, string>;
  options?: {
    systemPromptMeta?: string;
    extraArgs?: Record<string, string | null>;
    permission?: Record<string, unknown>;
    sandbox_mode?: string;
    web_search?: string;
    features?: { goals?: boolean };
    holdBackgroundCommands?: boolean;
    holdRunningTools?: boolean;
  };
  disallowedTools?: string[];
  models?: Record<string, unknown>[];
  modes?: { id: string; label: string; isDefault?: boolean }[];
}

/** An agent profile as Paseo's config holds it. */
interface Profile {
  id: string;
  name: string;
  provider: string;
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  [key: string]: unknown;
}

/** A profile as paseo/profiles.json writes it: a role; the model table says the rest. */
interface ProfileSpec {
  id: string;
  name: string;
  role: string;
  [key: string]: unknown;
}

/** Everything setting the room up writes, worked out before anything is written; `ownTools` is the Paseo tools of the owner's own agents, by agent CLI. */
export interface RoomPlan {
  seats: Record<string, string[]>;
  providers: Record<string, ProviderEntry>;
  ownTools: Record<string, PaseoTools>;
  profiles: Profile[];
  models: Models;
  policy: Record<string, any>;
  shipped: Record<string, any>;
  warnings: string[];
}

/** A JSON file the plugin ships; a missing one is an error. */
function readJson(file: string): any {
  if (!existsSync(file)) throw new Error(`seatwork: ${file} is missing from the plugin`);
  return parseJson(readFileSync(file, "utf8"));
}

/** setup.json, checked: it may have been edited by hand. */
export function checkSetup(setup: unknown, where: string): Setup {
  if (typeof setup !== "object" || setup === null || Array.isArray(setup))
    throw new Error(`${where} must hold an object`);
  const { seats = [], models, notify, switches, mailPort } = setup as Record<string, unknown>;
  if (!Array.isArray(seats) || !seats.every((seat) => parseSeat(String(seat)))) {
    throw new Error(
      `${where}: "seats" must list <harness>-<role> ids; harnesses are ${HARNESSES.join(", ")}, roles are ${ROLES.join(", ")}`,
    );
  }
  if (models !== undefined && (typeof models !== "object" || models === null || Array.isArray(models)))
    throw new Error(`${where}: "models" must be an object shaped like room/models.json`);
  if (notify !== undefined && typeof notify !== "boolean") throw new Error(`${where}: "notify" must be true or false`);
  if (switches !== undefined) checkSwitches(switches, where);
  if (
    mailPort !== undefined &&
    !(Number.isInteger(mailPort) && (mailPort as number) >= 0 && (mailPort as number) <= 65535)
  )
    throw new Error(`${where}: "mailPort" must be a port number`);
  return setup as Setup;
}

/** The words each of the room's switches takes, by its key in setup.json. */
const SWITCH_WORDS: Record<keyof ProjectSwitches, readonly string[]> = {
  timeline: TIMELINE_MODES,
  acceptance: ON_OFF,
  knowledge: ON_OFF,
  decisions: ON_OFF,
};

/** Refuses switches in setup.json that are not an object of the room's switches, each one of its words. */
function checkSwitches(switches: unknown, where: string): void {
  if (typeof switches !== "object" || switches === null || Array.isArray(switches))
    throw new Error(`${where}: "switches" must be an object of the room's switches`);
  for (const [key, word] of Object.entries(switches)) {
    const words = Object.hasOwn(SWITCH_WORDS, key) ? SWITCH_WORDS[key as keyof ProjectSwitches] : undefined;
    if (!words)
      throw new Error(`${where}: "switches" has no switch ${key}; they are ${Object.keys(SWITCH_WORDS).join(", ")}`);
    if (!words.includes(word as string))
      throw new Error(`${where}: "switches.${key}" takes ${words.map((one) => `"${one}"`).join(", ")}`);
  }
}

/** The room's model table as the plugin ships it. */
export function roomModels(pluginDir: string): Models {
  return readJson(join(pluginDir, "room", "models.json")) as Models;
}

/** The table this machine runs on: the room's, with the machine's own differences, its own seat among them. */
function machineModels(base: Models, setup: Setup): Models {
  return setup.models === undefined
    ? layModels(base, {}, "the model table")
    : layModels(base, setup.models, "this machine's model choices");
}

const splitModel = (entry: string): [provider: string, model: string] => {
  const slash = entry.indexOf("/"); // the model id may hold slashes of its own
  return [entry.slice(0, slash), entry.slice(slash + 1)];
};

/** provider id -> the model ids a table assigns to it, in its order, each with the table that assigned it first. */
type Assigned = Map<string, Map<string, string>>;

/** Adds to `used` the models a table assigns each provider it names, or only those of `providers`; a model already there stays as it was. */
function assign(used: Assigned, models: Models, table: string, providers?: string[]): Assigned {
  for (const entry of Object.values(allowed(models)).flat()) {
    const [provider, model] = splitModel(entry);
    if (providers && !providers.includes(provider)) continue;
    if (!used.has(provider)) used.set(provider, new Map());
    if (!used.get(provider)!.has(model)) used.get(provider)!.set(model, table);
  }
  return used;
}

/** The seat a profile opens, taken from the table so a machine's own choice shows in the profile it uses. */
function profileSeat(models: Models, role: string): { entry: string; thinking: string } | null {
  const seat = models.seats[role];
  if (traits(role).models === "one") return seat ? { entry: seat.provider, thinking: seat.thinking } : null;
  const tiers = tiersOf(models, role)?.tiers ?? {};
  const tier = tiers.default ?? Object.values(tiers)[0];
  return tier ? { entry: tier.providers[0], thinking: tier.thinking } : null;
}

/** A role's part of a model table: its seat's, or its tiers' for a role of tiers. */
const partOf = (models: Models, role: string): Record<string, unknown> =>
  traits(role).models === "one" ? models.seats : models;

/** The seams an ACP agent's profile names that this Paseo does not advertise (`seams`, none for upstream Paseo). */
const lackedSeams = (agent: string, seams: readonly string[] | undefined): string[] =>
  acpAgent(agent)!.seams.filter((id) => !seams?.includes(id));

/** The table laid at the last Apply, where it is one the room reads; null where there is none or it is not. */
function laidTable(file: string): Models | null {
  try {
    return checkModels(parseJson(readFileSync(file, "utf8")) as Models, file);
  } catch {
    return null;
  }
}

/** Gives back, in `models`, each role whose own seat is a seat on an ACP agent the room cannot lay (no program, no sign-in, a seam this Paseo lacks) what it ran on at the last Apply, read from `applied` where the room reads that table, or else the room's own part, so that Apply goes through and the role keeps working until that seat is set up; says so, and names those seats (`unlaid`), which stay chosen, so the screen says what they lack. */
function keepLaidSeats(
  models: Models,
  policy: Pick<RuntimePolicy, "acp">,
  base: Models,
  applied: string,
  seams: readonly string[] | undefined,
): { said: string[]; unlaid: string[] } {
  const said: string[] = [];
  const unlaid: string[] = [];
  const layable = (provider: string) => {
    const agent = parseSeat(provider)?.agent;
    return !agent || (acpRefusal(agent, policy) === null && lackedSeams(agent, seams).length === 0);
  };
  const seatOf = (table: Models, role: string) => {
    const seat = profileSeat(table, role);
    return seat ? splitModel(seat.entry)[0] : null;
  };
  let before: Models | null = null;
  for (const role of ROLES) {
    const provider = seatOf(models, role);
    if (!provider || layable(provider)) continue;
    before ??= laidTable(applied);
    const ran = before ? seatOf(before, role) : null;
    const back = before && ran && layable(ran) ? before : base;
    partOf(models, role)[role] = structuredClone(partOf(back, role)[role]);
    unlaid.push(provider);
    said.push(
      `the ${role} role keeps ${seatOf(models, role)} until ${provider} is set up: see the ${acpAgent(parseSeat(provider)!.agent!)!.label} check on the Seatwork screen`,
    );
  }
  return { said, unlaid };
}

/** paseo/seats.json: the seats every install has, and whether a seat lists only the models the table gives it. */
type Seats = { seats?: Record<string, string[]>; restrictModels?: boolean };
/** paseo/policy.json's Paseo tools: the ones each role may use. */
type Tools = { allow: Record<string, string[]> };

/** The seats the room has: those paseo/seats.json lists, those the model table names, those this machine added. */
function enabledSeats(
  listed: Seats,
  models: Models,
  setup: Setup,
): { seats: Record<string, string[]>; enabled: string[]; used: Assigned } {
  const seats: Record<string, string[]> = {};
  const enabled: string[] = [];
  const known = [...HARNESSES, ...Object.keys(ACP_AGENTS)].join(", ");
  const enable = (cli: string, role: string, where: string) => {
    if (!ROLES.includes(role)) throw new Error(`${where}: unknown role ${role}; roles are ${ROLES.join(", ")}`);
    if (!parseSeat(`${cli}-${role}`)) throw new Error(`${where}: unknown harness ${cli}; harnesses are ${known}`);
    if (enabled.includes(`${cli}-${role}`)) return;
    enabled.push(`${cli}-${role}`);
    (seats[role] ??= []).push(cli);
  };
  for (const [role, harnesses] of Object.entries(listed.seats ?? {}))
    for (const harness of harnesses ?? []) enable(harness, role, "paseo/seats.json");
  const used = assign(new Map(), models, "the model table");
  for (const provider of used.keys()) {
    const seat = parseSeat(provider);
    if (!seat) throw new Error(`the model table names "${provider}", which is not a seat (<harness>-<role>)`);
    enable(cliOf(seat), seat.role, "the model table");
  }
  for (const provider of setup.seats ?? []) {
    const seat = parseSeat(provider);
    if (seat) enable(cliOf(seat), seat.role, "setup.json");
  }
  if (enabled.length === 0) throw new Error("paseo/seats.json: no seats enabled");
  return { seats, enabled, used };
}

/** The models a seat lists in Paseo: those the tables assign it, the room's first and in its order so a seat's own model is its default, as its harness's catalog describes them. */
function modelRows(cat: Record<string, CatalogModel>, assigned: Map<string, string>, id: string, warnings: string[]) {
  const rows: Record<string, unknown>[] = [];
  for (const [model, table] of assigned) {
    const found = cat[model];
    if (!found) {
      warnings.push(`${table} assigns ${model} to ${id} but the ${parseSeat(id)!.harness} catalog has no such model`);
      continue;
    }
    rows.push({
      id: model,
      label: found.label || model,
      ...(found.description ? { description: found.description } : {}),
      ...(found.thinking.length
        ? {
            thinkingOptions: found.thinking.map((t) => ({
              id: t,
              label: t,
              ...(t === found.defaultThinking ? { isDefault: true } : {}),
            })),
          }
        : {}),
    });
  }
  if (rows.length) rows[0].isDefault = true;
  return rows;
}

/** What every provider of a plan is worked out from. */
interface ProviderContext {
  roomHome: string;
  policy: Record<string, any>;
  tools: Tools;
  restrictModels: boolean;
  used: Assigned;
  catalogOf: Catalog;
  warnings: string[];
  seams: readonly string[] | undefined;
}

/** Claude's deny rules for reading a secret: its path in Claude's POSIX form, `//c/Users/…` on Windows, and there its lower-case spelling too, as Windows matches a path in any case. */
export function claudeReadRules(secret: string, platform: NodeJS.Platform = process.platform): string[] {
  const path =
    platform === "win32"
      ? secret.replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)
      : secret;
  const rule = (one: string) => `Read(/${one})`;
  return platform === "win32" && path.toLowerCase() !== path ? [rule(path), rule(path.toLowerCase())] : [rule(path)];
}

/** The Paseo tools a seat of `role` is given: the room's tools come on Paseo's server, so a role with none of them and no Paseo tool allowed is kept off it. */
function paseoToolsOf(role: string, tools: Tools): PaseoTools {
  const allow = tools.allow[role] ?? [];
  return allow.length || toolNamesOf(role).length
    ? { enabled: true, disabledTools: PASEO_TOOLS.tools.filter((tool) => !allow.includes(tool)) }
    : { enabled: false };
}

/** How an ACP agent's seats are started on this machine, as its seats' providers and a reading of its models carry it: its program on the home all its seats share, and its profile's session options for the fork's S10 and S6's hold; or why none starts: this Paseo lacks a seam the profile names, its program is not here, or the home is not signed in, so that nothing of Paseo's starts the program on a home with no login. */
export function acpLaunch(
  agent: string,
  policy: Record<string, any>,
  seams: readonly string[] | undefined,
): { command: string[]; env?: Record<string, string>; options?: ProviderEntry["options"] } | { refused: string } {
  const profile = acpAgent(agent)!;
  const lacked = lackedSeams(agent, seams);
  if (lacked.length)
    return { refused: `this Paseo lacks ${lacked.join(", ")}, which the room's seats on ${profile.label} need` };
  const acp = { acp: { agents: policy.acp?.agents ?? {} } };
  const refused = acpRefusal(agent, acp);
  if (refused) return { refused };
  const options = {
    ...(profile.role.channel === "meta" ? { systemPromptMeta: profile.role.path } : {}),
    ...(profile.holdRunningTools ? { holdRunningTools: true } : {}),
  };
  return {
    command: acpCommand(agent, acp),
    ...(profile.homeEnv ? { env: { [profile.homeEnv]: acpHome(agent) } } : {}),
    ...(Object.keys(options).length ? { options } : {}),
  };
}

/** An ACP agent's seat as a provider of Paseo's generic ACP one: its agent's launch on this machine (acpLaunch), the Paseo tools of its role, and its lists, for the fork's S11, so that no session of it is opened to learn them: the models the tables give it where they restrict it, else this machine's (acpModels), each with the label the agent gave it where this machine read one, and the mode its seats are created in, none where the profile names none; null, with a warning, where it cannot be started (acpLaunch). */
function acpProvider(id: string, seat: Seat, context: ProviderContext): ProviderEntry | null {
  const { policy, tools, restrictModels, used, warnings, seams } = context;
  const agent = seat.agent!;
  const profile = acpAgent(agent)!;
  const launch = acpLaunch(agent, policy, seams);
  if ("refused" in launch) {
    warnings.push(`${id} is not set up: ${launch.refused}`);
    return null;
  }
  const allow = tools.allow[seat.role] ?? [];
  const entry: ProviderEntry = {
    extends: "acp",
    label: `${profile.label} ${traits(seat.role).profile}`,
    description: `${traits(seat.role).profile} seat on ${profile.label}, through Paseo's ACP provider, in the home its seats share (${acpHome(agent)}); Paseo tools: ${allow.join(", ") || "none"}`,
    command: launch.command,
    allowProviderSwitch: false,
    paseoTools: paseoToolsOf(seat.role, tools),
    ...(launch.env ? { env: launch.env } : {}),
    ...(launch.options ? { options: launch.options } : {}),
  };
  const offered = acpModels(agent, { acp: { agents: policy.acp?.agents ?? {} } });
  const labels = new Map(offered.map((model) => [model.id, model.label]));
  const assigned = used.get(id);
  const models =
    restrictModels && assigned?.size
      ? [...assigned.keys()].map((model) => ({ id: model, label: labels.get(model) ?? model }))
      : offered;
  if (models.length) entry.models = models.map((model, at) => ({ ...model, ...(at ? {} : { isDefault: true }) }));
  entry.modes = profile.mode ? [{ id: profile.mode, label: profile.mode, isDefault: true }] : [];
  return entry;
}

/** A seat's provider in Paseo's config: its launch environment, its Paseo tools, its denied tools, its models, and on Claude the room's own plugins kept on. */
async function providerFor(id: string, context: ProviderContext): Promise<ProviderEntry | null> {
  const { roomHome, policy, tools, restrictModels, used, catalogOf, warnings } = context;
  const seat = parseSeat(id)!;
  if (seat.agent) return acpProvider(id, seat, context);
  const role = seat.role;
  const harness = seat.harness as BuiltIn;
  const allow = tools.allow[role] ?? [];
  const launch = policy[harness].launch as {
    env: Record<string, string>;
    extraArgs?: Record<string, string | null>;
    settings?: Record<string, unknown>;
    options?: Record<string, unknown>;
  };
  const runtime = capabilitiesOf(harness)?.userHome ? "" : join(roomHome, "runtimes", harness, role);
  const shown = shownOf(harness)!;
  const entry: ProviderEntry = {
    extends: harness,
    label: `${shown.label} ${traits(role).profile}`,
    description: `${traits(role).profile} seat ${shown.isolation}; Paseo tools: ${allow.join(", ") || "none"}`,
    allowProviderSwitch: false,
    paseoTools: paseoToolsOf(role, tools),
    // the seat's isolation is part of its provider: it holds for a session the plugin did not open
    env: Object.fromEntries(
      Object.entries(launch.env).map(([name, value]) => [name, value.replaceAll("{runtime}", runtime)]),
    ),
  };
  if (launch.extraArgs && Object.keys(launch.extraArgs).length) entry.options = { extraArgs: launch.extraArgs };
  if (launch.options && Object.keys(launch.options).length) entry.options = { ...entry.options, ...launch.options };
  if (harness === "claude") {
    const deniedSkills = ((policy.claude.deniedSkills ?? []) as string[]).map((name) => `Skill(skill:${name})`);
    // Claude's own Read, Grep and Glob meet the daemon's secrets here, in the paths' own case
    const secrets = SECRETS.paseoHome.flatMap((name) => claudeReadRules(posix.join(PASEO_HOME, name)));
    const bare = toolless(role) ? TOOLLESS.claude.disallowedTools : [];
    entry.disallowedTools = [...new Set([...claudeDisallowed(policy, role), ...bare, ...deniedSkills, ...secrets])];
    const plugins = {
      ...(launch.settings?.enabledPlugins as Record<string, boolean>),
      ...claudeRoomPlugins(policy.hook.mode !== "off"),
    };
    // Claude Code's own settings go as its --settings flag, into which Paseo folds its own (fastMode)
    const settings = JSON.stringify({ ...launch.settings, enabledPlugins: plugins });
    entry.options = { ...entry.options, extraArgs: { ...entry.options?.extraArgs, settings } };
  }
  // OpenCode 2 reads permissions from the session, so the policy's travel with the provider too
  if (harness === "opencode" && policy.opencode.runtime.config.permission)
    entry.options = { ...entry.options, permission: policy.opencode.runtime.config.permission };
  // Paseo lays a provider's sandbox over its mode's at each turn; Codex's own tools are off in the seat's home
  const sandbox = toolless(role) ? toollessRow(harness)?.providerOptions : undefined;
  if (sandbox) entry.options = { ...entry.options, ...sandbox };
  // Paseo starts Codex with goals on over the seat's home unless the provider keeps them off
  const featuresOff = [...policy.codex.runtime.featuresOff, ...(toolless(role) ? TOOLLESS.codex.featuresOff : [])];
  if (harness === "codex" && featuresOff.includes("goals"))
    entry.options = { ...entry.options, features: { goals: false } };
  if (capabilitiesOf(harness)?.holdBackgroundCommands)
    entry.options = { ...entry.options, holdBackgroundCommands: true };
  const assigned = used.get(id);
  if (restrictModels && assigned?.size) {
    const cat = await catalogOf(harness);
    if (!cat) warnings.push(`cannot read the ${harness} model catalog from the daemon; ${id} keeps the full list`);
    else {
      const rows = modelRows(cat, assigned, id, warnings);
      if (rows.length) entry.models = rows;
    }
  }
  return entry;
}

/** The agent profiles the screen offers, each on the seat and model the table gives its role. */
async function profilesFor(
  shown: ProfileSpec[],
  models: Models,
  providers: Record<string, ProviderEntry>,
  catalogOf: Catalog,
): Promise<Profile[]> {
  const profiles: Profile[] = [];
  for (const { role, ...rest } of shown) {
    const seat = profileSeat(models, role);
    if (!seat)
      throw new Error(
        `paseo/profiles.json: profile ${rest.id} is for role ${role}, which the model table gives no seat`,
      );
    const [provider, model] = splitModel(seat.entry);
    if (!(provider in providers))
      throw new Error(
        `paseo/profiles.json: profile ${rest.id} uses provider ${provider}, which is not a seat the room sets up`,
      );
    const harness = parseSeat(provider)!.harness;
    const known = (await catalogOf(harness))?.[model];
    // a harness without session modes, or a model without that thinking option, takes no such setting
    const mode = modeOf(models, provider);
    const thinking =
      seat.thinking && seat.thinking !== "default" && (!known || known.thinking.includes(seat.thinking))
        ? seat.thinking
        : undefined;
    profiles.push({
      ...rest,
      provider,
      model,
      ...(mode ? { modeId: mode } : {}),
      ...(thinking ? { thinkingOptionId: thinking } : {}),
    });
  }
  return profiles;
}

/** The policy this machine's room runs on: the plugin's, with the screen's keys and the changes made to the room's policy since the last setup, except a key the room cannot run without; `shipped` is the plugin's, and `warnings` say what was put back. */
export function machinePolicy(
  pluginDir: string,
  roomHome: string,
  setup: Setup,
): { policy: Record<string, any>; shipped: Record<string, any>; warnings: string[] } {
  const policy = readJson(join(pluginDir, "paseo", "policy.json")) as Record<string, any>;
  if (setup.notify !== undefined) policy.owner.notify = setup.notify;
  if (setup.mailPort !== undefined) policy.mail.port = setup.mailPort;
  for (const [key, word] of Object.entries(setup.switches ?? {})) policy[key] = { ...policy[key], mode: word };
  const shipped = structuredClone(policy);
  // the screen speaks for all four switches at once: one it leaves at the shipped value takes back a change made before
  const bySetup = [
    setup.notify !== undefined && "owner.notify",
    setup.mailPort !== undefined && "mail.port",
    ...(setup.switches !== undefined ? Object.keys(SWITCH_WORDS).map((key) => `${key}.mode`) : []),
  ];
  const changes = keptChanges(roomHome).filter((change) => !bySetup.includes(change.path.join(".")));
  return { policy, shipped, warnings: [...layOver(policy, changes), ...putBackRequired(policy, shipped)] };
}

/** Works out the seats, providers, profiles, model table and policy for this machine; writes nothing. */
export async function planRoom(input: {
  pluginDir: string;
  roomHome: string;
  setup: Setup;
  catalog: Catalog;
  seams: readonly string[] | undefined;
}): Promise<RoomPlan> {
  const { pluginDir, roomHome, setup, catalog, seams } = input;
  const seatsFile = readJson(join(pluginDir, "paseo", "seats.json")) as Seats;
  const shown = readJson(join(pluginDir, "paseo", "profiles.json")) as ProfileSpec[];
  const models = machineModels(roomModels(pluginDir), setup);
  const { policy, shipped, warnings } = machinePolicy(pluginDir, roomHome, setup);
  const acp = { acp: { agents: policy.acp?.agents ?? {} } };
  const kept = keepLaidSeats(models, acp, roomModels(pluginDir), join(roomHome, "room", "models.json"), seams);
  warnings.push(...kept.said);
  const { seats, enabled, used } = enabledSeats(seatsFile, models, {
    ...setup,
    seats: [...(setup.seats ?? []), ...kept.unlaid],
  });
  // a model a registered project's own table names joins the list of a seat the room's table restricts; a seat it gives none keeps its harness's whole list
  const restricted = [...used.keys()];
  for (const { file, models: own } of ownTables()) {
    let laid: Models;
    try {
      laid = layProjectModels(models, own, file);
    } catch {
      continue; // the setup screen names what is wrong with it, and its seats refuse to start on it
    }
    assign(used, laid, file, restricted);
  }

  const tools = policy.paseoTools as Tools;
  for (const [role, names] of Object.entries(tools.allow)) {
    const unknown = names.filter((name) => !PASEO_TOOLS.tools.includes(name)).sort();
    if (unknown.length)
      throw new Error(`paseo/policy.json: role ${role} allows unknown Paseo tools: ${unknown.join(", ")}`);
  }

  const catalogs = new Map<Harness, Record<string, CatalogModel> | null>();
  const catalogOf = async (harness: Harness) => {
    if (!catalogs.has(harness)) catalogs.set(harness, await catalog(harness));
    return catalogs.get(harness) ?? null;
  };

  const context: ProviderContext = {
    roomHome,
    policy,
    tools,
    restrictModels: seatsFile.restrictModels ?? true,
    used,
    catalogOf,
    warnings,
    seams,
  };
  const providers: Record<string, ProviderEntry> = {};
  for (const id of enabled) {
    const entry = await providerFor(id, context);
    if (entry) providers[id] = entry;
  }
  const profiles = await profilesFor(shown, models, providers, catalogOf);

  return { seats, providers, profiles, models, policy, shipped, warnings, ownTools: ownAgentTools(policy) };
}

/** The Paseo tools of an agent of the owner's own CLIs, by CLI, when the policy keeps them to those the room's roles use; empty when it leaves them as the owner has them. */
function ownAgentTools(policy: Record<string, any>): Record<string, PaseoTools> {
  if (policy.daemon?.ownAgentTools !== "roles") return {};
  const tools = policy.paseoTools as Tools;
  const used = new Set(Object.values(tools.allow).flat());
  const paseoTools = { enabled: true, disabledTools: PASEO_TOOLS.tools.filter((tool) => !used.has(tool)) };
  return Object.fromEntries(HARNESSES.map((harness) => [harness, paseoTools]));
}
