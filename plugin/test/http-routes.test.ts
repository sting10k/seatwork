import assert from "node:assert/strict";
import { request } from "node:http";
import { after, before, test } from "node:test";
import { RouteServer } from "../server/http-routes";
import { fetchablePort } from "./support/room";

const server = new RouteServer("tok3n");
let port = 0;
const output = { error: console.error };

before(async () => {
  console.error = () => {};
  server.route("gate", async (body, request) => ({
    type: "text/plain",
    text: `${body}|${request.query.get("cli")}|${request.header("x-seat")}`,
  }));
  port = await server.listen(await fetchablePort());
});

after(async () => {
  await server.close();
  Object.assign(console, output);
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

test("a request that does not carry the room's token, or is not a POST, is refused", async () => {
  assert.equal((await post("/gate/wrong", "{}")).status, 404);
  assert.equal((await post("/elsewhere/tok3n", "{}")).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/gate/tok3n`)).status, 404);
});

test("a plain route answers with its own type, its query and headers", async () => {
  const answer = await post("/gate/tok3n?cli=codex", "payload", { "x-seat": "lead-1" });
  assert.deepEqual(
    [answer.status, answer.headers.get("content-type"), await answer.text()],
    [200, "text/plain", "payload|codex|lead-1"],
  );
});

test("the room's server turns away a body past what a real call needs, reads one just under it, and goes on answering", async () => {
  const server = new RouteServer("tok");
  const seen: number[] = [];
  server.route("gate", async (body) => (seen.push(body.length), { type: "text/plain", text: "ok" }));
  const port = await server.listen(0);
  const post = (size: number) =>
    new Promise<number>((resolve) => {
      const sent = request({ host: "127.0.0.1", port, path: `/gate/tok`, method: "POST" }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      });
      sent.on("error", () => resolve(0));
      sent.end("x".repeat(size));
    });
  try {
    assert.equal(await post(3_000_000), 200);
    assert.deepEqual(seen, [3_000_000]);
    assert.ok([413, 0].includes(await post(5_000_000)), "a body of 5 MB is refused");
    assert.deepEqual(seen, [3_000_000], "the handler never saw it");
    assert.equal(
      await fetch(`http://127.0.0.1:${port}/gate/tok`, { method: "POST", body: "x" }).then((answer) => answer.status),
      200,
      "the server went on answering after a refused body",
    );
  } finally {
    await server.close();
  }
});
