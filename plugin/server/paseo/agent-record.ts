import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import limits from "../../shared/host.json";
import type { SavedServers } from "../host";
import { PASEO_HOME } from "../paths";
import { parseJson } from "../persisted";

/** The names of the MCP servers Paseo saved with an agent, read from its own record files (`<Paseo home>/agents/[<project folder>/]<id>.json`, key `config.mcpServers`), names only: a work-around of the plugin API, which goes once the fork's open hook gives the saved names. */

const RECORD_BYTES_MOST = limits.agentRecordMostBytes;
const FOLDERS_MOST = limits.agentFoldersMost;
const ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** The record files Paseo may hold for an agent, where its own scan looks: the agents folder and each folder in it, FOLDERS_MOST at most; a string saying why they cannot be looked through. */
function recordFiles(agents: string, agentId: string): string[] | string {
  const name = `${agentId}.json`;
  const folders = readdirSync(agents, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (folders.length > FOLDERS_MOST) return `Paseo's agents folder holds more than ${FOLDERS_MOST} folders`;
  return [agents, ...folders.map((folder) => join(agents, folder.name))]
    .map((folder) => join(folder, name))
    .filter((file) => existsSync(file));
}

/** The server names one record file holds; a string saying why it cannot be read as Paseo's record of this agent. */
function namesIn(file: string, agentId: string): string[] | string {
  const size = statSync(file).size;
  if (size > RECORD_BYTES_MOST) return `its record holds ${size} bytes, more than ${RECORD_BYTES_MOST}`;
  let record: unknown;
  try {
    record = parseJson(readFileSync(file, "utf8"));
  } catch {
    return "its record is not JSON";
  }
  if (typeof record !== "object" || record === null || (record as { id?: unknown }).id !== agentId)
    return "its record is not laid out as Paseo's record of it";
  const config = (record as { config?: unknown }).config;
  if (typeof config !== "object" || config === null) return "its record holds no config";
  const servers = (config as { mcpServers?: unknown }).mcpServers;
  if (servers === undefined || servers === null) return [];
  if (typeof servers !== "object" || Array.isArray(servers)) return "its record's mcpServers is not a map of servers";
  return Object.keys(servers);
}

/** The MCP server names Paseo saved with an agent, from every record file it holds for it, or why they cannot be known: none found, one unreadable, a layout this reader does not know. */
export function savedServers(agentId: string): SavedServers {
  if (!ID.test(agentId)) return { unknown: "its id is not one a record file is named by" };
  const agents = join(PASEO_HOME, "agents");
  try {
    const files = recordFiles(agents, agentId);
    if (typeof files === "string") return { unknown: files };
    if (files.length === 0) return { unknown: "Paseo holds no record of it" };
    const names = new Set<string>();
    for (const file of files) {
      const found = namesIn(file, agentId);
      if (typeof found === "string") return { unknown: found };
      for (const name of found) names.add(name);
    }
    return { names: [...names] };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { unknown: `its record could not be read${code ? ` (${code})` : ""}` };
  }
}
