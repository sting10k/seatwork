import childProcess from "node:child_process";
import TABLE from "../../shared/harnesses.json";

/** No test starts the probe of a quota: a room test whose seat waits on one reaches the probe, which would run the user's own agent CLI; a start that carries a probe's arguments, as shared/harnesses.json gives them, is refused here, and the probe reads that as telling nothing. */

const PROBES = Object.values(TABLE.harnesses).flatMap((row) => {
  const probe = (row as { quota?: { probe?: { args: string[]; model: string } } }).quota?.probe;
  return probe ? [probe.args.map((arg) => arg.replaceAll("{model}", probe.model)).filter(Boolean)] : [];
});
const first = childProcess.spawn;

/** Whether a start's arguments, as a list or as Windows' one command line, carry every argument of a probe. */
const isProbe = (args: unknown): boolean => {
  const given = Array.isArray(args) ? args.map(String) : [];
  const line = given.join(" ");
  return PROBES.some((probe) => probe.every((arg) => given.includes(arg) || line.includes(arg)));
};

childProcess.spawn = function (this: unknown, ...input: unknown[]) {
  if (isProbe(input[1])) throw new Error("a test started the probe of a quota");
  return (first as (...args: unknown[]) => unknown).apply(this, input);
} as typeof childProcess.spawn;
