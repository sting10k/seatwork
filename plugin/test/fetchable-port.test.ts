import assert from "node:assert/strict";
import { test } from "node:test";
import { BAD_PORTS, fetchablePort, type HeldPort } from "./support/room";

/** A system that hands out the lowest port of `ports` no one holds, as a machine's sequential allocation does, and fails past `most` offers. */
function system(ports: number[], most = 5) {
  const held = new Set<number>();
  const offered: number[] = [];
  const offer = async (): Promise<HeldPort> => {
    const port = ports.find((one) => !held.has(one));
    if (port === undefined || offered.length >= most) throw new Error(`the system was asked again after ${offered}`);
    held.add(port);
    offered.push(port);
    return { port, close: async () => void held.delete(port) };
  };
  return { offer, offered, held };
}

test("a test's server is given no port Node's fetch refuses: one the system offers that fetch refuses is held while the next is asked for, and every port is let go", async () => {
  const machine = system([10080, 6000, 40001]);
  assert.equal(await fetchablePort(machine.offer), 40001);
  assert.deepEqual(machine.offered, [10080, 6000, 40001]);
  assert.deepEqual([...machine.held], [], "a port the choice held was not let go");
});

test("every port the support keeps a test's server off is one Node's fetch refuses before it connects", async () => {
  const taken: number[] = [];
  for (const port of BAD_PORTS) {
    const cause = await fetch(`http://127.0.0.1:${port}/`).then(
      () => "answered",
      (error: Error & { cause?: Error }) => error.cause?.message,
    );
    if (cause !== "bad port") taken.push(port);
  }
  assert.deepEqual(taken, []);
});
