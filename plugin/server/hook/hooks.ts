import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { acpAgent, capabilitiesOf, type Hook, type NoteStep, type Shell } from "../../shared/harness";
import tools from "../../shared/tools.json";
import { acpHome, signInLink } from "../orchestration/acp-files";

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

/** Answers one hook in the shape its CLI reads: at the event its CLI's hook puts a note before a model call, the room's note where the CLI takes one there (`invocationNote`); else a question tool of its CLI's is refused, since nobody sees a question asked there, and so is a call that names the home an ACP agent's seats share, in plain words to a seat told nothing of the room (`plain`), and one whose places that guard cannot read, its reading passing its bound or failing, the failure in `fault`, in plain words too to such a seat; any other call runs, with the room's note where the CLI takes one on a tool call's answer (`hookNote`). `note` is asked only where the answer carries what it gives, given the call's tool on a tool call, so nothing is taken for a seat that this answer cannot tell; `noted` says the answer carries it. Nothing of the call but its tool's name, and on an ACP agent the places it names, is read. */
export function answerHook(
  cli: Cli,
  body: Record<string, unknown>,
  plain: boolean,
  note?: (tool?: string) => string | undefined,
): { type: string; text: string; noted: boolean; fault?: string } {
  const capabilities = capabilitiesOf(cli);
  const hook = capabilities?.hook;
  if (hook?.event && hook.noteEvent && at(body, hook.event) === hook.noteEvent) {
    const carried = capabilities!.carriers.includes("invocationNote") ? note?.() : undefined;
    return { ...renderNote(carried, hook.noteStep), noted: Boolean(carried) };
  }
  const tool = String(at(body, hook?.toolName ?? "tool_name") ?? "");
  if (capabilities?.questionTools.includes(tool))
    return { ...render(cli, { refused: plain ? ASK_ME : ASK_BY_MAIL }), noted: false };
  let place: string | null = null;
  try {
    place = hook && acpAgent(cli) ? namesHome(cli, hook, tool, body) : null;
  } catch (error) {
    return {
      ...render(cli, { refused: plain ? UNREAD_PLAIN : UNREAD }),
      noted: false,
      ...(error instanceof PastBound ? {} : { fault: error instanceof Error ? error.message : String(error) }),
    };
  }
  if (place) {
    const words = place === acpHome(cli) ? (plain ? notYours : roomsOwn) : plain ? notYoursToChange : usersLogin;
    return { ...render(cli, { refused: words(place) }), noted: false };
  }
  const carried = capabilities?.carriers.includes("hookNote") ? note?.(tool) : undefined;
  return { ...render(cli, { note: carried }), noted: Boolean(carried) };
}

const UNREAD =
  "The room could not read this command, so this one call is refused. Run it again written more simply: no shell or program handed a command inside it (sh -c, bash -lc, python3 -c, node -e, powershell -Command, cmd /c), one step per call.";
const UNREAD_PLAIN =
  "This command could not be checked before it runs, so this one call is refused. Run it again written more simply: no shell or program handed a command inside it (sh -c, bash -lc, python3 -c, node -e, powershell -Command, cmd /c), one step per call.";

const notYours = (home: string) =>
  `This call names ${home}, a folder that is not yours to read or change. Work in your own folders.`;
const roomsOwn = (home: string) =>
  `This call names ${home}, where the room keeps the sign-in and hooks of your agent, which no seat reads or changes. Work in your own folders.`;
const notYoursToChange = (file: string) =>
  `This call names ${file}, a file that is not yours to read or change. Work in your own folders.`;
const usersLogin = (file: string) =>
  `This call names ${file}, the sign-in its user keeps for your agent, which no seat reads or changes. Work in your own folders.`;

const READ_FACTOR = 16;
const ROOM_TOOLS = Object.keys(tools.tools);

/** A command whose reading would cut out more than `READ_FACTOR` times its length. */
class PastBound extends Error {}
const SHELLS: readonly Shell[] = ["sh", "powershell"];

