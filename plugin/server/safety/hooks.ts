import { createHash } from "node:crypto";
import { capabilitiesOf } from "../../shared/harness";

/** The thin hooks each agent CLI runs before every tool call, and the answer each reads: the room's own lines ride on it inside a seat's turn; a hook finds the room by GATE_ENV. */

/** A CLI by the name shared/harnesses.json or shared/acp-agents.json gives it, as its hook names it to the room. */
export type Cli = string;

export const GATE_ENV = {
  url: "SEATWORK_GATE_URL",
  seat: "SEATWORK_GATE_SEAT",
  seconds: "SEATWORK_GATE_SECONDS",
} as const;

const ASK_BY_MAIL =
  "Ask in your final message, or by mail with seatwork_mail: a question asked here keeps you in your turn, and nobody in the room sees it.";
const ASK_ME = "Ask me in your final message: a question asked here keeps you in your turn, and nobody sees it.";

/** The value at a dotted path of a hook's payload; undefined where a part of the way is not there. */
const at = (body: Record<string, unknown>, path: string): unknown =>
  path.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], body);

/** Answers one hook in the shape its CLI reads: a question tool of its CLI's is refused, since nobody sees a question asked there, in plain words to a seat told nothing of the room (`plain`); any other call runs, with `note` riding on it where the CLI's hook carries one; `noted` says it did. Nothing of the call but its tool's name is read. */
export function answerHook(
  cli: Cli,
  body: Record<string, unknown>,
  plain: boolean,
  note?: string,
): { type: string; text: string; noted: boolean } {
  const capabilities = capabilitiesOf(cli);
  const tool = String(at(body, capabilities?.hook?.toolName ?? "tool_name") ?? "");
  if (capabilities?.questionTools.includes(tool))
    return { ...render(cli, { refused: plain ? ASK_ME : ASK_BY_MAIL }), noted: false };
  const carried = capabilities?.carriers.includes("hookNote") ? note : undefined;
  return { ...render(cli, { note: carried }), noted: Boolean(carried) };
}

/** An answer in the shape its CLI reads (shared/harnesses.json): hook JSON for Claude and Codex, the note alone for the room's extension or plugin, which ask about no question tool, an allow or a refusal with its reason for a hook that carries no note. */
export function render(cli: Cli, answer: { refused?: string; note?: string }): { type: string; text: string } {
  const shape = capabilitiesOf(cli)?.hook?.answer ?? "hookSpecificOutput";
  if (shape === "note")
    return answer.note
      ? { type: "application/json", text: JSON.stringify({ note: answer.note }) }
      : { type: "text/plain", text: "" };
  if (shape === "decision")
    return answer.refused
      ? { type: "application/json", text: JSON.stringify({ decision: "deny", reason: answer.refused }) }
      : { type: "text/plain", text: "" };
  if (!answer.refused && !answer.note) return { type: "text/plain", text: "" };
  const output = answer.refused
    ? { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: answer.refused }
    : { hookEventName: "PreToolUse", additionalContext: answer.note };
  return { type: "application/json", text: JSON.stringify({ hookSpecificOutput: output }) };
}

const ASK_SECONDS = 4;

const EVERY_TOOL = ".*";

/** The script Claude and Codex run: it hands the payload to the room, once, and prints the answer; with no answer the call runs, and what waits for the seat waits for its next call. */
export function gateScript(): string {
  return `# The room's hook: tells the room of this tool call and prints its answer.
url="\${${GATE_ENV.url}:-}"
[ -n "$url" ] || exit 0
answer=$(curl --silent --fail --max-time "\${${GATE_ENV.seconds}:-${ASK_SECONDS}}" --header "Content-Type: application/json" --header "X-Seat: \${${GATE_ENV.seat}:-}" --data-binary @- "$url?cli=$1" 2>/dev/null) && printf '%s' "$answer"
exit 0
`;
}

export const SKILLS_ENV = "ROOM_SKILLS_LIST";

/** Prints the list of the seat's skills the room laid, a name and description each: after a compaction Claude Code has dropped its own list. */
function skillsScript(): string {
  return `list="\${${SKILLS_ENV}:-}"
[ -f "$list" ] || exit 0
echo "After the compaction, your skills, each loaded by the Skill tool when its moment comes:"
cat "$list"
`;
}

