// A scripted agent provider for the fork's daemon: it answers for a harness and the room's seats on it with no model, holds a turn open until the runner fills and releases it, leaves work running in the background past a turn as Claude's shells and Monitors do, and records every session's system prompt and every turn.
import { randomUUID } from "node:crypto";

const CAPABILITIES = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: true,
  supportsReasoningStream: false,
  supportsToolInvocations: true,
};
const MODES = [
  { id: "default", label: "Default", description: "Asks first" },
  { id: "bypassPermissions", label: "Bypass", description: "Asks nothing" },
  { id: "full-access", label: "Full access", description: "Asks nothing" },
];
const THINKING = ["low", "medium", "high"].map((id) => ({ id, label: id }));

/** The text of a prompt as a provider receives it: a string, or blocks with text. */
export function promptText(prompt) {
  if (typeof prompt === "string") return prompt;
  if (Array.isArray(prompt))
    return prompt.map((block) => (typeof block?.text === "string" ? block.text : "")).join("\n");
  return JSON.stringify(prompt);
}

/** What the runner sees and steers of every scripted session: the sessions opened, the turns run, the turns held or parked, the work left running in the background, and the answers given. */
export class Script {
  sessions = [];
  turns = [];
  holds = [];
  parks = [];
  parked = [];
  works = [];
  replies = [];
  histories = new Map();
  waiters = new Set();
  changedAt = Date.now();

  /** Holds the first turn that `match` picks, from its start until `release(finalText)`; `emit(item)` adds a timeline item to it once it runs. */
  hold(match) {
    let release;
    const released = new Promise((resolve) => (release = resolve));
    const handle = { match, turn: null, released, release: (text) => release(text) };
    this.holds.push(handle);
    return handle;
  }

  /** Holds every turn that `match` picks from its start until the runner releases it; `parkedTurn` finds the one an agent runs now. */
  park(match) {
    this.parks.push(match);
  }

  /** The parked turn `agentId` runs now, with `emit(item)` to add a timeline item to it and `release(finalText)` to end it; undefined when it runs none. */
  parkedTurn(agentId) {
    return this.parked.find((one) => one.turn.agentId === agentId && one.turn.outcome === null);
  }

  /** Resolves once nothing has changed for `ms`: no session opened, no turn started or ended. */
  async quiet(ms = 2_000) {
    while (Date.now() - this.changedAt < ms)
      await new Promise((resolve) => setTimeout(resolve, ms - (Date.now() - this.changedAt) + 50));
  }

  /** Leaves work running in the background past the first turn that `match` picks, as the daemon asks through the session's hasPendingBackgroundWork, until `wake(text)` ends it with a turn no prompt asked for, ending in `text`. */
  background(match) {
    const work = { match, session: null, wake: (text) => work.session?.wake(text) };
    this.works.push(work);
    return work;
  }

  /** Answers every later turn that `match` picks with `text` as its final message. */
  reply(match, text) {
    this.replies.unshift({ match, text });
  }

  /** Resolves with the first value `probe` returns that is not undefined, checked at each change; rejects after `ms`. */
  until(what, probe, ms = 20_000) {
    return new Promise((resolve, reject) => {
      const check = () => {
        const found = probe();
        if (found === undefined) return false;
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve(found);
        return true;
      };
      const timer = setTimeout(() => {
        this.waiters.delete(check);
        reject(new Error(`timed out after ${ms} ms waiting for ${what}`));
      }, ms);
      if (!check()) this.waiters.add(check);
    });
  }

  /** Tells every waiter that something changed. */
  changed() {
    this.changedAt = Date.now();
    for (const check of [...this.waiters]) check();
  }

  /** The turns one agent ran, oldest first. */
  turnsOf(agentId) {
    return this.turns.filter((turn) => turn.agentId === agentId);
  }

  /** The sessions one agent opened, oldest first. */
  sessionsOf(agentId) {
    return this.sessions.filter((session) => session.agentId === agentId);
  }
}

/** One provider id the daemon knows (a harness, or a room seat that extends it), answered from the script. */
export class ScriptedClient {
  capabilities = CAPABILITIES;

  constructor(provider, script, models) {
    this.provider = provider;
    this.script = script;
    this.models = models;
  }

  async createSession(config, launch) {
    return this.open("create", config, randomUUID(), launch);
  }

  async resumeSession(handle, overrides, launch) {
    return this.open("resume", { provider: this.provider, cwd: process.cwd(), ...overrides }, handle.sessionId, launch);
  }

  async fetchCatalog() {
    return {
      models: this.models.map((id, index) => ({
        provider: this.provider,
        id,
        label: id,
        isDefault: index === 0,
        thinkingOptions: THINKING,
        defaultThinkingOptionId: "high",
      })),
      modes: MODES,
    };
  }

  async isAvailable() {
    return true;
  }

  /** Records the session as it opens: who, with which system prompt and room server, created or resumed. */
  open(kind, config, sessionId, launch) {
    const record = {
      kind,
      agentId: launch?.agentId ?? null,
      provider: this.provider,
      sessionId,
      title: config.title ?? null,
      cwd: config.cwd,
      systemPrompt: config.systemPrompt ?? null,
      mcpServers: config.mcpServers ?? {},
      env: launch?.env ?? {},
      at: Date.now(),
    };
    this.script.sessions.push(record);
    this.script.changed();
    return new ScriptedSession(this.provider, config, sessionId, record.agentId, this.script);
  }
}

