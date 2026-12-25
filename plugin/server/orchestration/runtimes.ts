import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path, { join } from "node:path";
import PROJECT_CONFIG from "../../shared/project-config.json";
import TOOLLESS from "../../shared/toolless.json";
import { toollessRow } from "../../shared/toolless";
import { ROLES, toolless, unaware } from "../../shared/workflow";
import { answerTools } from "../room/tool-table";
import {
  ACP_DIR,
  CODEX_HOME,
  OPENCODE_CONFIG_HOME,
  PI_HOME,
  ROLE_SKILLS_DIR,
  ROOM_DIR,
  ROOM_HOME,
  RUNTIMES_DIR,
  HOOK_DIR,
  USER_AGENTS_SKILLS,
  USER_HOME,
} from "../paths";
import { loadPolicy, type RuntimePolicy } from "../policy";
import {
  ACP_GATE_FILE,
  acpGateScript,
  acpHookCommand,
  acpHooks,
  codexHooks,
  codexTrust,
  codexWindowsCommand,
  gateScript,
  openCodePlugin,
  piExtension,
} from "../hook/hooks";
import { acpAgent, capabilitiesOf, type AcpAgent } from "../../shared/harness";
import { acpHome, signInLink } from "./acp-files";

export { acpHome, signInLink };
import { findProgram, gitShell } from "../programs";
import { localSkills, localSkillsOf, skillsIn } from "./local-skills";
import { frontMatter } from "./front-matter";
import { packSkills } from "./packs";
import { codexProjectHookTrust, projectSkillFiles, readHead } from "./project-config";
import { isInside, linkTo, realOrSelf, samePath } from "../files";
import { parseJson, renameRetrying } from "../persisted";
import type { TurnEvent } from "../host";
import type { BuiltIn, Harness, Seat } from "./seats";
import { formatToml, keyText, parseToml, type TomlTable } from "../toml";

/** Keeps a seat apart from the user's setup: a home under runtimes/, or launch flags for Claude. */

const RUNTIME_VERSION = 18;
const ROOM_RULES = "seatwork-room.rules";
const SHELL_PREFIX = /^Bash\((.+?):\*\)$/;
const MARKER = ".seatwork-runtime.json";
const SKILL_DEPTH = 4;
const SKILL_FILES_MOST = 500;
const SKILL_FILE = /([\w.-]+)[\\/]SKILL\.md\b/g;
const PLUGIN_PREFIX = /^[\w.-]+:/;
const CLAUDE_ROOM_PLUGIN = "room";
const CLAUDE_HOOK_PLUGIN = "room-guard";
const SKILLS_LIST = "skills.txt";

function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

/** Links `name` of the user's home into the runtime as `as`, `name` unless given, if it exists there; what is already there stays, symlink or not. */
function share(runtime: string, home: string, name: string, as = name): void {
  const target = join(home, name);
  const link = join(runtime, as);
  if (!existsSync(target)) return;
  if (lstatSync(link, { throwIfNoEntry: false })) return;
  linkTo(target, link);
}

/** The Pi `skills` entry that leaves a folder's skills out: a glob, written with forward slashes on platform `p` as well. */
export const skillsExcluded = (dir: string, p: path.PlatformPath = path): string => `!${dir.split(p.sep).join("/")}/**`;

/** Drops the symlinks a previous build created (top level, skills/ and rules/); session state is kept. */
function pruneLinks(runtime: string): void {
  for (const sub of ["", "skills", "rules"]) {
    const dir = join(runtime, sub);
    if (!existsSync(dir) || lstatSync(dir).isSymbolicLink()) continue;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (lstatSync(path).isSymbolicLink()) unlinkSync(path);
    }
  }
}