/** The words a shell reads in a command before it runs it, expanding nothing, and the words of every command handed on inside it. Quotes group and are taken off ('…' as written, PowerShell's with '' for a quote; "…" with sh's \ before $ ` " \ or PowerShell's ` before any character, PowerShell's with "" for a quote), an escape outside quotes keeps the next character (sh's \, PowerShell's `), and a blank or ; | & < > ( ) = ends a word, as sh's ` does and PowerShell's comma; a PowerShell -Name:value gives its value too. Any word that holds a blank or a quote (what `sh -c`, `python3 -c`, `powershell -Command` or `cmd /c` is handed, or a text) is read again as a command of its own, in each shell's grammar, and so is a $(…) inside double quotes or sh's `…` there, cut out of its word, each text once, while what is cut out stays within `READ_FACTOR` times the command's length (`budget`, shared by one command's reading): a cut past it throws `PastBound`, as text that nests one in each level would otherwise cost without end; a word read again is shorter than its text, so the reading ends. */
function shellWords(
  command: string,
  shell: Shell,
  budget = { chars: READ_FACTOR * command.length, cuts: new Set<string>() },
): string[] {
  const escape = shell === "sh" ? "\\" : "`";
  const ends = shell === "sh" ? /[\s;|&<>()`=]/ : /[\s;|&<>()=,]/;
  const words: string[] = [];
  const inner: string[] = [];
  let word = "";
  let started = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === escape) {
      i += 1;
      if (i < command.length && command[i] !== "\n") word += command[i];
      started = true;
    } else if (ch === "'") {
      started = true;
      for (i += 1; i < command.length; i += 1) {
        if (command[i] !== "'") word += command[i];
        else if (shell === "powershell" && command[i + 1] === "'") word += command[(i += 1)];
        else break;
      }
    } else if (ch === '"') {
      started = true;
      for (i += 1; i < command.length; i += 1) {
        const c = command[i];
        if (c === escape && (shell === "powershell" || /[$`"\\\n]/.test(command[i + 1] ?? ""))) {
          i += 1;
          if (i < command.length && command[i] !== "\n") word += command[i];
        } else if (c === '"' && shell === "powershell" && command[i + 1] === '"') word += command[(i += 1)];
        else if (c === '"') break;
        else {
          const sub = c === "$" && command[i + 1] === "(" ? ")" : c === "`" && shell === "sh" ? "`" : null;
          if (sub) {
            const from = i + (sub === ")" ? 2 : 1);
            const to = command.indexOf(sub, from);
            const cut = command.slice(from, to < 0 ? undefined : to);
            if (!budget.cuts.has(cut)) {
              if (budget.chars <= 0) throw new PastBound(`it cuts out more than ${READ_FACTOR} times its length`);
              budget.cuts.add(cut);
              budget.chars -= cut.length;
              inner.push(cut);
            }
          }
          word += c;
        }
      }
    } else if (ends.test(ch)) {
      if (started) words.push(word);
      word = "";
      started = false;
    } else {
      word += ch;
      started = true;
    }
  }
  if (started) words.push(word);
  const values = shell === "powershell" ? words.flatMap((one) => /^-[A-Za-z][\w-]*:(.+)$/s.exec(one)?.[1] ?? []) : [];
  const again = [...inner, ...words.filter((one) => /[\s'"]/.test(one))];
  return [...words, ...values, ...again.flatMap((text) => SHELLS.flatMap((other) => shellWords(text, other, budget)))];
}

/** The shared home of the ACP agent `agent` where a call names a place in it, else, for a file-reading tool (the profile's `reads`), a file the room keeps for the agent that the path it reads names (`closedToReads`), the home where that file lies in it, else the file; else the user's own login the room's link points at (`signInLink`), where any of the readings below names it, its folder left open; null where none: the target path of a file-writing tool (the profile's `writes`), a word of a shell command that reads as a path (`commands`), or, in any string the arguments of a tool the profile does not know hold (a script or a prompt among them), the home's path or an absolute path into it, its words read as the agent's shell on this system reads them (`shell`, sh where none is named: `shellWords`), each taken from the call's folder and resolved, so a climb back into the home is caught; the session's own folder in the home (`ownDir`) is left to it. It is no sandbox. A reading tool may read any other place, in the home too, as the agent keeps its own skills and its sessions' records there. It reads no other argument: a tool's the profile knows writes nothing (`writesNothing`), nor a room tool's, whose name ends with one of shared/tools.json whatever the agent puts before it, as it writes only the room's stores, the text a seat writes into a file. Since a word that holds a blank or a quote is read again as a command, a path to the home in a text a command is handed (an echo's, a commit message) is refused as a command handed on would be. It catches no place a command reaches by what the shell expands or the program does: a variable ($HOME, $env:USERPROFILE, %USERPROFILE%), ~, a glob or a brace that matches the home, a path a program builds from pieces (a variable joined to the rest, strings joined, as '/a' + 'b'), a cd of its own followed by a relative path, a path a program reads from a file, its settings or its input, a link into the home, a path a program writes in its own escapes (Python's \x2f, JavaScript's \u002f), a home whose path holds a blank named unquoted in a text handed on, which splits there as a command's word would, a path left joined to another shell's escapes where commands are handed on many levels deep (sh's \" twelve deep under PowerShell), bash's $'…' and $"…" quoting, a path glued to what goes before it in one word (a short option's -o<path> or -C<dir>, a file:// URL, scp's host:<path>); nor cmd.exe's ^ escape; nor, on Windows, read from this code and never run there, an 8.3 short name (as PROGRA~1), the \\?\ prefix, a UNC path (\\localhost\c$\…), or a path's last name ended with more than one period or with blanks, which Windows drops too (…\agy.., …\agy. ); one period that ends a name it reads as Windows does. */
function namesHome(agent: string, hook: Hook, tool: string, body: Record<string, unknown>): string | null {
  const home = acpHome(agent);
  const windows = process.platform === "win32";
  // Windows reads a name case-blind and drops one period that ends a folder's or file's name
  const asWindows = (path: string) => (windows ? path.toLowerCase().replace(/(?<=[^/.])\.(?=\/|$)/g, "") : path);
  const plainPath = (path: string) => asWindows(resolve(path).replaceAll("\\", "/").replace(/\/+$/, ""));
  const within = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);
  const root = plainPath(home);
  const cwd = hook.cwd ? at(body, hook.cwd) : undefined;
  const base = typeof cwd === "string" && isAbsolute(cwd) ? cwd : null;
  const own = hook.ownDir ? at(body, hook.ownDir) : undefined;
  const ownPath = typeof own === "string" && isAbsolute(own) ? plainPath(own) : null;
  const left = ownPath && ownPath !== root && within(ownPath, root) ? ownPath : null;
  // a path as the call gives it, taken from the call's folder where it is relative; null where it can be read as none
  const pathOf = (text: string) =>
    !text || text.length > 4096 || (!isAbsolute(text) && !base)
      ? null
      : plainPath(isAbsolute(text) ? text : resolve(base!, text));
  const names = (text: string) => {
    const path = pathOf(text);
    return !!path && within(path, root) && !(left && within(path, left));
  };
  const login = signInLink(agent)?.to ?? null;
  const loginPath = login ? plainPath(login) : null;
  // a text holds the home where its path, by the same rule of case, separators and periods, ends at a name's end, a period that ends a sentence among them; the session's own folder in it is left out first
  const spelt = (text: string) => asWindows(text.replace(/[\\/]+/g, "/"));
  const place = (dir: string) =>
    new RegExp(`${dir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-]|\\.(?![\\s"'\`’”)\\]}]|$))`, "g");
  const holds = (text: string) => place(root).test(left ? spelt(text).replace(place(left), "") : spelt(text));
  const args = at(body, hook.args ?? "");
  const texts = (keys: readonly string[] | undefined) =>
    (keys ?? []).flatMap((key) => {
      const value = args && typeof args === "object" ? (args as Record<string, unknown>)[key] : undefined;
      return typeof value === "string" ? [value] : [];
    });
  const shell = hook.shell?.[process.platform] ?? "sh";
  const words = texts(hook.commands?.[tool])
    .flatMap((command) => shellWords(command, shell))
    .filter((word) => /^[.\\/]|[\\/]/.test(word));
  const known = [hook.writes, hook.commands, hook.reads].some((tools) => tools && Object.hasOwn(tools, tool));
  const quiet = hook.writesNothing?.includes(tool) || ROOM_TOOLS.some((name) => tool.endsWith(name));
  const unknown = known || quiet ? [] : stringsOf(args);
  const paths = [...texts(hook.writes?.[tool]), ...words, ...unknown.filter((text) => isAbsolute(text))];
  if (paths.some(names) || unknown.some(holds)) return home;
  // the user's own login the room's link points at, by the same readings, its folder left open
  if (
    loginPath &&
    (paths.some((text) => pathOf(text) === loginPath) || unknown.some((text) => place(loginPath).test(spelt(text))))
  )
    return login;
  // a reading tool's path may be any place but a file the room keeps for the agent
  const closed = hook.reads?.[tool] ? closedToReads(agent, hook) : [];
  for (const path of texts(hook.reads?.[tool]).map(pathOf)) {
    const file = path && closed.find((one) => plainPath(one) === path);
    if (file) return within(plainPath(file), root) ? home : file;
  }
  return null;
}

/** The files a reading tool of an ACP agent's seat may not read, each named by its profile: those of its sign-in in its home, the room's hook file there and the gate script the room lays beside it, and the user's own login the room's link points at, whichever way this machine signs the home in, as it is the same agent's login. */
function closedToReads(agent: string, hook: Hook): string[] {
  const home = acpHome(agent);
  const link = signInLink(agent);
  return [
    ...acpAgent(agent)!
      .signIn.files.flat()
      .map((file) => join(home, file)),
    ...(hook.file ? [join(home, hook.file), join(home, dirname(hook.file), ACP_GATE_FILE)] : []),
    ...(link ? [link.at, link.to] : []),
  ];
}

/** Every string a call's arguments hold, at any depth. */
function stringsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsOf);
  return value && typeof value === "object" ? Object.values(value).flatMap(stringsOf) : [];
}

