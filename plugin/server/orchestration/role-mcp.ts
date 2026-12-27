import { isObject } from "../../shared/json";

/** The MCP servers the owner gives a role's seats in the policy's `mcp`, checked and with their secrets read from the environment. */

/** The policy's `mcp`: servers by name, and the names each role's seats get. */
export interface McpPolicy {
  servers: Record<string, unknown>;
  roles: Record<string, string[]>;
}

/** A server as a seat is opened with it; `env` and `headers` hold the values read from the environment. */
export type SeatMcpServer =
  | { type: "stdio"; command: string; args?: string[]; env?: Record<string, string> }
  | { type: "http" | "sse"; url: string; headers?: Record<string, string> };

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/;
const VARIABLE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER = /^[A-Za-z0-9-]{1,64}$/;
const RESERVED = new Set(["seatwork", "paseo"]);
const CONTROL = /[\p{Cc}\u2028\u2029]/u;
const SERVERS_MOST = 8;
const NAMES_MOST = 32;
const ARGS_MOST = 64;
const ARG_CHARS = 4096;
const URL_CHARS = 2048;
const VALUE_CHARS = 8192;
const FROM_MOST = 16;
const SHOWN_CHARS = 40;
const TOLD_MOST = 500;
const FIELDS: Record<SeatMcpServer["type"], string[]> = {
  stdio: ["type", "command", "args", "envFrom"],
  http: ["type", "url", "headersFrom"],
  sse: ["type", "url", "headersFrom"],
};

const told = new Set<string>();
const given = new WeakMap<object, WeakMap<object, Map<string, Record<string, SeatMcpServer>>>>();

/** A name or key from the policy as a refusal quotes it: cut short, control characters escaped. */
const shown = (text: string): string =>
  JSON.stringify(text.length > SHOWN_CHARS ? `${text.slice(0, SHOWN_CHARS)}…` : text);

/** Whether a string from the policy can be passed on as written: not empty, at most `most` characters, no control character. */
const plain = (text: unknown, most: number): text is string =>
  typeof text === "string" && text.length <= most && text.trim().length > 0 && !CONTROL.test(text);

/** An object's own keys, at most `most` of them and one more to show there are more. */
function keysOf(object: Record<string, unknown>, most: number): string[] {
  const keys: string[] = [];
  for (const key in object) {
    if (!Object.hasOwn(object, key)) continue;
    keys.push(key);
    if (keys.length > most) break;
  }
  return keys;
}

