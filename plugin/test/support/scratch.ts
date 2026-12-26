import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock } from "node:test";
import { SCRATCH_FILE } from "../../server/paths";
import { Scratch, type ScratchDeps } from "../../server/scratch";
import settings from "../../shared/settings.json";

/** The seats' temporary folders as a room keeps them, on an app that holds the archives a test gives it. */

const HOUR_MS = 3_600_000;
export const KEEP_MS = settings.keepScratchHours * HOUR_MS;

/** The room's temporary folders with `over` in place of an app that archived nothing, no hand-in waiting and no floor. */
export function scratchOf(over: Partial<ScratchDeps> = {}): Scratch {
  return new Scratch({
    host: { archivedAt: async () => null },
    awaitsVerdict: () => false,
    floorGiB: 0,
    log: () => {},
    ...over,
  });
}

/** Runs `work` with the clock `ms` back. */
export function ago<T>(ms: number, work: () => T): T {
  mock.timers.enable({ apis: ["Date"], now: Date.now() - ms });
  try {
    return work();
  } finally {
    mock.timers.reset();
  }
}

/** Runs `work` to its end with the clock `ms` ahead. */
export async function ahead<T>(ms: number, work: () => Promise<T>): Promise<T> {
  mock.timers.enable({ apis: ["Date"], now: Date.now() + ms });
  try {
    return await work();
  } finally {
    mock.timers.reset();
  }
}

/** Fills `dir` with `files` small files, fifty a folder. */
export function fill(dir: string, files: number): void {
  for (let index = 0; index < files; index += 1) {
    const folder = join(dir, `part${Math.floor(index / 50)}`);
    if (index % 50 === 0) mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, `file${index}`), "x");
  }
}

/** An app's archives, by seat, and the room's temporary folders on it: `opens` a seat with `files` in its folder, whose path it gives, and `closes` one the app archived `ms` ago, as the room heard it then. */
export function closedSeats(over: Partial<ScratchDeps> = {}) {
  const archives = new Map<string, string>();
  const scratch = scratchOf({ host: { archivedAt: async (seat) => archives.get(seat) ?? null }, ...over });
  const opens = (seat: string, files = 1): string => {
    const dir = scratch.folderFor(seat);
    fill(dir, files);
    return dir;
  };
  const closes = (seat: string, ms = KEEP_MS): void =>
    ago(ms, () => {
      archives.set(seat, new Date().toISOString());
      scratch.archived(seat, archives.get(seat));
    });
  return { scratch, archives, opens, closes };
}

/** The rows of the record as they are on disk. */
export const recorded = (): any[] => JSON.parse(readFileSync(SCRATCH_FILE, "utf8"));

/** Changes the rows of the record on disk, for a room that reads it anew. */
export function editRecord(change: (rows: any[]) => unknown): void {
  const rows = recorded();
  change(rows);
  writeFileSync(SCRATCH_FILE, JSON.stringify(rows));
}
