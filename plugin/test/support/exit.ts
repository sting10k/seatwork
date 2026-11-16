import { rmSync } from "node:fs";

/** A test file's own temporary folder, removed when the process exits. */

/** Removes `dir` at exit; on Windows, where a file a store still holds open cannot go, what is left stays in the temp folder. */
export function removedAtExit(dir: string): void {
  process.on("exit", () => {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch (error) {
      if (process.platform !== "win32") throw error;
    }
  });
}
