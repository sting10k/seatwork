// Gives each test process throwaway homes before any module loads: server/paths.ts reads them as it loads.
const { mkdirSync, mkdtempSync, realpathSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const windows = process.platform === "win32";
const rawBase = mkdtempSync(join(tmpdir(), "seatwork-test-"));
const base = windows ? realpathSync.native(rawBase) : realpathSync(rawBase);
// a test file named *.blank-home.test.ts runs in a room home whose path holds a blank, as a Windows user folder's may, and one named *.apostrophe-home.test.ts in one whose path holds an apostrophe too
const named = (end) => process.argv.some((arg) => arg.endsWith(end));
const roomHome = named(".apostrophe-home.test.ts")
  ? "owner's room home"
  : named(".blank-home.test.ts")
    ? "room home"
    : "room-home";
// Windows keeps a file a store still holds open, so what cannot go stays in the temp folder
process.on("exit", () => {
  try {
    rmSync(base, { recursive: true, force: true });
  } catch (error) {
    if (process.platform !== "win32") throw error;
  }
});
for (const dir of [roomHome, "codex", "pi", "project", "home"]) mkdirSync(join(base, dir));

Object.assign(process.env, {
  SEATWORK_TEST_BASE: base,
  HOME: join(base, "home"),
  XDG_DATA_HOME: join(base, "home", ".local", "share"),
  SEATWORK_ROOM_HOME: join(base, roomHome),
  PASEO_HOME: join(base, "paseo-home"),
  CODEX_HOME: join(base, "codex"),
  CLAUDE_CONFIG_DIR: join(base, "claude"),
  PI_CODING_AGENT_DIR: join(base, "pi"),
  OPENCODE_CONFIG_DIR: join(base, "opencode"),
  // Node finds the home on Windows in USERPROFILE, and the CLIs keep their files under APPDATA and LOCALAPPDATA
  ...(windows && {
    USERPROFILE: join(base, "home"),
    APPDATA: join(base, "home", "AppData", "Roaming"),
    LOCALAPPDATA: join(base, "home", "AppData", "Local"),
  }),
});
