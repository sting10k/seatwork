import { join } from "node:path";
import { acpAgent } from "../../shared/harness";
import { ACP_DIR, USER_HOME } from "../paths";

/** Where the files of an ACP agent's seats lie on this machine: the home they share and the room's link for its sign-in, read by its runtimes and by the guard. */

/** The home every seat of the ACP agent `agent` shares on this machine, signed in by its owner, or by the room's link to the user's own login where this machine's policy asks: the room never removes it. */
export const acpHome = (agent: string): string => join(ACP_DIR, agent);

/** The room's link for an ACP agent's sign-in: at the file its program keeps its token in, in the agent's home, pointing at the same file under the user's own home (the profile's `signIn.link`), with the arguments that sign that login in where the profile names them; null where the profile names none. */
export function signInLink(agent: string): { at: string; to: string; login?: readonly string[] } | null {
  const link = acpAgent(agent)?.signIn.link;
  return link
    ? { at: join(acpHome(agent), link.file), to: join(USER_HOME, link.home, link.file), login: link.login }
    : null;
}
