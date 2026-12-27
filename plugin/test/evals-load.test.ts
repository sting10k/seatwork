import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import tools from "../shared/tools.json";
import workflow from "../shared/workflow.json";

/** The eval cases against what they are run on, read with no daemon and no model: a role, page or tool renamed in the room is found here and not at the next paid run. */

type Step = { tool?: string };
type Turn = (ctx: object) => { steps: Step[] };
type Case = { name: string; role: string; rule: string; script?: Turn; wrong?: Turn };

const cases: Case[] = createRequire(__filename)("../../evals/cases.cjs");
const PLUGIN = join(__dirname, "..");

/** What a case's turn reads of its run: a project, a commit, seats and a first mail, all made up. */
const ctx = {
  project: "/project",
  sha: "0".repeat(40),
  seats: { lead: "lead-1", peer: "peer-1", supervisor: "supervisor-1", seat: "seat-1" },
  delivered: () => "#1 [INCIDENT] a hook failed",
};

test("each eval case has a name of its own, opens a role of the room and holds it to a page the room has", () => {
  assert.ok(cases.length > 0);
  const names = cases.map((one) => one.name);
  assert.deepEqual(
    names.filter((name, i) => names.indexOf(name) !== i),
    [],
  );
  for (const { name, role, rule } of cases) {
    assert.ok(Object.hasOwn(workflow.roles, role), `${name} opens the role ${role}`);
    const page = /^room\/\S+?\.md/.exec(rule)?.[0];
    assert.ok(page && existsSync(join(PLUGIN, page)), `${name} holds to ${page ?? rule}`);
  }
});

test("each room tool an eval case's turns call, the right one and the wrong one, is one the room gives", () => {
  for (const { name, script, wrong } of cases)
    for (const turn of [script, wrong])
      for (const { tool } of turn?.(ctx).steps ?? [])
        if (tool !== undefined) assert.ok(Object.hasOwn(tools.tools, tool), `${name} calls ${tool}`);
});
