/** A limit event as Claude Code prints it in its stream of JSON lines, key for key as a live run of the probe recorded it, its ids made up: the top level repeats the worst window; `utilization` is a fraction; `resetsAt` seconds since the epoch; `overageStatus` says rejected where overage is off, whatever the quota. The windows reset two and seven hours after `now`; `info` and `windows` change what a case needs, a key given as undefined left out. */
export function limitLine(
  now: number,
  info: Record<string, unknown> = {},
  windows: { five_hour?: Record<string, unknown>; seven_day?: Record<string, unknown> } = {},
): string {
  const seconds = (hours: number) => Math.floor((now + hours * 3_600_000) / 1000);
  return JSON.stringify({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "allowed_warning",
      resetsAt: seconds(7),
      rateLimitType: "seven_day",
      utilization: 0.89,
      overageStatus: "rejected",
      overageDisabledReason: "org_level_disabled",
      isUsingOverage: false,
      surpassedThreshold: 0.75,
      unifiedWindows: {
        five_hour: { utilization: 0.63, resetsAt: seconds(2), status: "allowed", ...windows.five_hour },
        seven_day: {
          utilization: 0.89,
          resetsAt: seconds(7),
          status: "allowed_warning",
          surpassedThreshold: 0.75,
          ...windows.seven_day,
        },
      },
      ...info,
    },
    uuid: "00000000-0000-4000-8000-000000000001",
    session_id: "00000000-0000-4000-8000-000000000002",
  });
}
