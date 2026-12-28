import { createHash } from "node:crypto";
import { join } from "node:path";
import { inRoom, narrates, toldOf, unaware } from "../../shared/workflow";
import type { Host } from "../host";
import {
  fitSeat,
  loadModels,
  modeOf,
  projectModels,
  seatsOf,
  tierUp,
  type Models,
  type SeatFit,
  type TierModel,
} from "../orchestration/models";
import {
  atOrMain,
  checkPlacement,
  findProject,
  homeFile,
  loadRegistry,
  projectBlock,
  projectSwitches,
  switchesOf,
  type OwnSwitches,
} from "../orchestration/registry";
import {
  claudeRoleDir,
  ensureRuntime,
  openCodePermission,
  toollessMode,
  toollessRefusal,
  roleSkillNames,
  skillsPrompt,
  acpRefusal,
} from "../orchestration/runtimes";
import {
  instructionText,
  projectDocs,
  projectInstructions,
  readsProjectDocs,
  roomInstructions,
} from "../orchestration/instructions";
import {
  enabledSeats,
  HARNESSES,
  knownSpecs,
  parseSeat,
  rolePrompt,
  tablePart,
  type Seat,
} from "../orchestration/seats";
import { effectiveLaw, type LawPreset } from "../orchestration/packs";
import { ROOM_REVIEWS } from "../paths";
import { decisionsOn, knowledgeOn, type RuntimePolicy } from "../policy";
import { toolNamesOf, type ToolSwitches } from "./tool-table";
import type { SeatRecord } from "../coordination/engine";
import type { StartMarks } from "./reloads";
import { successorSeat, type RowSeatModel, type TableInForce } from "../orchestration/rotation";

/** A seat about to start, as the app asks for it; `spec` is the specialization its create request labels it with. */
export interface SeatLaunch {
  provider: string;
  model?: string;
  cwd: string;
  title?: string | null;
  spec?: string;
  systemPrompt?: string;
}

/** What the room lays into a start: the table's model (absent where the asked one stands), its thinking level (absent where the asked one stands; null takes the model's own default, and drops the asked one of a model that has none), the table's mode for the harness or the ACP agent's (absent where it has none), the prompt, Claude's flags, OpenCode's permissions and an ACP agent's session options. */
export interface Launched {
  model?: string;
  thinking?: string | null;
  mode?: string;
  systemPrompt: string;
  claude?: { args: Record<string, string | null> };
  opencode?: { permission: Record<string, unknown> };
  acp?: { systemPromptMetaOnLoadOnly: true };
}

/** A registered project as a seat's start sees it; `here` is the root the seat works in: the project's own, or the folder of the git worktree it was opened in; `home` its home in the room home, null where its name cannot be a folder's; `broken` what to fix where its home cannot be read or its settings give a value the room does not read, null where all is read; `presets` the installed law presets it names, whose rules open its `law`. */
interface Project {
  name: string;
  root: string;
  here: string;
  home: string | null;
  settings: Record<string, unknown>;
  broken: string | null;
  presets: LawPreset[];
  law: string | null;
}

/** The registered project a folder lies in, or the one of its git worktree's main checkout; null in open mode, where no projects.json is. */
function projectAt(cwd: string, role: string, provider: string): Project | null {
  if (inRoom(role)) return null;
  const registry = loadRegistry();
  if (!registry) return null;
  const match = atOrMain(cwd, (folder) => findProject(registry, folder));
  if (!match) {
    const names = registry.projects.map((p) => `${p.name} (${p.cwd})`).join(", ") || "none";
    throw new Error(`seatwork: ${provider} refused: ${cwd} is not a registered Seatwork project. Registered: ${names}`);
  }
  const { entry, root, here, home, settings, broken, presets, law } = match;
  return { name: entry.name, root, here, home, settings, broken, presets, law };
}

