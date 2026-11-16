import { runGit } from "./git";

/** Whether a branch holds a change by its content, however the change came there: a merge, a squash, a rebase, a cherry-pick or a copy by hand. */

/** A change as the files it set, each with the blobs it may stand at; "" for a file it removed. */
export type Wanted = Map<string, Set<string>>;

/** A commit at which a change stands, and its parents. */
export interface Landed {
  at: string;
  parents: string[];
}

const LOOKED = 50;
const KEPT = 200;
const GIT = { timeoutMs: 15_000, maxBytes: 8 << 20 };
const ABSENT = /^0+$/;
const HEADER = /^[0-9a-f]{40,64}( [0-9a-f]{40,64})*$/;

const changes = new Map<string, Wanted>();

/** Pathspecs that name each path from the work tree's top, as written. */
const specs = (paths: Iterable<string>): string[] => [...paths].map((path) => `:(top,literal)${path}`);

/** The blob of each path `commit` holds, by path; a path it lacks is left out; null when git fails. */
async function blobsAt(cwd: string, commit: string, paths: Iterable<string>): Promise<Map<string, string> | null> {
  const ran = await runGit(cwd, ["ls-tree", "-r", "-z", "--full-tree", commit, "--", ...specs(paths)], GIT);
  if (ran.code !== 0) return null;
  const out = new Map<string, string>();
  for (const row of ran.out.split("\0")) {
    const tab = row.indexOf("\t");
    if (tab > 0) out.set(row.slice(tab + 1), row.slice(0, tab).split(" ")[2] ?? "");
  }
  return out;
}

/** The files the change from `from` to `to` set, the first `most`, each with the blob `to` holds; kept once read, as commits never change; null when git fails. */
export async function changeOf(cwd: string, from: string, to: string, most: number): Promise<Wanted | null> {
  const key = `${from}..${to}:${most}`;
  const kept = changes.get(key);
  if (kept) return kept;
  const ran = await runGit(
    cwd,
    ["-c", "core.quotePath=false", "diff", "--raw", "--no-abbrev", "-z", "--no-renames", from, to],
    GIT,
  );
  if (ran.code !== 0) return null;
  const out: Wanted = new Map();
  const parts = ran.out.split("\0");
  for (let i = 0; i + 1 < parts.length && out.size < most; i += 2) {
    const blob = parts[i].split(" ")[3] ?? "";
    out.set(parts[i + 1], new Set([ABSENT.test(blob) ? "" : blob]));
  }
  if (changes.size >= KEPT) changes.delete(changes.keys().next().value!);
  changes.set(key, out);
  return out;
}

/** Whether every file of a change stands at one of its blobs. */
const holds = (state: Map<string, string>, wanted: Wanted): boolean =>
  [...wanted].every(([path, blobs]) => blobs.has(state.get(path) ?? ""));

/** The newest commit of `head`'s first-parent line, past `past` when given, after which every file of `wanted` stands at one of its blobs, read back from `head` over the last LOOKED commits that touch them; null when none does, undefined when git fails. */
export async function landedAt(
  cwd: string,
  head: string,
  wanted: Wanted,
  past: string | null = null,
): Promise<Landed | null | undefined> {
  const [state, log] = await Promise.all([
    blobsAt(cwd, head, wanted.keys()),
    runGit(
      cwd,
      [
        "-c",
        "core.quotePath=false",
        "log",
        "--first-parent",
        "-m",
        "--raw",
        "--no-abbrev",
        "--no-renames",
        "-z",
        "--format=%H %P",
        `--max-count=${LOOKED}`,
        head,
        ...(past ? [`^${past}`] : []),
        "--",
        ...specs(wanted.keys()),
      ],
      GIT,
    ),
  ]);
  if (!state || log.code !== 0) return undefined;
  const parts = log.out.split("\0").map((part) => part.replace(/^\n/, ""));
  for (let i = 0; i < parts.length; i += 1) {
    if (!HEADER.test(parts[i])) continue;
    const [at, ...parents] = parts[i].split(" ");
    if (holds(state, wanted)) return { at, parents };
    // the files as they stood before this commit
    for (i += 1; i + 1 < parts.length && parts[i].startsWith(":"); i += 2) {
      const before = parts[i].split(" ")[2] ?? "";
      if (ABSENT.test(before)) state.delete(parts[i + 1]);
      else state.set(parts[i + 1], before);
    }
    i -= 1;
  }
  return null;
}
