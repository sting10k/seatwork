import settings from "../../shared/settings.json";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import path, { basename, dirname, join, relative, resolve } from "node:path";
import { isInside, linkTo, realOrSelf, sameName, samePath } from "../files";
import { runGit } from "../git";
import { CONTROLS_DIR } from "../paths";
import { readJson, writeJson } from "../persisted";

/** Control worktrees: a detached git worktree of a handed-in commit, to check it in apart, kept per repository and reused, on the repository's own volume, and deleted off the event loop. */

const GIT_MS = 60_000;
const PROBE_MS = 5000;
const GIT_OUT = 1 << 16;
const SHARED = ["node_modules", ".venv", "venv"];
const MAX_PER_REPO = 2;
const CONTROLS_MOST: number = settings.controlsMost;
const SLUG_CHARS = 20;
const FILE = "controls.json";
export const CONTROLS_BESIDE = ".seatwork-controls";

/** A control worktree the room keeps in controls.json: `slotDir` holds the worktree in `tree`, or is the folder it was moved aside to while `removing`; `commonDir` is the git directory of its repository; `ownerKey` the writer it was last made for; `at` when, ISO; `stale` while a program holds it and it cannot be moved aside; `linked` the paths in `tree` the room linked to installed dependency folders. */
export interface ControlSlot {
  id: string;
  repoKey: string;
  ownerKey: string;
  slotDir: string;
  commonDir: string;
  at: string;
  state: "active" | "stale" | "removing";
  linked: string[];
}

/** Where a writer's folder lies in its repository: the folder git runs in, its git directory, the folder that directory belongs to, the writer's folder below the worktree's top, and the key of the repository. */
interface Place {
  gitCwd: string;
  commonDir: string;
  mainRoot: string;
  prefix: string;
  repoKey: string;
}

/** A slot taken for one call, and what ends the call's hold on it. */
interface Claim {
  slot: ControlSlot;
  release: () => void;
}

const nonce = (): string => randomBytes(4).toString("hex");

const errnoOf = (error: unknown): string => (error as NodeJS.ErrnoException)?.code ?? "";

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Whether a value read from controls.json is a slot, its folder in the room's control folder or one beside a repository, as the sweep and the room's removal delete it and what lies beside it. */
function isSlot(value: unknown): value is ControlSlot {
  const slot = value as ControlSlot;
  return (
    slot !== null &&
    ["id", "repoKey", "ownerKey", "slotDir", "commonDir", "at"].every(
      (key) => typeof slot[key as keyof ControlSlot] === "string",
    ) &&
    ["active", "stale", "removing"].includes(slot.state) &&
    Array.isArray(slot.linked) &&
    slot.linked.every((link) => typeof link === "string") &&
    (samePath(dirname(slot.slotDir), CONTROLS_DIR) || sameName(basename(dirname(slot.slotDir)), CONTROLS_BESIDE))
  );
}

/** The control worktrees the room keeps in the acceptance folder `dir`; none where the file is missing or torn. */
export function readControls(dir: string): ControlSlot[] {
  const read = readJson<unknown>(join(dir, FILE), []);
  return Array.isArray(read) ? read.filter(isSlot) : [];
}

/** Removes the links to installed dependency folders the room made in a slot's worktree, keeping in the slot those that could not go. */
export function unlinkShared(slot: ControlSlot): void {
  slot.linked = slot.linked.filter((link) => {
    try {
      unlinkSync(join(slot.slotDir, "tree", link));
      return false;
    } catch (error) {
      return errnoOf(error) !== "ENOENT";
    }
  });
}

/** The nearest folder of a path that exists, off Windows, where the root always does. */
function existing(name: string): string {
  let at = resolve(name);
  while (!existsSync(at)) at = dirname(at);
  return at;
}

/** Whether two paths lie on one volume: one drive on Windows, one device elsewhere. */
function sameVolume(a: string, b: string): boolean {
  if (process.platform === "win32")
    return (
      path.win32.parse(path.win32.resolve(a)).root.toLowerCase() ===
      path.win32.parse(path.win32.resolve(b)).root.toLowerCase()
    );
  return statSync(existing(a)).dev === statSync(existing(b)).dev;
}

