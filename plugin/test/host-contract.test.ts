import { ROOM_HOME } from "./support/room";
import { join } from "node:path";
import { test } from "node:test";
import type { Host } from "../server/host";
import { PaseoHost } from "../server/paseo/host";
import { HOST_CONTRACT, STREAM_CONTRACT } from "./support/host-contract";
import { StandInApp } from "./support/stand-in-app";

const QUICK = { readSeconds: 0.03, historySeconds: 0.03, writeSeconds: 0.03, startSeconds: 0.03 };

const HOSTS: Record<string, (app: StandInApp) => Host> = {
  paseo: (app) => new PaseoHost(app.client(), QUICK, app.notifications()),
};

let apps = 0;
for (const [name, make] of Object.entries(HOSTS))
  for (const [method, clauses] of Object.entries(HOST_CONTRACT))
    for (const clause of clauses)
      test(`${name} host, ${method}: ${clause.says}`, async () => {
        const app = new StandInApp(join(ROOM_HOME, "..", `stand-in-${(apps += 1)}`));
        await clause.run({ host: make(app), app });
      });

for (const clause of STREAM_CONTRACT)
  test(`paseo host, follow: ${clause.says}`, async () => {
    const app = new StandInApp(join(ROOM_HOME, "..", `stand-in-${(apps += 1)}`));
    await clause.run({ stream: new PaseoHost(app.client(), QUICK), app });
  });
