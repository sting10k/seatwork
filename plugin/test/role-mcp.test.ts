import assert from "node:assert/strict";
import { test } from "node:test";
import { incidentOf } from "../server/operations/lines";
import { roleMcp } from "../server/orchestration/role-mcp";

test("a server the policy cannot give is left out and told once, as an incident; the rest of the role's servers stand", () => {
  const lines: string[] = [];
  const policy = {
    servers: {
      docs: { type: "http", url: "https://docs.example/mcp", headersFrom: { Authorization: "DOCS_KEY" } },
      written: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer inline" } },
      unset: { type: "stdio", command: "db-mcp", envFrom: { DB_PASSWORD: "NOT_SET_HERE" } },
      Paseo: { type: "http", url: "https://elsewhere.example/mcp" },
      ftp: { type: "http", url: "ftp://docs.example" },
      noCommand: { type: "stdio", args: ["x"] },
    },
    roles: { lead: ["docs", "written", "unset", "Paseo", "ftp", "noCommand", "missing", "docs"] },
  };
  const env = { DOCS_KEY: "Bearer from-env" };
  const given = roleMcp(policy, "lead", (line) => lines.push(line), env);
  assert.deepEqual(given, {
    docs: { type: "http", url: "https://docs.example/mcp", headers: { Authorization: "Bearer from-env" } },
  });
  assert.equal(lines.length, 6);
  assert.match(
    lines.join("\n"),
    /"written" was refused for lead seats: it has "headers", which a http server here does not take: an environment variable or header that holds a secret goes in headersFrom/,
  );
  assert.match(
    lines.join("\n"),
    /"unset" was refused for lead seats: NOT_SET_HERE is not set in the environment Paseo runs in/,
  );
  assert.match(lines.join("\n"), /"Paseo" was refused for lead seats: "Paseo" is the room's own name/);
  assert.match(lines.join("\n"), /"missing" was refused for lead seats: mcp.servers has no server of that name/);
  assert.ok(lines.every((line) => incidentOf(line)));
  assert.ok(
    lines.every((line) => !line.includes("from-env")),
    "a secret reached the log",
  );

  roleMcp(policy, "lead", (line) => lines.push(line), env);
  assert.equal(lines.length, 6, "told again at the next seat");
  assert.deepEqual(
    roleMcp(policy, "peer", (line) => lines.push(line), env),
    {},
  );
  assert.deepEqual(
    roleMcp(undefined, "lead", (line) => lines.push(line), env),
    {},
  );
});

test("a role is given at most eight servers", () => {
  const servers = Object.fromEntries(
    Array.from({ length: 10 }, (_, n) => [`s${n}`, { type: "stdio", command: "mcp", args: [String(n)] }]),
  );
  const lines: string[] = [];
  const given = roleMcp({ servers, roles: { peer: Object.keys(servers) } }, "peer", (line) => lines.push(line), {});
  assert.equal(Object.keys(given).length, 8);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /"s8" was refused for peer seats: a seat gets at most 8 servers/);
});

test("a server whose url, command or values cannot be passed on as written is left out, and so is a url that carries a sign-in", () => {
  const lines: string[] = [];
  const servers = {
    query: { type: "http", url: "https://?token=x" },
    bracket: { type: "http", url: "http://[bad" },
    port: { type: "http", url: "http://ok:99999" },
    userinfo: { type: "http", url: "https://user:pass@docs.example/mcp" },
    control: { type: "stdio", command: "mcp\u0000x" },
    controlArg: { type: "stdio", command: "mcp", args: ["a\nb"] },
    controlValue: { type: "stdio", command: "mcp", envFrom: { TOKEN: "MULTI_LINE" } },
    fine: { type: "http", url: "http://127.0.0.1:8080/mcp" },
  };
  const given = roleMcp({ servers, roles: { lead: Object.keys(servers) } }, "lead", (line) => lines.push(line), {
    MULTI_LINE: "one\ntwo",
  });
  assert.deepEqual(Object.keys(given), ["fine"]);
  assert.equal(lines.length, 7);
  assert.match(lines.join("\n"), /"userinfo" was refused for lead seats: its url carries a user or password/);
  assert.ok(lines.every((line) => !line.includes("one\ntwo")));
});