/** Where a writer's folder `startCwd` lies in its repository, read where it is gone from `fallbackCwd`, its project; why not where it has no project or git cannot tell. */
async function placeOf(startCwd: string, fallbackCwd: string | null): Promise<Place | string> {
  const gitCwd = existsSync(startCwd) ? startCwd : fallbackCwd;
  if (!gitCwd) return "the writer's folder is gone";
  const read = await runGit(gitCwd, ["rev-parse", "--path-format=absolute", "--git-common-dir", "--show-prefix"], {
    timeoutMs: GIT_MS,
    maxBytes: GIT_OUT,
  });
  if (read.code !== 0) return "git rev-parse failed";
  // git prints the folder below the top after the git directory, an empty line at the top
  const [common = "", prefix = ""] = read.out.replace(/\r?\n$/, "").split(/\r?\n/);
  const commonDir = realOrSelf(common);
  const mainRoot = sameName(basename(commonDir), ".git") ? dirname(commonDir) : commonDir;
  const slug = basename(mainRoot)
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .slice(0, SLUG_CHARS);
  const key = process.platform === "win32" ? commonDir.toLowerCase() : commonDir;
  const repoKey = `${slug}-${createHash("sha256").update(key).digest("hex").slice(0, 8)}`;
  return { gitCwd, commonDir, mainRoot, prefix, repoKey };
}

