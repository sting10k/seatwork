import signals from "./signals.json";

/** Each of the room's words in shared/signals.json, as a prompt, a tool's text or a line of the room names it: `{{decision_needed}}` for DECISION_NEEDED, `{{wake}}` for WAKE. */
export const SIGNAL_VARS: Readonly<Record<string, string>> = Object.fromEntries(
  [...signals.signals, ...signals.room, ...signals.notices].map(({ name }) => [
    name.toLowerCase().replace(/\W+/g, "_"),
    name,
  ]),
);
