import { writeFileSync } from "node:fs";
import { isObject, readEntries, writeJson } from "../persisted";
import { join } from "node:path";
import type { MailEngine, SeatRecord } from "../coordination/engine";
import type { Host, LiveSeat } from "../host";
import { keptOutOfGit } from "../sqlite";
import { briefInForce, briefText } from "./brief";
import type { SeatFit } from "./models";
import { PROJECT_FILES, ROOM_HANDOFFS } from "../paths";
import { ROOM_SENDER } from "../coordination/address";
import { traits, unaware } from "../../shared/workflow";

/** A seat is replaced when its Owner asks: its handoff is asked for and read, and its successor starts on it. */

const HANDOFF_CHARS = 10_000;

/** The mail that asks a seat for its handoff; `plain` in the Owner's voice, for a seat told nothing of the room. */
export function handoffRequest(why: string, plain = false): string {
  const because = why ? ` (${why})` : "";
  return [
    plain
      ? `I am moving this work to a fresh session${because}. Nothing about the work changes, and nothing you did is lost.`
      : `A fresh seat will continue your work${because}. Nothing about the work changes, and nothing you did is lost.`,
    plain
      ? "Write the handoff as your whole final message, 500 words at most: the next session reads it whole, as you wrote it. Say:"
      : "Write the handoff as your whole final message, 500 words at most: your successor reads it whole, as you wrote it. Say:",
    "CURRENT TASK: what you are doing, in a sentence or two",
    "PROGRESS: what is done (commit ids, paths) and what is still to do",
    plain
      ? "KEY DECISIONS: what you chose yourself and what you ruled out, with why"
      : "KEY DECISIONS: what you chose yourself and what you ruled out, with why; recorded decisions reach your successor on their own",
    "ACTIVE FILES: what you were changing or reading, and what is uncommitted",
    "BLOCKERS: what you wait for, and from whom; `none` when nothing",
    `Exact strings the next ${plain ? "session" : "seat"} needs unchanged (commands, error messages, ids, constants, paths) go in as they are, one per line, outside the 500 words: a summary would lose them. Past ${HANDOFF_CHARS} characters the handoff is cut.`,
    plain
      ? "Start no new work for it: the next session starts on my request and this handoff when your turn ends."
      : "Start no new work for it: your successor starts on your brief and this handoff when your turn ends.",
  ].join("\n");
}

/** A handoff: the reply that answers the request, whole, cut only past its size. */
interface Handoff {
  text: string;
}

/** The handoff in a seat's reply to the request: the reply whole, as it wrote it; null when it wrote nothing. */
export function handoffOf(message: string): Handoff | null {
  return message.trim() ? { text: cut(message.trim()) } : null;
}

/** A handoff past HANDOFF_CHARS ends at the last line or sentence before it, and says it was cut. */
function cut(text: string): string {
  if (text.length <= HANDOFF_CHARS) return text;
  const head = text.slice(0, HANDOFF_CHARS);
  const end = Math.max(head.lastIndexOf("\n"), head.lastIndexOf(". ") + 1);
  return `${(end > HANDOFF_CHARS / 2 ? head.slice(0, end) : head).trimEnd()}\n[cut by the room at ${HANDOFF_CHARS} characters]`;
}

/** What the successor reads first: the brief in force, the handoff, what the room kept for the task, and the threads the old seat was in; `plain`, for a seat told nothing of the room, all but the threads, in the Owner's voice. */
export function successorPrompt(input: {
  brief: string | null;
  handoff: string;
  kept?: readonly string[];
  threads?: readonly string[];
  plain?: boolean;
}): string {
  if (input.plain)
    return [
      "You continue work begun in an earlier session. Nothing else changed: my request stands, and the tree is as that session left it.",
      "",
      "## My request",
      input.brief ?? "(it could not be read: ask me for it before you edit)",
      "",
      "## The handoff",
      input.handoff,
      "",
      ...(input.kept?.length ? [...input.kept, ""] : []),
      "Before your first edit hold the handoff against the tree (git status, git log, the files it names) and trust the tree where the two differ. Then continue from where it stopped, and report as my request says.",
    ].join("\n");
  return [
    "You continue the work of a seat that was replaced. Nothing else changed: its brief stands, and the tree is as that seat left it.",
    "",
    "## The brief in force",
    input.brief ?? "(the room could not read it: ask your Owner for the brief before you edit)",
    "",
    "## The handoff",
    input.handoff,
    "",
    ...(input.kept?.length ? [...input.kept, ""] : []),
    ...(input.threads?.length
      ? [
          "## The mail threads it was in, newest first (seatwork_inbox reads each by its `thread`)",
          ...input.threads,
          "",
        ]
      : []),
    "Before your first edit hold the handoff against the tree (git status, git log, the files it names) and trust the tree where the two differ. Then continue from where it stopped, and report to your Owner as the brief says.",
  ].join("\n");
}

