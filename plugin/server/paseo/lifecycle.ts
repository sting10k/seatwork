import { existsSync, readFileSync } from "node:fs";
import { ACP_AGENTS, acpAgent } from "../../shared/harness";
import { join } from "node:path";
import type { PluginHookRequests, PluginServerContext } from "@getpaseo/plugin/server";
import callLimits from "../../shared/host.json";
import { collectFiles, seatsListed } from "../gc";
import { projectTables, writeProjectModels } from "../orchestration/onboard";
import fork from "../../shared/seams.json";
import { ROOM_ROLE } from "../../shared/workflow";
import { acpModels, acpUnready, layHomes, type HomesLaid } from "../orchestration/runtimes";
import { chosenSeats, enabledSeats, HARNESSES, isRoomProvider, parseSeat } from "../orchestration/seats";
import { ROOM_HOME } from "../paths";
import { loadPolicy } from "../policy";
import { switchesFor } from "../room/launch";
import type { ToolSwitches } from "../room/tool-table";
import { openingServers, roleMcp, type SeatMcpServer } from "../orchestration/role-mcp";
import { startRoom, type Room } from "../room/room";
import type { Changed } from "../screens";
import { SHOWN } from "../../shared/room";
import { closeStoresUnder } from "../sqlite";
import { AgentTools } from "./agent-tools";
import type { PaseoApi } from "./api";
import { connect, seatRequest } from "./hooks";
import { PaseoHost } from "./host";
import { PaseoQuota, spawnProbe } from "./quota";
import { ensureRoomProject } from "./room-project";
import { catalogFrom, harnessStates } from "./setup/catalog";
import { setupChecks } from "./setup/checks";
import { addSeats, setUpRoom, sourceOf } from "./setup/init";
import { giveBack, keepSwitches, lastSet, leaveAtUninstall, noteSet, takeRoomOut } from "./setup/leave";
import { applyWithSdk, roomSetOf } from "./setup/paseo-config";
import { roomModels, type Setup } from "./setup/plan";
import { GET_FORK, readAcpModels } from "./setup/acp-models";
import { isSetUp, keepAcpModels, readSetup } from "./setup/room-home";
import { parseJson, readJson } from "../persisted";
import type { ProjectSwitches, RoomSwitches, SwitchChoices } from "../../shared/project-switches";

/** The room's life on one daemon: started once it is set up, on files of the plugin's version only, brought to it first after an update, and hooked to Paseo's events only while it runs; its tools given to each seat Paseo opens and answered by the room running at the call; set up and taken out from the screen, and Paseo left as it was found when the plugin is uninstalled. */

const PLUGIN_ID = callLimits.pluginId;
const FILE_SWEEP_MS = 6 * 3_600_000;
const RETRY_BEHIND_MS = 60_000;

type CreateRequest = PluginHookRequests["agent.create.before"];
type OpenRequest = PluginHookRequests["agent.open.before"];

/** The fork's seams the room calls that a daemon does not advertise; upstream Paseo advertises none. */
export function missingSeams(advertised: readonly string[] | undefined): string[] {
  return fork.seams.filter((id) => !advertised?.includes(id));
}

/** The seams the ACP agents of `providers` need beyond the room's that a daemon does not advertise, by agent; empty for seats of any other harness. */
export function acpSeamsLacking(
  providers: readonly string[],
  advertised: readonly string[] | undefined,
): Map<string, string[]> {
  const lacking = new Map<string, string[]>();
  for (const provider of providers) {
    const agent = parseSeat(provider)?.agent;
    const missing = agent ? (acpAgent(agent)?.seams ?? []).filter((id) => !advertised?.includes(id)) : [];
    if (agent && missing.length) lacking.set(acpAgent(agent)!.label, missing);
  }
  return lacking;
}

