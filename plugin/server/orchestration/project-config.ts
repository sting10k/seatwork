import { closeSync, existsSync, lstatSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import path from "node:path";
import CONFIG from "../../shared/project-config.json";
import { isObject } from "../../shared/json";
import { PROJECT_FILES } from "../paths";
import { parseJson, readJson, writeJson } from "../persisted";
import { codexHookHash } from "../hook/hooks";
import type { RuntimePolicy } from "../policy";
import { parseToml, type TomlTable } from "../toml";
import { projectFolders } from "./instructions";

/** A project's own harness config as its seats' agent CLIs read it, what of it the room warns of (shared/project-config.json), and what was found and told, kept in the project's home. */

/** A key of a project's config that works against the room: the harness that reads it ("any" for a skill), its file from the folder the seat starts in, its dotted key, its value as JSON cut short, and what it does to the room. */
interface ConfigFinding {
  harness: string;
  file: string;
  key: string;
  value: string;
  why: string;
}

/** What a project's home keeps: the findings of the last scan of each folder by harness, newest folder last, and each file, key and value told, oldest first. */
interface Kept {
  folders: Record<string, Record<string, ConfigFinding[]>>;
  told: string[];
}

type Entry = (typeof CONFIG.dangerous)[number] & { list?: string; except?: string[] };

const VALUE_CHARS = 60;

/** A file's first `readBytes` bytes as text, or null where it cannot be read. */
export function readHead(file: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, "r");
    const buffer = Buffer.alloc(CONFIG.readBytes);
    return buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** A TOML value as JSON gives it: a boolean, number or string as such, a table as an object, anything else as written. */
function plain(value: TomlTable | TomlTable[] | string): unknown {
  if (value instanceof Map) return Object.fromEntries([...value].map(([key, inner]) => [key, plain(inner)]));
  if (Array.isArray(value)) return value.map(plain);
  if (value === "true" || value === "false") return value === "true";
  if (/^[+-]?\d+(\.\d+)?$/.test(value)) return Number(value);
  if (value.startsWith('"')) {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  }
  return value.startsWith("'") && value.endsWith("'") ? value.slice(1, -1) : value;
}

/** A config file's tree, JSON or TOML by its name; null where it is missing, too long or not readable as such. */
function readConfig(file: string): Record<string, unknown> | null {
  const text = readHead(file);
  if (text === null || Buffer.byteLength(text) >= CONFIG.readBytes) return null;
  try {
    const tree = file.endsWith(".toml") ? plain(parseToml(text) as TomlTable) : parseJson(text);
    return isObject(tree) ? tree : null;
  } catch {
    return null;
  }
}

/** The values at a dotted key whose `*` stands for any one key, each with its path. */
function at(tree: unknown, key: string): [string, unknown][] {
  let found: [string, unknown][] = [["", tree]];
  for (const part of key.split(".")) {
    found = found.flatMap(([where, value]) => {
      if (!isObject(value)) return [];
      const names = part === "*" ? Object.keys(value) : Object.hasOwn(value, part) ? [part] : [];
      return names.map((name): [string, unknown] => [where ? `${where}.${name}` : name, value[name]]);
    });
  }
  return found;
}

/** What the room gives a Claude seat that a permission rule may name: its tools, and the room's skills by name. */
interface RoomGives {
  tools: Set<string>;
  skills: Set<string>;
}

/** A permission rule's tool and the rule in its parentheses (null for none, a whole tool). */
const ruleOf = (rule: string): { tool: string; inner: string | null } => {
  const open = rule.indexOf("(");
  return open < 0 || !rule.endsWith(")")
    ? { tool: rule.trim(), inner: null }
    : { tool: rule.slice(0, open).trim(), inner: rule.slice(open + 1, -1).trim() };
};

/** Whether a permission rule names a room skill, or a tool the room gives, whole where `whole`. */
function namesRoomTool(rule: unknown, gives: RoomGives, whole: boolean): boolean {
  if (typeof rule !== "string") return false;
  const { tool, inner } = ruleOf(rule);
  if (tool === "Skill" && inner !== null) return gives.skills.has(inner.replace(/^room:/, ""));
  return gives.tools.has(tool) && (!whole || inner === null || inner === "*" || inner === "");
}

/** The values at `path` that make an entry match: the value itself, or each entry of a list of rules that matches. */
function matching(entry: Entry, path: string, value: unknown, policy: RuntimePolicy, gives: RoomGives): unknown[] {
  switch (entry.when) {
    case true:
    case false:
      return value === entry.when ? [value] : [];
    case "set":
      return [value];
    case "launch": {
      const launch = (policy.launch[entry.harness as keyof RuntimePolicy["launch"]]?.env ?? {}) as Record<
        string,
        string
      >;
      const name = path.slice(path.lastIndexOf(".") + 1);
      return Object.hasOwn(launch, name) && String(value) !== launch[name] ? [value] : [];
    }
    case "belowSetting": {
      const floor = policy.launch[entry.harness as keyof RuntimePolicy["launch"]]?.settings?.[path];
      return typeof value === "number" && typeof floor === "number" && value < floor ? [value] : [];
    }
    case "roomOff": {
      const off = ((policy.codex as unknown as Record<string, unknown>)[entry.list ?? ""] ?? []) as string[];
      const name = path.split(".")[1];
      const on = value === true || (isObject(value) && value.enabled === true);
      return on && off.includes(name) && !(entry.except ?? []).includes(name) ? [value] : [];
    }
    case "roomTool":
    case "roomToolWhole":
      return Array.isArray(value)
        ? value.filter((rule) => namesRoomTool(rule, gives, entry.when === "roomToolWhole"))
        : [];
    default:
      return [];
  }
}

/** A value as a finding shows it: as JSON, cut short. */
const shownValue = (value: unknown): string => {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > VALUE_CHARS ? `${text.slice(0, VALUE_CHARS - 1)}…` : text;
};

/** The skills a project puts in reach of a seat in `cwd`: each folder from the git root down to `cwd`, nearest first, and in it each of the skills folders in `order`; a name already found keeps its first SKILL.md. */
export function projectSkillFiles(cwd: string, order: string[]): Map<string, string> {
  const found = new Map<string, string>();
  for (const folder of projectFolders(cwd).folders.reverse())
    for (const kind of order) {
      const dir = path.join(folder, kind);
      let names: string[];
      try {
        names = readdirSync(dir).sort();
      } catch {
        continue;
      }
      for (const name of names) {
        const file = path.join(dir, name, "SKILL.md");
        if (!found.has(name) && existsSync(file)) found.set(name, file);
      }
    }
  return found;
}

/** What of a project's config, as a seat on `harness` in `cwd` reads it, works against the room: its harness's files in `cwd`, each named from the project's root, by the first dangerous entry each key matches, and a project skill named like one of `roomSkills`; at most mostFindings. */
export function scanProjectConfig(
  cwd: string,
  harness: string,
  policy: RuntimePolicy,
  roomSkills: Set<string>,
): ConfigFinding[] {
  const findings: ConfigFinding[] = [];
  const { root } = projectFolders(cwd);
  const base = root ?? path.resolve(cwd);
  const named = (file: string) => path.relative(base, file).replaceAll("\\", "/");
  const gives: RoomGives = {
    tools: new Set(
      String(policy.launch.claude?.extraArgs?.tools ?? "")
        .split(",")
        .filter(Boolean),
    ),
    skills: roomSkills,
  };
  for (const file of (CONFIG.files as Record<string, string[]>)[harness] ?? []) {
    const tree = readConfig(path.join(cwd, file));
    if (!tree) continue;
    const seen = new Set<string>();
    for (const entry of CONFIG.dangerous as Entry[]) {
      if (entry.harness !== harness) continue;
      for (const [where, value] of at(tree, entry.key)) {
        if (seen.has(where)) continue;
        const hits = matching(entry, where, value, policy, gives);
        if (hits.length) seen.add(where);
        for (const hit of hits)
          findings.push({
            harness,
            file: named(path.join(cwd, file)),
            key: where,
            value: shownValue(hit),
            why: entry.why,
          });
      }
    }
  }
  for (const [name, file] of projectSkillFiles(cwd, CONFIG.skills.folders))
    if (roomSkills.has(name))
      findings.push({
        harness: "any",
        file: named(file),
        key: "name",
        value: JSON.stringify(name),
        why: CONFIG.skills.shadow,
      });
  return findings.slice(0, CONFIG.mostFindings);
}

/** Codex's hook events by their name in a hooks file, with the label its trust key gives each. */
const CODEX_EVENTS: Record<string, string> = {
  PreToolUse: "pre_tool_use",
  PermissionRequest: "permission_request",
  PostToolUse: "post_tool_use",
  PreCompact: "pre_compact",
  PostCompact: "post_compact",
  SessionStart: "session_start",
  SessionEnd: "session_end",
  UserPromptSubmit: "user_prompt_submit",
  SubagentStart: "subagent_start",
  SubagentStop: "subagent_stop",
  Stop: "stop",
  Interrupt: "interrupt",
};
const MATCHERLESS = new Set(["UserPromptSubmit", "Stop", "Interrupt"]);
const SHORT_TIMEOUT = new Set(["SessionEnd", "Interrupt"]);
const CONTEXT_EVENTS = new Set(["PreToolUse", "PostToolUse", "SessionStart", "UserPromptSubmit", "SubagentStart"]);
const CONTEXT_DEFAULT = 2500;

/** The .codex folder whose hooks Codex runs for a seat in `cwd`: in a linked git worktree its main checkout's at the same place, else the seat's own; null where the seat's folder has no .codex, as Codex then lays no project layer there. */
function codexHooksFolder(cwd: string): string | null {
  const here = path.resolve(cwd);
  if (!statSync(path.join(here, ".codex"), { throwIfNoEntry: false })?.isDirectory()) return null;
  let checkout: string | null = null;
  for (let dir = here; checkout === null;) {
    const git = lstatSync(path.join(dir, ".git"), { throwIfNoEntry: false });
    if (git?.isFile() || (git?.isDirectory() && existsSync(path.join(dir, ".git", "HEAD")))) checkout = dir;
    else if (path.dirname(dir) === dir) break;
    else dir = path.dirname(dir);
  }
  const own = path.join(here, ".codex");
  if (checkout === null || !lstatSync(path.join(checkout, ".git")).isFile()) return own;
  const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(readHead(path.join(checkout, ".git")) ?? "")?.[1];
  if (!gitdir) return own;
  const linked = path.resolve(checkout, gitdir);
  if (path.basename(path.dirname(linked)) !== "worktrees") return own;
  return path.join(path.dirname(path.dirname(path.dirname(linked))), path.relative(checkout, here), ".codex");
}

/** The trust entries of one hooks tree, each by its key from `source` and the hash of its handler as Codex normalizes it; none where a handler is not one Codex reads, as Codex then reads none of the file. */
function hookTrust(source: string, events: unknown): { key: string; hash: string }[] {
  if (!isObject(events)) return [];
  const trust: { key: string; hash: string }[] = [];
  for (const [event, label] of Object.entries(CODEX_EVENTS)) {
    const groups = events[event] ?? [];
    if (!Array.isArray(groups)) return [];
    for (const [g, group] of groups.entries()) {
      if (!isObject(group) || (group.matcher != null && typeof group.matcher !== "string")) return [];
      const handlers = group.hooks ?? [];
      if (!Array.isArray(handlers)) return [];
      for (const [h, handler] of handlers.entries()) {
        if (!isObject(handler) || handler.type !== "command") continue;
        const windows = handler.commandWindows ?? handler.command_windows;
        const command = process.platform === "win32" && typeof windows === "string" ? windows : handler.command;
        const { timeout, async: background = false, statusMessage, additionalContextLimit: limit } = handler;
        const counts = (n: unknown) => n === undefined || (Number.isInteger(n) && (n as number) >= 0);
        if (typeof command !== "string" || typeof background !== "boolean" || !counts(timeout) || !counts(limit))
          return [];
        if (statusMessage !== undefined && typeof statusMessage !== "string") return [];
        if (!command.trim()) continue;
        const given = timeout as number | undefined;
        const seconds = SHORT_TIMEOUT.has(event) ? Math.min(Math.max(given ?? 1, 1), 3) : Math.max(given ?? 600, 1);
        const identity = {
          event_name: label,
          ...(!MATCHERLESS.has(event) && typeof group.matcher === "string" ? { matcher: group.matcher } : {}),
          hooks: [
            {
              type: "command",
              command,
              timeout: seconds,
              async: background,
              ...(statusMessage !== undefined ? { statusMessage } : {}),
              ...(CONTEXT_EVENTS.has(event) && limit !== undefined && limit !== CONTEXT_DEFAULT
                ? { additionalContextLimit: limit }
                : {}),
            },
          ],
        };
        trust.push({ key: `${source}:${label}:${g}:${h}`, hash: codexHookHash(identity) });
      }
    }
  }
  return trust.slice(0, CONFIG.mostHooks);
}

/** What a Codex seat in `cwd` must trust to run its project's hooks, as a Claude seat runs them: each command hook of the hooks.json and the config.toml [hooks] in the .codex folder Codex takes them from (codexHooksFolder), by Codex's key and hash; an empty file, a file Codex cannot read or one too long gives none. */
export function codexProjectHookTrust(cwd: string): { key: string; hash: string }[] {
  const folder = codexHooksFolder(cwd);
  if (!folder) return [];
  const json = path.join(folder, "hooks.json");
  const text = readHead(json);
  let file: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = text === null || Buffer.byteLength(text) >= CONFIG.readBytes ? null : parseJson(text);
    file = isObject(parsed) ? parsed : null;
  } catch {
    file = null;
  }
  const whole = file && Object.keys(file).every((key) => key === "hooks" || key === "description") ? file : null;
  const toml = path.join(folder, "config.toml");
  return [...(whole ? hookTrust(json, whole.hooks) : []), ...hookTrust(toml, readConfig(toml)?.hooks)];
}

