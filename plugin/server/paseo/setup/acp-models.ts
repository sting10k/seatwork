import type { PaseoApi } from "../api";
import { acpAgent } from "../../../shared/harness";
import fork from "../../../shared/seams.json";
import { acpLaunch } from "./plan";

/** Reads an ACP agent's models from the agent itself, on its owner's press on the Seatwork screen: nothing else of the room makes this call. */

export const GET_FORK = "See Install in the plugin's README: github.com/nghiant0704/seatwork#install";

/** What the Owner reads of a reading that failed, by Paseo's code for it, the agent's or Paseo's own message last, as it came. */
function failure(agent: string, program: string, code: string, error: string | null): string {
  const { label } = acpAgent(agent)!;
  const unchanged = "the models offered are unchanged";
  if (code === "failed") return `${label} did not give its models; ${unchanged}. ${label} said: ${error}`;
  if (code === "timed_out")
    return `${label} did not answer within the time Paseo gives it, and its program was stopped; ${unchanged}. Try again later.`;
  if (code === "program_not_found")
    return `Paseo found no program ${program}; ${unchanged}. Install ${label}'s program and start Paseo again so its daemon sees it, or set acp.agents.${agent}.command in the room's policy.json to the path of its program.`;
  if (code === "invalid_input")
    return `Paseo did not take the room's call to read ${label}'s models; ${unchanged}. Paseo said: ${error}`;
  return `Paseo could not read ${label}'s models (${code}); ${unchanged}. Paseo said: ${error}`;
}

/** Starts an ACP agent's program once, on the launch its seats' providers carry and in no folder of a project (the session opens in the daemon's home folder), and gives the models it lists, each with the label it gave; throws, in words for the Owner and before any start, where this Paseo cannot make the call or the agent cannot be started (acpLaunch), and after the start where the agent gave none. */
export async function readAcpModels(
  paseo: PaseoApi,
  seams: readonly string[] | undefined,
  agent: string,
  policy: Record<string, any>,
): Promise<{ id: string; label: string }[]> {
  const profile = acpAgent(agent);
  if (!profile) throw new Error(`${agent} is no ACP agent the room knows`);
  if (!seams?.includes(fork.acpModels))
    throw new Error(
      `This Paseo lacks ${fork.acpModels}, by which the room reads ${profile.label}'s models from the agent itself: run a Seatwork fork build that has it. ${GET_FORK}`,
    );
  const launch = acpLaunch(agent, policy, seams);
  if ("refused" in launch) throw new Error(`${profile.label}'s models cannot be read: ${launch.refused}`);
  const answer = await paseo.providers.probeAcp({
    command: launch.command,
    ...(launch.env ? { env: launch.env } : {}),
    ...(launch.options ? { options: launch.options } : {}),
  });
  if (answer.code) throw new Error(failure(agent, launch.command[0], answer.code, answer.error));
  const models = answer.models.map((model) => ({ id: model.id, label: model.label || model.id }));
  if (!models.length) throw new Error(`${profile.label} gave no models; the models offered are unchanged.`);
  return models;
}
