import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { connect } from "../server/paseo/hooks";
import { fakeServer } from "./support/server";

/** Paseo shows a seat's permission request to the person only once the plugin's hook has answered, and a decision in that answer would settle it: the room's own work on the request holds back neither. */

test("the hook on a permission request answers at once and with no decision while the room still passes the request up, and a failure of that is logged", async () => {
  const paseo = fakeServer();
  let fail = (_error: Error) => {};
  const asked: string[] = [];
  const room = {
    permissionAsked: (seat: { id: string }) => {
      asked.push(seat.id);
      return new Promise<void>((_resolve, reject) => (fail = reject));
    },
  };
  const changed: string[] = [];
  const off = connect(paseo.server, room as never, {} as never, (shown) => void changed.push(shown));
  const log = mock.method(console, "error", () => {});
  try {
    const agent = { id: "peer-asks", provider: "claude-peer", title: "[Peer] store", cwd: "/work" };
    const turn = () => new Promise((resolve) => setImmediate(resolve, "held"));
    const answered = paseo.call("agent.permission.before", { agent, request: { id: "ask-1", name: "Bash" } });
    assert.equal(await Promise.race([answered, turn()]), undefined);
    assert.deepEqual([asked, changed], [["peer-asks"], ["status"]]);
    fail(new Error("the mail store is closed"));
    await turn();
    assert.ok(log.mock.calls.some((one) => one.arguments.join(" ").includes("the mail store is closed")));
  } finally {
    log.mock.restore();
    off();
  }
});