/** `[role] store`, then `[role] store (2)`, `[role] store (3)`. */
export function nextTitle(title: string | null): string {
  const numbered = /^(.*) \((\d+)\)$/.exec(title ?? "");
  return numbered ? `${numbered[1]} (${Number(numbered[2]) + 1})` : `${title ?? "seat"} (2)`;
}

/** A rotation asked for: `provider` the seat of the row its asker named for the successor (absent for none), `starting` once the room has begun to start the successor. */
interface Asked {
  by: string;
  mailId: number;
  at: number;
  provider?: string;
  state: "asked" | "starting";
}

/** Whether a value read from the file is a rotation asked for. */
const isAsked = (value: unknown): value is Asked =>
  isObject(value) &&
  typeof value.by === "string" &&
  typeof value.mailId === "number" &&
  typeof value.at === "number" &&
  (value.state === "asked" || value.state === "starting");

/** Rotations asked for and not done, kept on disk: a restart neither repeats one nor forgets it; those a stop left `starting` are in `interrupted`, to be told once. */
export class Rotations {
  private readonly items = new Map<string, Asked>();
  readonly interrupted: [string, Asked][] = [];

  constructor(
    private readonly file: string,
    log?: (line: string) => void,
  ) {
    for (const [seat, asked] of readEntries(file, isAsked, log)) {
      if (asked.state === "starting") this.interrupted.push([seat, asked]);
      else this.items.set(seat, asked);
    }
    if (this.interrupted.length > 0) this.save();
  }

  /** The rotation asked of a seat, if one waits. */
  get(seat: string): Asked | undefined {
    return this.items.get(seat);
  }

  /** `by` asked for a seat's handoff with the mail `mailId`, naming the successor's seat of the row as `provider` or none. */
  ask(seat: string, by: string, mailId: number, at: number, provider?: string): void {
    this.items.set(seat, { by, mailId, at, ...(provider ? { provider } : {}), state: "asked" });
    this.save();
  }

  /** Marks the rotation as begun: the claim is written before the successor is started. */
  starting(seat: string): void {
    const asked = this.items.get(seat);
    if (!asked) return;
    asked.state = "starting";
    this.save();
  }

  /** The rotation is over, done or failed. */
  done(seat: string): void {
    if (this.items.delete(seat)) this.save();
  }

  /** The rotations never answered whose wait, `waited` from when each was asked (ms), has run `minutes`; each is handed out once. */
  expired(waited: (at: number) => number, minutes: number): [string, Asked][] {
    const out = [...this.items].filter(([, asked]) => asked.state === "asked" && waited(asked.at) >= minutes * 60_000);
    for (const [seat] of out) this.items.delete(seat);
    if (out.length > 0) this.save();
    return out;
  }

  private save(): void {
    writeJson(this.file, Object.fromEntries(this.items));
  }
}

/** A seat of a role of one model's row as a successor starts on it: its provider, its model, and its thinking level, absent for none. */
export interface RowSeatModel {
  provider: string;
  model: string;
  thinking?: string;
}

/** The table in force at a folder as a successor's seat is read from it: what it makes of a seat on a provider and model (`fit`), the next tier up on a provider (`up`), and the seats it gives a role of one model, the first then the others (`row`, none where it names none). */
export interface TableInForce {
  fit(cwd: string, role: string, provider: string, model: string | undefined): SeatFit;
  up(cwd: string, role: string, provider: string, model: string): string | undefined;
  row(cwd: string, role: string): RowSeatModel[];
}

