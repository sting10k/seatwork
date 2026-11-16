import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeRoleDir, runtimeDir } from "../../server/orchestration/runtimes";

/** Whether a harness asks a hook group for a tool, by the rule Claude Code documents and Codex's source holds (codex-rs hooks, `HookMatcher`): no matcher, "" or "*" asks at every tool, one of letters, digits, `_` and `|` names tools exactly, any other is a regular expression found anywhere in the name; a model of the harnesses, read and not run. */
export function selects(matcher: string | undefined, tool: string): boolean {
  if (matcher === undefined || matcher === "" || matcher === "*") return true;
  if (/^[A-Za-z0-9_|]+$/.test(matcher)) return matcher.split("|").includes(tool);
  return new RegExp(matcher).test(tool);
}

/** The PreToolUse groups of the room's hook laid in the home of a seat of `role` on `cli`: Claude's in the role's plugin folder, Codex's in the seat's home; none where the room laid no hook. */
export function laidGroups(cli: string, role: string): { matcher?: string; hooks: { command: string }[] }[] {
  const file =
    cli === "claude"
      ? join(claudeRoleDir(role), "room-guard", "hooks", "hooks.json")
      : join(runtimeDir({ harness: "codex", role }), "hooks.json");
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")).hooks.PreToolUse : [];
}

/** Whether the harness of a seat of `role` asks the room's hook before a call of `tool`, by what the room laid. */
export const harnessAsks = (cli: string, role: string, tool: string): boolean =>
  laidGroups(cli, role).some((group) => selects(group.matcher, tool));
