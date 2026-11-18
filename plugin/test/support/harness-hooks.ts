import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { acpHome, acpHookDir, claudeRoleDir, runtimeDir } from "../../server/orchestration/runtimes";
import { acpAgent } from "../../shared/harness";

/** Whether a harness asks a hook group for a tool, by the rule Claude Code documents and Codex's source holds (codex-rs hooks, `HookMatcher`): no matcher, "" or "*" asks at every tool, one of letters, digits, `_` and `|` names tools exactly, any other is a regular expression found anywhere in the name; a model of the harnesses, read and not run. */
export function selects(matcher: string | undefined, tool: string): boolean {
  if (matcher === undefined || matcher === "" || matcher === "*") return true;
  if (/^[A-Za-z0-9_|]+$/.test(matcher)) return matcher.split("|").includes(tool);
  return new RegExp(matcher).test(tool);
}

/** Whether Antigravity CLI's ACP server asks a hook group for a tool: an empty matcher asks at every tool, as run; "*" and any other matcher are read here as Google's other ACP server reads them, "*" every tool and any other a regular expression the whole name must match, not run on this one. */
const acpSelects = (matcher: string | undefined, tool: string): boolean =>
  !matcher || matcher === "*" || new RegExp(`^(?:${matcher})$`).test(tool);

/** The PreToolUse groups of the room's hook laid in the home of a seat of `role` on `cli`: Claude's in the role's plugin folder, Codex's in the seat's home, an ACP agent's in the file its profile names in its hook folder or the home its seats share, of every enabled entry there; none where the room laid no hook. */
export function laidGroups(cli: string, role: string): { matcher?: string; hooks: { command: string }[] }[] {
  const agent = acpAgent(cli);
  if (agent) {
    const laid = agent.hook?.file ? join(acpHookDir(cli) ?? acpHome(cli), agent.hook.file) : null;
    if (!laid || !existsSync(laid)) return [];
    const entries = Object.values(JSON.parse(readFileSync(laid, "utf8")) as Record<string, any>);
    return entries.filter((entry) => entry?.enabled !== false).flatMap((entry) => entry?.PreToolUse ?? []);
  }
  const file =
    cli === "claude"
      ? join(claudeRoleDir(role), "room-guard", "hooks", "hooks.json")
      : join(runtimeDir({ harness: "codex", role }), "hooks.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).hooks.PreToolUse : [];
}

/** Whether the harness of a seat of `role` asks the room's hook before a call of `tool`, by what the room laid. */
export const harnessAsks = (cli: string, role: string, tool: string): boolean =>
  laidGroups(cli, role).some((group) => (acpAgent(cli) ? acpSelects : selects)(group.matcher, tool));

/** Whether an ACP agent asks the room's hook at `event` (e.g. before each model call), by what the room laid: an entry of the event in its hooks file. */
export function acpAsksAt(cli: string, event: string): boolean {
  const agent = acpAgent(cli);
  const laid = agent?.hook?.file ? join(acpHookDir(cli) ?? acpHome(cli), agent.hook.file) : null;
  if (!laid || !existsSync(laid)) return false;
  const entries = Object.values(JSON.parse(readFileSync(laid, "utf8")) as Record<string, any>);
  return entries.some((entry) => entry?.enabled !== false && Array.isArray(entry?.[event]) && entry[event].length > 0);
}
