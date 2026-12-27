import { existsSync, readFileSync } from "node:fs";
import { KEEP_LOG_DAYS } from "./gc";
import { REGISTRY_LOG } from "./paths";
import { loadRegistry } from "./orchestration/registry";
import { ACCEPTING, CANDIDATE, COUNTED, DECIDES, RETURNING, REVIEW } from "./signals";
import { ROOM_GROUP } from "./room/status";
import { inRoom } from "../shared/workflow";

/** What the room did, for its owner: mail counted per project and signal. */

interface LogLine {
  at: string;
  from: string;
  to: string;
  signal: string;
}

/** The lines of a JSON-lines file that parse; a missing file is none. */
function readJsonl<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as T];
      } catch {
        return [];
      }
    });
}

/** The signal a mail is counted under, "other" for one not counted. */
const countedSignal = (signal: string): string => (COUNTED.includes(signal) ? signal : "other");

/** The mail counted by project and signal, and how often each seat was sent back; a mail between the room's own seats and a project counts for the project. */
function tally(lines: readonly LogLine[], placeOf: ReadonlyMap<string, string>) {
  const perProject = new Map<string, Map<string, number>>();
  const sentBack = new Map<string, Map<string, number>>();
  for (const line of lines) {
    const places = [placeOf.get(line.from), placeOf.get(line.to)].filter((place) => place !== undefined);
    const project = places.find((place) => place !== ROOM_GROUP.key) ?? places[0] ?? "(unknown)";
    const counts = perProject.get(project) ?? new Map<string, number>();
    const signal = countedSignal(line.signal);
    counts.set(signal, (counts.get(signal) ?? 0) + 1);
    perProject.set(project, counts);
    if (RETURNING.includes(signal)) {
      const seats = sentBack.get(project) ?? new Map<string, number>();
      sentBack.set(project, seats.set(line.to, (seats.get(line.to) ?? 0) + 1));
    }
  }
  return { perProject, sentBack };
}

/** What a project's counts say about how the room is working. */
function notesOf(counts: ReadonlyMap<string, number>, sentBack: ReadonlyMap<string, number> | undefined): string[] {
  const n = (signals: Iterable<string>) => [...signals].reduce((sum, signal) => sum + (counts.get(signal) ?? 0), 0);
  const notes: string[] = [];
  if (n([CANDIDATE]) > 0)
    notes.push(
      `candidates ${n([CANDIDATE])} → accepted ${n(ACCEPTING)}, rejected ${n(RETURNING)}, reviews ${n([REVIEW])}`,
    );
  const thrice = [...(sentBack?.values() ?? [])].filter((count) => count >= 3).length;
  if (thrice > 0) notes.push(`seats sent back 3 times or more: ${thrice}`);
  if (n(DECIDES) > 0) notes.push(`decisions escalated ${n(DECIDES)}`);
  return notes;
}

/** Signals mailed in the last `asked` days per project, a seat counted under the room's group, in open mode its folder, else the name the project fixed for it is registered by now, then the lines `mail` adds. */
export function roomStats(
  asked: number,
  posted: (since: string) => readonly LogLine[],
  mail: (since: string) => readonly string[] = () => [],
): string {
  const days = Math.min(Math.max(1, asked), KEEP_LOG_DAYS);
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const used = mail(since);
  const lines = posted(since);
  if (lines.length === 0) return [`no mail in the last ${days} days`, ...used].join("\n");

  const registry = loadRegistry();
  const names = new Map(registry?.projects.map((project) => [project.cwd, project.name]));
  const placeOf = new Map<string, string>();
  for (const rec of readJsonl<{ agentId: string; role?: string; cwd?: string; project?: unknown }>(REGISTRY_LOG)) {
    const place = inRoom(rec.role)
      ? ROOM_GROUP.key
      : !registry
        ? rec.cwd || undefined
        : typeof rec.project === "string"
          ? names.get(rec.project)
          : undefined;
    if (place !== undefined) placeOf.set(rec.agentId, place);
    else placeOf.delete(rec.agentId);
  }
  const { perProject, sentBack } = tally(lines, placeOf);
  const out: string[] = [`mail in the last ${days} days: ${lines.length}`];
  for (const [project, counts] of perProject) {
    const row = [...counts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([signal, count]) => `${signal} ${count}`)
      .join(", ");
    out.push(`${project === ROOM_GROUP.key ? ROOM_GROUP.name : project}: ${row}`);
    const notes = notesOf(counts, sentBack.get(project));
    if (notes.length) out.push(`  ${notes.join(" · ")}`);
  }
  return [...out, ...used].join("\n");
}