/** A script as a shell command line runs it: `/bin/sh -c` with the script quoted, then its arguments. */
const shLine = (script: string, ...args: string[]): string =>
  [`/bin/sh -c '${script.replace(/'/g, "'\\''")}'`, ...args].join(" ");

/** Where the room lays its Claude hook plugin on Windows, and the Git sh.exe that runs the plugin's scripts there; null when PATH names no Git. */
export type ClaudeOnWindows = { dir: string; sh: string | null };

const CLAUDE_SCRIPTS = { gate: "hooks/room-guard.sh", skills: "hooks/skills.sh" } as const;

/** A Claude hook that runs `script` with `args` (its $0 first): a program and its arguments, which Claude starts with no shell; on Windows Git's sh.exe on the script's laid file `file`, or with no Git sh one line, which Claude runs in its own shell. */
function claudeHook(
  platform: NodeJS.Platform,
  script: string,
  args: string[],
  file?: { sh: string; path: string },
): Record<string, unknown> {
  if (platform !== "win32") return { type: "command", command: "/bin/sh", args: ["-c", script, ...args], timeout: 10 };
  if (!file) return { type: "command", command: shLine(script, ...args), timeout: 10 };
  return { type: "command", command: file.sh, args: [file.path, ...args.slice(1)], timeout: 10 };
}

/** A Claude plugin folder, loaded with --plugin-dir: its manifest, its PreToolUse hook at every tool call (a matcher that is no plain name is a pattern), and its skills told again after a compaction; on Windows with Git's sh (`windows`), the scripts as files in it. */
export function claudePlugin(
  platform: NodeJS.Platform = process.platform,
  windows?: ClaudeOnWindows,
): Record<string, string> {
  const sh = platform === "win32" ? windows?.sh : null;
  const file = (name: string) =>
    sh && windows ? { sh, path: `${windows.dir}/${name}`.replaceAll("\\", "/") } : undefined;
  return {
    ".claude-plugin/plugin.json": `${JSON.stringify({ name: "room-guard", description: "The room's hook: the room's own lines ride on a seat's tool call, inside its turn." }, null, 2)}\n`,
    ...(sh ? { [CLAUDE_SCRIPTS.gate]: gateScript(), [CLAUDE_SCRIPTS.skills]: skillsScript() } : {}),
    "hooks/hooks.json": `${JSON.stringify(
      {
        hooks: {
          PreToolUse: [
            {
              matcher: EVERY_TOOL,
              hooks: [claudeHook(platform, gateScript(), ["room-guard", "claude"], file(CLAUDE_SCRIPTS.gate))],
            },
          ],
          SessionStart: [
            {
              matcher: "compact",
              hooks: [claudeHook(platform, skillsScript(), [], file(CLAUDE_SCRIPTS.skills))],
            },
          ],
        },
      },
      null,
      2,
    )}\n`,
  };
}

const CODEX_TIMEOUT = 10;

/** Codex runs a hook's command line through the user's shell, so the script goes in quoted. */
const codexCommand = () => shLine(gateScript(), "room-guard", "codex");

