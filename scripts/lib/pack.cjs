/** Deterministic packer for Seatwork plugin releases from git blobs: SHA256SUMS, seatwork-release.json, strict POSIX ustar .tar.gz, and .tar.gz.sha256 sidecar. */

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const lib = require("./plugin-lib.mjs");
const { compareNames, createTarGz } = require("./plugin-tar.cjs");

const { HEX40, META_FILE, SCHEMA, SUMS_FILE, releaseId, sha256Hex } = lib;

/** Reads every raw git blob under `pluginTree` via `ls-tree -r -z` and `cat-file --batch`, accepting ONLY mode 100644 and rejecting reserved metadata or path violations. */
function readPluginTree(repo, pluginTree) {
  if (!HEX40.test(pluginTree ?? "")) throw new Error(`invalid pluginTree: ${pluginTree}`);
  const listed = execFileSync("git", ["-C", repo, "ls-tree", "-r", "-z", pluginTree], {
    maxBuffer: 16 * 1024 * 1024,
  });
  const records = [];
  let start = 0;
  for (let i = 0; i < listed.length; i += 1) {
    if (listed[i] !== 0) continue;
    const item = listed.subarray(start, i).toString("utf8");
    start = i + 1;
    if (!item) continue;
    const tab = item.indexOf("\t");
    if (tab < 0) throw new Error(`malformed git ls-tree entry: ${item}`);
    const [mode, type, sha] = item.slice(0, tab).split(" ");
    const rel = item.slice(tab + 1);
    if (mode !== "100644" || type !== "blob")
      throw new Error(`plugin tree entry ${rel} has mode ${mode} type ${type}; only 100644 regular blobs are allowed`);
    if (!HEX40.test(sha ?? "")) throw new Error(`invalid blob sha for ${rel}: ${sha}`);
    lib.validateRelPath(rel, { allowMeta: false });
    records.push({ rel, sha });
  }
  if (!records.length) throw new Error(`plugin tree ${pluginTree} is empty`);
  if (records.length > lib.MAX_FILES) throw new Error(`plugin tree exceeds ${lib.MAX_FILES} files (${records.length})`);
  records.sort((a, b) => compareNames(a.rel, b.rel));
  const input = `${records.map((r) => r.sha).join("\n")}\n`;
  const batch = execFileSync("git", ["-C", repo, "cat-file", "--batch"], {
    input,
    maxBuffer: lib.MAX_TAR_BYTES + 4 * 1024 * 1024,
  });
  const entries = [];
  let offset = 0;
  for (const rec of records) {
    const nl = batch.indexOf(10, offset);
    if (nl < 0) throw new Error(`git cat-file --batch ended before header for ${rec.rel}`);
    const header = batch.subarray(offset, nl).toString("utf8");
    const m = /^([0-9a-f]{40}) blob (\d+)$/.exec(header);
    if (!m || m[1] !== rec.sha) throw new Error(`unexpected cat-file header for ${rec.rel}: ${header}`);
    const size = Number(m[2]);
    if (size > lib.MAX_FILE_BYTES)
      throw new Error(`plugin file ${rec.rel} exceeds ${lib.MAX_FILE_BYTES} bytes (${size})`);
    const bodyStart = nl + 1;
    const bodyEnd = bodyStart + size;
    if (bodyEnd >= batch.length || batch[bodyEnd] !== 10)
      throw new Error(`git cat-file --batch truncated body for ${rec.rel}`);
    entries.push({ name: rec.rel, data: Buffer.from(batch.subarray(bodyStart, bodyEnd)) });
    offset = bodyEnd + 1;
  }
  if (offset !== batch.length) throw new Error(`git cat-file --batch had ${batch.length - offset} trailing bytes`);
  lib.validateEntries(entries, { allowMeta: false });
  return entries;
}

/** Packs a git `pluginTree` into deterministic `.tar.gz` + `.sha256` with `SHA256SUMS` and `seatwork-release.json`. */
function packPluginTree({ repo, pluginTree, version = null }) {
  const files = readPluginTree(repo, pluginTree);
  const pkgEntry = files.find((f) => f.name === "package.json");
  if (!pkgEntry) throw new Error("plugin tree is missing package.json");
  const pkgVersion = JSON.parse(pkgEntry.data.toString("utf8")).version;
  const ver = version ?? pkgVersion;
  if (pkgVersion !== ver)
    throw new Error(`plugin tree package.json version ${pkgVersion} does not match expected ${ver}`);
  const id = releaseId(ver, pluginTree);
  const sumsLines = files.map((f) => `${sha256Hex(f.data)}  ${f.name}\n`);
  const sumsText = sumsLines.join("");
  const sums = sha256Hex(Buffer.from(sumsText, "utf8"));
  const releaseMeta = {
    schema: SCHEMA,
    id,
    version: ver,
    pluginTree,
    files: files.length,
    sums,
  };
  const metaText = `${JSON.stringify(releaseMeta, null, 2)}\n`;
  const allEntries = [
    ...files,
    { name: SUMS_FILE, data: Buffer.from(sumsText, "utf8") },
    { name: META_FILE, data: Buffer.from(metaText, "utf8") },
  ];
  const gzBuffer = createTarGz(allEntries);
  const archiveName = `seatwork-${id}.tar.gz`;
  const shaName = `${archiveName}.sha256`;
  const archiveSha256 = sha256Hex(gzBuffer);
  const shaText = `${archiveSha256}  ${archiveName}\n`;
  const maxRelPath = files.reduce((max, f) => Math.max(max, f.name.length), 0);
  return {
    id,
    version: ver,
    pluginTree,
    files: files.length,
    sums,
    releaseMeta,
    sumsText,
    archiveName,
    shaName,
    archiveSha256,
    shaText,
    gzBuffer,
    maxRelPath,
  };
}

/** Writes a packed archive and its `.sha256` sidecar into `dir` without overwriting existing files. */
function writePacked(packed, dir) {
  fs.mkdirSync(dir, { recursive: true });
  const archivePath = path.join(dir, packed.archiveName);
  const shaPath = path.join(dir, packed.shaName);
  fs.writeFileSync(archivePath, packed.gzBuffer, { flag: "wx" });
  fs.writeFileSync(shaPath, packed.shaText, { flag: "wx" });
  return { archivePath, shaPath };
}

module.exports = { readPluginTree, packPluginTree, writePacked };
