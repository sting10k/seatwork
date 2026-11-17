/** What waits on the Owner, asked of the room at each mark it pushes: a sound for each turn that newly waits, and each answer for whoever shows it. */

interface Answer {
  chime: boolean;
  waiting: readonly { key: string }[];
}

const MAX_HEARD = 200;

/** Asks the room at each mark `follow` hears, one question at a time and once more for a mark that came while it asked; `play` sounds the chime, `told` hears each answer. Returns what stops it. */
export function watchWaiting<A extends Answer>(
  follow: (marked: () => void) => () => void,
  ask: () => Promise<A>,
  play: () => Promise<void>,
  told?: (answer: A) => void,
): () => void {
  const heard = new Set<string>();
  let first = true;
  let stopped = false;
  let asking = false;
  let again = false;
  const look = async (): Promise<void> => {
    if (asking) {
      again = true;
      return;
    }
    asking = true;
    try {
      const answer = await ask();
      if (stopped) return;
      const fresh = answer.waiting.map((item) => item.key).filter((key) => !heard.has(key));
      for (const key of fresh) heard.add(key);
      // the oldest keys go first: a room that answered nothing for a moment must not make the next answer news
      while (heard.size > MAX_HEARD) heard.delete(heard.values().next().value!);
      told?.(answer);
      // what already waited when the app opened is on screen, not news
      if (answer.chime && fresh.length > 0 && !first) await play();
      first = false;
    } catch {
      // the daemon is away or the plugin is reloading: the subscription made again marks all changed
    } finally {
      asking = false;
    }
    if (again && !stopped) {
      again = false;
      await look();
    }
  };
  const release = follow(() => void look());
  return () => {
    stopped = true;
    release();
  };
}
