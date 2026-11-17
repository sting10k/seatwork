/** The daemon's stream of agent updates as the fork's client holds a subscription to it (`connection/owned.ts`): the one model both stand-ins serve, so the host contract's stream clauses tie it once. */

/** An observer of a subscription to the agents' updates, as the fork's client calls it. */
export interface StreamObserver {
  snapshot(page: object): void;
  update(message: { type: string; payload: object }): void;
  error?(error: unknown): void;
}

/** A subscription the plugin holds: whether it asked for background agents, its observers, the updates that came before any, and its page as the daemon lists it again at a reconnect. */
interface Stream {
  background: boolean;
  observers: Set<StreamObserver>;
  buffered: { type: string; payload: object }[];
  pageNow(): object;
  release(): void;
}

/** The subscriptions to the agents' updates the plugin's client holds. */
export class AgentStreams {
  private readonly open = new Set<Stream>();
  private reconnects = 0;

  /** A subscription over `page`, the list as the daemon answered it: that page as its snapshot to each observer as it is added, then the updates that came before it, at most 128, then each update the daemon sends; released, it is dropped, and once dropped no observer is taken. */
  subscribe(page: object, background: boolean, pageNow: () => object) {
    let released = false;
    const stream: Stream = {
      background,
      observers: new Set(),
      buffered: [],
      pageNow,
      release: () => {
        released = true;
        this.open.delete(stream);
        stream.observers.clear();
      },
    };
    this.open.add(stream);
    const subscription = {
      subscriptionId: "agents",
      ready: Promise.resolve({ ...page, subscriptionId: "agents" }),
      subscribe: (observer: StreamObserver) => {
        if (released) throw new Error("Subscription released");
        stream.observers.add(observer);
        observer.snapshot({ ...page, subscriptionId: "agents" });
        for (const message of stream.buffered.splice(0)) observer.update(message);
        return () => void stream.observers.delete(observer);
      },
      release: async () => stream.release(),
    };
    return { ...page, subscriptionId: "agents", subscription };
  }

  /** The daemon sends an agent's state on to each subscription, as `messageOf` gives it for one that asked for background agents or not. */
  send(messageOf: (background: boolean) => { type: string; payload: object }): void {
    for (const stream of this.open) {
      const message = messageOf(stream.background);
      if (stream.observers.size > 0) for (const observer of stream.observers) observer.update(message);
      else if (stream.buffered.length < 128) stream.buffered.push(message);
    }
  }

  /** The plugin's client reconnects and opens each subscription anew: its observers get a fresh snapshot, or, where the daemon refuses it, the refusal, and the client releases it. */
  reconnect(refusal?: Error): void {
    for (const stream of [...this.open]) {
      if (refusal) {
        for (const observer of stream.observers) observer.error?.(refusal);
        stream.release();
        continue;
      }
      const page = { ...stream.pageNow(), subscriptionId: `agents-${(this.reconnects += 1)}` };
      for (const observer of stream.observers) observer.snapshot(page);
    }
  }

  /** How many subscriptions the plugin holds. */
  count(): number {
    return this.open.size;
  }

  /** How many of them an observer of the plugin's follows. */
  followed(): number {
    return [...this.open].filter((stream) => stream.observers.size > 0).length;
  }
}
