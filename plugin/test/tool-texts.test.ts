import assert from "node:assert/strict";
import { before, test } from "node:test";
import { ROLES, ROOM_ROLE } from "../shared/workflow";
import { AgentTools } from "../server/paseo/agent-tools";
import { toolsOf } from "../server/room/tool-table";
import { installRoom } from "./support/room";

/** What a seat is given of the room's tools: each text filled in, each schema one a harness takes. */

// tools are given to the seats of a room set up, whose specs a tool lists
before(() => installRoom([]));

/** The enums anywhere in a schema, by their path in it. */
function enums(schema: unknown, path = ""): [string, unknown][] {
  if (schema === null || typeof schema !== "object") return [];
  return Object.entries(schema).flatMap(([key, value]) =>
    key === "enum" ? [[path, value] as [string, unknown]] : enums(value, `${path}.${key}`),
  );
}

test("every room tool a role is given is filled in, with the room's decisions off and on: no placeholder left in its text, and each enum a list of words", () => {
  for (const role of ROLES)
    for (const tool of [...toolsOf(role, false), ...toolsOf(role, true)]) {
      assert.doesNotMatch(JSON.stringify(tool), /\{\{/, `${role}: ${tool.name}`);
      for (const [path, value] of enums(tool.inputSchema))
        assert.ok(
          Array.isArray(value) && value.length > 0 && value.every((word) => typeof word === "string"),
          `${role}: ${tool.name}${path}`,
        );
    }
});

test("a seat at home in the room, which has no project, is offered no tool of a project's work; a Lead is offered them", () => {
  const offered = (role: string) =>
    new AgentTools(async () => "")
      .of(role, false)
      .map((tool) => tool.name)
      .filter((name) => name === "seatwork_followups" || name === "seatwork_worktree");
  assert.ok(ROOM_ROLE);
  assert.deepEqual(offered(ROOM_ROLE), []);
  assert.deepEqual(offered("lead"), ["seatwork_followups", "seatwork_worktree"]);
});