/** What the Owner reads of seats on an ACP agent a daemon lacks seams for: one line, with where to get the fork. */
const acpForkLine = (lacking: Map<string, string[]>) =>
  [...lacking]
    .map(
      ([label, ids]) =>
        `This Paseo lacks ${ids.join(", ")}, which the room's seats on ${label} need; they are refused until it runs a Seatwork fork build that has it.`,
    )
    .join(" ") + ` ${GET_FORK}`;

/** What the Owner reads of a daemon without the fork's seams: one line, with where to get the fork. */
const forkLine = (missing: readonly string[]) =>
  `This Paseo lacks ${missing.join(", ")}: the room runs only on the Seatwork fork of Paseo. ${GET_FORK}`;

/** The switched tools a seat of `role` opening now in `cwd` is offered, as its prompt is rendered for them, by the running room's policy, else by the policy on file; none where neither reads. */
function switchesIn(room: Room | null, role: string, cwd: string): ToolSwitches {
  try {
    return switchesFor(room?.policy ?? loadPolicy(), role, cwd);
  } catch {
    return { knowledge: false, decisions: false };
  }
}

/** The room's four switches as its policy gives them, each as its district reads it: a section the policy leaves out is the district's own default. */
function switchesInPolicy(policy: {
  timeline?: { mode?: string };
  acceptance?: { mode?: string };
  knowledge?: { mode?: string };
  decisions?: { mode?: string };
}): RoomSwitches {
  const timeline = policy.timeline?.mode;
  return {
    timeline: timeline === "shadow" || timeline === "on" ? timeline : "off",
    acceptance: policy.acceptance?.mode === "off" ? "off" : "on",
    knowledge: policy.knowledge?.mode === "on" ? "on" : "off",
    decisions: policy.decisions?.mode === "on" ? "on" : "off",
  };
}

/** The room on this daemon, from the plugin's start to its stop. */
export class Lifecycle {
  readonly host: PaseoHost;
  private readonly quota: PaseoQuota;
  private room: Room | null = null;
  private projectRetry: ReturnType<typeof setTimeout> | null = null;
  private startRetry: ReturnType<typeof setTimeout> | null = null;
  private unhook = () => {};
  private behind: { why: string; at: number } | null = null;
  private busy: Promise<unknown> = Promise.resolve();
  private closed = false;
  private readonly fileSweep: ReturnType<typeof setInterval>;
  private readonly fileSweepEnd = new AbortController();
  private fileSweeping: Promise<unknown> = Promise.resolve();
  private readonly missing: string[];
  private readonly tools = new AgentTools((name, input, agentId, signal) =>
    this.callTool(name, input, agentId, signal),
  );

  constructor(
    private readonly server: PluginServerContext,
    private readonly version: string,
    private readonly changed: Changed,
  ) {
    this.host = new PaseoHost(server.paseo, undefined, server.notifications);
    this.quota = new PaseoQuota(server.paseo, spawnProbe, (line) => console.log(`seatwork: ${line}`));
    this.missing = missingSeams(server.seams);
    if (this.missing.length) console.error(`seatwork ${version}: ${forkLine(this.missing)}`);
    else if (!isSetUp(ROOM_HOME))
      console.log(
        `seatwork ${version}: no room is set up on this daemon; its setup screen is Seatwork, in the sidebar`,
      );
    else {
      const locked = this.oneAtATime(() => this.lockSeats(server.paseo));
      server.beforeReady?.(() => locked);
      // nothing of the room opens on an earlier version's files: they are brought up first
      if (readSetup(ROOM_HOME).version === version) this.room = this.start();
      else void this.bringUp(server.paseo, true);
    }
    void this.sweepFiles();
    this.fileSweep = setInterval(() => void this.sweepFiles(), FILE_SWEEP_MS);
  }

  /** The room with Paseo's client at hand, brought to this version first; null when none is set up. */
  async current(paseo: PaseoApi): Promise<Room | null> {
    await this.bringUp(paseo, false);
    return this.room;
  }

  /** The running room for a screen's question about it, brought to this version first. */
  async running(paseo: PaseoApi): Promise<Room> {
    const room = await this.current(paseo);
    if (!room) throw new Error("No room is set up on this daemon.");
    return room;
  }