/** A session whose turns end with the script's answer, or wait for the runner when held. */
class ScriptedSession {
  capabilities = CAPABILITIES;
  features = [];
  subscribers = new Set();
  active = null;
  ordinal = 0;
  pending = false;

  constructor(provider, config, id, agentId, script) {
    this.provider = provider;
    this.config = config;
    this.id = id;
    this.agentId = agentId;
    this.script = script;
    if (!script.histories.has(id)) script.histories.set(id, []);
  }

  async startTurn(prompt) {
    if (this.active) throw new Error("a turn is already running");
    const turn = {
      agentId: this.agentId,
      provider: this.provider,
      prompt: promptText(prompt),
      systemPrompt: this.config.systemPrompt ?? null,
      startedAt: Date.now(),
      endedAt: null,
      outcome: null,
      finalText: null,
    };
    const turnId = `scripted-${this.ordinal++}`;
    this.active = { turn, turnId, cancel: null };
    this.script.turns.push(turn);
    const work = this.script.works.find((one) => !one.session && one.match(turn));
    if (work) {
      work.session = this;
      this.pending = true;
    }
    void this.play(this.active);
    return { turnId };
  }

  /** Whether work a turn started still runs in the background, as the daemon asks before it calls the agent finished. */
  hasPendingBackgroundWork() {
    return this.pending;
  }

  /** The background work ends and wakes the agent, as Claude's does: a turn no prompt asked for, ending in `text`, with nothing left running. */
  wake(text) {
    const turn = {
      agentId: this.agentId,
      provider: this.provider,
      prompt: "",
      systemPrompt: this.config.systemPrompt ?? null,
      startedAt: Date.now(),
      endedAt: null,
      outcome: null,
      finalText: null,
      woken: true,
    };
    this.script.turns.push(turn);
    this.pending = false;
    this.emit({ type: "turn_started", provider: this.provider });
    this.emit({ type: "timeline", provider: this.provider, item: { type: "assistant_message", text } });
    Object.assign(turn, { endedAt: Date.now(), outcome: "completed", finalText: text });
    this.emit({ type: "turn_completed", provider: this.provider, usage: this.usage() });
    this.script.changed();
  }

  /** Runs one turn: its start, then a held turn's release or the scripted answer, then its end. */
  async play(active) {
    const { turn, turnId } = active;
    this.emit({ type: "thread_started", provider: this.provider, sessionId: this.id }, turnId);
    this.emit({ type: "turn_started", provider: this.provider }, turnId);
    this.script.changed();
    let hold = this.script.holds.find((one) => !one.turn && one.match(turn));
    if (!hold && this.script.parks.some((match) => match(turn))) {
      hold = this.script.hold(() => false);
      this.script.parked.push(hold);
    }
    const reply = this.script.replies.find((one) => one.match(turn));
    let text = reply?.text ?? "Done.";
    if (hold) {
      hold.turn = turn;
      hold.emit = (item) => this.emit({ type: "timeline", provider: this.provider, item }, turnId);
      turn.held = true;
      this.script.changed();
      const canceled = new Promise((resolve) => (active.cancel = () => resolve(null)));
      const released = await Promise.race([hold.released, canceled]);
      if (released === null) return;
      text = released;
    } else await new Promise((resolve) => setTimeout(resolve, 20));
    if (this.active !== active) return;
    this.emit({ type: "timeline", provider: this.provider, item: { type: "assistant_message", text } }, turnId);
    this.active = null;
    Object.assign(turn, { endedAt: Date.now(), outcome: "completed", finalText: text });
    this.emit({ type: "turn_completed", provider: this.provider, usage: this.usage() }, turnId);
    this.script.changed();
  }

  /** The usage a turn ends with: a token each way. */
  usage() {
    return { inputTokens: 1, outputTokens: 1 };
  }

  /** Sends an event to the daemon and keeps it for a resumed session's history. */
  emit(event, turnId) {
    const tagged = { ...event, turnId };
    if (event.type !== "thread_started") this.script.histories.get(this.id).push(tagged);
    for (const callback of this.subscribers) callback(tagged);
  }

  subscribe(callback) {
    this.subscribers.add(callback);
    return () => this.subscribers.delete(callback);
  }

  async *streamHistory() {
    yield* this.script.histories.get(this.id) ?? [];
  }

  async interrupt() {
    const active = this.active;
    if (!active) return;
    this.active = null;
    Object.assign(active.turn, { endedAt: Date.now(), outcome: "interrupted" });
    active.cancel?.();
    this.emit({ type: "turn_canceled", provider: this.provider, reason: "interrupted" }, active.turnId);
    this.script.changed();
  }

  async run(prompt) {
    return { sessionId: this.id, finalText: `Done: ${promptText(prompt).slice(0, 40)}`, timeline: [] };
  }

  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: this.config.model ?? null,
      modeId: this.config.modeId ?? null,
    };
  }

  async getAvailableModes() {
    return MODES;
  }

  async getCurrentMode() {
    return this.config.modeId ?? null;
  }

  async setMode(modeId) {
    this.config.modeId = modeId;
  }

  async setModel(model) {
    this.config.model = model ?? undefined;
  }

  async setThinkingOption(id) {
    this.config.thinkingOptionId = id ?? undefined;
  }

  getPendingPermissions() {
    return [];
  }

  async respondToPermission() {}

  describePersistence() {
    return { provider: this.provider, sessionId: this.id };
  }

  async close() {
    await this.interrupt();
  }
}