/** The values a `from` map names, read from `env`: each key to the value of the variable it names; a string saying what is wrong otherwise. */
function readFrom(
  from: unknown,
  keyShape: RegExp,
  field: string,
  env: NodeJS.ProcessEnv,
): Record<string, string> | string {
  if (!isObject(from)) return `${field} is not an object`;
  const keys = keysOf(from, FROM_MOST);
  if (keys.length > FROM_MOST) return `${field} names more than ${FROM_MOST}`;
  const values: Record<string, string> = {};
  for (const key of keys) {
    const variable = from[key];
    if (!keyShape.test(key)) return `${field} has a key ${shown(key)} that is not a name`;
    if (typeof variable !== "string" || !VARIABLE.test(variable))
      return `${field}.${key} is not the name of an environment variable`;
    const value = env[variable];
    if (!value) return `${variable} is not set in the environment Paseo runs in`;
    if (!plain(value, VALUE_CHARS))
      return `${variable} holds more than ${VALUE_CHARS} characters, or a line break or other control character`;
    // a key such as __proto__ is set as a value of its own
    Object.defineProperty(values, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return values;
}

/** An http or https address with a host, parsed; null for anything else. */
function urlOf(raw: unknown): URL | null {
  if (!plain(raw, URL_CHARS) || /\s/.test(raw)) return null;
  try {
    const url = new URL(raw);
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname ? url : null;
  } catch {
    return null;
  }
}

/** One server of the policy as a seat gets it; a string saying what is wrong otherwise. */
function serverOf(name: string, raw: unknown, env: NodeJS.ProcessEnv): SeatMcpServer | string {
  if (RESERVED.has(name.toLowerCase())) return `${shown(name)} is the room's own name`;
  if (!NAME.test(name)) return "its name is not letters, digits, - or _";
  if (!isObject(raw)) return "it is not an object";
  const type = raw.type;
  if (type !== "stdio" && type !== "http" && type !== "sse") return "its type is not stdio, http or sse";
  const extra = keysOf(raw, FIELDS[type].length + 4).filter(
    (key) => !key.startsWith("$comment") && !FIELDS[type].includes(key),
  );
  if (extra.length)
    return `it has ${extra.slice(0, 4).map(shown).join(", ")}, which a ${type} server here does not take: an environment variable or header that holds a secret goes in ${type === "stdio" ? "envFrom" : "headersFrom"}, by the name of the variable that holds it`;
  if (type === "stdio") {
    if (!plain(raw.command, ARG_CHARS)) return `its command is not one line of at most ${ARG_CHARS} characters`;
    const args = raw.args ?? [];
    if (
      !Array.isArray(args) ||
      args.length > ARGS_MOST ||
      !args.every((arg) => typeof arg === "string" && arg.length <= ARG_CHARS && !CONTROL.test(arg))
    )
      return `its args are not at most ${ARGS_MOST} strings of one line`;
    const values = raw.envFrom === undefined ? {} : readFrom(raw.envFrom, VARIABLE, "envFrom", env);
    if (typeof values === "string") return values;
    return {
      type,
      command: raw.command,
      ...(args.length ? { args: args as string[] } : {}),
      ...(Object.keys(values).length ? { env: values } : {}),
    };
  }
  const url = urlOf(raw.url);
  if (!url) return `its url is not an http or https address of at most ${URL_CHARS} characters`;
  if (url.username || url.password) return "its url carries a user or password: name the secret in headersFrom";
  const values = raw.headersFrom === undefined ? {} : readFrom(raw.headersFrom, HEADER, "headersFrom", env);
  if (typeof values === "string") return values;
  return { type, url: raw.url as string, ...(Object.keys(values).length ? { headers: values } : {}) };
}

/** The servers the policy gives a role's seats, by name: read once for each policy as read from its file, so a seat's start costs the same however the policy is written. */
export function roleMcp(
  policy: McpPolicy | undefined,
  role: string,
  log: (line: string) => void,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, SeatMcpServer> {
  if (!policy) return {};
  let byPolicy = given.get(env);
  if (!byPolicy) given.set(env, (byPolicy = new WeakMap()));
  let byRole = byPolicy.get(policy);
  if (!byRole) byPolicy.set(policy, (byRole = new Map()));
  let servers = byRole.get(role);
  if (!servers) byRole.set(role, (servers = readRole(policy, role, log, env)));
  return servers;
}

/** The servers the policy gives a role's seats, reading at most NAMES_MOST names; what is refused is left out and told to `log`, each line once while this process remembers it. */
function readRole(
  policy: McpPolicy,
  role: string,
  log: (line: string) => void,
  env: NodeJS.ProcessEnv,
): Record<string, SeatMcpServer> {
  const names: unknown = policy.roles?.[role];
  if (names === undefined) return {};
  const tell = (line: string) => {
    if (told.has(line)) return;
    if (told.size >= TOLD_MOST) told.delete(told.values().next().value!);
    told.add(line);
    log(line);
  };
  const refuseList = (why: string) =>
    tell(`mcp: mcp.roles.${role} was refused: ${why}; fix mcp in the room's policy.json`);
  const refuse = (name: string, why: string) =>
    tell(`mcp: the server ${shown(name)} was refused for ${role} seats: ${why}; fix mcp in the room's policy.json`);
  if (!Array.isArray(names)) {
    refuseList("it is not a list of server names");
    return {};
  }
  const servers: Record<string, SeatMcpServer> = {};
  for (const name of new Set(names.slice(0, NAMES_MOST))) {
    if (typeof name !== "string") {
      refuseList("it names something that is not a server name");
      continue;
    }
    if (Object.keys(servers).length >= SERVERS_MOST) {
      refuse(name, `a seat gets at most ${SERVERS_MOST} servers`);
      continue;
    }
    if (!isObject(policy.servers) || !Object.hasOwn(policy.servers, name)) {
      refuse(name, "mcp.servers has no server of that name");
      continue;
    }
    const server = serverOf(name, policy.servers[name], env);
    if (typeof server === "string") refuse(name, server);
    else servers[name] = server;
  }
  if (names.length > NAMES_MOST) refuseList(`it lists more than ${NAMES_MOST} names; the rest are left out`);
  return servers;
}

/** The servers a seat is given at an opening beside those the app saved with it: its role's, less every name it saved, since a name given twice fails the opening. */
export function openingServers(
  role: Record<string, SeatMcpServer>,
  saved: readonly string[],
): Record<string, SeatMcpServer> {
  return Object.fromEntries(Object.entries(role).filter(([name]) => !saved.includes(name)));
}