  /** The room as it stands. */
  get standing(): Room | null {
    return this.room;
  }

  /** An agent the app creates: a room seat is set up by the room, which must be set up and running on this version's files; any other agent waits for the room to come up, then passes unless a room seat creates it, in the room's mode for its harness where the policy says so. */
  async seatCreated(paseo: PaseoApi, request: CreateRequest): Promise<CreateRequest | undefined> {
    const provider = request.config.provider;
    if (!parseSeat(provider)) {
      await this.bringUp(paseo, false);
      const mode = this.room?.ownAgent(provider, request.parentAgentId);
      return mode ? { ...request, config: { ...request.config, modeId: mode } } : undefined;
    }
    await this.bringUp(paseo, true);
    if (this.missing.length) throw new Error(`seatwork: ${provider} refused: ${forkLine(this.missing)}`);
    const lacking = acpSeamsLacking([provider], this.server.seams);
    if (lacking.size) throw new Error(`seatwork: ${provider} refused: ${acpForkLine(lacking)}`);
    if (!isSetUp(ROOM_HOME))
      throw new Error(
        `seatwork: ${provider} is a room seat and no room is set up on this daemon; set it up on the Seatwork screen (in the sidebar)`,
      );
    if (!this.room)
      throw new Error(
        `seatwork: ${provider} refused: ${this.whyRefused()}. Press Apply on the Seatwork screen (in the sidebar), then create the seat again`,
      );
    return seatRequest(this.room, request);
  }

  /** A session Paseo opens: a room seat is given the room's tools for its role, its env, laid anew, which Paseo keeps for one it opens while the room is down, and its role's MCP servers it did not save; a session the app opens to read an archived seat's history runs no turn and is given nothing. */
  async sessionOpened(paseo: PaseoApi, request: OpenRequest): Promise<OpenRequest | undefined> {
    const seat = parseSeat(request.provider);
    if (!seat || request.purpose === "history") return undefined;
    const room = await this.current(paseo);
    const tools = [...request.tools, ...this.tools.of(seat.role, switchesIn(room, seat.role, request.cwd))];
    const opened = room?.opened(request.agentId, request.provider, request.cwd);
    return opened
      ? {
          ...request,
          env: { ...request.env, ...opened.env },
          persistEnv: opened.persist,
          tools,
          mcpServers: opened.mcpServers,
        }
      : { ...request, tools, mcpServers: this.serversWhileDown(request.agentId, seat.role) };
  }

  /** The MCP servers a seat opening while the room is down is given: its role's in the policy on file, less every name the app saved with it, as the app's files hold them; none where either cannot be read. */
  private serversWhileDown(agentId: string, role: string): Record<string, SeatMcpServer> {
    const log = (line: string) => console.error(`seatwork: ${line}`);
    const saved = this.host.savedServers(agentId);
    if ("unknown" in saved) {
      log(
        `mcp: ${agentId} opens with no server of its role added: what the app saved with it cannot be known: ${saved.unknown}`,
      );
      return {};
    }
    try {
      return openingServers(roleMcp(loadPolicy().mcp, role, log), saved.names);
    } catch (error) {
      log(`mcp: ${agentId} opens with no server of its role added: the policy could not be read: ${String(error)}`);
      return {};
    }
  }

  /** A seat's call of a room tool, answered by the room running now, brought up first where it can be; `signal` aborts once Paseo gives up on the call. */
  private async callTool(
    name: string,
    input: Record<string, unknown>,
    agentId: string,
    signal: AbortSignal,
  ): Promise<string> {
    const room = await this.current(this.server.paseo);
    if (!room)
      throw new Error(
        `${name}: the room is not running on this daemon: ${
          this.missing.length ? forkLine(this.missing) : isSetUp(ROOM_HOME) ? this.whyRefused() : "no room is set up"
        }`,
      );
    return room.callTool(name, input, agentId, signal);
  }

