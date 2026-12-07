// Lets `node --test` load the plugin's TypeScript the way Paseo's bundler does: imports without an extension.
const { registerHooks } = require("node:module");
const { existsSync, readFileSync } = require("node:fs");
const { dirname, resolve: pathResolve } = require("node:path");
const { fileURLToPath } = require("node:url");
const ts = require("typescript");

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
    const fileName = fileURLToPath(url);
    const { outputText } = ts.transpileModule(readFileSync(fileName, "utf8"), {
      fileName,
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
        esModuleInterop: true,
        inlineSourceMap: true,
      },
    });
    return { format: "commonjs", source: outputText, shortCircuit: true };
  },
});