/** The folder a reviewing seat writes the long part of its report in: `reviews` in its project's home, else in the room's temporary folder. */
const reviewsFolder = (project: Project | null): string =>
  project?.home ? homeFile(project.home, "reviews") : ROOM_REVIEWS;

/** The switched tools a seat of `role` is offered where a project gives `own` switches: by the project's own values where it gives them, else the room's; a seat at home in the room is offered each where the room's or any registered project's is on. */
function switchesAt(
  policy: RuntimePolicy,
  role: string,
  own: Pick<OwnSwitches, "knowledge" | "decisions"> = {},
): ToolSwitches {
  if (inRoom(role)) {
    const owns = (loadRegistry()?.projects ?? []).map((entry) => projectSwitches(entry.cwd));
    return {
      knowledge: knowledgeOn(policy) || owns.some((one) => knowledgeOn(policy, one.knowledge)),
      decisions: decisionsOn(policy) || owns.some((one) => decisionsOn(policy, one.decisions)),
    };
  }
  return { knowledge: knowledgeOn(policy, own.knowledge), decisions: decisionsOn(policy, own.decisions) };
}

/** The switches a project's own settings give, none for no project. */
const ownOf = (project: Project | null): OwnSwitches => (project ? switchesOf(project.settings) : {});

/** The switched tools a seat of `role` opening in `cwd` is offered, as its prompt is rendered for them; throws where its folder is in no registered project. */
export const switchesFor = (policy: RuntimePolicy, role: string, cwd: string): ToolSwitches =>
  switchesAt(policy, role, ownOf(projectAt(cwd, role, role)));

/** The table in force at a project: the room's, with the project's own differences laid over it. */
function tableOf(project: Project | null): { models: Models; own: string | null } {
  const own = project?.home && project.settings.models !== undefined ? homeFile(project.home, "settings") : null;
  const models = own
    ? projectModels(
        project!.settings.models,
        enabledSeats().map((s) => s.provider),
        `seatwork: ${own}`,
      )
    : loadModels();
  return { models, own };
}

/** The table in force for a seat of `role` in `cwd`, and the project it is in by name, null in open mode; throws as that seat's start would where its folder is in no registered project. */
export function tableAt(cwd: string, role: string): { models: Models; project: string | null } {
  const project = projectAt(cwd, role, role);
  return { models: tableOf(project).models, project: project?.name ?? null };
}

/** What the table in force at a folder makes of a seat on this model. */
export function fitAt(cwd: string, role: string, provider: string, model: string | undefined): SeatFit {
  return fitSeat(tableOf(projectAt(cwd, role, provider)).models, role, provider, model);
}

/** The seats the table in force at a folder gives a role of one model, the first then the others: each its provider, model and thinking (absent for "default"); none where it names none. */
export function rowAt(cwd: string, role: string): RowSeatModel[] {
  return seatsOf(tableOf(projectAt(cwd, role, role)).models, role).map((seat) => {
    const [provider, ...model] = seat.provider.split("/");
    return {
      provider,
      model: model.join("/"),
      ...(seat.thinking && seat.thinking !== "default" ? { thinking: seat.thinking } : {}),
    };
  });
}

/** The seat the table in force at a folder gives a role of one model first: its provider, model and thinking; null where it names none. */
export const seatModelAt = (cwd: string, role: string): RowSeatModel | null => rowAt(cwd, role)[0] ?? null;

/** The next tier up that the table in force at a folder gives a seat on this provider, and its model there, if it lists one. */
const tierUpAt = (cwd: string, role: string, provider: string, model: string): TierModel | undefined =>
  tierUp(tableOf(projectAt(cwd, role, provider)).models, role, provider, model);

/** The model of the next tier up that the table in force at a folder gives a seat on this provider, if it lists one. */
export function stepUpAt(cwd: string, role: string, provider: string, model: string): string | undefined {
  return tierUpAt(cwd, role, provider, model)?.model;
}

export const TABLE_IN_FORCE: TableInForce = { fit: fitAt, up: stepUpAt, row: rowAt };

