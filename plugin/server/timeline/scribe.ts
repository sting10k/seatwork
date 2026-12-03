import type { Episode } from "./episodes";

/** A project's narrator seat: one long-lived seat the room starts when it first needs it, one prompt in flight until its turn ends, a bounded queue, a fresh seat past its size. */

/** One prompt: the episodes to narrate, each with the row that keeps it until it is told. */
export interface Job {
  episodes: Episode[];
  ids: number[];
}

/** An episode waiting for the narrator, with the row that keeps it. */
export interface Waiting {
  id: number;
  episode: Episode;
}

/** What the last run left of a narrator's work: the episodes queued, and the prompt in flight with the seat it went to, `key` when that seat was being started under it. */
export interface ScribeKept {
  queue: Waiting[];
  flight: { job: Job; seat: string; key: string | null } | null;
}

/** The seat a project's narrator runs on, as the model table in force there gives it. */
export interface ScribeModel {
  provider: string;
  model: string;
  thinking?: string;
}

/** What the room does for the narrator: start it in its folder, send to it, archive it, see whether it still stands, and whether in the room's own workspace on its project's narrator folder (`placed`: null when it stands no more), name the narrator seats it knows in a project, oldest first; `refused` says why a model's harness may not hold it, null when it may; `seatOf` the seat a start under a key makes, known before it is made. */
export interface ScribeHost {
  model(root: string): ScribeModel | null;
  refused(model: ScribeModel): string | null;
  seatOf(key: string): string;
  start(input: { root: string; key: string; title: string; prompt: string } & ScribeModel): Promise<string>;
  send(seat: string, text: string, id: string): Promise<void>;
  archive(seat: string): Promise<void>;
  alive(seat: string): Promise<boolean>;
  placed(root: string, seat: string): Promise<boolean | null>;
  narrators(root: string): string[];
}

/** What a narrator seat needs from the timeline: its numbers, the clock, a timer, the log, and what to do with a failure, an overflow and a prompt sent. */
export interface ScribeDeps {
  host: ScribeHost;
  title: string;
  limits(): {
    batchSeconds: number;
    queueMost: number;
    rotateTokens: number;
    answerMinutes: number;
    batchMost: number;
    promptChars: number;
  };
  now(): number;
  later(ms: number, run: () => void): () => void;
  log(line: string): void;
  prompt(job: Job): string;
  failed(job: Job, reason: string): void;
  overflowed(job: Job): void;
  sent(job: Job, seat: string, key: string | null): void;
  held(): string | null;
}

/** One project's narrator: episodes wait in a bounded queue and go out in batches, one prompt at a time, answered only by the seat it went to; `id` what a prompt to a standing seat was handed under, `taken` once its answer was; `restored` the seat of the prompt the last run left in flight, with the key it was being started under. */
export class ScribeSeat {
  private seat: string | null = null;
  private looked = false;
  private flight: { job: Job; sentAt: number; seat: string | null; id: string | null; taken: boolean } | null = null;
  private readonly queue: Waiting[] = [];
  private restored: { seat: string; key: string | null } | null = null;
  private timer: (() => void) | null = null;
  private sends = 0;
  private stopped = false;
  private sending: Promise<void> | null = null;

  constructor(
    private readonly root: string,
    private readonly deps: ScribeDeps,
  ) {}

  /** The narrator's seat id while one stands. */
  get id(): string | null {
    return this.seat;
  }

  /** The episodes not narrated yet: queued, or in the prompt that waits for its answer. */
  get waiting(): number {
    return this.queue.length + (this.flight?.job.episodes.length ?? 0);
  }

  /** Whether a prompt waits for its answer. */
  get busy(): boolean {
    return this.flight !== null;
  }

  /** Takes up what the last run left: the prompt in flight waits for its seat's answer, its time counted from now, and the queue goes on. */
  restore(kept: ScribeKept): void {
    if (kept.flight) {
      const { job, seat, key } = kept.flight;
      this.flight = { job, sentAt: this.deps.now(), seat, id: null, taken: false };
      this.seat = seat;
      this.restored = { seat, key };
    }
    for (const waiting of kept.queue) this.enqueue(waiting);
  }