/** The seat a successor starts on: its provider, its model (empty for its provider's default), the thinking level passed at its create (none where absent), and whether it is a tier up; or why none can start. */
export type Successor =
  { provider: string; model: string; thinking: string | null | undefined; raised: boolean } | { refused: string };

/** The seat a successor starts on, from the old seat, its live model, the table in force at its folder, whether it is `raised` for the work sent back (`raisesTier`) and the seat of the row its asker named: that seat, at its level, where one is named and the row of a role of one model lists it, refused otherwise; with none named, on the old seat's provider while the table lists it for the role, on the old model while listed, else the table's, a tier up where it is raised and the table lists one; a role of one model whose provider the table lists no more moves to the row's first seat; a role of tiers does not move. */
export function successorSeat(
  table: TableInForce,
  old: Pick<SeatRecord, "role" | "provider">,
  now: Pick<LiveSeat, "cwd" | "model" | "thinking">,
  raised: boolean,
  named?: string,
): Successor {
  if (named) {
    if (traits(old.role).models !== "one")
      return {
        refused: `a ${old.role} has tiers in the table and the room keeps no tier of a seat: leave \`provider\` out`,
      };
    const row = table.row(now.cwd, old.role);
    const seat = row.find((one) => `${one.provider}/${one.model}` === named);
    if (!seat)
      return { refused: `\`provider\` is one of ${row.map((one) => `${one.provider}/${one.model}`).join(", ")}` };
    return { provider: seat.provider, model: seat.model, thinking: seat.thinking, raised: false };
  }
  const fit = table.fit(now.cwd, old.role, old.provider, now.model ?? undefined);
  if (!fit.ok) {
    const seat = traits(old.role).models === "one" ? (table.row(now.cwd, old.role)[0] ?? null) : null;
    if (!seat)
      return {
        refused: `the table in force lists for ${old.role} only ${fit.listed.join(", ")}, none on ${old.provider}`,
      };
    return { provider: seat.provider, model: seat.model, thinking: seat.thinking, raised: false };
  }
  const same = fit.model ?? now.model ?? "";
  const higher = raised && same ? table.up(now.cwd, old.role, old.provider, same) : undefined;
  const thinking = fit.model ? (fit.thinking === "default" ? undefined : fit.thinking) : now.thinking;
  return { provider: old.provider, model: higher ?? same, thinking, raised: higher !== undefined };
}

/** What starting a successor needs: the app, the mail engine, what a seat's record keeps of the prompt it starts on (`mark`, by its id), that a seat stands in the room once recorded (`stands`), the table in force at a folder, and moving what the room keeps for the old seat (`handOver`). */
interface RotateDeps extends TableInForce {
  host: Host;
  engine: MailEngine;
  mark(
    id: string,
    seat: Pick<SeatRecord, "provider" | "title" | "cwd" | "spec">,
  ): Pick<SeatRecord, "prompt" | "base" | "decisions" | "table" | "replacesPageOnLoad">;
  stands(id: string): void;
  handOver(from: string, to: string): void;
}

