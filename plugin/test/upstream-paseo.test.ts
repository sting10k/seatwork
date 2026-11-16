import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import fork from "../shared/seams.json";
import { PROJECT } from "./support/room";
import { agentCreate, fakeServer } from "./support/server";

const FORK = new RegExp(`\\b${fork.seams[0]}\\b.*\\bfork\\b`);

/** The plugin loaded by an upstream Paseo, whose SDK lacks the fork's values and whose daemon advertises no seams. */

const STUB = pathToFileURL(join(__dirname, "support", "upstream-sdk.cjs")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== "@getpaseo/plugin/server" || context.parentURL === STUB) return nextResolve(specifier, context);
    return { url: STUB, format: "commonjs", shortCircuit: true };
  },
});

test("on upstream Paseo the plugin loads and says the room needs the fork: in its log, and to a seat's create", async () => {
  const upstream = fakeServer();
  delete (upstream.server as { seams?: unknown }).seams;
  const output = { log: console.log, error: console.error };
  const said: string[] = [];
  console.log = console.error = (line: string) => void said.push(line);
  let dispose = async () => {};
  try {
    const { default: contribute } = require("../index.server") as typeof import("../index.server");
    dispose = contribute(upstream.server);
    const peer = agentCreate({ provider: "claude-peer", cwd: PROJECT, title: "[Peer] task" });
    await assert.rejects(upstream.call("agent.create.before", peer, { paseo: upstream.client }), FORK);
  } finally {
    await dispose();
    Object.assign(console, output);
  }
  assert.ok(
    said.some((line) => FORK.test(line)),
    said.join("\n"),
  );
});
