import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSeat } from "../../orchestration/seats";
import { laySignInLink } from "../../orchestration/runtimes";
import { ACP_AGENTS } from "../../../shared/harness";
import { machinePolicy, planRoom, type Catalog, type RoomPlan, type Setup } from "./plan";
import { readSetup, stampVersion, writeRoomHome } from "./room-home";
import { parseJson } from "../../persisted";

/** What setting the room up reads from and writes to: the plugin folder, the room home, the harness catalogs, the version, and the fork's seams the daemon advertises (none for upstream Paseo). */
interface RoomSource {
  pluginDir: string;
  roomHome: string;
  catalog: Catalog;
  version: string;
  seams: readonly string[] | undefined;
}

/** Sets the room up: its home, its seats in Paseo through `tell`, then its version. */
export async function setUpRoom(
  source: RoomSource,
  setup: Setup,
  tell: (plan: RoomPlan) => void | Promise<unknown>,
): Promise<RoomPlan> {
  laySignIns(source, setup);
  const plan = await planRoom({ ...source, setup });
  writeRoomHome({ ...source, plan, setup });
  await tell(plan);
  stampVersion(source.roomHome, source.version);
  return plan;
}

/** Makes or takes each ACP agent's sign-in link as the policy this setup lays has it, before the plan reads which homes are signed in. */
function laySignIns(source: RoomSource, setup: Setup): void {
  const { policy } = machinePolicy(source.pluginDir, source.roomHome, setup);
  for (const agent of Object.keys(ACP_AGENTS)) laySignInLink(agent, { acp: { agents: policy.acp?.agents ?? {} } });
}

/** The plugin folder a room home was last set up from. */
export function sourceOf(roomHome: string): string | null {
  const file = join(roomHome, "seats.json");
  if (!existsSync(file)) return null;
  const { source } = parseJson(readFileSync(file, "utf8")) as { source?: string };
  return source && existsSync(join(source, "room", "models.json")) ? source : null;
}

/** Adds seats to a room that is set up; they are kept in setup.json, so every later setup keeps them. */
export async function addSeats(source: RoomSource, providers: string[]): Promise<RoomPlan> {
  for (const provider of providers)
    if (!parseSeat(provider)) throw new Error(`"${provider}" is not a seat: a seat is <harness>-<role>`);
  const before = readSetup(source.roomHome);
  const setup = { ...before, seats: [...new Set([...(before.seats ?? []), ...providers])] };
  laySignIns(source, setup);
  const plan = await planRoom({ ...source, setup });
  writeRoomHome({ ...source, plan, setup, seatsOnly: true });
  return plan;
}