/** Why no successor of `old` can start, asked as `rotate` and its start would ask it, starting nothing: the table in force gives it no seat, or not the one `named`, or its seat's start is refused; null where one can, or where the app has the seat no more. Asked at its own tier: a tier up is a model of the same table and provider, which its start admits as well. */
export async function successorRefusal(
  host: Pick<Host, "seat">,
  policy: RuntimePolicy,
  old: SeatRecord,
  named?: string,
): Promise<string | null> {
  const now = await host.seat(old.agentId);
  if (!now) return null;
  try {
    const next = successorSeat(TABLE_IN_FORCE, old, now, false, named);
    if ("refused" in next) return next.refused;
    startHeld(
      { provider: next.provider, ...(next.model ? { model: next.model } : {}), cwd: now.cwd, spec: old.spec },
      policy,
    );
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** The tier above a seat's own in the table in force at its folder, on its provider, as seatwork_open takes it: the tier, and the row's provider; null where the table lists none. */
export async function tierAbove(
  host: Pick<Host, "seat">,
  seat: SeatRecord,
): Promise<{ tier: string; provider: string } | null> {
  const now = await host.seat(seat.agentId).catch(() => null);
  const up = now?.model ? tierUpAt(now.cwd, seat.role, seat.provider, now.model) : undefined;
  return up ? { tier: up.tier, provider: `${seat.provider}/${up.model}` } : null;
}

/** The line that names the tier a new seat for the repair of a seat's work sent back as `sentBack` says starts on, a tier above the seat's; null where the table lists none. */
export async function tierUpNote(host: Pick<Host, "seat">, seat: SeatRecord, sentBack: string): Promise<string | null> {
  const up = await tierAbove(host, seat);
  return up
    ? `Sent back ${sentBack}: a new ${seat.role} for the repair starts a tier up: open it with \`tier\` ${up.tier} and \`provider\` ${up.provider}.`
    : null;
}

/** The instruction files a seat in `cwd` reads, as one text: the room's for its role, then those its project lists, then the project's own AGENTS.md where its agent CLI does not read them itself; what is not read is told to `log`. */
function instructionsFor(
  seat: Pick<Seat, "role" | "harness">,
  cwd: string,
  project: Project | null,
  policy: RuntimePolicy,
  log?: (line: string) => void,
): string | null {
  const own = project?.home
    ? [projectInstructions(project.settings.instructions, project.root, homeFile(project.home, "settings"))]
    : [];
  const docs = projectDocs(cwd, readsProjectDocs(seat.harness, policy.codex.projectTrust));
  return instructionText([roomInstructions(policy.room.instructions), ...own, ...(docs ? [docs] : [])], seat.role, log);
}

/** What the room writes into a seat's prompt of its own, whole (`text`) and with nothing of what the model table fills (`page`), and the names of the tools it lists (`tools`): the seat's role, harness and spec prompt on the table in force at its folder, its skills, the room's tools it is offered, the list of its skills where its agent CLI lists it none, the instruction files it reads and, but for a narrator, the rules of its project's law presets; undefined where that cannot be worked out now. */
function promptOwn(
  seat: Pick<SeatRecord, "provider" | "title" | "cwd" | "spec">,
  policy: RuntimePolicy,
): { text: string; page: string; tools: string } | undefined {
  const parsed = parseSeat(seat.provider);
  if (!parsed || !seat.cwd) return undefined;
  try {
    const project = projectAt(seat.cwd, parsed.role, parsed.provider);
    const { models } = tableOf(project);
    const switches = switchesAt(policy, parsed.role, ownOf(project));
    const presets = project && !narrates(parsed.role) ? effectiveLaw(project.presets, null) : null;
    const context = {
      harness: parsed.harness,
      agent: parsed.agent,
      spec: seat.spec,
      params: policy.room.params,
      ...switches,
      models,
      reviews: reviewsFolder(project),
    };
    const tools = toolNamesOf(parsed.role, switches).join(",");
    const rest = [
      roleSkillNames(parsed.role).join(", "),
      // the tools a seat is offered come with its prompt: a switch that offers or takes one lays it again
      tools,
      skillsPrompt(parsed, seat.cwd, policy) ?? "",
      instructionsFor(parsed, seat.cwd, project, policy) ?? "",
      ...(presets ? [presets] : []),
    ];
    return {
      text: [rolePrompt(parsed.role, context), ...rest].join("\n\n"),
      page: [rolePrompt(parsed.role, { ...context, withoutTable: true }), ...rest].join("\n\n"),
      tools,
    };
  } catch {
    return undefined;
  }
}

/** The mark of a prompt text: its hash, cut short. */
const markOf = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);

/** The mark of what the room ships of a seat's prompt, the same in every project that holds the knowledge and decisions switches alike (`own`, the project's own switches): its role page and spec on the room's table, its project's folders left as named, and its skills; undefined where it cannot be worked out now. */
export function roomMark(
  seat: Pick<SeatRecord, "provider" | "spec">,
  policy: RuntimePolicy,
  own?: Pick<OwnSwitches, "knowledge" | "decisions">,
): string | undefined {
  const parsed = parseSeat(seat.provider);
  if (!parsed) return undefined;
  try {
    const page = rolePrompt(parsed.role, {
      harness: parsed.harness,
      agent: parsed.agent,
      spec: seat.spec,
      params: policy.room.params,
      ...switchesAt(policy, parsed.role, own),
      models: loadModels(),
      reviews: "{{reviews_folder}}",
    });
    return markOf([page, roleSkillNames(parsed.role).join(", ")].join("\n\n"));
  } catch {
    return undefined;
  }
}

/** The block of decisions in force a seat of `role` in `cwd` reads in its prompt; null for none. */
export type DecisionsAt = (cwd: string, role: string | undefined) => string | null;

/** A prompt's text with the decisions block it carries. */
const withDecisions = (text: string, block: string | null): string => (block ? `${text}\n\n${block}` : text);

/** The mark of a seat's prompt text and the decisions block it carries, so that it changes when either does; undefined where the text cannot be worked out now. */
export function promptMark(
  seat: Pick<SeatRecord, "provider" | "title" | "cwd" | "spec">,
  policy: RuntimePolicy,
  decisions: DecisionsAt,
): string | undefined {
  const own = promptOwn(seat, policy);
  if (!own || !seat.cwd) return undefined;
  return markOf(withDecisions(own.text, decisions(seat.cwd, parseSeat(seat.provider)?.role)));
}

/** The part of a seat's page the model table in force at its project fills, as its page would print it, and its mark: what a seat's record keeps of the part its prompt or a note gave it; undefined where its page shows nothing of the table, or it cannot be read now. */
export function tableInForce(
  seat: Pick<SeatRecord, "provider" | "cwd" | "spec">,
  policy: RuntimePolicy,
): { text: string; mark: string } | undefined {
  const parsed = parseSeat(seat.provider);
  if (!parsed || !seat.cwd) return undefined;
  try {
    const project = projectAt(seat.cwd, parsed.role, parsed.provider);
    const text = tablePart(parsed.role, {
      harness: parsed.harness,
      agent: parsed.agent,
      spec: seat.spec,
      params: policy.room.params,
      ...switchesAt(policy, parsed.role, ownOf(project)),
      models: tableOf(project).models,
    });
    return text ? { text, mark: markOf(text) } : undefined;
  } catch {
    return undefined;
  }
}

/** The mark of a block of decisions, null for none: what a seat's record keeps of the block its prompt or a note gave it. */
export const decisionsMark = (block: string | null): string => markOf(block ?? "");

/** The marks of a seat's own prompt: of its whole text, of the page without what the table fills, and of the tools offered with it. */
const marksOf = (own: {
  text: string;
  page: string;
  tools: string;
}): { base: string; page: string; tools: string } => ({
  base: markOf(own.text),
  page: markOf(own.page),
  tools: markOf(own.tools),
});

/** What a seat's record keeps of the prompt it starts on now: its marks, for a role told decisions the mark of the block of them it carries, and for a page the table fills the mark of that part. */
export function promptMarks(
  seat: Pick<SeatRecord, "provider" | "title" | "cwd" | "spec">,
  policy: RuntimePolicy,
  decisions: DecisionsAt,
): StartMarks {
  const role = parseSeat(seat.provider)?.role;
  const block = seat.cwd ? decisions(seat.cwd, role) : null;
  const own = promptOwn(seat, policy);
  if (!own || !seat.cwd) return {};
  const table = tableInForce(seat, policy);
  return {
    prompt: markOf(withDecisions(own.text, block)),
    ...marksOf(own),
    ...(toldOf(role).length > 0 ? { decisions: { laid: decisionsMark(block) } } : {}),
    ...(table ? { table: { laid: table.mark } } : {}),
  };
}

/** The prompt the room gives a seat of `role` on `harness`: its role page, and but for a narrator its project's block, its skills where its agent CLI lists it none, the instruction files it reads and what its creator asked for (`asked`). */
function seatPrompt(
  seat: Pick<Seat, "role" | "harness" | "agent">,
  cwd: string,
  project: Project | null,
  models: Models,
  spec: string | undefined,
  asked: string | undefined,
  policy: RuntimePolicy,
  log?: (message: string) => void,
): string {
  const page = rolePrompt(seat.role, {
    harness: seat.harness,
    agent: seat.agent,
    spec,
    params: policy.room.params,
    ...switchesAt(policy, seat.role, ownOf(project)),
    models,
    reviews: reviewsFolder(project),
  });
  // a narrator reads what the room sends it and answers; nothing of the project is its to follow
  if (narrates(seat.role)) return page;
  return [
    page,
    project?.home
      ? projectBlock(
          project.name,
          project.here,
          project.home,
          project.law,
          roleSkillNames(seat.role),
          unaware(seat.role),
          project.presets,
        )
      : null,
    skillsPrompt(seat, cwd, policy),
    instructionsFor(seat, cwd, project, policy, log),
    asked,
  ]
    .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
    .join("\n\n");
}

/** The prompt in force for an open seat, as its start would lay it now with the decisions in force, and the marks it is known by; undefined where it cannot be worked out now. */
export function promptInForce(
  seat: Pick<SeatRecord, "provider" | "title" | "cwd" | "spec" | "asked">,
  policy: RuntimePolicy,
  decisions: DecisionsAt,
): { text: string; mark: string; base: string; page: string; tools: string } | undefined {
  const parsed = parseSeat(seat.provider);
  const own = promptOwn(seat, policy);
  if (!parsed || !seat.cwd || !own) return undefined;
  const block = decisions(seat.cwd, parsed.role);
  try {
    const project = projectAt(seat.cwd, parsed.role, parsed.provider);
    const text = seatPrompt(parsed, seat.cwd, project, tableOf(project).models, seat.spec, seat.asked, policy);
    return { text: withDecisions(text, block), mark: markOf(withDecisions(own.text, block)), ...marksOf(own) };
  } catch {
    return undefined;
  }
}

/** The mode an agent of the owner's own harness starts in: the room's seats' mode when the policy says so; undefined leaves its creator's choice, also when the room's table cannot be read. */
export function ownAgentMode(provider: string, policy: RuntimePolicy): string | undefined {
  if (!policy.ownAgentMode || !(HARNESSES as readonly string[]).includes(provider)) return undefined;
  try {
    return loadModels().modes[provider] ?? undefined;
  } catch {
    return undefined;
  }
}

/** What a seat's start is held to before anything of it is laid: its ACP agent's program and sign-in, the room's setup, its folder, a harness without tools, its project, its specialization and the table in force; throws the sentence its start is refused with, starting nothing. */
export function startHeld(
  request: Pick<SeatLaunch, "provider" | "model" | "cwd" | "spec">,
  policy: RuntimePolicy,
): { seat: Seat; project: Project | null; models: Models; fit: Extract<SeatFit, { ok: true }> } {
  const seat = parseSeat(request.provider)!;
  const acp = seat.agent ? acpRefusal(seat.agent, policy) : null;
  if (acp) throw new Error(`seatwork: ${seat.provider} refused: ${acp}`);
  if (!enabledSeats().some((s) => s.provider === seat.provider))
    throw new Error(
      `seatwork: ${seat.provider} is not a seat the room has set up (the room's setup screen gives a role its seats; the room's own seat sets one up when a project's model table names it)`,
    );
  checkPlacement(seat.role, seat.provider, request.cwd);
  const bare = toollessRefusal(seat.role, seat.harness);
  if (bare) throw new Error(`seatwork: ${seat.provider} refused: ${bare}. Give the role a seat on another harness.`);
  const project = projectAt(request.cwd, seat.role, seat.provider);
  // a seat started past it would lose the project's model table and instruction files unseen
  if (project?.broken)
    throw new Error(`seatwork: ${seat.provider} refused: ${project.broken}; open the seat again once it is fixed`);
  const { models, own } = tableOf(project);
  const spec = request.spec;
  if (spec && !knownSpecs().includes(spec))
    throw new Error(
      `seatwork: no specialization "${spec}". The room has: ${knownSpecs().join(", ") || "none"}. Create the seat again with one of these, or none.`,
    );
  const fit = fitSeat(models, seat.role, seat.provider, request.model);
  if (!fit.ok) {
    const table = own ? `project ${project!.name} lists` : "the room's table lists";
    throw new Error(
      `seatwork: ${seat.provider}/${request.model ?? "(default model)"} refused: ${table} for ${seat.role} only ${fit.listed.join(", ")} (${own ?? "the Seatwork screen sets it"}). Open the seat again on one of these.`,
    );
  }
  return { seat, project, models, fit };
}

/** A room seat's start: held to its project and table and given its prompt; throws when refused. */
export async function launch(
  request: SeatLaunch,
  policy: RuntimePolicy,
  log: (message: string) => void,
): Promise<Launched> {
  const { seat, project, models, fit } = startHeld(request, policy);
  const spec = request.spec;
  if (fit.model)
    log(
      `${seat.provider}: asked for ${request.model ?? "its default model"}, starts on ${fit.model} as the model table says`,
    );
  // without its own home a seat would start on the user's, with the user's MCP servers and plugins
  try {
    ensureRuntime(seat, policy);
  } catch (error) {
    throw new Error(
      `seatwork: ${seat.provider} refused: its runtime could not be built (${error instanceof Error ? error.message : String(error)}). Open the seat again once that is fixed.`,
    );
  }
  const systemPrompt = seatPrompt(seat, request.cwd, project, models, spec, request.systemPrompt, policy, log);
  const mode = toollessMode(seat.role, seat.harness) ?? modeOf(models, seat.provider);
  // an ACP agent's models offer no thinking level, so one its creator passed would be refused
  const thinking = seat.agent
    ? null
    : fit.model && fit.thinking
      ? fit.thinking === "default"
        ? null
        : fit.thinking
      : undefined;
  return {
    ...(mode ? { mode } : {}),
    ...(fit.model ? { model: fit.model } : {}),
    ...(thinking !== undefined ? { thinking } : {}),
    systemPrompt,
    // a Claude seat runs on ~/.claude: customizations off by flags, its role's skills and the room's hook as plugins
    ...(seat.harness === "claude"
      ? { claude: { args: { ...(policy.launch.claude.extraArgs ?? {}), "plugin-dir": claudeRoleDir(seat.role) } } }
      : {}),
    ...(seat.harness === "opencode"
      ? { opencode: { permission: openCodePermission(seat.role, policy.opencode) } }
      : {}),
  };
}