  /** The screen's clean-up: the room's own pass, then the file sweep; `running` when a pass was already under way. */
  async clean(): Promise<{ lines: string[]; running: boolean }> {
    if (this.closed) return { lines: [], running: false };
    const room = this.room;
    const pass = room ? await room.clean() : [];
    const files = await this.sweepFiles();
    return { lines: [...(pass ?? []).map((line) => line.replace(/^gc: /, "")), ...files], running: pass === null };
  }

  /** What the setup screen shows: the choices applied, the harnesses and their models, the projects' tables and switches, the checks, and the room's switches. */
  async state(paseo: PaseoApi) {
    await this.bringUp(paseo, true);
    const pluginDir = await this.ownFolder(paseo);
    const setup = isSetUp(ROOM_HOME) ? readSetup(ROOM_HOME) : null;
    const seats = setup ? enabledSeats().map((seat) => seat.provider) : [];
    const chosen = setup ? chosenSeats() : [];
    const room = this.room;
    const [states, checks] = await Promise.all([
      harnessStates(paseo, HARNESSES),
      setupChecks(paseo, {
        pluginDir,
        setup,
        seats,
        chosen,
        version: this.version,
        olderSeats: room ? await room.olderSeats() : [],
        behind: this.behind?.why,
        ownSeat: room ? await room.ownSeat() : null,
        projectConfig: room ? room.projectConfig() : [],
      }),
    ]);
    const lacking = acpSeamsLacking(chosen, this.server.seams);
    if (lacking.size)
      checks.unshift({ id: "paseo-fork-acp", label: "Paseo fork", ok: false, detail: acpForkLine(lacking) });
    if (this.missing.length)
      checks.unshift({ id: "paseo-fork", label: "Paseo fork", ok: false, detail: forkLine(this.missing) });
    const harnesses = states.map((h) => ({
      ...h,
      models: Object.entries(h.models).map(([id, m]) => ({
        id,
        label: m.label,
        thinking: m.thinking,
        defaultThinking: m.defaultThinking ?? "",
      })),
    }));
    // each ACP agent is offered as the CLIs are, ready once a seat of it can run; before a setup, on a policy that names no path
    const policy = { acp: setup ? loadPolicy().acp : { agents: {} } };
    for (const agent of Object.keys(ACP_AGENTS)) {
      const profile = acpAgent(agent)!;
      const missing = profile.seams.filter((id) => !this.server.seams?.includes(id));
      const why = missing.length ? acpForkLine(new Map([[profile.label, missing]])) : acpUnready(agent, policy);
      harnesses.push({
        id: agent as never,
        label: profile.label,
        available: !why,
        why: why ?? "",
        models: acpModels(agent, policy).map((model) => ({ ...model, thinking: [], defaultThinking: "" })),
      });
    }
    return {
      version: this.version,
      home: ROOM_HOME,
      applied: setup && {
        models: (setup.models ?? {}) as Record<string, never>,
        notify: setup.notify ?? room?.policy.owner.notify ?? true,
        switches: setup.switches ?? {},
        version: setup.version ?? "",
        seats,
      },
      table: roomModels(pluginDir) as never,
      harnesses,
      projects: (setup ? projectTables() : []) as never,
      checks,
      switches: switchesInPolicy(
        room?.policy ?? readJson(setup ? join(ROOM_HOME, "policy.json") : join(pluginDir, "paseo", "policy.json"), {}),
      ),
      shippedSwitches: switchesInPolicy(readJson(join(pluginDir, "paseo", "policy.json"), {})),
    };
  }

