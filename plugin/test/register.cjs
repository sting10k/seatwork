// Lets `node --test` load the plugin's TypeScript the way Paseo's bundler does: imports without an extension. What it compiles is kept for one run, shared by the run's processes.
const { createHash, randomUUID } = require("node:crypto");
const { registerHooks } = require("node:module");
const { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join, resolve: pathResolve } = require("node:path");
const { fileURLToPath } = require("node:url");

// the process that starts the run makes the folder and removes it; the test processes it starts inherit the variable
if (!process.env.SEATWORK_TS_CACHE) {
  const made = mkdtempSync(join(tmpdir(), "seatwork-ts-cache-"));
  process.env.SEATWORK_TS_CACHE = made;
  process.on("exit", () => {
    try {
      rmSync(made, { recursive: true, force: true });
    } catch {
      // a program that still holds a file of it leaves the folder in the temp folder
    }
  });
}
const cache = process.env.SEATWORK_TS_CACHE;
const compiler = `${require("typescript/package.json").version}\0${readFileSync(__filename, "utf8")}`;

/** The JavaScript of a TypeScript source; the compiler is loaded only here, as it costs a process more than most files do. */
function compiled(fileName, source) {
  const ts = require("typescript");
  return ts.transpileModule(source, {
    fileName,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
      inlineSourceMap: true,
    },
  }).outputText;
}

/** Keeps an output by a rename, so another process reads it whole or not at all; one that cannot be kept is compiled again by the next process. */
function keep(file, output) {
  const part = `${file.slice(0, -".js".length)}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(part, output);
    renameSync(part, file);
  } catch {
    // the output in memory serves this process
  }
}

/** The JavaScript of the file at `fileName`, from the run's folder where a process of the run compiled the same text of it. */
function javascriptOf(fileName) {
  const source = readFileSync(fileName, "utf8");
  const key = createHash("sha256").update(`${compiler}\0${fileName}\0${source}`).digest("hex");
  const file = join(cache, `${key}.js`);
  try {
    return readFileSync(file, "utf8");
  } catch {
    const output = compiled(fileName, source);
    keep(file, output);
    return output;
  }
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    const local = specifier.startsWith(".") && !/\.(?:[cm]?[jt]sx?|json)$/.test(specifier);
    if (local && context.parentURL?.startsWith("file:")) {
      const base = pathResolve(dirname(fileURLToPath(context.parentURL)), specifier);
      if (!existsSync(`${base}.ts`) && existsSync(`${base}.tsx`)) return nextResolve(`${specifier}.tsx`, context);
    }
    return nextResolve(local ? `${specifier}.ts` : specifier, context);
  },
  load(url, context, nextLoad) {
    if (!url.endsWith(".ts") && !url.endsWith(".tsx")) return nextLoad(url, context);
    return { format: "commonjs", source: javascriptOf(fileURLToPath(url)), shortCircuit: true };
  },
});
