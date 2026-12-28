import settings from "../shared/operations.json";

/** A host that slept, told from the process holding its own thread: a sleep passes on the monotonic clock and spends next to no CPU. */

const { ownHeldMs: OWN_HELD_MS, suspendMs: SUSPEND_MS } = settings.vitals;

/** Whether `elapsedMs` of the monotonic clock, in which the process spent `spent` of CPU, was the host sleeping. */
export const wasSleep = (elapsedMs: number, spent: NodeJS.CpuUsage): boolean =>
  elapsedMs >= SUSPEND_MS && (spent.user + spent.system) / 1000 < OWN_HELD_MS;
