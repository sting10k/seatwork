import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isInside, readBounded, realPath } from "../files";
import { LOCAL_LAWS_DIR, PACKS_DIR } from "../paths";
import { plainText } from "../persisted";
import { frontMatter } from "./front-matter";

/** What an owner adds to the room beside its own files, read anew at each use: packs, each a folder under packs/ of skills by role (skills/<role>/<skill>/SKILL.md), law presets (laws/<id>.md) and lines for a role's prompt (prompts/<role>.md); and law presets of this machine alone, under laws-local/. */

export const SLUG = /^[a-z][a-z0-9-]{1,48}$/;
const PACKS_MOST = 16;
const SKILLS_MOST = 32;
const LAWS_MOST = 64;
const PRESETS_MOST = 16;
const SKILL_ENTRIES_MOST = 64;
const SKILL_BYTES_MOST = 256 * 1024;
const SKILL_DEPTH = 4;
const TEXT_BYTES_MOST = 16 * 1024;
const TOLD_MOST = 200;

/** An installed pack: its folder's name, which orders the packs, and the folder. */
interface Pack {
  id: string;
  dir: string;
}

/** A skill a pack gives a role: the folder its own folder lies in, and the pack it comes from as the screen names it. */
interface PackSkill {
  name: string;
  dir: string;
  source: string;
}

/** A law preset as the screen lists it; `source` is the pack it comes from, or `local`. */
interface LawPresetInfo {
  id: string;
  name: string;
  description: string;
  source: string;
}

/** A law preset with the rules it adds to a project's law. */
export interface LawPreset extends LawPresetInfo {
  body: string;
}

const told = new Set<string>();

/** Says once in the log what of a pack is not read, and why. */
function leftOut(what: string, why: string): void {
  const line = `seatwork: ${what} is not read: ${why}`;
  if (told.has(line) || told.size >= TOLD_MOST) return;
  told.add(line);
  console.error(line);
}

/** The names in a folder, sorted; none where it cannot be read. */
function namesIn(dir: string): string[] {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
}

/** The first `most` of `names`, the log told of the rest. */
function bounded(names: string[], most: number, dir: string): string[] {
  if (names.length > most) leftOut(`what follows ${names[most - 1]} in ${dir}`, `the room reads ${most} there at most`);
  return names.slice(0, most);
}

/** Whether a path, its links followed, lies in the folder `root` and is not that folder. */
function inside(file: string, root: string): boolean {
  try {
    const [real, base] = [realPath(file), realPath(root)];
    return real !== base && isInside(real, base);
  } catch {
    return false;
  }
}