test("a role list the policy cannot read is told, and a long one is read only up to its bound", () => {
  const lines: string[] = [];
  roleMcp({ servers: {}, roles: { lead: "docs" as unknown as string[] } }, "lead", (line) => lines.push(line), {});
  roleMcp({ servers: {}, roles: { hq: ["docs", 7 as unknown as string] } }, "hq", (line) => lines.push(line), {});
  assert.match(lines[0], /^mcp: mcp\.roles\.lead was refused: it is not a list of server names/);
  assert.ok(
    lines.some((line) => /mcp\.roles\.hq was refused: it names something that is not a server name/.test(line)),
  );
  assert.ok(lines.every((line) => incidentOf(line)));

  const long = Array.from({ length: 5000 }, (_, n) => `missing-${n}-${"x".repeat(200)}`);
  const told: string[] = [];
  roleMcp({ servers: {}, roles: { supervisor: long } }, "supervisor", (line) => told.push(line), {});
  assert.ok(told.length <= 33, `told ${told.length} lines for one launch`);
  assert.match(told.at(-1)!, /mcp\.roles\.supervisor was refused: it lists more than 32 names; the rest are left out/);
  assert.ok(
    told.every((line) => line.length < 400),
    "a refusal line quotes a long name whole",
  );
});

test("a server is refused past its bounds, whatever its maps hold; a variable named __proto__ is passed on like any other; the next seat reads nothing again", () => {
  const lines: string[] = [];
  const many = Object.fromEntries(Array.from({ length: 100_000 }, (_, n) => [`V${n}`, "SET"]));
  const keys = Object.fromEntries(Array.from({ length: 100_000 }, (_, n) => [`k${n}`, 1]));
  const servers = {
    wideEnv: { type: "stdio", command: "mcp", envFrom: many },
    wideKeys: { type: "stdio", command: "mcp", ...keys },
    longCommand: { type: "stdio", command: " ".repeat(10_000_000) },
    proto: { type: "stdio", command: "mcp", envFrom: JSON.parse('{"__proto__": "SET"}') },
  };
  let reads = 0;
  const counted = new Proxy(servers, { get: (target, key) => (reads++, Reflect.get(target, key)) });
  const policy = { servers: counted, roles: { lead: Object.keys(servers) } };
  const env = { SET: "value" };
  const given = roleMcp(policy, "lead", (line) => lines.push(line), env);
  assert.deepEqual(Object.keys(given), ["proto"]);
  assert.deepEqual(Object.entries((given.proto as { env: Record<string, string> }).env), [["__proto__", "value"]]);
  assert.equal(lines.length, 3);
  assert.match(lines.join("\n"), /"wideEnv" was refused for lead seats: envFrom names more than 16/);

  const before = reads;
  assert.deepEqual(
    roleMcp(policy, "lead", (line) => lines.push(line), env),
    given,
  );
  assert.equal(reads, before, "the next seat read the policy's servers again");
});

test("a command, argument or value that breaks a line in any way is left out", () => {
  const lines: string[] = [];
  const servers = {
    nel: { type: "stdio", command: "mcp\u0085x" },
    lineSeparator: { type: "stdio", command: "mcp", args: ["a b"] },
    paragraphSeparator: { type: "stdio", command: "mcp", envFrom: { TOKEN: "SPLIT" } },
  };
  const given = roleMcp({ servers, roles: { lead: Object.keys(servers) } }, "lead", (line) => lines.push(line), {
    SPLIT: "a b",
  });
  assert.deepEqual(given, {});
  assert.equal(lines.length, 3);
});
