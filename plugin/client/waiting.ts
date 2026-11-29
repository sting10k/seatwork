/** What waits on the Owner, asked of the room at each mark it pushes, each answer for whoever shows it. */

/** Asks the room at each mark `follow` hears, one question at a time and once more for a mark that came while it asked; `told` hears each answer. Returns what stops it. */
export function watchWaiting<A>(
  follow: (marked: () => void) => () => void,
  ask: () => Promise<A>,
  told: (answer: A) => void,
): () => void {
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
      if (!stopped) told(answer);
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
