import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isObject } from "../../../shared/json";
import { REQUIRED_KEYS, valueAt } from "../../policy";
import { parseJson } from "../../persisted";
import MOVED from "../../../shared/policy-moved.json";

/** Changes made to a room home's policy, kept across setups. */

type Json = Record<string, unknown>;

/** One key changed since setup; no `value` is a key taken out; `shipped` whether the policy setup wrote had the key. */
interface PolicyChange {
  path: string[];
  value?: unknown;
  shipped: boolean;
}

/** The keys `now` changed from `shipped`, `$comment` keys aside; an array is one key. */
function changesSince(shipped: Json, now: Json, path: string[] = []): PolicyChange[] {
  const changes: PolicyChange[] = [];
  for (const key of new Set([...Object.keys(shipped), ...Object.keys(now)])) {
    if (key.startsWith("$comment")) continue;
    const at = [...path, key];
    if (isObject(shipped[key]) && isObject(now[key])) changes.push(...changesSince(shipped[key], now[key], at));
    else if (JSON.stringify(shipped[key]) !== JSON.stringify(now[key]))
      changes.push({
        path: at,
        ...(Object.hasOwn(now, key) ? { value: now[key] } : {}),
        shipped: Object.hasOwn(shipped, key),
      });
  }
  return changes;
}

/** What a warning of a left-out change adds where this version sets that key elsewhere. */
const setNow = (path: string[]) => {
  const where = (MOVED as Record<string, string>)[path.join(".")];
  return where ? `: set it now in ${where}` : "";
};

/** Lays changes over a policy; warns of each one whose place it no longer has, or whose shipped key it dropped, with where it is set now if elsewhere. */
export function layOver(policy: Json, changes: PolicyChange[]): string[] {
  const left: string[] = [];
  for (const change of changes) {
    const parent = change.path.slice(0, -1);
    const at = parent.reduce<unknown>((node, key) => (isObject(node) ? node[key] : undefined), policy);
    if (!isObject(at)) {
      if ("value" in change)
        left.push(
          `policy.json: ${change.path.join(".")} was changed here, and this version has no ${parent.join(".")}; left out${setNow(change.path)}`,
        );
      continue;
    }
    const key = change.path.at(-1)!;
    if ("value" in change && change.shipped && !Object.hasOwn(at, key)) {
      left.push(
        `policy.json: ${change.path.join(".")} was changed here, and this version has no such key; left out${setNow(change.path)}`,
      );
      continue;
    }
    if ("value" in change) at[key] = change.value;
    else delete at[key];
  }
  return left;
}

/** Puts back from `shipped` each key the loader requires that the changes took out of `policy`, and names it. */
export function putBackRequired(policy: Json, shipped: Json): string[] {
  const back: string[] = [];
  for (const key of REQUIRED_KEYS) {
    if (valueAt(policy, key) != null) continue;
    const path = key.split(".");
    const parent = path.slice(0, -1).reduce<Json>((node, part) => {
      if (!isObject(node[part])) node[part] = {};
      return node[part] as Json;
    }, policy);
    parent[path.at(-1)!] = structuredClone(valueAt(shipped, key));
    back.push(`policy.json: ${key} was taken out here, and the room cannot run without it; put back`);
  }
  return back;
}

/** A room home's policy file, parsed; null when there is none. */
function readPolicyFile(file: string): Json | null {
  if (!existsSync(file)) return null;
  try {
    return parseJson(readFileSync(file, "utf8")) as Json;
  } catch (error) {
    throw new Error(
      `seatwork: ${file} is not JSON (${error instanceof Error ? error.message : String(error)}): fix it, then set the room up again`,
    );
  }
}

/** What was changed in a room home's policy.json since setup wrote policy.shipped.json beside it. */
export function keptChanges(roomHome: string): PolicyChange[] {
  const shipped = readPolicyFile(join(roomHome, "policy.shipped.json"));
  const now = readPolicyFile(join(roomHome, "policy.json"));
  return shipped && now ? changesSince(shipped, now) : [];
}
