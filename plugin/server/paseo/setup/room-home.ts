import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stamp } from "../../stamp";
import { parseJson, readText, renameRetrying } from "../../persisted";
import { checkSetup, type RoomPlan, type Setup } from "./plan";
import { capabilitiesOf } from "../../../shared/harness";

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** Writes a file of the room home for its owner only, even if it was there with wider rights; one that holds `text` already is not written again. */
function writePrivate(file: string, text: string): void {
  if (!holds(file, text)) writeFileSync(file, text, { mode: 0o600 });
  ownerOnly(file, 0o600);
}

/** Gives `path` the rights `mode` where it has others; on Windows, whose rights are only read-only or not, where it is read-only. */
function ownerOnly(path: string, mode: number): void {
  const now = statSync(path).mode & 0o777;
  if (process.platform === "win32" ? (now & 0o200) === 0 : now !== mode) chmodSync(path, mode);
}

/** Whether `file` is there and holds `text`. */
function holds(file: string, text: string): boolean {
  try {
    return readFileSync(file, "utf8") === text;
  } catch {
    return false;
  }
}

/** Whether `to` holds the room tree `from` lays, `models` as its models.json, file for file and no entry more. */
function holdsTree(from: string, to: string, models?: string): boolean {
  try {
    const source = readdirSync(from, { withFileTypes: true });
    if (readdirSync(to).length !== source.length) return false;
    return source.every((entry) => {
      const [one, laid] = [join(from, entry.name), join(to, entry.name)];
      if (entry.isDirectory()) return holdsTree(one, laid);
      return (
        !entry.isFile() || holds(laid, models !== undefined && entry.name === "models.json" ? models : readText(one))
      );
    });
  } catch {
    return false;
  }
}

/** Lays the plugin's room tree, all text, at `to`, each file as plain text: a checkout with CRLF line ends lays what one with LF does. */
function layRoomTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const [source, target] = [join(from, entry.name), join(to, entry.name)];
    if (entry.isDirectory()) layRoomTree(source, target);
    else if (entry.isFile()) writeFileSync(target, readText(source));
  }
}

/** setup.json of a room home, checked; {} when the room was never set up there. */
export function readSetup(roomHome: string): Setup {
  const file = join(roomHome, "setup.json");
  if (!existsSync(file)) return {};
  let parsed: unknown;
  try {
    parsed = parseJson(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`${file} is not JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  return checkSetup(parsed, file);
}

/** Moves a room home aside, whole, and returns where it went; it is kept for keepRemovedDays (shared/settings.json), a second later in its name when one moved that second already. */
export function moveRoomHomeAside(roomHome: string): string {
  let at = Date.now();
  while (existsSync(`${roomHome}.removed-${stamp(new Date(at))}`)) at += 1000;
  const target = `${roomHome}.removed-${stamp(new Date(at))}`;
  renameRetrying(roomHome, target);
  return target;
}

/** Puts the tree `next` in the place of `place` and drops the old one; when `next` cannot move in, the old tree goes back, so `place` is never left empty. */
export function swapIn(next: string, place: string): void {
  const previous = `${place}.previous`;
  const had = existsSync(place);
  if (had) renameRetrying(place, previous);
  try {
    renameRetrying(next, place);
  } catch (error) {
    if (had) renameRetrying(previous, place);
    throw error;
  }
  rmSync(previous, { recursive: true, force: true });
}

/** Where projects.json.example puts its project, in this machine's form of a path. */
export const exampleCwd = (platform: NodeJS.Platform = process.platform): string =>
  platform === "win32" ? "C:\\Users\\you\\code\\example" : "/Users/you/code/example";

/** Whether a room is set up in this home: the plugin stays asleep until it is. */
export function isSetUp(roomHome: string): boolean {
  return existsSync(join(roomHome, "policy.json")) && existsSync(join(roomHome, "seats.json"));
}

/** Marks a room home as set up by this plugin version, once Paseo has its seats. */
export function stampVersion(roomHome: string, version: string): void {
  writePrivate(join(roomHome, "setup.json"), json({ ...readSetup(roomHome), version }));
}

/** Keeps in a room home's policy the models its owner had read from an ACP agent itself, in place of any read before: a key setup keeps as the owner's change. */
export function keepAcpModels(roomHome: string, agent: string, models: { id: string; label: string }[]): void {
  const file = join(roomHome, "policy.json");
  const policy = parseJson(readFileSync(file, "utf8"));
  policy.acp.agents[agent].models = models;
  writePrivate(file, json(policy));
}

/** Writes the room home for a plan, keeping mail, logs and the registry; `seatsOnly` only adds seats. */
export function writeRoomHome(input: {
  plan: RoomPlan;
  pluginDir: string;
  roomHome: string;
  setup: Setup;
  seatsOnly?: boolean;
}): void {
  const { plan, pluginDir, roomHome, setup } = input;
  const { version } = readSetup(roomHome);
  // the room home holds mail and copies of the user's harness config: its owner only
  mkdirSync(roomHome, { recursive: true, mode: 0o700 });
  ownerOnly(roomHome, 0o700);

  if (!input.seatsOnly) {
    // the room tree is replaced in one move, so a file dropped from the plugin is dropped here; one that holds it already is left
    const room = join(roomHome, "room");
    const next = `${room}.next`;
    for (const stale of [next, `${room}.previous`]) rmSync(stale, { recursive: true, force: true });
    if (!holdsTree(join(pluginDir, "room"), room, json(plan.models))) {
      layRoomTree(join(pluginDir, "room"), next);
      writeFileSync(join(next, "models.json"), json(plan.models));
      swapIn(next, room);
    }
    writePrivate(join(roomHome, "policy.json"), json(plan.policy));
    writePrivate(join(roomHome, "policy.shipped.json"), json(plan.shipped));
  }
  writePrivate(
    join(roomHome, "seats.json"),
    json({ seats: plan.seats, providers: Object.keys(plan.providers).sort(), source: pluginDir }),
  );
  writePrivate(join(roomHome, "setup.json"), json({ ...setup, version }));

  // runtimes of seats no longer enabled go; a seat on the user's own home of its CLI has none
  const runtimes = join(roomHome, "runtimes");
  if (existsSync(runtimes)) {
    for (const harness of readdirSync(runtimes, { withFileTypes: true })) {
      if (!harness.isDirectory()) continue;
      for (const role of readdirSync(join(runtimes, harness.name), { withFileTypes: true })) {
        const kept = !capabilitiesOf(harness.name)?.userHome && `${harness.name}-${role.name}` in plan.providers;
        if (role.isDirectory() && !kept)
          rmSync(join(runtimes, harness.name, role.name), { recursive: true, force: true });
      }
    }
  }
  const example = json({ projects: [{ name: "example", cwd: exampleCwd() }] });
  if (!existsSync(join(roomHome, "projects.json")) && !holds(join(roomHome, "projects.json.example"), example))
    writeFileSync(join(roomHome, "projects.json.example"), example);
}
