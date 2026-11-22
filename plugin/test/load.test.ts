import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import ts from "typescript";

const PLUGIN = join(__dirname, "..");
const SIDES = ["client", "server", "shared"];
const KIT = "@getpaseo/plugin";
const INDEX_FILES = ["index.server.ts", "index.client.tsx"];

/** The side Paseo's compiler puts a file on; null for a file it refuses to bundle. */
function sideOf(file: string): string | null {
  const path = relative(PLUGIN, file);
  const top = path.split(sep)[0];
  if (SIDES.includes(top)) return top;
  return /^index\.(client|server)\.tsx?$/.exec(path)?.[1] ?? null;
}

/** Every file under dir that Paseo's compiler loads as code: TypeScript or JavaScript, any module flavour, with or without JSX. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return /\.[cm]?[jt]sx?$/.test(entry.name) ? [path] : [];
  });
}

/** One import a file makes; typeOnly when it leaves nothing in the bundle. */
interface Import {
  specifier: string;
  typeOnly: boolean;
}

/** What the syntax tree of one source file holds: its imports in every form, and the text of its string literals. */
interface Source {
  path: string;
  side: string | null;
  imports: Import[];
  literals: string[];
}

function parse(file: string): Source {
  const text = readFileSync(file, "utf8");
  const kind = file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, kind);
  const imports: Import[] = [];
  const literals: string[] = [];
  const add = (node: ts.Node | undefined, typeOnly: boolean) => {
    if (node && ts.isStringLiteralLike(node)) imports.push({ specifier: node.text, typeOnly });
  };
  const visit = (node: ts.Node) => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) literals.push(node.text);
    if (ts.isImportDeclaration(node)) add(node.moduleSpecifier, node.importClause?.isTypeOnly ?? false);
    else if (ts.isExportDeclaration(node)) add(node.moduleSpecifier, node.isTypeOnly);
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference))
      add(node.moduleReference.expression, node.isTypeOnly);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal, true);
    else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const loads =
        callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require");
      if (loads) add(node.arguments[0], false);
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return { path: relative(PLUGIN, file), side: sideOf(file), imports, literals };
}

const files = [
  ...SIDES.flatMap((side) => sources(join(PLUGIN, side))),
  ...INDEX_FILES.map((name) => join(PLUGIN, name)),
];
const walk = files.map(parse);

/** The plugin file a relative specifier of a source names, relative to the plugin's root. */
function target(source: Source, specifier: string): string {
  return relative(PLUGIN, resolve(PLUGIN, dirname(source.path), specifier));
}

const local = (specifier: string) => specifier.startsWith(".");
const packageOf = (specifier: string) =>
  specifier
    .split("/")
    .slice(0, specifier.startsWith("@") ? 2 : 1)
    .join("/");
const scopeOf = (name: string) => (name.startsWith("@") ? name.split("/")[0] : null);
const readJson = (path: string) => JSON.parse(readFileSync(join(PLUGIN, path), "utf8"));

test("every file the plugin's code imports, types too, is one Paseo's compiler takes: in client/, server/ or shared/, on its own side", () => {
  const refused: string[] = [];
  for (const source of walk)
    for (const { specifier } of source.imports) {
      if (!local(specifier)) continue;
      const side = sideOf(join(PLUGIN, target(source, specifier)));
      if (side === null || (side !== "shared" && side !== source.side))
        refused.push(`${source.path} imports ${specifier}`);
    }
  assert.deepEqual(refused, []);
});

test("lint: every .json file the code imports sits in shared/", () => {
  const outside = walk.flatMap((source) =>
    source.imports
      .filter(({ specifier }) => specifier.endsWith(".json"))
      .filter(({ specifier }) => !local(specifier) || !target(source, specifier).startsWith(`shared${sep}`))
      .map(({ specifier }) => `${source.path} imports ${specifier}`),
  );
  assert.deepEqual(outside, []);
});

test("lint: no bare runtime import is one only the plugin's own install holds, as a machine it is installed on may not: of the packages its lock holds, only the kit and the kit's peers outside the kit's scope are provided (an import the lock does not hold fails at load and is not judged here); and a Node builtin, types too, is imported only on the server", () => {
  const kit = readJson(join("node_modules", KIT, "package.json"));
  const provided = new Set([
    kit.name,
    ...Object.keys(kit.peerDependencies).filter((name) => scopeOf(name) !== scopeOf(kit.name)),
  ]);
  const held = new Set(Object.keys(readJson("package-lock.json").packages));
  const ownOnly: string[] = [];
  for (const source of walk)
    for (const { specifier, typeOnly } of source.imports) {
      if (local(specifier)) continue;
      const name = packageOf(specifier);
      const ok = isBuiltin(specifier)
        ? source.side === "server"
        : typeOnly || provided.has(name) || !held.has(`node_modules/${name}`);
      if (!ok) ownOnly.push(`${source.path} imports ${specifier}`);
    }
  assert.deepEqual(ownOnly, []);
});

test("lint: Paseo's server SDK, the packages of the kit's scope other than the kit, and server/paseo/ are imported, types too, only from server/paseo/ and index.server.ts", () => {
  const behind = (path: string) => path === join("server", "paseo") || path.startsWith(join("server", "paseo") + sep);
  const reaches = (source: Source, specifier: string) =>
    local(specifier)
      ? behind(target(source, specifier))
      : specifier === `${KIT}/server` ||
        specifier.startsWith(`${KIT}/server/`) ||
        (scopeOf(specifier) === scopeOf(KIT) && packageOf(specifier) !== KIT);
  const outside = walk
    .filter((source) => !behind(source.path) && source.path !== "index.server.ts")
    .flatMap((source) =>
      source.imports
        .filter(({ specifier }) => reaches(source, specifier))
        .map(({ specifier }) => `${source.path} imports ${specifier}`),
    );
  assert.deepEqual(outside, []);
});

test("lint: no string literal in the code is a role's name or an ACP agent's name, as both are read from shared/workflow.json and shared/acp-agents.json", () => {
  const names = new Set([
    ...Object.keys(readJson("shared/workflow.json").roles),
    ...Object.keys(readJson("shared/acp-agents.json").agents),
  ]);
  assert.ok(names.size > 0, "no role or ACP agent name read from the data");
  const written = walk.flatMap((source) =>
    source.literals.filter((text) => names.has(text)).map((text) => `${source.path} writes "${text}"`),
  );
  assert.deepEqual(written, []);
});

test("lint: the walk the checks above rest on read files with imports on each side, both index files, and string literals", () => {
  const read = (side: string) => walk.filter((source) => source.side === side);
  for (const side of SIDES) {
    assert.ok(read(side).length > 0, `no file read on ${side}/`);
    assert.ok(
      read(side).some((source) => source.imports.length > 0),
      `no import seen on ${side}/`,
    );
  }
  for (const name of INDEX_FILES)
    assert.ok(walk.find((source) => source.path === name)?.imports.length, `${name} not read`);
  assert.ok(
    walk.some((source) => source.literals.length > 0),
    "no string literal seen",
  );
});

test("the plugin's version reads the same in package.json, package-lock.json and index.server.ts, as an installed room re-lays its files only when it differs", () => {
  const read = (file: string) => readFileSync(join(PLUGIN, file), "utf8");
  const version = JSON.parse(read("package.json")).version;
  const lock = JSON.parse(read("package-lock.json"));
  const served = /\bconst VERSION = "([^"]+)"/.exec(read("index.server.ts"))?.[1];
  assert.deepEqual([lock.version, lock.packages[""].version, served], [version, version, version]);
});
