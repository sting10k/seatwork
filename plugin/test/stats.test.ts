import { registerProject, ROOM_HOME, shipSql } from "./support/room";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { MailStore } from "../server/coordination/store";
import { KEEP_LOG_DAYS } from "../server/gc";
import { REGISTRY_LOG } from "../server/paths";
import { roomStats } from "../server/stats";

shipSql();

test("room stats look no further back than the mail log is kept", () => {
  const posted = (days: number, signal: string) => ({
    at: new Date(Date.now() - days * 86_400_000).toISOString(),
    from: "lead",
    to: "peer",
    signal,
  });
  const lines = [posted(KEEP_LOG_DAYS + 3, "ACCEPT"), posted(KEEP_LOG_DAYS - 1, "CANDIDATE"), posted(1, "ACCEPT")];
  const stats = roomStats(KEEP_LOG_DAYS * 2, (since) => lines.filter((line) => line.at >= since));
  assert.match(stats, new RegExp(`^mail in the last ${KEEP_LOG_DAYS} days: 2\n`));
});

test("room stats count the seats whose work came back three times or more", () => {
  const posted = (to: string, signal: string) => ({
    at: new Date().toISOString(),
    from: "lead",
    to,
    signal,
  });
  const lines = [...["p1", "p1", "p1", "p2"].map((to) => posted(to, "REJECT")), posted("p1", "ACCEPT")];
  assert.match(
    roomStats(1, () => lines),
    /seats sent back 3 times or more: 1/,
  );
});

test("room stats count mail under the project each seat was fixed in, by its registered name; a seat fixed in none stays in none once its folder is registered", (t) => {
  const alpha = join(ROOM_HOME, "stats-alpha");
  const late = join(ROOM_HOME, "stats-late");
  t.after(() => rmSync(join(ROOM_HOME, "projects.json"), { force: true }));
  registerProject(alpha, "alpha");
  registerProject(late, "late");
  const logged = (agentId: string, cwd: string, project: string | null) =>
    `${JSON.stringify({ at: new Date().toISOString(), agentId, parentAgentId: null, role: "lead", provider: "claude-lead", title: null, cwd, project })}\n`;
  appendFileSync(REGISTRY_LOG, logged("lead-a", alpha, alpha) + logged("lead-n", late, null));
  const posted = (to: string) => ({ at: new Date().toISOString(), from: "room", to, signal: "ACCEPT" });
  assert.deepEqual(
    roomStats(1, () => [posted("lead-a"), posted("lead-n")])
      .split("\n")
      .slice(1),
    ["alpha: ACCEPT 1", "(unknown): ACCEPT 1"],
  );
});

test("in open mode room stats count a seat's mail under the folder it works in", () => {
  const folder = join(ROOM_HOME, "stats-open");
  appendFileSync(
    REGISTRY_LOG,
    `${JSON.stringify({ at: new Date().toISOString(), agentId: "lead-open", parentAgentId: null, role: "lead", provider: "claude-lead", title: null, cwd: folder, project: null })}\n`,
  );
  const posted = { at: new Date().toISOString(), from: "room", to: "lead-open", signal: "ACCEPT" };
  assert.deepEqual(
    roomStats(1, () => [posted])
      .split("\n")
      .slice(1),
    [`${folder}: ACCEPT 1`],
  );
});

test("room stats count mail between the room's own seats under the room's group, and theirs with a project seat under the project", (t) => {
  const alpha = join(ROOM_HOME, "stats-room-alpha");
  t.after(() => rmSync(join(ROOM_HOME, "projects.json"), { force: true }));
  registerProject(alpha, "alpha");
  const logged = (agentId: string, role: string, cwd: string, project: string | null) =>
    `${JSON.stringify({ at: new Date().toISOString(), agentId, parentAgentId: null, role, provider: `claude-${role}`, title: null, cwd, project })}\n`;
  appendFileSync(
    REGISTRY_LOG,
    logged("hq-stats", "hq", join(ROOM_HOME, "hq-seatwork"), null) + logged("lead-stats", "lead", alpha, alpha),
  );
  const posted = (from: string, to: string) => ({ at: new Date().toISOString(), from, to, signal: "ACCEPT" });
  assert.deepEqual(
    roomStats(1, () => [posted("room", "hq-stats"), posted("hq-stats", "lead-stats")])
      .split("\n")
      .slice(1),
    ["HQ: ACCEPT 1", "alpha: ACCEPT 1"],
  );
});

test("room stats count a mail by the signal it was sent with: the room's ACCEPTANCE NEEDED notice is no ACCEPT", () => {
  const store = new MailStore(mkdtempSync(join(ROOM_HOME, "stats-store-")), 2000);
  const sent = (signal: string, subject: string) =>
    store.insert(
      { sender: "room", senderRole: "system", signal, subject, body: "-", needs: "nothing", fingerprint: subject },
      [{ seat: "lead-signal", kind: "to", priority: "action" }],
    );
  sent("ACCEPTANCE NEEDED", 'ACCEPTANCE NEEDED: sw-1 "Add paging"');
  sent("ACCEPT", "ACCEPT: sw-2");
  const [line] = roomStats(1, (since) => store.posted(since))
    .split("\n")
    .slice(1);
  assert.deepEqual(line.replace("(unknown): ", "").split(", ").sort(), ["ACCEPT 1", "ACCEPTANCE NEEDED 1"]);
});