/** Starts a seat's successor on the seat `successorSeat` gives it (the row's `named` one where its asker named one), with its brief, handoff and `kept` lines, a tier up where `raise` asks it and the table lists one, hands it over and archives the seat; throws, starting nothing, where no successor can start, as under an owner the room holds archived or gone. The successor's prompt holds nothing the old seat's creator asked for. */
export async function rotate(
  deps: RotateDeps,
  old: SeatRecord,
  handoff: Handoff,
  kept: readonly string[] = [],
  raise = false,
  named?: string,
): Promise<{ id: string; provider: string; model: string; raised: boolean; left: string[] }> {
  const { host, engine } = deps;
  const now = await host.seat(old.agentId);
  if (!now) throw new Error("the app no longer has the seat");
  const next = successorSeat(deps, old, now, raise, named);
  if ("refused" in next) throw new Error(next.refused);
  const { provider, model, thinking, raised } = next;
  const received = await host.prompts(old.agentId, 4000);
  const brief = briefInForce(engine.storeOf(old.agentId, false), old, received);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[T:]/g, "-");
  const root = engine.projectOf(old.agentId);
  const home = root ? engine.homeOf(root) : null;
  writeHandoff(home ? join(home, PROJECT_FILES.handoffs) : ROOM_HANDOFFS, old, handoff, stamp);
  const owner = engine.parentOf(old.agentId);
  if (owner && !engine.isOpen(owner)) throw new Error(`its owner ${owner} is archived or gone`);
  const title = nextTitle(old.title);
  const id = await host.create({
    key: `rotation:${old.agentId}:${stamp}`,
    provider,
    model,
    ...(thinking ? { thinking } : {}),
    cwd: now.cwd,
    ...(now.workspaceId ? { workspaceId: now.workspaceId } : {}),
    ...(owner ? { parent: owner } : {}),
    title,
    ...(old.spec ? { spec: old.spec } : {}),
    prompt: successorPrompt({
      brief: brief ? briefText(brief) : null,
      handoff: handoff.text,
      kept,
      threads: engine.threadsFor(old.agentId),
      plain: unaware(old.role),
    }),
  });
  // the successor must be a seat of the room before anything is handed to it; its next rotation starts from the brief built here
  const {
    asked: _asked,
    brief: _brief,
    prompt: _prompt,
    decisions: _decisions,
    // how the old seat was created says nothing of the successor
    replacesPageOnLoad: _replacesPageOnLoad,
    ...was
  } = old;
  engine.rememberSeat({
    ...was,
    ...(brief ? { brief } : {}),
    // it starts on the room's handoff, whoever the room took it for as it was made
    opener: ROOM_SENDER.agentId,
    agentId: id,
    parentAgentId: owner,
    provider,
    title,
    cwd: now.cwd,
    ...deps.mark(id, { provider, title, cwd: now.cwd, spec: old.spec }),
  });
  deps.stands(id);
  // the successor stands: failures are said; the old seat goes only when nothing is left on it
  const left = await moveOver(deps, old, id);
  if (left.length === 0) await host.archive(old.agentId).catch(failedTo(left, "the old seat's archive"));
  return { id, provider, model: model || "its provider's default", raised, left };
}

/** Writes the handoff into `folder`, its project's handoffs or the room's, for people: the successor is given its text. */
function writeHandoff(folder: string, old: SeatRecord, handoff: Handoff, stamp: string): void {
  writeFileSync(
    join(keptOutOfGit(folder), `${stamp}_${old.agentId.slice(0, 8)}.md`),
    `# Handoff of ${old.title ?? old.agentId}\n\n${handoff.text}\n`,
  );
}

/** Moves what hangs on the old seat to its successor `id`: the seats it launched that are still open, each told, its held mail, and what the room keeps for it; what did not move, said. */
async function moveOver(deps: RotateDeps, old: SeatRecord, id: string): Promise<string[]> {
  const { engine } = deps;
  const left: string[] = [];
  // the successor is known as the old seat's own before it takes the old seat's seats over
  await engine.move(old.agentId, id).catch(failedTo(left, "its held mail"));
  for (const child of engine.allSeats().filter((seat) => engine.parentOf(seat.agentId) === old.agentId)) {
    if ((await engine.recipientStatus(child.agentId).catch(() => null)) === "gone") continue;
    const adopted = await engine
      .adopt(id, child.agentId)
      .catch((error) => ({ ok: false as const, reason: String(error) }));
    if (!adopted.ok || !adopted.linkMoved) left.push(`${child.role} ${child.title ?? child.agentId}`);
    // a seat told nothing of the room has no Owner to hear of
    if (!adopted.ok || unaware(child.role)) continue;
    await engine
      .post({
        from: ROOM_SENDER,
        to: child.agentId,
        priority: "fyi",
        signal: "OWNER CHANGED",
        subject: "OWNER CHANGED: your Owner continues in a fresh seat",
        body: "Your Owner continues in a fresh seat with its brief and its handoff, and you report to it now. Your brief stands: continue your work.",
        needs: "nothing",
      })
      .catch(failedTo(left, `the notice to ${child.role} ${child.title ?? child.agentId}`));
  }
  try {
    deps.handOver(old.agentId, id);
  } catch (error) {
    failedTo(left, "its task and hand-ins")(error);
  }
  return left;
}

/** Notes in `left` what failed to move, with its error. */
const failedTo = (left: string[], what: string) => (error: unknown) =>
  void left.push(`${what} (${error instanceof Error ? error.message : String(error)})`);
