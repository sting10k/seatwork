import { closeSync, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import PROJECT_DOCS from "../../shared/project-docs.json";
import { isObject } from "../../shared/json";
import { isRole } from "../../shared/workflow";
import { ROOM_HOME, USER_HOME } from "../paths";
import { plainText } from "../persisted";

/** The instruction files a seat reads after the room's prompt: the policy's `room.instructions`, then its project's own, each a list for every role or lists by role. */

/** A place that lists instruction files: what it lists, the folder its relative paths lie in, the home its `~/` stands for, and how a log line names it. */
export interface InstructionSource {
  files: unknown;
  base: string;
  home: string;
  where: string;
}

/** The files a list names, as each place writes them: one list every role reads, or `all` and a list by role. */
export type InstructionFiles = string[] | Record<string, string[]>;

const ALL = "all";
const PATH_CHARS = 1024;
const FILE_CHARS = 16 * 1024;
const FILE_BYTES = 3 * FILE_CHARS + 3;
const TOTAL_CHARS = 64 * 1024;
const FILES_MOST = 16;
const KEYS_MOST = 32;
const SHOWN_CHARS = 80;
const TOLD_MOST = 500;
const HOME_PREFIX = /^~[\\/]/;
const CONTROL = /\p{Cc}/u;
const TREE_DEPTH = 64;

const told = new Set<string>();

/** A name from a list as a log line quotes it: cut short, control characters escaped. */
const shown = (text: string): string =>
  JSON.stringify(text.length > SHOWN_CHARS ? `${text.slice(0, SHOWN_CHARS)}…` : text);

/** The room's own list: the policy's `room.instructions`, its paths in the room home. */
export const roomInstructions = (files: unknown): InstructionSource => ({
  files,
  base: ROOM_HOME,
  home: USER_HOME,
  where: "room.instructions in the room's policy.json",
});

/** A project's list: `instructions` of its room.json, its paths in the project's root. */
export const projectInstructions = (files: unknown, root: string, file: string): InstructionSource => ({
  files,
  base: root,
  home: USER_HOME,
  where: `instructions in ${file}`,
});

/** The folders from the git root down to `cwd`, root first, and that root; `cwd` alone, and no root, outside any git tree. */
export function projectFolders(cwd: string): { folders: string[]; root: string | null } {
  const up: string[] = [];
  let dir = path.resolve(cwd);
  let root: string | null = null;
  for (let i = 0; i < TREE_DEPTH && !root; i += 1) {
    up.push(dir);
    if (existsSync(path.join(dir, ".git"))) root = dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { folders: root ? up.reverse() : [path.resolve(cwd)], root };
}

/** A project's own instruction files for a seat in `cwd` whose agent CLI does not read them itself: each folder's from the git root down to `cwd`, or `cwd`'s alone outside any git tree; null where its CLI reads them. */
export function projectDocs(cwd: string, readsItself: boolean): InstructionSource | null {
  if (readsItself) return null;
  const { folders } = projectFolders(cwd);
  return {
    files: folders.map((folder) => path.join(folder, PROJECT_DOCS.file)).filter((file) => existsSync(file)),
    base: folders[0],
    home: USER_HOME,
    where: `the project's ${PROJECT_DOCS.file} files`,
  };
}

/** Whether a harness's agent CLI reads a project's own instruction files itself (shared/project-docs.json), given the trust a Codex seat's home gives its folder (`codexTrust`): Codex reads none in a folder it holds untrusted. */
export const readsProjectDocs = (harness: string, codexTrust: string): boolean =>
  (PROJECT_DOCS.readsItself as Record<string, boolean>)[harness] === true &&
  !(harness === "codex" && codexTrust === "untrusted");

/** The file a listed name stands for on platform `p`: under `home` for `~/` or `~\`, as written when absolute (a drive or UNC path on Windows), else under `base`; null for anything that is not one line of at most PATH_CHARS characters. */
export function instructionPath(name: unknown, base: string, home: string, p: path.PlatformPath = path): string | null {
  if (typeof name !== "string" || !name.trim() || name.length > PATH_CHARS || CONTROL.test(name)) return null;
  if (HOME_PREFIX.test(name)) return p.join(home, name.slice(2));
  return p.isAbsolute(name) ? p.normalize(name) : p.join(base, name);
}

/** An object's own keys, at most `most` of them. */
function keysOf(object: Record<string, unknown>, most: number): string[] {
  const keys: string[] = [];
  for (const key in object) {
    if (keys.length === most) break;
    if (Object.hasOwn(object, key)) keys.push(key);
  }
  return keys;
}

/** The lists a place gives a role, in order: its one list, or its `all` list then the role's; what is no list, and a key that is no role, are told. */
function listsFor(source: InstructionSource, role: string, tell: (line: string) => void): unknown[][] {
  const { files, where } = source;
  if (files === undefined || files === null) return [];
  if (Array.isArray(files)) return [files];
  if (!isObject(files)) {
    tell(`instructions: ${where} was not read: it is neither a list of files nor lists by role`);
    return [];
  }
  for (const key of keysOf(files, KEYS_MOST))
    if (key !== ALL && !key.startsWith("$comment") && !isRole(key))
      tell(`instructions: ${shown(key)} of ${where} was not read: it is no role of the room; the rest applies`);
  return [ALL, role].flatMap((key) => {
    const list = Object.hasOwn(files, key) ? files[key] : undefined;
    if (list === undefined) return [];
    if (Array.isArray(list)) return [list];
    tell(`instructions: ${shown(key)} of ${where} was not read: it is not a list of files`);
    return [];
  });
}

/** The first FILE_CHARS characters of a file, plain and trimmed, read from at most FILE_BYTES of it, and its real path; why not, where it cannot be read. */
function readInstruction(file: string): { text: string; real: string } | { why: string; missing?: true } {
  let fd: number | undefined;
  try {
    const stat = statSync(file);
    if (!stat.isFile()) return { why: "it is not a file" };
    const real = realpathSync.native(file);
    fd = openSync(file, "r");
    const buffer = Buffer.alloc(Math.min(stat.size, FILE_BYTES));
    const read = readSync(fd, buffer, 0, buffer.length, 0);
    return {
      text: plainText(buffer.toString("utf8", 0, read))
        .trim()
        .slice(0, FILE_CHARS),
      real,
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { why: "there is no such file", missing: true };
    return { why: `it cannot be read (${code ?? (error instanceof Error ? error.message : String(error))})` };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The text of the files `sources` give a role, in their order and each file once: at most FILES_MOST names, FILE_CHARS of a file and TOTAL_CHARS in all; what is left out is told to `log`, each line once while this process remembers it, and nothing is told without one. */
export function instructionText(
  sources: readonly InstructionSource[],
  role: string,
  log?: (line: string) => void,
): string | null {
  const tell = (line: string) => {
    if (!log || told.has(line)) return;
    if (told.size >= TOLD_MOST) told.delete(told.values().next().value!);
    told.add(line);
    log(line);
  };
  const seen = new Set<string>();
  const texts: string[] = [];
  let names = 0;
  let left = TOTAL_CHARS;
  for (const source of sources)
    for (const list of listsFor(source, role, tell))
      for (const name of list) {
        if (names === FILES_MOST) {
          tell(`instructions: a seat reads at most ${FILES_MOST} files; the rest of ${source.where} was not read`);
          return texts.join("\n\n") || null;
        }
        names += 1;
        const what = typeof name === "string" ? shown(name) : "an entry";
        const file = instructionPath(name, source.base, source.home);
        if (!file) {
          tell(
            `instructions: ${what} of ${source.where} was not read: it is not a path of one line and at most ${PATH_CHARS} characters`,
          );
          continue;
        }
        if (seen.has(file)) continue;
        seen.add(file);
        const read = readInstruction(file);
        if ("why" in read) {
          // a listed file not written yet, such as the room's own AGENTS.md, is no fault
          tell(
            read.missing
              ? `instructions: ${what} of ${source.where} is not there yet; seats start without it`
              : `instructions: ${what} of ${source.where} was not read: ${read.why}`,
          );
          continue;
        }
        if (read.real !== file && seen.has(read.real)) continue;
        seen.add(read.real);
        if (!read.text) continue;
        if (read.text.length > left)
          tell(
            `instructions: ${what} of ${source.where} was not read whole: the files a seat reads hold at most ${TOTAL_CHARS} characters`,
          );
        const text = read.text.slice(0, left);
        if (text) texts.push(text);
        left -= text.length;
      }
  return texts.join("\n\n") || null;
}
