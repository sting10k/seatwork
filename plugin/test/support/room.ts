/** Test room support: the throwaway homes test/isolate.cjs made for this process (a run without it would reach the real ones), and the plugin folder whose room files and policy ship into them. */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import shippedPolicy from "../../paseo/policy.json";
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

/** The ports Node's fetch refuses before it connects: the Fetch standard's bad ports (fetch.spec.whatwg.org/#port-blocking, Node's undici `badPorts`), port 0 left out as no system hands it out. */
export const BAD_PORTS: ReadonlySet<number> = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110,
  111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061,
  6000, 6566, 6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

/** A loopback port the system holds for this process until it is let go. */
export interface HeldPort {
  port: number;
  close(): Promise<void>;
}

/** A free loopback port as the system hands one out. */
const systemPort = (): Promise<HeldPort> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () =>
      resolve({
        port: (server.address() as AddressInfo).port,
        close: () => new Promise((closed) => server.close(() => closed())),
      }),
    );
  });

/** A loopback port free now that Node's fetch reaches, from `offer`: one on BAD_PORTS is held while the next is asked for, so it is not handed back, and all are let go at the end; another process may still take the port between its release here and the listen it is chosen for. */
export async function fetchablePort(offer: () => Promise<HeldPort> = systemPort): Promise<number> {
  const refused: HeldPort[] = [];
  try {
    for (;;) {
      const held = await offer();
      if (!BAD_PORTS.has(held.port)) {
        await held.close();
        return held.port;
      }
      refused.push(held);
    }
  } finally {
    await Promise.all(refused.map((held) => held.close()));
  }
}

export const MAIL_CHARS = shippedPolicy.room.params.mailChars;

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