  /** An episode waits for the next batch; past the queue's bound the oldest go unnarrated, and are said so. */
  enqueue(waiting: Waiting): void {
    this.queue.push(waiting);
    const most = Math.max(1, this.deps.limits().queueMost);
    if (this.queue.length > most) this.deps.overflowed(jobOf(this.queue.splice(0, this.queue.length - most)));
    if (!this.timer && !this.flight)
      this.timer = this.deps.later(this.deps.limits().batchSeconds * 1000, () => {
        this.timer = null;
        void this.pump();
      });
  }

  /** Sends the next prompt when none is in flight: the episodes queued, oldest first, as many of a batch as keep the prompt they make within `promptChars`, always one; the rest go in the next. */
  async pump(): Promise<void> {
    if (this.flight || this.stopped || this.queue.length === 0) return;
    const { batchMost, promptChars } = this.deps.limits();
    const most = Math.min(Math.max(1, batchMost), this.queue.length);
    let take = 1;
    while (take < most && this.deps.prompt(jobOf(this.queue.slice(0, take + 1))).length <= promptChars) take += 1;
    await this.send(jobOf(this.queue.splice(0, take)));
  }

  /** Sends a job's prompt, held as the send under way until it settles, so that a stop waits for it. */
  private send(job: Job, key?: string): Promise<void> {
    const sent: Promise<void> = this.sendNow(job, key).finally(() => {
      if (this.sending === sent) this.sending = null;
    });
    this.sending = sent;
    return sent;
  }

  /** Sends a job's prompt, starting the narrator when none stands, or under `key` a start that was cut; a send that cannot go is the job's failure, and a narrator started after a stop is archived at once. */
  private async sendNow(job: Job, key?: string): Promise<void> {
    const held = this.deps.held();
    if (held) return this.fail(job, `the project's budget holds its seats: ${held}`);
    const model = this.deps.host.model(this.root);
    if (!model) return this.fail(job, "the model table names no narrator seat (seats.scribe in room/models.json)");
    const refused = this.deps.host.refused(model);
    if (refused) return this.fail(job, `the narrator is not started on ${model.provider}: ${refused}`);
    const flight = {
      job,
      sentAt: this.deps.now(),
      seat: null as string | null,
      id: null as string | null,
      taken: false,
    };
    this.flight = flight;
    try {
      // asked again under its key, a start hands back the seat it was making, never a second
      const seat = key ? null : await this.standing();
      this.sends += 1;
      const prompt = this.deps.prompt(job);
      if (seat) {
        flight.seat = seat;
        flight.id = `timeline-${this.deps.now()}-${this.sends}`;
        this.deps.sent(job, seat, null);
        await this.deps.host.send(seat, prompt, flight.id);
      } else {
        const start = key ?? `scribe:${this.root}:${this.deps.now()}:${this.sends}`;
        flight.seat = this.deps.host.seatOf(start);
        this.deps.sent(job, flight.seat, start);
        const started = await this.deps.host.start({
          root: this.root,
          key: start,
          title: this.deps.title,
          prompt,
          ...model,
        });
        if (this.stopped) {
          await this.deps.host
            .archive(started)
            .catch((error) => this.deps.log(`timeline: ${started} was not archived: ${error}`));
          return;
        }
        this.seat = started;
        flight.seat = started;
        if (this.flight === flight) this.deps.sent(job, started, null);
        this.deps.log(
          `timeline: the narrator of ${this.root} started as ${started} on ${model.provider}/${model.model}`,
        );
      }
    } catch (error) {
      this.flight = null;
      this.fail(
        job,
        `the narrator on ${model.provider}/${model.model} could not be reached: ${(error as Error).message}`,
      );
    }
  }

  /** The narrator seat that stands: the one in use, or after a restart the newest the room knows in the project, if the app still has it; at its first look, a narrator that stands outside the room's own workspace on the project's narrator folder, as one a release before started where the timeline's store now is or in a workspace the person's lists show, is archived, never taken up. */
  private async standing(): Promise<string | null> {
    if (this.looked) return this.seat;
    this.looked = true;
    let newest: string | null = null;
    let kept = false;
    const known = this.deps.host.narrators(this.root);
    for (const one of this.seat && !known.includes(this.seat) ? [...known, this.seat] : known) {
      const placed = await this.deps.host.placed(this.root, one).catch(() => null);
      if (placed === false) {
        this.deps.log(
          `timeline: the narrator ${one} of ${this.root} stands outside the room's workspace for it and is let go`,
        );
        await this.deps.host
          .archive(one)
          .catch((error) => this.deps.log(`timeline: ${one} was not archived: ${error}`));
      } else if (placed) {
        newest = one;
        if (one === this.seat) kept = true;
      }
    }
    // the seat a start or a restored prompt gave this run stays in use while it stands in the room's workspace for it
    if (!kept) this.seat = newest;
    return this.seat;
  }