/** An answer in the shape its CLI reads (shared/harnesses.json): hook JSON for Claude and Codex, the note alone for the room's extension or plugin, which ask about no question tool, an allow or a refusal with its reason, each said outright, for a hook that carries no note. */
export function render(cli: Cli, answer: { refused?: string; note?: string }): { type: string; text: string } {
  const shape = capabilitiesOf(cli)?.hook?.answer ?? "hookSpecificOutput";
  if (shape === "note")
    return answer.note
      ? { type: "application/json", text: JSON.stringify({ note: answer.note }) }
      : { type: "text/plain", text: "" };
  if (shape === "decision")
    return {
      type: "application/json",
      text: JSON.stringify(answer.refused ? { decision: "deny", reason: answer.refused } : { decision: "allow" }),
    };
  if (!answer.refused && !answer.note) return { type: "text/plain", text: "" };
  const output = answer.refused
    ? { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: answer.refused }
    : { hookEventName: "PreToolUse", additionalContext: answer.note };
  return { type: "application/json", text: JSON.stringify({ hookSpecificOutput: output }) };
}

/** Each kind of step a note before a model call is put as, in the shape the agent reads. */
const NOTE_STEPS: Record<NoteStep, (note: string) => object> = {
  systemMessage: (note) => ({ systemMessage: { systemMessage: note } }),
  userMessage: (note) => ({ userMessage: note }),
};