/** The packs installed, by name. */
function packs(): Pack[] {
  const found = namesIn(PACKS_DIR).filter((id) => {
    const dir = join(PACKS_DIR, id);
    if (!SLUG.test(id) || !statSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
    if (inside(dir, PACKS_DIR)) return true;
    leftOut(dir, "it is a link out of the packs folder");
    return false;
  });
  return bounded(found, PACKS_MOST, PACKS_DIR).map((id) => ({ id, dir: join(PACKS_DIR, id) }));
}

/** Why a skill's folder is not taken: a link in it leads out of its pack, or it is larger than a skill may be; null where it is. */
function skillFault(dir: string, root: string): string | null {
  let entries = 0;
  let bytes = 0;
  const walk = (at: string, depth: number): string | null => {
    if (depth > SKILL_DEPTH) return `its folders go more than ${SKILL_DEPTH} deep`;
    for (const name of readdirSync(at)) {
      const file = join(at, name);
      if (lstatSync(file).isSymbolicLink() && !inside(file, root)) return `${file} is a link out of its pack`;
      const stat = statSync(file);
      entries += 1;
      bytes += stat.isFile() ? stat.size : 0;
      if (entries > SKILL_ENTRIES_MOST) return `it holds more than ${SKILL_ENTRIES_MOST} files and folders`;
      if (bytes > SKILL_BYTES_MOST) return `it is larger than ${SKILL_BYTES_MOST} bytes`;
      const fault = stat.isDirectory() ? walk(file, depth + 1) : null;
      if (fault) return fault;
    }
    return null;
  };
  if (!inside(dir, root)) return "it is a link out of its pack";
  try {
    return walk(dir, 0);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The skills the installed packs give a role, in the packs' order; a name two packs give is there twice, the first pack's first. */
export function packSkills(role: string): PackSkill[] {
  return packs().flatMap((pack) => {
    const dir = join(pack.dir, "skills", role);
    const named = namesIn(dir).filter((name) => SLUG.test(name) && existsSync(join(dir, name, "SKILL.md")));
    return bounded(named, SKILLS_MOST, dir).flatMap((name) => {
      const fault = skillFault(join(dir, name), pack.dir);
      if (fault) leftOut(join(dir, name), fault);
      return fault ? [] : [{ name, dir, source: `pack:${pack.id}` }];
    });
  });
}

/** A text file under `root`, as plain text; null where there is none, or where it is a link out of `root` or longer than the room reads. */
function textIn(file: string, root: string): string | null {
  if (!existsSync(file)) return null;
  try {
    if (!inside(file, root)) throw new Error("it is a link out of its folder");
    return plainText(readBounded(file, TEXT_BYTES_MOST) ?? "");
  } catch (error) {
    leftOut(file, error instanceof Error ? error.message : String(error));
    return null;
  }
}

/** The lines the installed packs add to a role's prompt, in the packs' order. */
export function promptAddenda(role: string): string[] {
  return packs().flatMap(({ dir }) => textIn(join(dir, "prompts", `${role}.md`), dir)?.trim() || []);
}

/** Where law presets lie, in the order a name is looked up in: each pack's, then this machine's own. */
const lawFolders = (): { dir: string; root: string; source: string }[] => [
  ...packs().map(({ id, dir }) => ({ dir: join(dir, "laws"), root: dir, source: `pack:${id}` })),
  { dir: LOCAL_LAWS_DIR, root: LOCAL_LAWS_DIR, source: "local" },
];

/** The preset `id` in the first of `folders` that has one the room reads. */
function presetIn(folders: ReturnType<typeof lawFolders>, id: string): LawPreset | null {
  for (const { dir, root, source } of folders) {
    const text = textIn(join(dir, `${id}.md`), root);
    if (text === null) continue;
    const { name, description, body } = frontMatter(text);
    return { id, name: name || id, description, source, body };
  }
  return null;
}

/** The law presets `ids` names that are installed, in its order. */
export function lawPresets(ids: readonly string[]): LawPreset[] {
  if (!ids.length) return [];
  const folders = lawFolders();
  return ids.flatMap((id) => presetIn(folders, id) ?? []);
}

/** Every law preset a project may take, by id. */
export function availableLawPresets(): LawPresetInfo[] {
  const folders = lawFolders();
  const ids = folders.flatMap(({ dir }) => {
    const named = namesIn(dir).flatMap((file) => (file.endsWith(".md") ? file.slice(0, -3) : []));
    return bounded(
      named.filter((id) => SLUG.test(id)),
      LAWS_MOST,
      dir,
    );
  });
  return [...new Set(ids)].sort().flatMap((id) => {
    const preset = presetIn(folders, id);
    return preset ? [{ id, name: preset.name, description: preset.description, source: preset.source }] : [];
  });
}

/** The law a project's seats read: the rules of its presets, in their order, then its own; its own alone where they add none. */
export function effectiveLaw(presets: readonly LawPreset[], own: string | null): string | null {
  return [...presets.map((preset) => preset.body), own].filter(Boolean).join("\n\n") || own;
}

/** What to fix where `value`, which `where` names, is no list of law presets; null where it is one. */
export function lawPresetsFault(value: unknown, where: string): string | null {
  const fits =
    Array.isArray(value) &&
    value.length <= PRESETS_MOST &&
    new Set(value).size === value.length &&
    value.every((id) => typeof id === "string" && SLUG.test(id));
  return fits
    ? null
    : `${where} is ${JSON.stringify(value)?.slice(0, 60)}, and only a list of at most ${PRESETS_MOST} law presets, each named once by its file's name without .md, is read there`;
}

/** The law presets a project's settings name, installed or not; none where they name them in a shape the room does not read. */
export function lawPresetIds(settings: Record<string, unknown>): string[] {
  const ids = settings.lawPresets;
  return ids === undefined || lawPresetsFault(ids, "") ? [] : (ids as string[]);
}