  /** A job that could not be narrated: the timeline is told, and the queue goes on. */
  private fail(job: Job, reason: string): void {
    this.deps.failed(job, reason);
  }

  /** The job a narrator seat's answer is for while none was taken: the prompt in flight to it, a seat still starting included. */
  awaiting(seat: string): Job | null {
    const flight = this.flight;
    return flight && !flight.taken && flight.seat === seat ? flight.job : null;
  }

  /** The answer to the prompt in flight was taken: its turn's end sends the next. */
  took(): void {
    if (this.flight) this.flight.taken = true;
  }

  /** The narrator ended a turn, opened by the room's prompts handed under `prompts`: one of another prompt than the one in flight, as a turn a restart cut, is not its answer; one that failed or ended with no answer taken is the job's failure, and the seat is let go; past its size it is let go for a fresh one too. */
  async ended(
    seat: string,
    failure: string | null,
    contextTokens: number | null,
    prompts: readonly string[],
  ): Promise<boolean> {
    if (seat !== this.seat) return false;
    const flight = this.flight;
    if (flight?.seat === seat && flight.id && prompts.length > 0 && !prompts.includes(flight.id)) return true;
    if (contextTokens !== null && contextTokens >= this.deps.limits().rotateTokens)
      await this.letGo("its context is full");
    if (!flight || flight.seat !== seat) return true;
    this.flight = null;
    if (failure) this.fail(flight.job, `the narrator's turn failed: ${failure}`);
    else if (!flight.taken) this.fail(flight.job, "the narrator ended its turn with no answer the room took");
    if (failure || !flight.taken) await this.letGo(failure ? "its turn failed" : "it did not answer");
    await this.pump();
    return true;
  }

  /** The minute's look: the prompt the last run left in flight goes again when its seat no longer stands, under the key of a start that made none, else to the narrator that stands or a fresh one, and episodes queued go unless their batch still gathers; a turn still running past its time is let go, and its prompt is the narrator's failure unless its answer was taken. */
  async tick(): Promise<void> {
    const restored = this.restored;
    this.restored = null;
    const left = this.flight;
    if (restored && left?.seat === restored.seat && !(await this.deps.host.alive(restored.seat).catch(() => false)))
      if (this.flight === left && !left.taken) {
        this.flight = null;
        this.seat = null;
        return void (await this.send(left.job, restored.key ?? undefined));
      }
    const flight = this.flight;
    // episodes still gathering go when their batch is up
    if (!flight) return void (this.timer ? undefined : await this.pump());
    if (this.deps.now() - flight.sentAt < this.deps.limits().answerMinutes * 60_000) return;
    this.flight = null;
    if (!flight.taken)
      this.fail(flight.job, `the narrator did not answer within ${this.deps.limits().answerMinutes} minutes`);
    await this.letGo(flight.taken ? "its turn did not end" : "it did not answer");
    await this.pump();
  }

  /** Archives the narrator seat; the next prompt starts a fresh one, which needs nothing from it. */
  private async letGo(why: string): Promise<void> {
    const seat = this.seat;
    if (!seat) return;
    this.seat = null;
    this.deps.log(`timeline: the narrator ${seat} of ${this.root} is let go, as ${why}`);
    await this.deps.host.archive(seat).catch((error) => this.deps.log(`timeline: ${seat} was not archived: ${error}`));
  }

  /** The narrator seat was archived from outside: the next prompt starts a fresh one, and an answer it owed is a failure. */
  gone(seat: string): void {
    if (seat !== this.seat) return;
    this.seat = null;
    const flight = this.flight;
    if (flight?.seat === seat) {
      this.flight = null;
      if (!flight.taken) this.fail(flight.job, "the narrator was archived before it answered");
      void this.pump();
    }
  }

  /** Stops the batch timer; nothing more is sent, and the send under way, if any, has settled when this does. */
  stop(): Promise<void> {
    this.stopped = true;
    this.timer?.();
    this.timer = null;
    return this.sending ?? Promise.resolve();
  }
}

/** The job of these waiting episodes, in their order. */
function jobOf(waiting: readonly Waiting[]): Job {
  return { episodes: waiting.map((one) => one.episode), ids: waiting.map((one) => one.id) };
}