/** The answer of the hook that puts a note before a model call (`noteAnswer` injectSteps): the note as the step its agent's profile names, a system message where it names none, or nothing to add. */
function renderNote(note: string | undefined, step: NoteStep = "systemMessage"): { type: string; text: string } {
  return {
    type: "application/json",
    text: JSON.stringify(note ? { injectSteps: [NOTE_STEPS[step](note)] } : {}),
  };
}

export const ACP_GATE_FILE = "room-guard.sh";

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

/** The script an ACP agent's hook runs: it hands the payload to the room, once, and prints the answer; where the room gives none, it prints its second argument, the answer that lets the agent go on as the room's own allow does. */
export function acpGateScript(): string {
  return `# The room's hook: tells the room of this call and prints its answer, or, where the room gives none, the second argument.
url="\${${GATE_ENV.url}:-}"
answer=""
[ -z "$url" ] || answer=$(curl --silent --fail --max-time "\${${GATE_ENV.seconds}:-${ASK_SECONDS}}" --header "Content-Type: application/json" --header "X-Seat: \${${GATE_ENV.seat}:-}" --data-binary @- "$url?cli=$1" 2>/dev/null)
[ -n "$answer" ] || answer="\${2:-}"
printf '%s' "$answer"
exit 0
`;
}

/** The line an ACP agent's hook runs for the room, which its agent runs through a shell: the script inline, or on Windows Git's sh.exe `sh` on the script laid at `script`; its words name the agent to the room, then the answer to print where the room gives none (`silent`). */
export function acpHookCommand(cli: Cli, silent?: string, windows?: { sh: string; script: string }): string {
  if (!windows)
    return shLine(
      acpGateScript(),
      "room-guard",
      cli,
      ...(silent === undefined ? [] : [`'${silent.replace(/'/g, "'\\''")}'`]),
    );
  const quoted = (text: string) => `"${text.replace(/["$`\\]/g, "\\$&")}"`;
  const path = (file: string) => quoted(file.replaceAll("\\", "/"));
  return [path(windows.sh), path(windows.script), cli, ...(silent === undefined ? [] : [quoted(silent)])].join(" ");
}

/** What the room writes into an ACP agent's hooks file: the profile's form with each `{command:<event>}` filled by `line(event)` and `{command}` by `line(null)`, wherever it stands. */
export function acpHooks(laid: unknown, line: (event: string | null) => string): string {
  const fill = (value: unknown): unknown =>
    typeof value === "string"
      ? value.replace(/\{command(?::([A-Za-z]+))?\}/g, (_, event?: string) => line(event ?? null))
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
