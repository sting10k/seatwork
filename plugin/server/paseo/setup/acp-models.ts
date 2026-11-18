import type { PaseoApi } from "../api";
import { acpAgent } from "../../../shared/harness";
import fork from "../../../shared/seams.json";
import { acpLaunch } from "./plan";

/** Reads an ACP agent's models from the agent itself, on its owner's press on the Seatwork screen: nothing else of the room makes this call. */

export const GET_FORK = "See Install in the plugin's README: github.com/nghiant0704/seatwork#install";

/** What the Owner reads of a reading that failed, by Paseo's code for it; `failed` carries the agent's own message as it came. */
function failure(agent: string, program: string, code: string, error: string | null): string {
  const { label } = acpAgent(agent)!;
  const said =
    code === "failed"
      ? `${label} did not give its models: ${error}`
      : code === "timed_out"
        ? `${label} did not answer within the time Paseo gives it, and its program was stopped: try again later`
        : code === "program_not_found"
          ? `Paseo found no program at ${program}: set acp.agents.${agent}.command in the room's policy.json to the path of ${label}'s program`
          : code === "invalid_input"
            ? `Paseo did not take the room's call to read ${label}'s models: ${error}`
            : `Paseo could not read ${label}'s models (${code}): ${error}`;
  return `${said}. The models offered are unchanged.`;
}

/** Starts an ACP agent's program once, on the launch its seats' providers carry, and gives the models it lists, each with the label it gave; throws, in words for the Owner and before any start, where this Paseo cannot make the call or the agent cannot be started (acpLaunch), and after the start where the agent gave none. */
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
  // no folder: the session opens in the daemon's home folder, as the agent writes nothing in the folder it is given
  const answer = await paseo.providers.probeAcp({
    command: launch.command,
    ...(launch.env ? { env: launch.env } : {}),
    ...(launch.options ? { options: launch.options } : {}),
  });
  if (answer.code) throw new Error(failure(agent, launch.command[0], answer.code, answer.error));
  const models = answer.models.map((model) => ({ id: model.id, label: model.label || model.id }));
  if (!models.length) throw new Error(`${profile.label} gave no models. The models offered are unchanged.`);
  return models;
}
