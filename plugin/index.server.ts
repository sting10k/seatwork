import type { PluginServerContext } from "@getpaseo/plugin/server";
import { PaseoHost } from "./server/paseo/host";
import { Lifecycle } from "./server/paseo/lifecycle";
import { projectRootOf } from "./server/orchestration/registry";
import { Screens } from "./server/screens";
import {
  roomChanges,
  roomClean,
  roomDecisionMessages,
  roomDecisions,
  roomDecisionStrike,
  roomFollowup,
  roomFollowupClose,
  roomFollowups,
  roomStatus,
  roomWaiting,
} from "./shared/room";
import { roomSettings, setupAcpModels, setupInit, setupProject, setupRemove, setupState } from "./shared/setup";

const VERSION = "2.20.2";

/** Seatwork on Paseo: the setup screen first; the room once it is set up, hooked to Paseo's events only while it runs; a seat's create and its sessions' openings are hooked from the start, so a session Paseo opens again after a reload gets the room's tools; the check before a workspace is archived is hooked before anything else, so a daemon that has no such hook refuses the plugin before the room writes a file. */
export default function contribute(server: PluginServerContext) {
  const offArchive = server.addHook("workspace.archive.before", async ({ workspace }, { signal }) => ({
    warnings: await life.archiveWarnings(workspace.id, signal),
  }));
  server.registerSettings(roomSettings);
  const screens = new Screens(projectRootOf, new PaseoHost(server.paseo));
  const life = new Lifecycle(server, VERSION, screens.changed);
  const offCreate = server.addHook("agent.create.before", ({ request }, { paseo }) => life.seatCreated(paseo, request));
  const offOpen = server.addHook("agent.open.before", ({ request }, { paseo }) => life.sessionOpened(paseo, request));

  server.handle(roomWaiting, async (_input, { paseo }) => {
    const room = await life.current(paseo);
    return room ? room.waiting() : { waiting: [], seats: [] };
  });
  server.handle(roomDecisions, async ({ folder, earlier }, { paseo }) => {
    const room = await life.current(paseo);
    return room
      ? room.decisions(folder, earlier)
      : { project: null, off: false, offBy: null, inForce: [], earlier: 0, closed: [] };
  });
  server.handle(roomDecisionMessages, async ({ folder, id }, { paseo }) => {
    const room = await life.current(paseo);
    if (!room) throw new Error("the room is not running: a decision's messages are read while it runs");
    return room.decisionMessages(folder, id);
  });
  server.handle(roomDecisionStrike, async ({ folder, id, reason }, { paseo }) => {
    const room = await life.current(paseo);
    if (!room) throw new Error("the room is not running: a decision is struck while it runs");
    return room.strikeDecision(folder, id, reason);
  });
  server.handle(roomFollowups, async ({ folder, closed }, { paseo }) => {
    const room = await life.current(paseo);
    return room
      ? room.followups(folder, closed)
      : { project: null, open: [], openTotal: 0, closedTotal: 0, closed: [] };
  });
  server.handle(roomFollowup, async ({ id, folder }, { paseo }) => {
    const room = await life.current(paseo);
    if (!room) throw new Error("the room is not running: a follow-up is looked up while it runs");
    return room.followup(id, folder ?? null);
  });
  server.handle(roomFollowupClose, async ({ folder, id, reason }, { paseo }) => {
    const room = await life.current(paseo);
    if (!room) throw new Error("the room is not running: a follow-up is closed while it runs");
    return room.closeFollowup(folder, id, reason);
  });
  server.handle(roomStatus, async () => {
    const room = life.standing;
    return room ? room.status() : { waiting: [], projects: [] };
  });
  server.handle(roomChanges, ({ shows, folder }, { push, signal }) =>
    screens.watch(shows, folder ?? null, (changed) => push({ changed }), signal),
  );
  server.handle(roomClean, () => life.clean());
  server.handle(setupState, (_input, { paseo }) => life.state(paseo));
  server.handle(setupInit, (choices, { paseo }) => life.init(paseo, choices));
  server.handle(setupRemove, (_input, { paseo }) => life.remove(paseo));
  server.handle(setupProject, ({ name, models, switches, lawPresets }, { paseo }) =>
    life.project(paseo, name, models, switches, lawPresets),
  );
  server.handle(setupAcpModels, ({ agent }, { paseo }) => life.acpModels(paseo, agent));

  return async () => {
    offArchive();
    offCreate();
    offOpen();
    await life.close();
  };
}
