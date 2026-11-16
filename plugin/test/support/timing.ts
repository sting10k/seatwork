/** Timing for tests that check how work grows with its input. */

const LEAST_CPU_MS = 50;
const MOST_REPEATS = 10_000;

/** The CPU milliseconds this process spends on one run of `work`, its own threads' included: unlike the wall clock, it does not grow when other processes hold the cores. The work repeats until it has used LEAST_CPU_MS and the mean is given, as Windows counts CPU time in steps of about 15.6 ms. */
async function cpuOf(work: () => unknown): Promise<number> {
  const started = process.cpuUsage();
  let runs = 0;
  let used = 0;
  while (used < LEAST_CPU_MS && runs < MOST_REPEATS) {
    const done = work();
    if (done instanceof Promise) await done;
    runs += 1;
    const spent = process.cpuUsage(started);
    used = (spent.user + spent.system) / 1000;
  }
  return used / runs;
}

/** The least CPU time of `runs` timings of `small` and of `large` in milliseconds, taken in turns after a warm-up so what slows one slows both. */
export async function fastestInTurns(
  small: () => unknown,
  large: () => unknown,
  runs = 7,
): Promise<[small: number, large: number]> {
  const work = [small, large];
  const best = [Infinity, Infinity];
  await small();
  await large();
  for (let i = 0; i < runs; i += 1)
    for (const which of i % 2 === 0 ? [0, 1] : [1, 0]) best[which] = Math.min(best[which], await cpuOf(work[which]));
  return [best[0], best[1]];
}