/** The room's control worktrees, recorded in controls.json before any folder of theirs is made, so a sweep never takes one being made; at most MAX_PER_REPO in use per repository and CONTROLS_MOST across them, each deleted one at a time off the event loop. */
export class ControlWorktrees {
  private slots: ControlSlot[] | null = null;
  private closed = false;
  private readonly inUse = new Map<string, Promise<void>>();
  private readonly retiring = new Set<string>();
  private readonly commonDirLocks = new Map<string, Promise<unknown>>();
  private readonly work = new Set<Promise<unknown>>();
  private rmQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly dir: string,
    private readonly log: (line: string) => void,
  ) {}

  /** A worktree at `head` of the repository of `startCwd`, the writer's folder (`fallbackCwd`, its project, where that is gone), made for `ownerKey`, with installed dependency folders linked; the writer's own slot when it has one, else a new one while the repository has fewer than MAX_PER_REPO, else the one least recently used; why not where it cannot be made. */
  prepare(a: {
    startCwd: string;
    fallbackCwd: string | null;
    head: string;
    ownerKey: string;
  }): Promise<{ path: string } | string> {
    return this.track(this.prepared(a));
  }

  private async prepared(a: {
    startCwd: string;
    fallbackCwd: string | null;
    head: string;
    ownerKey: string;
  }): Promise<{ path: string } | string> {
    const place = await placeOf(a.startCwd, a.fallbackCwd);
    if (typeof place === "string") return place;
    const known = await runGit(place.gitCwd, ["cat-file", "-e", `${a.head}^{commit}`], {
      timeoutMs: GIT_MS,
      maxBytes: GIT_OUT,
    });
    if (known.code !== 0) return `the repository holds no commit ${a.head.slice(0, 8)}`;
    for (;;) {
      const claim = await this.claim(place, a.ownerKey);
      if (typeof claim === "string") return claim;
      const { slot } = claim;
      try {
        if (!(await this.refresh(slot, place, a.head))) {
          // one that stands but cannot be moved to the head is retired, and the call takes another
          if (existsSync(slot.slotDir)) {
            void this.track(this.retire(slot));
            continue;
          }
          await this.add(slot, place, a.head);
        }
        const here = resolve(slot.slotDir, "tree", place.prefix);
        // a folder the commit does not hold, as one the project ignores, is made so the check can run there
        await mkdir(here, { recursive: true });
        this.linkShared(slot, here, place, a.startCwd);
        slot.at = new Date().toISOString();
        this.save();
        this.trim();
        return { path: here };
      } finally {
        claim.release();
      }
    }
  }

  /** Retires the control worktrees not used since `before`, whose folder or repository is gone, or set aside earlier and not yet deleted; and deletes what lies in their folders that no slot names; how many went. Nothing once the room stopped. */
  async expire(before: Date): Promise<number> {
    let gone = 0;
    // a check may take a slot, or the room stop, while an earlier one is deleted: each is asked again at its turn
    for (const slot of this.load().filter((one) => this.due(one, before)))
      if (this.due(slot, before) && (await this.retire(slot))) gone += 1;
    return gone + (await this.sweepLoose());
  }

  /** Whether a sweep retires a slot now: the room still runs and no call holds it, and it was set aside or held earlier, its folder or repository is gone, or it was not used since `before`. */
  private due(slot: ControlSlot, before: Date): boolean {
    return (
      !this.closed &&
      !this.inUse.has(slot.id) &&
      (slot.state !== "active" ||
        !existsSync(slot.slotDir) ||
        !existsSync(slot.commonDir) ||
        !(Date.parse(slot.at) >= before.getTime()))
    );
  }

  /** Retires the control worktrees of the repositories inside a project taken out of the room, at `root`, but those in use; how many it set aside. */
  retireProject(root: string): number {
    const real = realOrSelf(root);
    const going = this.load().filter((slot) => !this.inUse.has(slot.id) && isInside(slot.commonDir, real));
    // each is moved aside at once; its deletion goes on in the background
    for (const slot of going) void this.track(this.retire(slot));
    return going.length;
  }

  /** The room stopped: no sweep starts, and deletions under way go on. */
  close(): void {
    this.closed = true;
  }

  /** Waits for the calls and deletions under way, at most `timeoutMs`: a folder left is in controls.json, and the next room's sweep finishes it. */
  async drain(timeoutMs: number): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((done) => {
      timer = setTimeout(done, timeoutMs);
      timer.unref?.();
    });
    await Promise.race([Promise.allSettled([...this.work, this.rmQueue]), late]).finally(() => clearTimeout(timer));
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.work.add(work);
    void work.then(
      () => this.work.delete(work),
      () => this.work.delete(work),
    );
    return work;
  }

  private load(): ControlSlot[] {
    this.slots ??= readControls(this.dir);
    return this.slots;
  }

  /** Writes controls.json; once the room stopped, only where its folder still stands, so a deletion that ends after the room home moved aside makes none in its old place. */
  private save(): void {
    if (this.closed && !existsSync(this.dir)) return;
    mkdirSync(this.dir, { recursive: true });
    writeJson(join(this.dir, FILE), this.load());
  }

  /** Takes a slot for a call: the owner's own idle one, a new one while the repository's active and held ones leave room for it, else the idle one least recently used, else waits for one in use to be let go; why not where programs hold them all. */
  private async claim(place: Place, ownerKey: string): Promise<Claim | string> {
    let container: string | null = null;
    for (;;) {
      const mine = this.load().filter((slot) => slot.repoKey === place.repoKey);
      const active = mine.filter((slot) => slot.state === "active");
      const held = mine.filter((slot) => slot.state === "stale");
      const idle = active.filter((slot) => !this.inUse.has(slot.id));
      let slot = idle.find((one) => one.ownerKey === ownerKey);
      if (!slot && active.length + held.length < MAX_PER_REPO) {
        if (container === null) {
          container = await this.containerFor(place.mainRoot);
          continue;
        }
        slot = this.record(place, container, ownerKey);
      }
      slot ??= idle.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))[0];
      if (slot) {
        slot.ownerKey = ownerKey;
        return this.hold(slot);
      }
      if (!active.length)
        return `the control worktrees of this repository are held by programs still running in them (${held
          .map((one) => one.slotDir)
          .join(", ")}): end those programs, then ask again`;
      await Promise.race(active.map((one) => this.inUse.get(one.id)));
    }
  }

  /** Marks a slot in use until the claim is released. */
  private hold(slot: ControlSlot): Claim {
    let release!: () => void;
    const held = new Promise<void>((done) => (release = done));
    this.inUse.set(slot.id, held);
    return {
      slot,
      release: () => {
        this.inUse.delete(slot.id);
        release();
      },
    };
  }

  /** A new active slot, written to controls.json before its folder is made. */
  private record(place: Place, container: string, ownerKey: string): ControlSlot {
    const id = `${place.repoKey}-${nonce()}`;
    const slot: ControlSlot = {
      id,
      repoKey: place.repoKey,
      ownerKey,
      slotDir: join(container, id),
      commonDir: place.commonDir,
      at: new Date().toISOString(),
      state: "active",
      linked: [],
    };
    this.load().push(slot);
    this.save();
    return slot;
  }

  /** The folder control worktrees of a repository at `mainRoot` go in: the room's own on the room home's volume, else a folder of CONTROLS_BESIDE in the nearest folder above the repository on its volume that no git worktree holds; the room's own, said in the log, where none can be made. */
  private async containerFor(mainRoot: string): Promise<string> {
    if (sameVolume(mainRoot, CONTROLS_DIR)) return CONTROLS_DIR;
    let why = "no folder above it on its volume lies outside a git worktree";
    for (
      let child = mainRoot, parent = dirname(mainRoot);
      parent !== child && sameVolume(parent, mainRoot);
      child = parent, parent = dirname(parent)
    ) {
      const inTree = await runGit(parent, ["rev-parse", "--is-inside-work-tree"], {
        timeoutMs: PROBE_MS,
        maxBytes: 1024,
      });
      if (inTree.code === -1 || inTree.out.trim() === "true") continue;
      const container = join(parent, CONTROLS_BESIDE);
      try {
        await mkdir(container, { recursive: true });
        return container;
      } catch (error) {
        why = `${container} could not be made: ${errnoOf(error) || reason(error)}`;
        break;
      }
    }
    this.log(
      `acceptance: could not place a control worktree on the volume of ${mainRoot} (${why}): it goes in ${CONTROLS_DIR}`,
    );
    return CONTROLS_DIR;
  }

  /** Moves a reused slot's worktree to `head`, what is not tracked and not ignored cleaned out; false where it is not a worktree of this repository or git fails. */
  private async refresh(slot: ControlSlot, place: Place, head: string): Promise<boolean> {
    const tree = join(slot.slotDir, "tree");
    unlinkShared(slot);
    // a link to another writer's installed dependencies that could not go must not serve this check
    if (slot.linked.length) return false;
    const limits = { timeoutMs: GIT_MS, maxBytes: GIT_OUT };
    // a folder that is not its own worktree, as one whose git link went, must not move a repository that holds it
    const top = await runGit(tree, ["rev-parse", "--show-toplevel"], limits);
    if (!samePath(realOrSelf(top.out.trim()), realOrSelf(tree))) return false;
    const moved = await runGit(tree, ["checkout", "--force", "--detach", head], { ...limits, worktreeAttrs: true });
    if (moved.code !== 0) return false;
    return (await runGit(tree, ["clean", "-ffd"], limits)).code === 0;
  }

  /** Makes a slot's worktree at `head` with git, never while a prune of its repository's worktree list runs; a slot whose worktree git could not make is retired. */
  private async add(slot: ControlSlot, place: Place, head: string): Promise<void> {
    await mkdir(slot.slotDir, { recursive: true });
    const tree = join(slot.slotDir, "tree");
    const added = await this.underCommonDir(place.commonDir, () =>
      runGit(place.gitCwd, ["worktree", "add", "--force", "--detach", tree, head], {
        timeoutMs: GIT_MS,
        maxBytes: 1 << 20,
        worktreeAttrs: true,
      }),
    );
    if (added.code === 0) return;
    void this.track(this.retire(slot));
    throw new Error(
      `the copy of ${head.slice(0, 8)} failed: ${added.out.trim().slice(0, 200) || `exit ${added.code}`}`,
    );
  }

  /** Links the installed dependency folders of the writer's folder, else of the repository's main folder, into `here` in a slot's worktree, where nothing stands by that name, each recorded in the slot as it is made. */
  private linkShared(slot: ControlSlot, here: string, place: Place, startCwd: string): void {
    const sources = [startCwd, join(place.mainRoot, place.prefix)];
    for (const name of SHARED) {
      const at = join(here, name);
      if (lstatSync(at, { throwIfNoEntry: false })) continue;
      const from = sources.find((source) => existsSync(join(source, name)));
      if (!from) continue;
      linkTo(join(from, name), at);
      slot.linked.push(relative(join(slot.slotDir, "tree"), at));
    }
  }

  /** Retires the idle active slots past the CONTROLS_MOST most recently used. */
  private trim(): void {
    const active = this.load()
      .filter((slot) => slot.state === "active")
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
    for (const slot of active.slice(CONTROLS_MOST)) if (!this.inUse.has(slot.id)) void this.track(this.retire(slot));
  }

  /** Retires a slot the room still keeps and no other retirement is taking out; whether this one took it out. */
  private async retire(slot: ControlSlot): Promise<boolean> {
    if (this.retiring.has(slot.id) || !this.load().includes(slot)) return false;
    this.retiring.add(slot.id);
    try {
      return await this.takeOut(slot);
    } finally {
      this.retiring.delete(slot.id);
    }
  }

  /** Moves a slot aside at once, its links taken out, prunes its repository's worktree list, then deletes it on the queue and forgets it; one a program holds stays, stale, for a later sweep. Whether it went. */
  private async takeOut(slot: ControlSlot): Promise<boolean> {
    const container = dirname(slot.slotDir);
    if (slot.state !== "removing") {
      unlinkShared(slot);
      const aside = `${slot.slotDir}.removing-${nonce()}`;
      try {
        renameSync(slot.slotDir, aside);
        slot.slotDir = aside;
      } catch (error) {
        if (errnoOf(error) !== "ENOENT") {
          slot.state = "stale";
          this.save();
          this.log(
            `acceptance: ${slot.slotDir} is held and stays for a later sweep: ${errnoOf(error) || reason(error)}`,
          );
          return false;
        }
      }
      slot.state = "removing";
      this.save();
    }
    await this.underCommonDir(slot.commonDir, () =>
      runGit(slot.commonDir, ["worktree", "prune"], { timeoutMs: GIT_MS, maxBytes: GIT_OUT }),
    );
    try {
      await this.removed(slot.slotDir);
    } catch (error) {
      this.log(`acceptance: ${slot.slotDir} is left for a later sweep: ${reason(error)}`);
      return false;
    }
    this.slots = this.load().filter((one) => one !== slot);
    this.save();
    try {
      rmdirSync(container);
    } catch {
      // a folder another slot still uses stays
    }
    return true;
  }

  /** Deletes a folder on the room's one deletion queue, one at a time, so a large one does not take every thread Node does file work on. */
  private removed(dir: string): Promise<void> {
    const run = this.rmQueue.then(() => rm(dir, { recursive: true, force: true, maxRetries: 2 }));
    this.rmQueue = run.catch(() => {});
    return run;
  }

  /** Deletes what lies in the room's control folder or a slot's folder that no slot names, as a folder a deletion cut short or one whose entry controls.json no longer holds; how many went, none once the room stopped. */
  private async sweepLoose(): Promise<number> {
    if (this.closed) return 0;
    const named = (entry: string) => this.load().some((slot) => samePath(slot.slotDir, entry));
    const containers = [CONTROLS_DIR, ...this.load().map((slot) => dirname(slot.slotDir))].filter(
      (container, index, all) => all.findIndex((one) => samePath(one, container)) === index && existsSync(container),
    );
    let gone = 0;
    for (const container of containers)
      for (const name of readdirSync(container)) {
        const entry = join(container, name);
        if (named(entry)) continue;
        try {
          await this.removed(entry);
          gone += 1;
        } catch (error) {
          this.log(`acceptance: ${entry} is left for a later sweep: ${errnoOf(error) || reason(error)}`);
        }
      }
    return gone;
  }

  /** Runs `work` once no other git work on the worktree list of the repository at `commonDir` runs. */
  private underCommonDir<T>(commonDir: string, work: () => Promise<T>): Promise<T> {
    const before = this.commonDirLocks.get(commonDir) ?? Promise.resolve();
    const run = before.then(work, work);
    const kept = run.catch(() => {});
    this.commonDirLocks.set(commonDir, kept);
    void kept.finally(() => {
      if (this.commonDirLocks.get(commonDir) === kept) this.commonDirLocks.delete(commonDir);
    });
    return run;
  }
}