/** A JSON object read from a file; empty where the file is absent or holds anything else. */
function readJsonObject(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  try {
    const parsed = parseJson(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

/** Writes one file of a seat's home, folders made, by a rename and only when it changed: a running seat reads the old file or the new one. */
function lay(runtime: string, path: string, text: string): void {
  const file = join(runtime, path);
  if (existsSync(file) && readFileSync(file, "utf8") === text) return;
  ensureDir(join(runtime, path, ".."));
  writeFileSync(`${file}.tmp`, text);
  renameRetrying(`${file}.tmp`, file);
}

/** The SKILL.md files under a folder, nested ones included; a skill's own folder is not searched. */
function skillFiles(dir: string, depth = 0, found: string[] = []): string[] {
  if (depth > SKILL_DEPTH || found.length >= SKILL_FILES_MOST) return found;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return found;
  }
  if (names.includes("SKILL.md")) {
    found.push(join(dir, "SKILL.md"));
    return found;
  }
  for (const name of names.sort()) {
    const path = join(dir, name);
    if (statSync(path, { throwIfNoEntry: false })?.isDirectory()) skillFiles(path, depth + 1, found);
  }
  return found;
}

/** The line Codex runs for the room's hook: the script inline, or on Windows, where the line runs in PowerShell, Git's sh.exe on the script laid in the seat's home. */
function codexHookCommand(runtime: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  const sh = gitShell();
  if (!sh) throw new Error("a Codex seat on Windows needs Git for Windows on PATH: its sh.exe runs the room's hook");
  lay(runtime, "room-guard.sh", gateScript());
  return codexWindowsCommand(sh, join(runtime, "room-guard.sh").replaceAll("\\", "/"));
}

/** The Codex rules that forbid what a role is denied on Claude: each `Bash(<prefix>:*)` of its sets as a prefix rule, so a seat runs no other agent CLI, as on Claude, its reason, which Codex shows the seat, in words that name no room or role to a seat told nothing of the room; empty when it is denied none. */
export function codexRules(role: string, denied: RuntimePolicy["claude"]["disallowedTools"]): string {
  const rules = (denied?.roles[role] ?? []).flatMap((set) =>
    (denied?.sets[set] ?? []).flatMap((entry) => {
      const prefix = SHELL_PREFIX.exec(entry)?.[1].trim().split(/\s+/);
      if (!prefix) return [];
      const justification = unaware(role)
        ? "this command is not yours to run here"
        : `the room denies a ${role} seat this command (${set}): it is the room's to run`;
      return [
        `prefix_rule(pattern = ${JSON.stringify(prefix).replaceAll(",", ", ")}, decision = "forbidden", justification = ${JSON.stringify(justification)})`,
      ];
    }),
  );
  return rules.length
    ? [`# The room's rules for a ${role} seat, from its denied tool sets.`, ...rules, ""].join("\n")
    : "";
}

/** A Codex seat's rules folder, its own: the user's rule files linked when the policy shares `rules`, and the room's beside them, so nothing is written into the user's folder. */
function layRules(runtime: string, shared: boolean, rules: string): void {
  const dir = join(runtime, "rules");
  if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(dir);
  const own = join(CODEX_HOME, "rules");
  const user = shared && existsSync(own) ? readdirSync(own).filter((name) => name !== ROOM_RULES) : [];
  if (!rules && !user.length) return;
  ensureDir(dir);
  for (const name of user) share(dir, own, name);
  if (rules) writeFileSync(join(dir, ROOM_RULES), rules);
  else if (existsSync(join(dir, ROOM_RULES))) unlinkSync(join(dir, ROOM_RULES));
}

/** A Codex seat's home: the user's config without MCP servers, plugins and hooks, with the policy's switches and shares, the user's skills and Codex's bundled ones off, and Codex's own list of skills off where the policy says (`listSkills`); a seat of a toolless role gets the read-only sandbox and its tools' features off, over any profile the user chose; its rules forbid what its role is denied (`rules`). */
function buildCodex(
  runtime: string,
  role: string,
  policy: RuntimePolicy["codex"],
  hooked: boolean,
  rules: string,
): void {
  const file = join(CODEX_HOME, "config.toml");
  let config: TomlTable;
  try {
    config = parseToml(existsSync(file) ? readFileSync(file, "utf8") : "");
  } catch (error) {
    throw new Error(
      `${file} is not TOML the room can read (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  for (const name of [...policy.stripTables, ...policy.stripKeys]) config.delete(name);
  /** The top-level table `name`, replacing anything there that is not a table. */
  const table = (name: string): TomlTable => {
    const found = config.get(name);
    if (found instanceof Map) return found;
    const made: TomlTable = new Map();
    config.set(name, made);
    return made;
  };
  if (policy.agentsOff) table("agents").set("enabled", "false");
  for (const feature of policy.featuresOff) table("features").set(feature, "false");
  for (const tool of policy.toolsOff ?? []) table("tools").set(tool, new Map([["enabled", "false"]]));
  if (toolless(role)) {
    config.delete("profile");
    for (const [key, value] of Object.entries(TOOLLESS.codex.config)) config.set(key, JSON.stringify(value));
    for (const feature of TOOLLESS.codex.featuresOff) table("features").set(feature, "false");
  }
  if (policy.multiAgentV2Off) {
    const v2 = table("features").get("multi_agent_v2");
    if (v2 instanceof Map) v2.set("enabled", "false");
    else table("features").set("multi_agent_v2", "false");
  }
  const skills: TomlTable = new Map([["bundled", new Map([["enabled", "false"]])]]);
  if (policy.listSkills === false) skills.set("include_instructions", "false");
  config.delete("skills");
  config.set("skills", skills);
  const off = skillFiles(USER_AGENTS_SKILLS).map(
    (file): TomlTable =>
      new Map([
        ["path", JSON.stringify(file)],
        ["enabled", "false"],
      ]),
  );
  if (off.length) skills.set("config", off);
  // the room's hook, trusted here or Codex holds it for review, and the project hooks this home trusted before
  const state: TomlTable = projectTrust(runtime);
  if (hooked) {
    const command = codexHookCommand(runtime);
    lay(runtime, "hooks.json", codexHooks(command));
    const trust = codexTrust(join(runtime, "hooks.json"), command);
    state.set(JSON.stringify(trust.key), new Map([["trusted_hash", JSON.stringify(trust.hash)]]));
  }
  if (state.size) table("hooks").set("state", state);
  writeFileSync(join(runtime, "config.toml"), formatToml(config));
  layRules(runtime, policy.shareFiles.includes("rules"), rules);
  for (const name of policy.shareFiles.filter((name) => name !== "rules")) share(runtime, CODEX_HOME, name);
  if (policy.sharePlugins) share(runtime, CODEX_HOME, "plugins");
  if (policy.shareHooks) share(runtime, CODEX_HOME, "hooks.json");
  ensureDir(join(runtime, "skills"));
  for (const name of policy.shareSkills) share(join(runtime, "skills"), join(CODEX_HOME, "skills"), name);
}

/** The hooks file a Codex hooks.state key names, or null for a key the room cannot read. */
function trustSource(quoted: string): string | null {
  try {
    const key = quoted.startsWith('"') ? (JSON.parse(quoted) as string) : quoted;
    return key.replace(/:[a-z_]+:\d+:\d+$/, "");
  } catch {
    return null;
  }
}

/** A Codex seat home's hooks.state, empty where its config is missing or not TOML the room reads. */
function trustState(runtime: string): TomlTable {
  try {
    const state = (
      parseToml(readFileSync(join(runtime, "config.toml"), "utf8")).get("hooks") as TomlTable | undefined
    )?.get("state");
    return state instanceof Map ? state : new Map();
  } catch {
    return new Map();
  }
}

/** The project hooks a Codex seat's home trusts: its hooks.state but for its own hooks.json's, an entry whose file is gone dropped. */
function projectTrust(runtime: string): TomlTable {
  const own = join(runtime, "hooks.json");
  return new Map(
    [...trustState(runtime)].filter(([quoted]) => {
      const source = trustSource(quoted);
      return source !== null && source !== own && existsSync(source);
    }),
  );
}

/** The key Codex looks a folder's trust up by first, given its real path: on Windows without a `\\?\` prefix and in lower case, as Codex compares keys there in lower case. */
export function codexTrustKey(real: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? real.replace(/^\\\\\?\\/, "").toLowerCase() : real;
}

/** Trusts, in a Codex seat's home, the folder `cwd` at the policy's `projectTrust`, so Codex reads that folder's own .codex/ and AGENTS.md or keeps them out, and never trusts the folder itself, as it does at a full-access start in a folder its config names nowhere; and the hooks its project gives a seat there (codexProjectHookTrust), so Codex runs them as Claude Code runs a project's own. The room's hook stays, and other folders' and projects' too, the oldest past mostTrusted dropped. */
export function trustSeatFolder(seat: Pick<Seat, "harness" | "role">, cwd: string, level: string): void {
  if (seat.harness !== "codex") return;
  // Codex refuses its whole config over a level it does not know
  if (level !== "trusted" && level !== "untrusted")
    throw new Error(`policy.json: codex.runtime.projectTrust is "${level}"; Codex takes "trusted" or "untrusted"`);
  const runtime = runtimeDir(seat);
  const file = join(runtime, "config.toml");
  if (!existsSync(file)) return;
  const own = join(runtime, "hooks.json");
  const projects = projectTrust(runtime);
  for (const { key, hash } of codexProjectHookTrust(cwd)) {
    projects.delete(JSON.stringify(key));
    projects.set(JSON.stringify(key), new Map([["trusted_hash", JSON.stringify(hash)]]));
  }
  const state: TomlTable = new Map([
    ...[...trustState(runtime)].filter(([quoted]) => trustSource(quoted) === own),
    ...[...projects].slice(-PROJECT_CONFIG.mostTrusted),
  ]);
  const config = parseToml(readFileSync(file, "utf8"));
  const hooks = config.get("hooks");
  if (state.size) config.set("hooks", new Map([...(hooks instanceof Map ? hooks : []), ["state", state]]));
  const key = codexTrustKey(realOrSelf(cwd));
  const found = config.get("projects");
  const folders: TomlTable = new Map(
    [...(found instanceof Map ? found : [])].filter(([quoted]) => keyText(quoted) !== key),
  );
  folders.set(JSON.stringify(key), new Map([["trust_level", JSON.stringify(level)]]));
  config.set("projects", new Map([...folders].slice(-PROJECT_CONFIG.mostTrusted)));
  lay(runtime, "config.toml", formatToml(config));
}

/** A Pi seat's home: the user's settings with the policy's laid over them, and what the policy shares; the user's ~/.agents/skills is left out, the room's skills sitting in this home's skills/. */
function buildPi(runtime: string, role: string, policy: RuntimePolicy["pi"], hooked: boolean): void {
  writeJson(join(runtime, "settings.json"), {
    ...readJsonObject(join(PI_HOME, "settings.json")),
    ...policy.settings,
    skills: [skillsExcluded(USER_AGENTS_SKILLS)],
  });
  if (hooked) lay(runtime, "extensions/room-guard.ts", piExtension());
  if (toolless(role) && TOOLLESS.pi.refuseCalls) lay(runtime, "extensions/room-toolless.ts", piToolless());
  for (const name of policy.shareFiles) share(runtime, PI_HOME, name);
  for (const name of policy.shareDirs) share(runtime, PI_HOME, name);
  ensureDir(join(runtime, "sessions"));
}

/** An OpenCode seat's home: the policy's config, only the role's skills allowed, and the user's shares. */
function buildOpenCode(runtime: string, role: string, policy: RuntimePolicy["opencode"], hooked: boolean): void {
  writeJson(join(runtime, "opencode.json"), { ...policy.config, permission: openCodePermission(role, policy) });
  if (hooked) lay(runtime, "plugins/room-guard.ts", openCodePlugin());
  if (!existsSync(OPENCODE_CONFIG_HOME)) return;
  for (const name of policy.shareEntries) share(runtime, OPENCODE_CONFIG_HOME, name);
}

/** Links a role's skills into the folder its harness reads them from; a link to a skill the room renamed or dropped, or gives from another folder now, is removed. */
function installRoleSkills(target: string, role: string): void {
  ensureDir(target);
  const dirs = roleSkillDirs(role);
  for (const name of readdirSync(target)) {
    const link = join(target, name);
    if (!lstatSync(link).isSymbolicLink()) continue;
    const [to, given] = [linkedTo(link), dirs.get(name)];
    // a link to a skill of the user's own, which the policy shares, stays
    const dropped = isInside(to, ROOM_HOME) && !(given && samePath(to, join(given.dir, name)));
    if (dropped || !existsSync(link)) unlinkSync(link);
  }
  for (const [name, { dir }] of dirs) share(target, dir, name);
}

/** A role's skills, each with the folder it is linked from and where it comes from: its own first, then the shared ones it is given, then the installed packs', then the ones its room seat added; a name already taken keeps its first folder. */
function roleSkillDirs(role: string): Map<string, { dir: string; source: string }> {
  const dirs = new Map<string, { dir: string; source: string }>();
  const add = (names: string[], dir: string, source: string) => {
    for (const name of names) if (!dirs.has(name)) dirs.set(name, { dir, source });
  };
  add(ownSkills(role), join(ROOM_DIR, "skills", role), "room");
  add(sharedSkills(role), join(ROOM_DIR, "skills", "shared"), "room");
  for (const { name, dir, source } of packSkills(role)) add([name], dir, source);
  add(localSkills(role), localSkillsOf(role), "local");
  return dirs;
}

/** A role's own skills, in its folder. */
const ownSkills = (role: string): string[] => skillsIn(join(ROOM_DIR, "skills", role));

/** The skills of `skills/shared` that `skills/shared.json` gives a role. */
function sharedSkills(role: string): string[] {
  const map = join(ROOM_DIR, "skills", "shared.json");
  if (!existsSync(map)) return [];
  const roles = readJsonObject(map);
  return skillsIn(join(ROOM_DIR, "skills", "shared")).filter((name) => {
    const given = roles[name];
    return Array.isArray(given) && given.includes(role);
  });
}

/** An OpenCode seat's permissions: the policy's, and only its role's skills; its home's config, its provider and its start all carry them, since OpenCode 2 reads them from the session. */
export function openCodePermission(role: string, policy: RuntimePolicy["opencode"]): Record<string, unknown> {
  return {
    ...(policy.config.permission as Record<string, unknown> | undefined),
    skill: { "*": "deny", ...Object.fromEntries(roleSkillNames(role).map((name) => [name, "allow"])) },
  };
}

/** The names of the skills the room gives a role: its own, the shared ones it is given, the installed packs', and the ones its room seat added. */
export function roleSkillNames(role: string): string[] {
  return [...roleSkillDirs(role).keys()].sort();
}

/** What a skill's SKILL.md says of it in its front matter, read from the file's head. */
const aboutSkill = (file: string) => frontMatter(readHead(file) ?? "");

/** A skill a seat may be given, as the screen lists it: its name and description, the roles given it, and where it comes from: `room`, a pack, or `local`. */
interface SkillInfo {
  name: string;
  description: string;
  roles: string[];
  source: string;
}

/** Every skill the room gives its seats, by name then source, one several roles are given listed once. */
export function describeSkills(): SkillInfo[] {
  const found = new Map<string, SkillInfo>();
  for (const role of ROLES)
    for (const [name, { dir, source }] of roleSkillDirs(role)) {
      const file = join(dir, name, "SKILL.md");
      const known = found.get(file);
      if (known) known.roles.push(role);
      else {
        const about = aboutSkill(file);
        found.set(file, { name: about.name || name, description: about.description, roles: [role], source });
      }
    }
  const key = (skill: SkillInfo) => [skill.name, skill.source, skill.roles.join(",")].join("\n");
  return [...found.values()].sort((a, b) => (key(a) < key(b) ? -1 : 1));
}

/** A line for each of a role's skills, by name: its name and description, and the SKILL.md `file` gives it, if any. */
function skillLines(role: string, file?: (name: string) => string): string[] {
  const dirs = roleSkillDirs(role);
  return [...dirs.keys()]
    .sort()
    .map(
      (name) =>
        `- ${name}: ${aboutSkill(join(dirs.get(name)!.dir, name, "SKILL.md")).description}${file ? ` (file: ${file(name)})` : ""}`,
    );
}

/** The project skills the room lists a seat on `harness` in `cwd`: those of the folders its agent CLI does not list itself (shared/project-config.json, Codex's own none where policy `codex.listSkills` is false), each by its SKILL.md, a name its CLI lists from another folder left out; at most mostSkills, none on a harness whose project skills the room does not know. */
function projectSkillsFor(harness: string, cwd: string, policy: RuntimePolicy): Map<string, string> {
  const own = (PROJECT_CONFIG.skills.lists as Record<string, string[]>)[harness];
  if (!own) return new Map();
  const lists = harness === "codex" && policy.codex.listSkills === false ? [] : own;
  const listed = projectSkillFiles(cwd, lists);
  const rest = PROJECT_CONFIG.skills.folders.filter((folder) => !lists.includes(folder));
  return new Map(
    [...projectSkillFiles(cwd, rest)].filter(([name]) => !listed.has(name)).slice(0, PROJECT_CONFIG.mostSkills),
  );
}

/** The part of a seat's prompt that lists the skills its agent CLI does not list it: its role's where it lists it none (policy `codex.listSkills` false), each at its SKILL.md in the seat's home, or for an ACP agent's seat at the copy it is given from, so a skill of its project with the same name is not taken for it; then its project's from folders its CLI does not read (projectSkillsFor); null where nothing is left to list. */
export function skillsPrompt(
  seat: Pick<Seat, "harness" | "role" | "agent">,
  cwd: string | null,
  policy: RuntimePolicy,
): string | null {
  const home = join(runtimeDir(seat), "skills");
  // the home an ACP agent's seats share holds no role's skills: each is listed at the room's own copy
  const dirs = roleSkillDirs(seat.role);
  const room = seat.agent
    ? skillLines(seat.role, (name) => join(dirs.get(name)!.dir, name, "SKILL.md"))
    : seat.harness === "codex" && policy.codex.listSkills === false
      ? skillLines(seat.role, (name) => join(home, name, "SKILL.md"))
      : [];
  const project = cwd
    ? [...projectSkillsFor(seat.harness, cwd, policy)]
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([name, file]) => `- ${name}: ${aboutSkill(file).description} (file: ${file})`)
    : [];
  const lines = [...room, ...project];
  if (!lines.length) return null;
  return ["# Skills", "Read a skill's SKILL.md in full before the work its description names.", ...lines].join("\n");
}

/** The home of a Codex, Pi or OpenCode seat, or the one an ACP agent's seats share; a Claude seat has none. */
export function runtimeDir(seat: Pick<Seat, "harness" | "role" | "agent">): string {
  return seat.agent ? acpHome(seat.agent) : join(RUNTIMES_DIR, seat.harness, seat.role);
}

/** The profile of an ACP agent the room knows; throws for one it does not. */
function profileOf(agent: string): AcpAgent {
  const profile = acpAgent(agent);
  if (!profile) throw new Error(`seatwork: ${agent} is no ACP agent the room knows (shared/acp-agents.json)`);
  return profile;
}

/** Whether an ACP agent's home is signed in, as the room tells it running nothing: `in` where every file of one of the lists its profile names is there, a link counting by the file it points at, so a sign-in that has since lapsed reads as in; `unknown` where they are not, the home is its owner's to sign in, and the agent may keep its login in this system's credential store; `out` otherwise. */
export type SignIn = "in" | "out" | "unknown";

/** How the room signs an ACP agent's home in, by this machine's policy (`acp.agents.<agent>.signIn`): `own`, its owner logs the home in by itself; `link`, the room links the home's token file to the user's own. */
export type SignInWay = "own" | "link";

/** How this machine's policy has the room sign an ACP agent's home in: see `SignInWay`. */
export const signInWayOf = (agent: string, policy: Pick<RuntimePolicy, "acp">): SignInWay =>
  policy.acp.agents[agent]?.signIn === "link" && profileOf(agent).signIn.link ? "link" : "own";

/** Whether an ACP agent's home is signed in: see `SignIn`. */
export function signInOf(agent: string, policy: Pick<RuntimePolicy, "acp">): SignIn {
  const home = acpHome(agent);
  const { signIn } = profileOf(agent);
  if (signIn.files.some((files) => files.every((file) => existsSync(join(home, file))))) return "in";
  if (signInWayOf(agent, policy) === "link") return "out";
  return signIn.keyringOn?.includes(process.platform) ? "unknown" : "out";
}

/** The file beside an ACP agent's home where the room keeps that this system refused its sign-in link at the last Apply that tried it, holding the refusal's code; gone once the room makes the link. */
const linkRefusedFile = (agent: string): string => join(ACP_DIR, `${agent}.link-refused`);

/** Makes or takes the room's link for an ACP agent's sign-in, by this machine's policy: with `link`, a symbolic link at its place, where the file it points at is there and nothing lies at that place; with `own`, takes away a link there that points at the user's file. Reads, copies and opens no file; a link the system refuses is left unmade and its refusal kept (`linkRefusedFile`), which the screen tells. */
export function laySignInLink(agent: string, policy: Pick<RuntimePolicy, "acp">): void {
  const link = signInLink(agent);
  if (!link) return;
  const found = lstatSync(link.at, { throwIfNoEntry: false });
  const refused = linkRefusedFile(agent);
  if (signInWayOf(agent, policy) === "own") {
    if (found?.isSymbolicLink() && readlinkSync(link.at) === link.to) unlinkSync(link.at);
    return;
  }
  if (found || !existsSync(link.to)) return;
  mkdirSync(path.dirname(link.at), { recursive: true });
  try {
    symlinkSync(link.to, link.at, "file");
    rmSync(refused, { force: true });
  } catch (error) {
    // Windows refuses a symbolic link to a user without the right to make one; no copy is made in its place
    writeFileSync(refused, `${(error as NodeJS.ErrnoException).code ?? "refused"}\n`);
  }
}

/** The code of this system's refusal of an ACP agent's sign-in link at the last Apply that tried it, or null where none is kept. */
function linkRefusal(agent: string): string | null {
  const file = linkRefusedFile(agent);
  return existsSync(file) ? readFileSync(file, "utf8").trim() || "refused" : null;
}

/** Whether the next Apply makes the room's sign-in link for an ACP agent: its program is here, the policy has it sign in by a link, the user's own login is there, and nothing lies at the link's place. */
export function signInLinkPending(agent: string, policy: Pick<RuntimePolicy, "acp">): boolean {
  const link = signInWayOf(agent, policy) === "link" ? signInLink(agent) : null;
  return (
    !!link && acpProgramHere(agent, policy) && existsSync(link.to) && !lstatSync(link.at, { throwIfNoEntry: false })
  );
}

/** A command line as a person types it: a word with a space or a quote in quotes. */
const typed = (words: readonly string[]): string =>
  words.map((word) => (/[\s"]/.test(word) ? `"${word.replaceAll('"', '\\"')}"` : word)).join(" ");

/** The command its owner types to sign in for an ACP agent's seats, by the way this machine's policy names: the one that logs their home in, or, where they sign in by a link to the user's own login and that login is not there, the program's own login; null where a link is asked and nothing is to be typed. */
export function signInCommand(agent: string, policy: Pick<RuntimePolicy, "acp">): string | null {
  const { signIn } = profileOf(agent);
  const [program] = acpCommand(agent, policy);
  const link = signInWayOf(agent, policy) === "link" ? signInLink(agent) : null;
  if (link) return !existsSync(link.to) && link.login ? typed([program, ...link.login]) : null;
  return typed([program, ...(signIn.login ?? []).map((arg) => arg.replaceAll("{home}", acpHome(agent)))]);
}

/** What its owner does to sign an ACP agent's home in, by the way this machine's policy names: its profile's words with the command that logs the home in, or what stands in the way of the room's link. */
export function signInWords(agent: string, policy: Pick<RuntimePolicy, "acp">): string {
  const { signIn, label } = profileOf(agent);
  const command = signInCommand(agent, policy);
  const link = signInWayOf(agent, policy) === "link" ? signInLink(agent) : null;
  if (link && !existsSync(link.to))
    return `This machine's policy has its seats sign in by a link to your own login (acp.agents.${agent}.signIn "link"), but ${link.to} is not there: sign in with ${label} itself, which keeps your own login in that file${command ? ` (in a terminal: ${command})` : ""}, then press Apply on the Seatwork screen; the room looks only for that file.${signIn.keyringOn?.includes(process.platform) ? ` On this system ${label} may keep your login in the system's credential store instead, which no link reaches: then set signIn to "own" and sign the room's home in by itself.` : ""}`;
  const refusal = link ? linkRefusal(agent) : null;
  if (link && refusal)
    return `This machine's policy has its seats sign in by a link to your own login (acp.agents.${agent}.signIn "link"), and this system refused to make it at ${link.at} (${refusal}) at the last Apply; the room makes no copy instead. ${process.platform === "win32" ? "Windows makes a symbolic link only for a user with that right: turn Developer Mode on (Settings > System > For developers)" : "Once what refused it is set right"}, then press Apply on the Seatwork screen, which tries again; or set signIn to "own" and sign the room's home in by itself.`;
  if (link)
    return `This machine's policy has its seats sign in by a link to your own login (acp.agents.${agent}.signIn "link"), and no link is at ${link.at}: press Apply on the Seatwork screen, which makes it.`;
  return signIn.how.replaceAll("{login}", command ?? "").replaceAll("{home}", acpHome(agent));
}

/** What the Seatwork screen says of a way of signing in this machine's policy names for an ACP agent that the room does not take (a value it does not know, or a link where the agent's profile names none), and what is in force instead; null where the policy's way is in force. */
export function signInWayNote(agent: string, policy: Pick<RuntimePolicy, "acp">): string | null {
  const { label, signIn } = profileOf(agent);
  const named = policy.acp.agents[agent]?.signIn;
  if (named === undefined || named === "own" || (named === "link" && signIn.link)) return null;
  return `This machine's policy says acp.agents.${agent}.signIn is ${JSON.stringify(named)}, which the room does not take for ${label} (it takes ${signIn.link ? '"own" or "link"' : '"own"'}): "own" is in force.`;
}

/** Why a seat on an ACP agent is not offered to a role on the setup screen yet, or null where it is: the room's refusal, except where the next Apply signs its home in by the room's link, to the user's own login that is there, and this system did not refuse that link at the last Apply that tried it. */
export function acpUnready(agent: string, policy: Pick<RuntimePolicy, "acp">): string | null {
  const refused = acpRefusal(agent, policy);
  return refused && signInLinkPending(agent, policy) && !linkRefusal(agent) ? null : refused;
}

/** What the Seatwork screen says of an ACP agent's home that is signed in, and by which way. */
export function signedInWords(agent: string, policy: Pick<RuntimePolicy, "acp">): string {
  const { label } = profileOf(agent);
  const lapsed = "The room cannot tell from here whether that sign-in still holds.";
  const link = signInWayOf(agent, policy) === "link" ? signInLink(agent) : null;
  const found = link ? lstatSync(link.at, { throwIfNoEntry: false }) : undefined;
  if (link && found?.isSymbolicLink())
    return `Its seats sign in by a link to your own login: ${link.at} points at ${readlinkSync(link.at)}. The room's seats and your own ${label} share one login file. ${label} rewrites that file each time it renews the login, and two renewals at the same moment can break it: then the room's seats and your own ${label} are signed out until you sign in again. signIn "own" keeps the two apart. ${lapsed}`;
  if (link)
    return `Its seats' home holds a login of its own (${link.at}), which is in force: the room puts no link over it, though this machine's policy asks for a link to your own login (signIn "link"). ${lapsed}`;
  return `Its seats' home is signed in: ${acpHome(agent)}. ${lapsed}`;
}

/** An ACP agent's seats as the Seatwork screen's card of it tells them: their state in one short line (not set up and why, signed in and by which way, a sign-in the room cannot tell, a link asked and missing or refused), what the press that shows its check's full words is called, and the command that signs in, null where there is none to type. */
export function acpStanding(
  agent: string,
  policy: Pick<RuntimePolicy, "acp">,
): { line: string; press: string; command: string | null } {
  const { program, label } = profileOf(agent);
  const way = signInWayNote(agent, policy) ? " The sign-in way its policy names is not taken." : "";
  const told = (line: string, press: string, command: string | null = null) => ({
    line: `${line}${way}`,
    press,
    command,
  });
  if (!acpProgramHere(agent, policy)) return told(`Not set up: ${program} is not on Paseo's PATH.`, "How to set it up");
  const link = signInWayOf(agent, policy) === "link" ? signInLink(agent) : null;
  const signIn = signInOf(agent, policy);
  if (signIn === "in") {
    if (!link) return told("Signed in, by its home's own login.", "Details");
    return lstatSync(link.at, { throwIfNoEntry: false })?.isSymbolicLink()
      ? told("Signed in, by a link to your own login.", "Details")
      : told("Signed in, by its home's own login, not the link the policy asks for.", "Details");
  }
  const command = signInCommand(agent, policy);
  if (signIn === "unknown") return told("Sign-in cannot be checked on this system.", "How to sign in", command);
  if (!link) return told("Not set up: its home is not signed in.", "How to sign in", command);
  if (!existsSync(link.to))
    return told(
      `Not set up: a link to your own login is asked, and you are not signed in to ${label}.`,
      "How to sign in",
      command,
    );
  if (linkRefusal(agent)) return told("Not set up: this system refused the link to your own login.", "What to do");
  return told("Not set up yet: Apply makes the link to your own login.", "Details");
}

/** What the Seatwork screen says of an ACP agent's home whose sign-in the room cannot tell. */
export function signInUnknownWords(agent: string, policy: Pick<RuntimePolicy, "acp">): string {
  const { label } = profileOf(agent);
  return `The room cannot tell whether the home ${label}'s seats share (${acpHome(agent)}) is signed in: on this system ${label} may keep its login in the system's credential store, under one name for every home, so its seats are set up and may run on a login made elsewhere. If you have not signed this home in: ${signInWords(agent, policy)}`;
}

/** The program and arguments an ACP agent's seats run: the path this machine's policy names, or else the name its profile gives its program, which Paseo finds on its daemon's PATH; then its profile's arguments. */
export function acpCommand(agent: string, policy: Pick<RuntimePolicy, "acp">): [string, ...string[]] {
  const { program, args } = profileOf(agent);
  const path = policy.acp.agents[agent]?.command?.trim();
  return [path || program, ...args.map((arg) => arg.replaceAll("{home}", acpHome(agent)))];
}

/** Whether an ACP agent's program is here, as the room tells it running nothing: where this machine's policy names a path, taken as said (Paseo checks it); else a file by its profile's name in a folder of the PATH this process runs with, which is Paseo's daemon's, read anew at each call. */
export function acpProgramHere(agent: string, policy: Pick<RuntimePolicy, "acp">): boolean {
  return !!policy.acp.agents[agent]?.command?.trim() || findProgram(profileOf(agent).program) !== null;
}

/** The models its owner had read from an ACP agent itself, kept in this machine's policy, each with the label the agent gave it; none where it holds none. */
function modelsRead(agent: string, policy: Pick<RuntimePolicy, "acp">): { id: string; label: string }[] {
  const read = policy.acp.agents[agent]?.models;
  return Array.isArray(read)
    ? read.flatMap((model) =>
        typeof model?.id === "string" && model.id
          ? [{ id: model.id, label: typeof model.label === "string" && model.label ? model.label : model.id }]
          : [],
      )
    : [];
}

/** Whether the models an ACP agent's seats are offered on this machine were read from the agent itself, not its profile's own list. */
export const acpModelsRead = (agent: string, policy: Pick<RuntimePolicy, "acp">): boolean =>
  modelsRead(agent, policy).length > 0;

/** The models an ACP agent's seats are offered and laid with on this machine: those its owner had read from the agent itself, where this machine's policy keeps any; else its profile's, each labelled by its id. */
export function acpModels(agent: string, policy: Pick<RuntimePolicy, "acp">): { id: string; label: string }[] {
  const kept = modelsRead(agent, policy);
  return kept.length ? kept : (profileOf(agent).models ?? []).map((id) => ({ id, label: id }));
}

/** The folder of git's own files a clone shares with its linked worktrees, for the clone or worktree `cwd` lies in; null where it lies in none. */
function gitCommonDir(cwd: string): string | null {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    const dotGit = join(dir, ".git");
    const stat = statSync(dotGit, { throwIfNoEntry: false });
    if (stat?.isDirectory()) return dotGit;
    if (stat?.isFile()) {
      const linked = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
      if (!linked) return null;
      const own = path.resolve(dir, linked);
      const common = join(own, "commondir");
      return existsSync(common) ? path.resolve(own, readFileSync(common, "utf8").trim()) : own;
    }
    if (path.dirname(dir) === dir) return null;
  }
}

/** Adds to the local exclude of the clone `cwd` lies in the lines an ACP agent's profile keeps out of commits that it lacks: the file git reads for the clone and every worktree of it, which no commit carries; nothing where `cwd` lies in no clone or the profile names none. */
export function keepOutOfCommits(agent: string, cwd: string): void {
  const lines = profileOf(agent).keepOutOfCommits;
  const common = lines.length ? gitCommonDir(cwd) : null;
  if (!common) return;
  const file = join(common, "info", "exclude");
  const text = existsSync(file) ? readFileSync(file, "utf8") : "";
  const had = new Set(text.split(/\r?\n/).map((line) => line.trim()));
  const added = lines.filter((line) => !had.has(line));
  if (!added.length) return;
  ensureDir(join(common, "info"));
  writeFileSync(file, `${text}${text && !text.endsWith("\n") ? "\n" : ""}${added.join("\n")}\n`);
}

/** Why a seat of the ACP agent `agent` cannot start on this machine, in words that tell its owner what to do; null when it can. */
export function acpRefusal(agent: string, policy: Pick<RuntimePolicy, "acp">): string | null {
  const { label, program } = profileOf(agent);
  if (!acpProgramHere(agent, policy))
    return `${label}'s program, ${program}, is not on the PATH Paseo's daemon runs with: install it and start Paseo again so the daemon sees it, or set acp.agents.${agent}.command in the room's policy.json to the path of its program, then press Apply on the Seatwork screen`;
  if (signInOf(agent, policy) === "out")
    return `the home ${label}'s seats share (${acpHome(agent)}) is not signed in. ${signInWords(agent, policy)}`;
  return null;
}

/** Lays an ACP agent's shared home: its logs folder, and the room's hook where its profile runs one, written empty while the hook is off; nothing of its sign-in is touched. */
function layAcpHome(agent: string, policy: RuntimePolicy): string {
  const home = acpHome(agent);
  const { hook, logs } = profileOf(agent);
  ensureDir(home);
  if (logs) ensureDir(join(home, logs));
  if (!hook?.file) return home;
  const folder = path.dirname(join(home, hook.file));
  ensureDir(folder);
  if (policy.hook.mode === "off") {
    if (existsSync(join(home, hook.file))) lay(home, hook.file, "{}\n");
    return home;
  }
  let windows: { sh: string; script: string } | undefined;
  if (process.platform === "win32") {
    const sh = gitShell();
    if (!sh)
      throw new Error(`a seat of ${agent} on Windows needs Git for Windows on PATH: its sh.exe runs the room's hook`);
    lay(folder, ACP_GATE_FILE, acpGateScript());
    windows = { sh, script: join(folder, ACP_GATE_FILE) };
  }
  const silent = (event: string | null) =>
    event && hook.silent && Object.hasOwn(hook.silent, event) ? JSON.stringify(hook.silent[event]) : undefined;
  lay(
    home,
    hook.file,
    acpHooks(hook.laid, (event) => acpHookCommand(agent, silent(event), windows)),
  );
  return home;
}

/** The room's plugins a Claude seat loads from its role's folder, by the name Claude Code's enabledPlugins gives a plugin loaded with --plugin-dir: the room's, and its hook's while the hook is on, kept on in the seat's flag settings over a project's that turn them off. */
export function claudeRoomPlugins(hooked: boolean): Record<string, boolean> {
  return Object.fromEntries(
    [CLAUDE_ROOM_PLUGIN, ...(hooked ? [CLAUDE_HOOK_PLUGIN] : [])].map((name) => [`${name}@inline`, true]),
  );
}

/** The folder of plugins a Claude seat of this role loads with --plugin-dir: the room's, holding the role's skills, and the room's hook while it is on. */
export function claudeRoleDir(role: string): string {
  return join(ROLE_SKILLS_DIR, "claude", role);
}

/** The skills folder of the room's plugin for a Claude seat of this role. */
export function claudeSkillsDir(role: string): string {
  return join(claudeRoleDir(role), CLAUDE_ROOM_PLUGIN, "skills");
}

/** The list of a Claude role's skills, a line each with its description, that its seat is told again after a compaction. */
export function claudeSkillsList(role: string): string {
  return join(claudeRoleDir(role), CLAUDE_ROOM_PLUGIN, SKILLS_LIST);
}

/** Lays a Claude role's folder of plugins: the room's plugin manifest, and the room's hook plugin linked in while the hook is on. A link to the hook's folder under its earlier name is laid again to this one once it is there; that folder is left as it is, for the seats opened on it. */
function layClaudePlugins(role: string, hooked: boolean): void {
  const dir = claudeRoleDir(role);
  const manifest = { name: CLAUDE_ROOM_PLUGIN, description: "The room's skills for this role." };
  lay(dir, join(CLAUDE_ROOM_PLUGIN, ".claude-plugin", "plugin.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  const hook = join(dir, CLAUDE_HOOK_PLUGIN);
  const linked = lstatSync(hook, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  if (!hooked) {
    if (linked) unlinkSync(hook);
    return;
  }
  const folder = join(HOOK_DIR, "claude");
  if (linked && existsSync(folder) && linkedTo(hook) !== path.resolve(folder)) unlinkSync(hook);
  share(dir, HOOK_DIR, "claude", CLAUDE_HOOK_PLUGIN);
}

/** The folder a link points at, as an absolute path. */
const linkedTo = (link: string): string =>
  path.resolve(path.dirname(link), readlinkSync(link).replace(/^\\\\\?\\/, ""));

/** Why a seat of `role` may not start on `harness`: the role starts with no tool and shared/toolless.json gives the harness no way to hold it there, or holds it there by refusing every call, its answer's too; null when it may. */
export function toollessRefusal(role: string, harness: Harness): string | null {
  if (!toolless(role)) return null;
  const row = toollessRow(harness);
  if (!row) return `a ${role} seat starts with no tool, and the room knows no way to hold ${harness} to that`;
  const answers = answerTools(role);
  if (row.refuseCalls && answers.length)
    return `a ${role} seat answers through ${answers.join(", ")}, and ${harness} refuses every call it makes`;
  return null;
}

/** The Paseo mode a seat of `role` starts in on `harness` when its role starts with no tool; undefined leaves the table's. */
export function toollessMode(role: string, harness: Harness): string | undefined {
  return toolless(role) ? toollessRow(harness)?.mode : undefined;
}

/** The Pi extension of a seat that starts with no tool: every call is refused before it runs. */
function piToolless(): string {
  return `// The room's refusal: this seat answers in words and runs no tool.
export default function (pi: any) {
  pi.on("tool_call", async () => ({ block: true, reason: "This seat has no tools: answer in words only." }));
}
`;
}

/** Lays out a seat's home for its harness. */
function build(seat: { harness: Exclude<Harness, "claude">; role: string }, dir: string, policy: RuntimePolicy): void {
  const hooked = policy.hook.mode !== "off";
  switch (seat.harness) {
    case "codex":
      return buildCodex(dir, seat.role, policy.codex, hooked, codexRules(seat.role, policy.claude?.disallowedTools));
    case "pi":
      return buildPi(dir, seat.role, policy.pi, hooked);
    case "opencode":
      return buildOpenCode(dir, seat.role, policy.opencode, hooked);
  }
}

/** What a build is made from: RUNTIME_VERSION, the harness's policy, the user file it copies, the skills it names, whether its role starts with no tool, and a Codex seat's rules. */
function fingerprint(
  seat: Pick<Seat, "role"> & { harness: Exclude<Harness, "claude"> },
  policy: RuntimePolicy,
): string {
  const { harness, role } = seat;
  const copied =
    harness === "codex" ? join(CODEX_HOME, "config.toml") : harness === "pi" ? join(PI_HOME, "settings.json") : null;
  const text = copied && existsSync(copied) ? readFileSync(copied, "utf8") : "";
  const skills =
    harness === "codex" ? skillFiles(USER_AGENTS_SKILLS) : harness === "opencode" ? roleSkillNames(role) : [];
  return createHash("sha256")
    .update(
      JSON.stringify([
        RUNTIME_VERSION,
        policy[harness],
        policy.hook.mode ?? "on",
        text,
        skills,
        toolless(role),
        harness === "codex" ? codexRules(role, policy.claude?.disallowedTools) : "",
      ]),
    )
    .digest("hex");
}

/** Lays out a seat's home and its role's skills, rebuilding the home when its fingerprint changes; null for Claude, which has none. */
export function ensureRuntime(seat: Pick<Seat, "harness" | "role" | "agent">, policy: RuntimePolicy): string | null {
  if (seat.agent) return layAcpHome(seat.agent, policy);
  if (seat.harness === "claude") {
    layClaudePlugins(seat.role, policy.hook.mode !== "off");
    installRoleSkills(claudeSkillsDir(seat.role), seat.role);
    lay(claudeRoleDir(seat.role), join(CLAUDE_ROOM_PLUGIN, SKILLS_LIST), `${skillLines(seat.role).join("\n")}\n`);
    return null;
  }
  const dir = runtimeDir(seat);
  const marker = join(dir, MARKER);
  const own = { harness: seat.harness as Exclude<BuiltIn, "claude">, role: seat.role };
  const print = fingerprint(own, policy);
  if (readJsonObject(marker).fingerprint !== print) {
    ensureDir(dir);
    pruneLinks(dir);
    build(own, dir, policy);
    writeJson(marker, {
      fingerprint: print,
      harness: seat.harness,
      role: seat.role,
      builtAt: new Date().toISOString(),
    });
  }
  installRoleSkills(join(dir, "skills"), seat.role);
  return dir;
}

/** What laying the seats' homes did: the providers of seats whose home was not there before, and a line for each seat whose home could not be laid. */
export interface HomesLaid {
  made: string[];
  failed: string[];
}

/** Lays the home of each seat on its own, so one that fails leaves the others laid. */
export function layHomes(seats: readonly Seat[], policy: RuntimePolicy): HomesLaid {
  const laid: HomesLaid = { made: [], failed: [] };
  for (const seat of seats) {
    const fresh = !existsSync(runtimeDir(seat));
    try {
      const home = ensureRuntime(seat, policy);
      if (fresh && home) laid.made.push(seat.provider);
    } catch (error) {
      laid.failed.push(`${seat.provider}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return laid;
}

/** The environment every session of a seat opens with (policy `launch.env`), `{runtime}` filled with the seat's home; an ACP agent's seat, the variable its profile names its shared home by. */
export function envFor(seat: Pick<Seat, "harness" | "role" | "agent">, policy: RuntimePolicy): Record<string, string> {
  if (seat.agent) {
    const { homeEnv } = profileOf(seat.agent);
    return homeEnv ? { [homeEnv]: acpHome(seat.agent) } : {};
  }
  const harness = seat.harness as BuiltIn;
  const home = capabilitiesOf(harness)?.userHome ? "" : runtimeDir(seat);
  return Object.fromEntries(
    Object.entries(policy.launch[harness].env).map(([name, value]) => [name, value.replaceAll("{runtime}", home)]),
  );
}

/** A line for the logs: what each harness's runtime leaves out of the user's setup. */
export function describeIsolation(policy: RuntimePolicy = loadPolicy()): string {
  return [
    `claude: user home, the project's settings files read, not the user's; denied skills ${policy.claude.deniedSkills.length}`,
    `codex: strips [${policy.codex.stripTables.join(",")}], features off ${policy.codex.featuresOff.length}, user and bundled skills off${policy.codex.listSkills === false ? ", no skill listed by Codex: the room lists the role's and the project's" : ""}`,
    `pi: shares ${policy.pi.shareFiles.join(",")}; no user package, extension or skill`,
    `opencode: task denied, built-in subagents disabled, only the role's skills`,
  ].join(" | ");
}

/** The skills a turn loaded, each agent CLI's way: a skill tool's label without the plugin a Claude seat's list names it by, or a SKILL.md read in a shell or by file. */
export function skillsLoaded(events: readonly TurnEvent[]): string[] {
  const names = new Set<string>();
  for (const event of events) {
    if (event.kind === "tool" && (event.name === "Skill" || event.name === "skill") && event.label)
      names.add(event.label.trim().split(/\s+/)[0].replace(PLUGIN_PREFIX, ""));
    else if (event.kind === "shell") for (const [, name] of event.command.matchAll(SKILL_FILE)) names.add(name);
    else if (event.kind === "read") for (const [, name] of event.path.matchAll(SKILL_FILE)) names.add(name);
  }
  return [...names].filter(Boolean).sort();
}
