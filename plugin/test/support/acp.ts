import type { TestContext } from "node:test";
import { ACP_AGENTS } from "../../shared/harness";

/** Sets, for one test, the systems where an ACP agent may keep its login in the system's credential store instead of its home, as its profile's data says, and puts the profile's own back when the test ends. */
export function loginStoreOn(t: TestContext, systems: readonly string[], agent = "agy"): void {
  const signIn = ACP_AGENTS[agent].signIn as { keyringOn?: readonly string[] };
  const kept = signIn.keyringOn;
  signIn.keyringOn = systems;
  t.after(() => {
    signIn.keyringOn = kept;
  });
}