/** On Windows Codex runs a hook's line in PowerShell: the line calls Git's sh.exe `sh` on the room's script file `script`. */
export function codexWindowsCommand(sh: string, script: string): string {
  const quoted = (text: string) => `'${text.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
  return `& ${quoted(sh)} ${quoted(script)} codex`;
}

/** Codex's hooks.json for a seat's home, its hook running `command` at every tool call, MCP tools' among them. */
export function codexHooks(command = codexCommand()): string {
  return `${JSON.stringify(
    {
      hooks: {
        PreToolUse: [
          {
            matcher: EVERY_TOOL,
            hooks: [{ type: "command", command, timeout: CODEX_TIMEOUT }],
          },
        ],
      },
    },
    null,
    2,
  )}\n`;
}

/** The trust Codex keeps for the hook `command` it runs without review: its key and definition hash. */
export function codexTrust(hooksFile: string, command = codexCommand()): { key: string; hash: string } {
  const identity = {
    event_name: "pre_tool_use",
    hooks: [{ async: false, command, timeout: CODEX_TIMEOUT, type: "command" }],
    matcher: EVERY_TOOL,
  };
  return { key: `${hooksFile}:pre_tool_use:0:0`, hash: codexHookHash(identity) };
}

/** The hash Codex trusts a hook by: of its normalized identity (event, matcher, one handler), as JSON with every object's keys sorted. */
export const codexHookHash = (identity: object): string =>
  `sha256:${createHash("sha256").update(canonical(identity)).digest("hex")}`;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

/** The line an ACP agent's hook runs for the room, which it splits as a shell would and runs with no shell: the script inline, or on Windows Git's sh.exe `sh` on the script laid at `script`; its last word names the agent to the room. */
export function acpHookCommand(cli: Cli, windows?: { sh: string; script: string }): string {
  if (!windows) return shLine(gateScript(), "room-guard", cli);
  const quoted = (path: string) => `"${path.replaceAll("\\", "/").replace(/["$`]/g, "\\$&")}"`;
  return `${quoted(windows.sh)} ${quoted(windows.script)} ${cli}`;
}

/** What the room writes into an ACP agent's hooks file: the profile's form with `{command}` filled in, wherever it stands. */
export function acpHooks(laid: unknown, command: string): string {
  const fill = (value: unknown): unknown =>
    typeof value === "string"
      ? value.replaceAll("{command}", command)
      : Array.isArray(value)
        ? value.map(fill)
        : value && typeof value === "object"
          ? Object.fromEntries(Object.entries(value).map(([key, one]) => [key, fill(one)]))
          : value;
  return `${JSON.stringify(fill(laid), null, 2)}\n`;
}

/** The call Pi's extension and OpenCode's plugin make, once: the room's answer, or null when none comes. */
function askRoom(cli: Cli): string {
  return `async function ask(body: unknown): Promise<any> {
  const url = process.env.${GATE_ENV.url};
  if (!url) return null;
  try {
    const res = await fetch(url + "?cli=${cli}", {
      method: "POST",
      headers: { "content-type": "application/json", "x-seat": process.env.${GATE_ENV.seat} ?? "" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(${ASK_SECONDS * 1000}),
    });
    return res.ok ? await res.json().catch(() => null) : null;
  } catch {
    return null;
  }
}`;
}

/** Pi's extension: at every tool call the room is asked for its lines, which ride on the call's result. */
export function piExtension(): string {
  return `// The room's hook: at every tool call the room is asked for its lines, which ride on the call's result.
${askRoom("pi")}

let notes: string[] = [];
export default function (pi: any) {
  pi.on("tool_call", async (event: any, ctx: any) => {
    const answer = await ask({ tool: event.toolName, input: event.input, cwd: ctx.cwd });
    if (typeof answer?.note === "string") notes.push(answer.note);
  });
  pi.on("tool_result", async (event: any) => {
    if (notes.length === 0) return;
    const text = notes.join("\\n\\n");
    notes = [];
    return { content: [...event.content, { type: "text", text }], structuredContent: event.structuredContent };
  });
}
`;
}

/** OpenCode's V2 plugin: at every tool call the room is asked for its lines, which ride on the call's result. */
export function openCodePlugin(): string {
  return `// The room's hook: at every tool call the room is asked for its lines, which ride on the call's result.
${askRoom("opencode")}

let notes: string[] = [];
export default {
  id: "room-guard",
  setup(ctx: any) {
    ctx.tool.hook("execute.before", async (e: any) => {
      const answer = await ask({ tool: e.tool, input: e.input, cwd: ctx.location?.directory ?? null });
      if (typeof answer?.note === "string") notes.push(answer.note);
    });
    ctx.tool.hook("execute.after", async (e: any) => {
      if (notes.length === 0 || e.status !== "completed" || !e.result) return;
      const text = notes.join("\\n\\n");
      notes = [];
      if (typeof e.result.output === "string") e.result.output += "\\n\\n" + text;
      else if (Array.isArray(e.result.content)) e.result.content.push({ type: "text", text });
    });
  },
};
`;
}