/** A finding as one line: its file, key and value, and what it does to the room. */
export const findingLine = (finding: ConfigFinding): string =>
  `${finding.file} ${finding.key} = ${finding.value}: ${finding.why}`;

/** What a finding is told by: its file, key and value. */
const toldKey = (finding: ConfigFinding): string => `${finding.file}\n${finding.key}\n${finding.value}`;

/** What a project's home keeps of its config's findings, read on first use and written at each change. */
export class ProjectConfig {
  private readonly file: string;
  private kept: Kept;

  constructor(home: string) {
    this.file = path.join(home, PROJECT_FILES.harnessConfig);
    const read = readJson<Partial<Kept>>(this.file, {});
    this.kept = {
      folders: isObject(read.folders) ? read.folders : {},
      told: Array.isArray(read.told) ? read.told : [],
    };
  }

  /** The findings of a new scan of `folder` for `harness`, in place of its last; folders gone from disk, and the oldest past mostFolders, are dropped. */
  found(folder: string, harness: string, findings: ConfigFinding[]): void {
    const { [folder]: last, ...others } = this.kept.folders;
    const folders = Object.entries({ ...others, [folder]: { ...last, [harness]: findings } }).filter(([dir]) =>
      existsSync(dir),
    );
    this.kept.folders = Object.fromEntries(folders.slice(-CONFIG.mostFolders));
  }

  /** The project's findings now: each file, key and value once, across the folders its seats start in. */
  current(): ConfigFinding[] {
    const all = new Map<string, ConfigFinding>();
    for (const byHarness of Object.values(this.kept.folders))
      for (const findings of Object.values(byHarness))
        for (const finding of findings) all.set(toldKey(finding), finding);
    return [...all.values()].slice(0, CONFIG.mostFindings);
  }

  /** The findings now whose file, key and value were never told, whichever folder of the project holds them. */
  untold(): ConfigFinding[] {
    const told = new Set(this.kept.told);
    return this.current().filter((finding) => !told.has(toldKey(finding)));
  }

  /** Notes `findings` told; the oldest told past mostTold are forgotten. */
  told(findings: ConfigFinding[]): void {
    const fresh = new Set(findings.map(toldKey));
    this.kept.told = [...this.kept.told.filter((key) => !fresh.has(key)), ...fresh].slice(-CONFIG.mostTold);
  }

  /** Writes what is kept, whole, in place of the last. */
  save(): void {
    writeJson(this.file, this.kept);
  }
}