  /** Sets the room up on the screen's choices with the daemon's own switches, and starts it on them; the screen's room switches stand for all four, one left out at the shipped value. */
  init(paseo: PaseoApi, choices: { models: Record<string, unknown>; notify: boolean; switches: ProjectSwitches }) {
    return this.oneAtATime(async () => {
      this.refuseWithoutFork();
      const before = readSetup(ROOM_HOME);
      // what the screen does not show stays: seats added for a project's table, this machine's mail port
      const setup: Setup = {
        ...(before.seats?.length ? { seats: before.seats } : {}),
        ...(before.mailPort !== undefined ? { mailPort: before.mailPort } : {}),
        models: choices.models,
        notify: choices.notify,
        switches: choices.switches,
      };
      const { plan, removed, notes } = await this.settle(paseo, setup, false);
      this.behind = null;
      await this.restart();
      return { seats: Object.keys(plan.providers), removed, notes };
    });
  }

  /** Reads an ACP agent's models from the agent itself on its owner's press, and keeps them as this machine's list, which the screen offers and its seats' providers carry from then on; nothing else reads them. */
  async acpModels(paseo: PaseoApi, agent: string): Promise<{ models: number; at: string }> {
    if (!isSetUp(ROOM_HOME)) throw new Error("no room is set up on this daemon");
    const models = await readAcpModels(paseo, this.server.seams, agent, loadPolicy());
    const at = new Date().toISOString();
    // kept between setups, never during one, which writes the same file
    await this.oneAtATime(async () => keepAcpModels(ROOM_HOME, agent, models));
    return { models: models.length, at };
  }

  /** Stops the room and takes it out of Paseo, once every seat of a project is archived; the room's own seats it archives itself, and a removal that changed nothing starts the room again. */
  remove(paseo: PaseoApi) {
    return this.oneAtATime(async () => {
      this.refuseWithoutFork();
      if (!isSetUp(ROOM_HOME)) throw new Error("no room is set up on this daemon");
      const seats = [...(await this.host.live()).values()].filter((seat) => parseSeat(seat.provider));
      const own = seats.filter((seat) => parseSeat(seat.provider)?.role === ROOM_ROLE);
      const open = seats.filter((seat) => !own.includes(seat));
      if (open.length)
        throw new Error(
          `${open.length} room seat${open.length === 1 ? " is" : "s are"} still open (${open
            .slice(0, 3)
            .map((seat) => seat.title ?? seat.id)
            .join(", ")}${open.length > 3 ? ", …" : ""}); archive them first`,
        );
      await this.stop();
      for (const file of closeStoresUnder(ROOM_HOME))
        console.error(`seatwork: ${file} was still open after the room stopped; it was closed for the removal`);
      try {
        // the room, stopped, starts no other; the move waits for the process of each to end
        for (const seat of own) await this.host.archive(seat.id);
        return await takeRoomOut(paseo, true);
      } catch (error) {
        // a removal that stopped before the room home moved left the room set up: it runs again
        await this.startOn(paseo);
        throw error;
      }
    });
  }

  /** A project's own table of models and switches; a role put on an agent CLI the room has no seat for sets that seat up first, and the running room follows what changed. */
  async project(paseo: PaseoApi, name: string, models: Record<string, unknown> | null, switches?: SwitchChoices) {
    await this.bringUp(paseo, true);
    return this.oneAtATime(async () => {
      this.refuseWithoutFork();
      if (!isSetUp(ROOM_HOME)) throw new Error("no room is set up on this daemon");
      if (!this.room) throw new Error(`seatwork: ${this.whyRefused()}. Press Apply first`);
      const written = await writeProjectModels(name, models, (providers) => this.addSeats(providers), switches);
      if (written.changed.models || written.seats.length) this.room?.tableChanged();
      await this.room?.switchesChanged(written.root, written.changed);
      return { own: written.own, seats: written.seats };
    });
  }

