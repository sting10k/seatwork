import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { z } from "zod";
import { toolsOf, type ToolSwitches } from "../room/tool-table";

/** The room's tools as Paseo's agent tools: Paseo checks each call's arguments against the tool's schema, and the room runs it for the seat that called. */

/** Runs a room tool for the seat with Paseo's agent id `agentId`; its text is the call's answer, a throw its refusal; `signal` is the call's own, which Paseo aborts once it gives up on the call. */
export type RunTool = (
  name: string,
  input: Record<string, unknown>,
  agentId: string,
  signal: AbortSignal,
) => Promise<string>;

/** The tools a seat of each role is given, made once per role and switches, as a seat opens often and a schema costs to build. */
export class AgentTools {
  private readonly kept = new Map<string, AgentToolDefinition[]>();

  constructor(private readonly run: RunTool) {}

  /** The tools of a seat of `role`, one of the workflow's roles, with its switched tools on or off, loaded up front where a harness would defer them and run without the harness's approval, as the room checks each call itself. */
  of(role: string, switches: ToolSwitches): AgentToolDefinition[] {
    const key = `${role}:${switches.knowledge}:${switches.decisions}`;
    const kept = this.kept.get(key);
    if (kept) return kept;
    const made = toolsOf(role, switches).map((tool) =>
      defineAgentTool({
        name: tool.name,
        description: tool.description,
        alwaysLoad: true,
        preapproved: true,
        input: z.fromJSONSchema(tool.inputSchema as z.core.JSONSchema.JSONSchema),
        execute: async (input, { agent, signal }) => ({
          text: await this.run(tool.name, input as Record<string, unknown>, agent.id, signal),
        }),
      }),
    );
    this.kept.set(key, made);
    return made;
  }
}
