/** Test room support: the throwaway homes test/isolate.cjs made for this process (a run without it would reach the real ones), and the plugin folder whose room files and policy ship into them. */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PaseoHost } from "../../server/paseo/host";

const base = process.env.SEATWORK_TEST_BASE;
if (!base) throw new Error("run the tests with npm test: test/isolate.cjs gives them homes of their own");

export const ROOM_HOME = process.env.SEATWORK_ROOM_HOME!;
export const USER_CODEX = join(base, "codex");
export const USER_PI = join(base, "pi");
export const PROJECT = join(base, "project");
export const USER_HOME = join(base, "home");

export const PLUGIN_DIR = join(__dirname, "..", "..");

/** The seats the room keeps a retry or a count of tries for, as it writes them while it reads a failed turn: a resume rests on one. */
export const keptRetries = (): string[] =>
  existsSync(join(ROOM_HOME, "recovery.json"))
    ? Object.keys(JSON.parse(readFileSync(join(ROOM_HOME, "recovery.json"), "utf8")) as object)
    : [];

/** Puts the stores' layout scripts where a store looks for them: they ship with the room files. */
export function shipSql(): void {
  cpSync(join(PLUGIN_DIR, "room", "sql"), join(ROOM_HOME, "room", "sql"), { recursive: true });
}

/** A room home as setting the room up leaves it: the room files, the policy and the enabled seats. */
export function installRoom(providers: string[]): void {
  cpSync(join(PLUGIN_DIR, "room"), join(ROOM_HOME, "room"), { recursive: true });
  const policy = JSON.parse(readFileSync(join(PLUGIN_DIR, "paseo", "policy.json"), "utf8"));
  policy.mail.port = 0; // any free port
  writeFileSync(join(ROOM_HOME, "policy.json"), JSON.stringify(policy));
  writeFileSync(join(ROOM_HOME, "seats.json"), JSON.stringify({ providers, source: PLUGIN_DIR }));
  // set up by the plugin version under test: a room from another version is asked to apply again first
  writeFileSync(
    join(ROOM_HOME, "setup.json"),
    JSON.stringify({ version: JSON.parse(readFileSync(join(PLUGIN_DIR, "package.json"), "utf8")).version }),
  );
}

/** Gives the installed room's Peer a tier on a second family, Codex, whatever the shipped table holds. */
export function secondFamily(): void {
  const table = join(ROOM_HOME, "room", "models.json");
  const models = JSON.parse(readFileSync(table, "utf8"));
  models.peer.tiers.second = {
    providers: ["codex-peer/gpt-6"],
    thinking: "high",
    use: "a second opinion from another family",
    never: "routine implementation",
  };
  writeFileSync(table, JSON.stringify(models));
}

/** The timeline lines kept in a project's home, oldest first; none before its store exists. */
export function timelineLines(
  home: string,
): { seat: string; kind: string; text: string; tier: string; sources: string; knownTo: string }[] {
  const file = join(home, "knowledge", "knowledge.db");
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db
      .prepare("SELECT seat, kind, text, tier, sources, known_to AS knownTo FROM timeline_lines ORDER BY id")
      .all()
      .map((row) => ({ ...row }) as never);
  } finally {
    db.close();
  }
}

/** Registers the folder `root` as the project `name`, made if missing, with these files in its home (`project.json`, `law.md`…); the room is in registry mode from then on. Its home. */
export function registerProject(root: string, name: string, files: Record<string, string> = {}): string {
  const file = join(ROOM_HOME, "projects.json");
  const registry = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { projects: [] };
  registry.projects = [...registry.projects.filter((p: { name: string }) => p.name !== name), { name, cwd: root }];
  writeFileSync(file, JSON.stringify(registry));
  mkdirSync(root, { recursive: true });
  const home = join(ROOM_HOME, "projects", name);
  mkdirSync(home, { recursive: true });
  for (const [path, text] of Object.entries(files)) writeFileSync(join(home, path), text);
  return home;
}

/** The room's Host over a stand-in Paseo client. */
export function hostOf(paseo: unknown): PaseoHost {
  return new PaseoHost(paseo as never);
}

export const MAIL_POLICY = {
  port: 0,
  gatherReviews: true,
  quietChars: 600,
  dedupeSeconds: 300,
} as const;

export interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

export function deferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