  /** The plugin stops: the sweep ends, a probe of a quota still running is stopped, work under way finishes and no start is begun after it, the room stops, any file sweep under way finishes, and an uninstall leaves Paseo as it was. */
  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.fileSweep);
    this.fileSweepEnd.abort();
    this.quota.close();
    await this.busy;
    if (this.startRetry) clearTimeout(this.startRetry);
    this.startRetry = null;
    await this.stop();
    await this.fileSweeping;
    await this.leaveIfRemoved();
  }

  /** Refuses what would set a room up or change it on a daemon without the fork's seams. */
  private refuseWithoutFork(): void {
    if (this.missing.length) throw new Error(forkLine(this.missing));
  }

  /** Starts the room on the files set up, which are this version's, hooked to Paseo's events, and opens its own project. */
  private start(): Room {
    const started = startRoom({
      host: this.host,
      quota: this.quota,
      version: this.version,
      seams: this.server.seams,
      addSeats: (providers) => this.addSeats(providers),
      reread: (providers) => void this.reread(providers),
      changed: this.changed,
    });
    this.unhook = connect(this.server, started, this.host, this.changed);
    this.openProject(callLimits.projectRetryFirstSeconds);
    this.changedAll();
    return started;
  }

  /** Opens the room's own project; one that fails to open is tried again after `wait` seconds, doubled per failure up to the most, until the room stops. */
  private openProject(wait: number): void {
    void ensureRoomProject(this.server.paseo, (message) => console.log(`seatwork: ${message}`)).catch((error) => {
      console.error(`seatwork: the room's project did not open, tried again in ${wait} s: ${String(error)}`);
      this.projectRetry = setTimeout(() => {
        this.projectRetry = null;
        this.openProject(Math.min(wait * 2, callLimits.projectRetryMostSeconds));
      }, wait * 1000);
    });
  }

  /** Unhooks the room from Paseo's events and stops it. */
  private async stop(): Promise<void> {
    if (this.projectRetry) clearTimeout(this.projectRetry);
    this.projectRetry = null;
    this.unhook();
    this.unhook = () => {};
    await this.room?.stop();
    this.room = null;
    this.changedAll();
  }

  /** The room started or stopped: all an open screen shows changed. */
  private changedAll(): void {
    for (const shown of SHOWN) this.changed(shown);
  }

  /** A room on new files or choices, this version's. A room that fails to start leaves none, and its seats are refused. */
  private async restart(): Promise<void> {
    await this.stop();
    this.room = this.start();
  }

  /** Sets up seats for these agent CLIs on the room's files, which must be this version's: their homes first, since Paseo reads a provider as it arrives, and a seat whose home fails is not added. */
  private async addSeats(providers: string[]): Promise<void> {
    const paseo = this.server.paseo;
    if (!this.room)
      throw new Error(
        "seatwork: the room cannot set a seat up right now; apply the room's setup screen once, then repeat",
      );
    const seats = providers.flatMap((provider) => parseSeat(provider) ?? []);
    const { made, failed } = layHomes(seats, loadPolicy());
    if (failed.length) throw new Error(`seatwork: a seat's home could not be laid: ${failed.join("; ")}`);
    const plan = await addSeats(await this.sourceFor(paseo), providers);
    await this.host.whileConfiguring(() => applyWithSdk(paseo, plan, { daemonPolicy: false }));
    await this.reread(made);
  }

  /** Has Paseo read again the providers of seats whose home was laid anew: a catalog it read while the home was not there stays failed until read again. */
  private async reread(providers: string[]): Promise<void> {
    if (!providers.length) return;
    try {
      await this.server.paseo.providers.refresh({ providers });
    } catch (error) {
      console.error(`seatwork: Paseo did not read ${providers.join(", ")} again: ${String(error)}`);
    }
  }

  /** The file sweep, which runs with no room set up too, ended by the plugin's stop, which waits for it; none starts once the plugin is stopping; it trims the seat records only once the daemon says which seats are open, and not while a room set up is not running, whose seats are not known yet. */
  private sweepFiles(): Promise<string[]> {
    if (this.closed) return Promise.resolve([]);
    const run = this.sweepFilesOnce();
    this.fileSweeping = Promise.allSettled([this.fileSweeping, run]).then(() => undefined);
    return run;
  }

  /** One run of the file sweep: what it did, or that it failed. */
  private async sweepFilesOnce(): Promise<string[]> {
    try {
      const listed =
        isSetUp(ROOM_HOME) && this.room === null ? undefined : await seatsListed(this.host, this.fileSweepEnd.signal);
      if (this.closed) return [];
      // a gone seat the room still needs keeps its records as an open one does
      const seats = listed && { ...listed, open: new Set([...listed.open, ...(this.room?.retainedSeats() ?? [])]) };
      const done = await collectFiles(ROOM_HOME, new Date(), seats, this.fileSweepEnd.signal);
      for (const line of done) console.log(`seatwork: gc: ${line}`);
      return done;
    } catch (error) {
      if (this.closed) return [];
      console.error("seatwork: gc: the file sweep failed", error);
      return [`the file sweep failed: ${error instanceof Error ? error.message : String(error)}`];
    }
  }

  /** Runs `work` after the work queued before it, whether that failed or not. */
  private oneAtATime<T>(work: () => Promise<T>): Promise<T> {
    const next = this.busy.then(work, work);
    this.busy = next.catch(() => undefined);
    return next;
  }

  /** Where setup reads the room's files from, and the harnesses' live catalogs. */
  private async sourceFor(paseo: PaseoApi) {
    return {
      pluginDir: await this.ownFolder(paseo),
      roomHome: ROOM_HOME,
      catalog: catalogFrom(await harnessStates(paseo, HARNESSES)),
      version: this.version,
      seams: this.server.seams,
    };
  }

  /** Sets the room up for these choices with each seat's home laid before Paseo is given its provider, the daemon's switches as its policy has them, kept as they stood before the room first set them, gives back what it sets no more, and notes what it set; at an update a part the owner changed by hand in Paseo since stays theirs. `notes` are for the Owner. */
  private async settle(paseo: PaseoApi, setup: Setup, update: boolean) {
    await keepSwitches(paseo);
    const last = lastSet();
    const source = await this.sourceFor(paseo);
    let applied = { removed: [] as string[], notes: [] as string[] };
    let laid: HomesLaid = { made: [], failed: [] };
    const plan = await setUpRoom(source, setup, async (planned) => {
      laid = layHomes(enabledSeats(), loadPolicy());
      // given back first: a setup Paseo took only part of leaves the note of what the room set true
      const back = await giveBack(paseo, last, roomSetOf(planned));
      const { set, removed, voice, byHand } = await this.host.whileConfiguring(() =>
        applyWithSdk(paseo, planned, { daemonPolicy: true, last: update ? last : null }),
      );
      if (set) noteSet(set);
      applied = {
        removed,
        notes: [
          ...(voice ? ["Dictation and voice mode are off from the daemon's next restart."] : []),
          ...back,
          ...(byHand.length
            ? [
                `Left as changed by hand in Paseo since the room set them: ${byHand.join(", ")}. Apply sets the room's values.`,
              ]
            : []),
        ],
      };
    });
    await this.reread(laid.made);
    const homeless = laid.failed.map((line) => `A seat's home could not be laid, so the seat cannot start: ${line}`);
    return { plan, removed: applied.removed, notes: [...plan.warnings, ...homeless, ...applied.notes] };
  }

  /** Why a room set up and not running refuses a new seat or project: whose files it holds and why they could not be brought up or started. */
  private whyRefused(): string {
    const filed = readSetup(ROOM_HOME).version;
    if (filed === this.version)
      return `the room did not start on its files${this.behind ? `: ${this.behind.why}` : ""}`;
    const from = filed ? `version ${filed}` : "an earlier version";
    const behind = this.behind ? `; the plugin could not bring them to ${this.version}: ${this.behind.why}` : "";
    return `the room's files were set up by ${from} of the plugin and this is ${this.version}${behind}`;
  }

  /** Ensures every existing room seat provider in Paseo's config disables in-chat provider switching before clients connect or queues drain. */
  private async lockSeats(paseo: PaseoApi): Promise<void> {
    if (this.closed || this.missing.length || !isSetUp(ROOM_HOME) || !paseo.config?.get || !paseo.config?.patch) return;
    try {
      const { config } = await paseo.config.get();
      const providers = config.providers ?? {};
      const unlocked = Object.keys(providers).filter(
        (id) => isRoomProvider(id) && providers[id]?.allowProviderSwitch !== false,
      );
      if (!unlocked.length) return;
      await this.host.whileConfiguring(() =>
        paseo.config.patch({
          providers: Object.fromEntries(unlocked.map((id) => [id, { allowProviderSwitch: false }])),
        }),
      );
    } catch (error) {
      console.error(`seatwork: could not lock seat providers before ready: ${String(error)}`);
    }
  }

  /** Starts a room set up and not running, its files brought to this version first after an update, on its saved choices; a failed try is repeated by the room itself a minute later, and when the room is asked for, not at each question of the app. */
  private bringUp(paseo: PaseoApi, asked: boolean): Promise<void> {
    if (this.room || this.missing.length || !isSetUp(ROOM_HOME)) return Promise.resolve();
    if (!asked && this.behind && Date.now() - this.behind.at < RETRY_BEHIND_MS) return Promise.resolve();
    return this.oneAtATime(() => this.startOn(paseo));
  }

  /** Starts a room set up and not running, on its files brought to this version first, unless the plugin is stopping; one that cannot stays down, says why, and is tried again in a minute. */
  private async startOn(paseo: PaseoApi): Promise<void> {
    if (this.closed || this.room || !isSetUp(ROOM_HOME)) return;
    let from: string | undefined;
    try {
      from = readSetup(ROOM_HOME).version;
      const settled = from !== this.version ? await this.settle(paseo, readSetup(ROOM_HOME), true) : null;
      this.room = this.start();
      this.behind = null;
      if (settled) {
        console.log(`seatwork: the room's files were brought from ${from ?? "an earlier version"} to ${this.version}`);
        for (const note of settled.notes) console.log(`seatwork: ${note}`);
      }
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      if (this.behind?.why !== why)
        console.error(`seatwork: the room does not run on the files of ${from ?? "an earlier version"}: ${why}`);
      this.behind = { why, at: Date.now() };
      // the room tries again on its own, so mail held for its seats moves with no app open
      this.startRetry ??= setTimeout(() => {
        this.startRetry = null;
        void this.bringUp(this.server.paseo, true);
      }, RETRY_BEHIND_MS);
    }
  }

  /** Paseo stops the plugin to reload, update or disable it too; only a removal first takes the plugin out of its config. */
  private async leaveIfRemoved(): Promise<void> {
    const paseo = this.server.paseo;
    try {
      const { plugins } = (await paseo.config.get()).config as { plugins?: Record<string, unknown> };
      if (!plugins || PLUGIN_ID in plugins) return;
      for (const line of await leaveAtUninstall(paseo)) console.log(`seatwork: ${line}`);
    } catch (error) {
      console.error("seatwork: the room could not leave Paseo as the plugin was removed", error);
    }
  }

  /** The plugin's own folder, where the room files ship: Paseo lists it under the plugin's id. */
  private async ownFolder(paseo: PaseoApi): Promise<string> {
    const { config } = await paseo.config.get();
    const listed = ((config.plugins ?? {}) as Record<string, { path?: unknown }>)[PLUGIN_ID]?.path;
    const found =
      typeof listed === "string" && existsSync(join(listed, "room", "models.json")) ? listed : sourceOf(ROOM_HOME);
    if (!found) throw new Error("seatwork: Paseo's plugin list does not say where this plugin's folder is");
    // during an update Paseo may still list the folder of the earlier version
    const shipped = existsSync(join(found, "package.json"))
      ? (parseJson(readFileSync(join(found, "package.json"), "utf8")) as { version?: string }).version
      : undefined;
    if (shipped !== this.version)
      throw new Error(
        `seatwork: the plugin's folder holds version ${shipped} and the plugin running is ${this.version}; reload the plugin when no seat is in a turn (paseo plugin reload seatwork)`,
      );
    return found;
  }
}
