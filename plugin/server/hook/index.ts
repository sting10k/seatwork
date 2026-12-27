import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gitShell } from "../programs";
import { answerHook, claudePlugin, GATE_ENV, type Cli } from "./hooks";
import { unaware, type SeatKind } from "../../shared/workflow";

/** The room's hook: laid for every seat of a role or an agent on the machine, it carries the room's lines into a turn and refuses what nobody in the room would see. */

/** The policy's hook section: `off` lays no hook on any seat of the machine. */
export interface HookPolicy {
  mode?: "on" | "off";
}

/** What the hook needs of the room: a folder for Claude's hook plugin, the policy's section, and a seat's role (`seat`). */
interface HookDeps {
  dir: string;
  policy(): HookPolicy;
  seat(agentId: string): SeatKind | null;
  log(message: string): void;
}

/** The room's hook, the machine's: what lays it and how a call it asks about is answered. */
export class RoomHook {
  constructor(private readonly deps: HookDeps) {}

  get on(): boolean {
    return this.deps.policy().mode !== "off";
  }

  /** Lays down Claude's plugin folder, on Windows its hook run by Git's sh.exe on the scripts laid in it; idempotent. */
  install(): void {
    const dir = join(this.deps.dir, "claude");
    const sh = process.platform === "win32" ? gitShell() : null;
    for (const [path, text] of Object.entries(claudePlugin(process.platform, { dir, sh })))
      writeIfChanged(join(dir, path), text, 0o600);
  }

  /** The env a seat's session opens with, the hook laid or not: its hook finds the room by it. The names say gate, the hook's first name, since open seats carry them. */
  env(agentId: string, url: string): Record<string, string> {
    return { [GATE_ENV.url]: url, [GATE_ENV.seat]: agentId };
  }

  /** One hook's question, answered in its CLI's shape; `note` is asked for what rides on the answer only where the answer carries it, given the call's tool on a tool call, and `noted` says it did; a call refused because reading its places failed is logged. Nothing is answered while the hook is off, to a hook an earlier setup left. */
  answer(
    cli: Cli,
    body: Record<string, unknown>,
    agentId: string | null,
    note?: (tool?: string) => string | undefined,
  ): { type: string; text: string; noted: boolean } {
    if (!this.on) return { type: "text/plain", text: "", noted: false };
    const role = agentId ? this.deps.seat(agentId)?.role : undefined;
    const answered = answerHook(cli, body, unaware(role), note);
    if (answered.fault)
      this.deps.log(
        `hook: a ${cli} call of ${agentId ?? "a seat"} was refused, its places not read: ${answered.fault}`,
      );
    return answered;
  }
}

function writeIfChanged(path: string, text: string, mode: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (existsSync(path) && readFileSync(path, "utf8") === text) return;
  writeFileSync(path, text, { mode });
  chmodSync(path, mode);
}
