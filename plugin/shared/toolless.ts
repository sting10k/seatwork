import TABLE from "./toolless.json";

/** How a seat of a toolless role is held to it on each CLI (shared/toolless.json, `$comment`), read by the seat's CLI. */

/** One CLI's row: Claude's denied tools, Pi's refusal of every call, Codex's mode, provider options, home config and features off. */
export interface ToollessRow {
  disallowedTools?: readonly string[];
  refuseCalls?: boolean;
  mode?: string;
  providerOptions?: Readonly<Record<string, unknown>>;
  config?: Readonly<Record<string, unknown>>;
  featuresOff?: readonly string[];
}

const ROWS = TABLE as Readonly<Record<string, ToollessRow | string>>;

/** The row of a CLI, by its name; undefined for one the table has no way to hold, the table's `$comment` being no CLI. */
export function toollessRow(cli: string): ToollessRow | undefined {
  const row = Object.hasOwn(ROWS, cli) ? ROWS[cli] : undefined;
  return typeof row === "object" ? row : undefined;
}
