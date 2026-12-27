import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, mock } from "node:test";
import contribute from "../../index.server";
import { fetchablePortNow } from "./port";
import { installRoom, ROOM_HOME } from "./room";
import { roomSeats } from "./seats";
import { fakeServer } from "./server";

/** The plugin started on a stand-in Paseo, for a whole test file or for one test, with the console quiet while it runs. */

/** Changes the room home's policy file in place. */
export function editPolicy(change: (policy: Record<string, any>) => void): void {
  const file = join(ROOM_HOME, "policy.json");
  const policy = JSON.parse(readFileSync(file, "utf8"));
  change(policy);
  writeFileSync(file, JSON.stringify(policy));
}

/** Gives a room home's policy that asks for any free port one Node's fetch reaches, so that a seat's hook and a test can call the room's server. */
export function fetchableRoomPort(): void {
  if (!existsSync(join(ROOM_HOME, "policy.json"))) return;
  const port = fetchablePortNow();
  editPolicy((policy) => {
    if (policy.mail?.port === 0) policy.mail.port = port;
  });
}

/** Turns the room's decisions on in its policy, as its owner does. */
export const decisionsOn = (policy: Record<string, any>): void => {
  policy.decisions.mode = "on";
};

/** What a file sets around the plugin's start: a change to the policy, the stand-in client's parts it fills in before the plugin gets it, mock timers (the minute's intervals, the clock as well, from now, or the clock and every timeout too), and its own steps before the start and after the stop. */
interface Around {
  policy?: (policy: Record<string, any>) => void;
  client?: Record<string, unknown>;
  seams?: readonly string[];
  timers?: "minute" | "clock" | "timeouts";
  before?: () => void;
  after?: () => void;
}

/** Starts the plugin before a file's tests on a room set up with `providers` (none set up for null) and stops it after them; the stand-in Paseo, the room's seats, and a restart and a stop for a test that needs them. */
export function pluginRoom(providers: string[] | null, around: Around = {}) {
  const paseo = fakeServer(around.seams);
  const output = { log: console.log, error: console.error };
  let dispose = async () => {};
  before(() => {
    if (providers) installRoom(providers);
    // the app's config holds the providers the room was set up with
    paseo.client.config = {
      get: async () => ({ config: { providers: Object.fromEntries((providers ?? []).map((id) => [id, {}])) } }),
    };
    if (around.policy) editPolicy(around.policy);
    around.before?.();
    fetchableRoomPort();
    if (around.client) Object.assign(paseo.client, around.client);
    console.log = console.error = () => {};
    if (around.timers === "minute") mock.timers.enable({ apis: ["setInterval"] });
    if (around.timers === "clock") mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
    if (around.timers === "timeouts")
      mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: Date.now() });
    dispose = contribute(paseo.server);
  });
  after(async () => {
    if (around.timers) mock.timers.reset();
    paseo.releaseAll();
    await dispose();
    around.after?.();
    Object.assign(console, output);
  });
  const seats = roomSeats(paseo);
  return {
    ...paseo,
    ...seats,
    /** The plugin as Paseo starts it again: stopped, then contributed anew, and the seats open given the new instance's tools as Paseo opens each again; what the seats do `meanwhile` no instance hears. */
    async restart(meanwhile?: () => unknown): Promise<void> {
      paseo.releaseAll();
      await dispose();
      await meanwhile?.();
      dispose = contribute(paseo.server);
      await seats.restarted();
    },
    /** The plugin stopped for good: the file's end has nothing left to stop. */
    async stop(): Promise<void> {
      paseo.releaseAll();
      await dispose();
      dispose = async () => {};
    },
  };
}

/** Runs `work` with the plugin started on a stand-in Paseo, its client `client` where given, and stops it after, whatever happens. */
export async function withPlugin<T>(
  work: (paseo: ReturnType<typeof fakeServer>) => Promise<T>,
  client?: Record<string, unknown>,
): Promise<T> {
  const paseo = fakeServer();
  if (client) Object.assign(paseo.client, client);
  const output = { log: console.log, error: console.error };
  console.log = console.error = () => {};
  const dispose = contribute(paseo.server);
  try {
    return await work(paseo);
  } finally {
    paseo.releaseAll();
    await dispose();
    Object.assign(console, output);
  }
}
