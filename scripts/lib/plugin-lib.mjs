// The one verifier of a packed Seatwork plugin and what the helpers `plugin-unpack.mjs` and `plugin-swap.mjs` share: exclusive lock, strict bounded POSIX ustar parser, path and checksum rules, and the judging of a plugin root, its pointer and a release folder from facts read here or by the PC's probes. It is copied to the PC beside the helpers, so it imports `node:` modules alone, and CommonJS scripts require it, so it awaits nothing at the top.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

/** What names a release: its folder's name, version, plugin tree and the SHA-256 of its checksums. @typedef {{ id: string, version: string, pluginTree: string, sums: string }} Anchor */
/** A release put to use, as current.json says it. @typedef {Anchor & { kind: string, commit: string, sourceCommit: string, archiveSha256: string }} Provenance */
/** A release folder as judged; the lists are absent where nothing of it was read. @typedef {{ exists: boolean, ok: boolean, problems: string[], meta: Anchor & { schema: number, files: number }, actualSums: string, pkgVersion: string, files?: number, links?: string[], hardLinks?: string[], extraDirs?: string[], unreadable?: string[], missing?: string[], extra?: string[], badHash?: string[] }} Release */
/** Where `current` leads, as judged. @typedef {{ state: string, targetId: string, realPath: string, why: string, linkTarget?: string }} Pointer */
/** What current.json holds, as judged. @typedef {{ exists: boolean, ok: boolean, meta: Provenance, why: string }} CurrentMeta */
/** Whether a plugin root is valid. @typedef {{ ok: boolean, why: string, realRoot?: string, realReleases?: string }} RootState */

export const BLOCK = 512;
export const MAX_GZ_BYTES = 16 * 1024 * 1024;
export const MAX_TAR_BYTES = 64 * 1024 * 1024;
export const MAX_FILES = 2000;
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_DEPTH = 16;
export const MAX_REL_PATH = 140;
export const MAX_WIN_PATH = 259;
export const LOCK_FILE = ".seatwork-plugin.lock";
export const LOCK_TTL_MS = 15 * 60_000;
export const META_FILE = "seatwork-release.json";
export const SUMS_FILE = "SHA256SUMS";
export const CURRENT_META = "current.json";
export const SCHEMA = 1;
export const HEX40 = /^[0-9a-f]{40}$/;
export const HEX64 = /^[0-9a-f]{64}$/;
const WIN_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const FORBIDDEN_CHARS = /[\x00-\x1f\x7f\\:*?"<>|]/;
export const READ_WHOLE = [META_FILE, SUMS_FILE, "package.json"];
const RESERVED_META_LOWER = new Set([SUMS_FILE.toLowerCase(), META_FILE.toLowerCase()]);

/** Whether two paths are one, case aside on Windows, which is this machine unless said. */
export const samePath = (a, b, windows = process.platform === "win32") =>
  windows ? a.toLowerCase() === b.toLowerCase() : a === b;

/** Lowercase SHA-256 hex digest of a Buffer or UTF-8 string. */
export const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");

/** The name of a release's folder: its version and the first 8 of its plugin tree. */
export function releaseId(version, pluginTree) {
  if (!version || typeof version !== "string") throw new Error(`invalid version: ${version}`);
  if (!HEX40.test(pluginTree ?? "")) throw new Error(`invalid pluginTree: ${pluginTree}`);
  return `${version}-${pluginTree.slice(0, 8)}`;
}

/** Checks whether a process id is currently alive. */
export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

/** Acquires `<root>/.seatwork-plugin.lock` exclusively; refuses if held by a live or unexpired process. */
export function acquireLock(root) {
  const lockPath = path.join(root, LOCK_FILE);
  const payload = `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeSync(fd, payload);
      } finally {
        fs.closeSync(fd);
      }
      return lockPath;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      let existing = null;
      try {
        existing = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      } catch {
        throw new Error(`plugin lock ${lockPath} exists and cannot be read`);
      }
      const startedMs = Date.parse(existing?.startedAt ?? "");
      const expired = Number.isFinite(startedMs) && Date.now() - startedMs > LOCK_TTL_MS;
      const alive = isPidAlive(existing?.pid);
      if (alive || !expired || attempt === 1) {
        throw new Error(
          `plugin lock ${lockPath} is held by pid ${existing?.pid ?? "?"} (started ${existing?.startedAt ?? "?"})`,
        );
      }
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkErr) {
        if (unlinkErr?.code !== "ENOENT") throw unlinkErr;
      }
    }
  }
  throw new Error(`could not acquire plugin lock ${lockPath}`);
}

/** Releases the lock file created by this process. */
export function releaseLock(lockPath) {
  if (!lockPath) return;
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    if (raw?.pid === process.pid) fs.unlinkSync(lockPath);
  } catch {
    // lock already gone or unreadable
  }
}

/** Validates one relative path against traversal, Windows rules, control chars, depth, length, and metadata names. */
export function validateRelPath(rel, { allowMeta = false } = {}) {
  if (typeof rel !== "string" || !rel) throw new Error("archive path must be non-empty");
  if (rel.startsWith("/") || rel.endsWith("/")) throw new Error(`invalid archive path ${JSON.stringify(rel)}`);
  if (FORBIDDEN_CHARS.test(rel)) throw new Error(`archive path holds forbidden character: ${JSON.stringify(rel)}`);
  if (rel.length > MAX_REL_PATH) throw new Error(`archive path exceeds ${MAX_REL_PATH} chars: ${rel}`);
  const parts = rel.split("/");
  if (parts.length > MAX_DEPTH) throw new Error(`archive path exceeds max depth ${MAX_DEPTH}: ${rel}`);
  for (const seg of parts) {
    if (!seg || seg === "." || seg === "..") throw new Error(`invalid archive path segment: ${JSON.stringify(rel)}`);
    if (/[. ]$/.test(seg)) throw new Error(`archive path segment ends in dot/space: ${JSON.stringify(rel)}`);
    if (WIN_DEVICE.test(seg)) throw new Error(`archive path uses Windows reserved name: ${JSON.stringify(rel)}`);
  }
  if (!allowMeta && parts.length === 1 && RESERVED_META_LOWER.has(parts[0].toLowerCase()))
    throw new Error(`payload contains reserved metadata name: ${rel}`);
}

/** Validates all archive entries in memory for duplicates, file-vs-dir conflicts, and case-insensitive leaf/parent collisions; the metadata names pass only with `allowMeta`. */
export function validateEntries(entries, { allowMeta = true } = {}) {
  if (entries.length > MAX_FILES) throw new Error(`archive exceeds ${MAX_FILES} files (${entries.length})`);
  const nodes = new Map();
  let total = 0;
  for (const entry of entries) {
    validateRelPath(entry.name, { allowMeta });
    if (entry.data.length > MAX_FILE_BYTES)
      throw new Error(`archive entry ${entry.name} exceeds ${MAX_FILE_BYTES} bytes`);
    total += entry.data.length;
    if (total > MAX_TAR_BYTES) throw new Error(`archive payload exceeds ${MAX_TAR_BYTES} bytes`);
    const parts = entry.name.split("/");
    let prefixLower = "";
    for (let i = 0; i < parts.length - 1; i += 1) {
      const seg = parts[i];
      prefixLower = prefixLower ? `${prefixLower}/${seg.toLowerCase()}` : seg.toLowerCase();
      const prev = nodes.get(prefixLower);
      if (prev) {
        if (prev.type !== "dir") throw new Error(`file-vs-dir conflict: ${prev.path} vs ${entry.name}`);
        if (prev.exact !== seg)
          throw new Error(`case-insensitive parent directory collision: ${prev.path} vs ${entry.name}`);
      } else {
        nodes.set(prefixLower, { type: "dir", exact: seg, path: parts.slice(0, i + 1).join("/") });
      }
    }
    const leaf = parts[parts.length - 1];
    const fullLower = prefixLower ? `${prefixLower}/${leaf.toLowerCase()}` : leaf.toLowerCase();
    const prev = nodes.get(fullLower);
    if (prev) {
      if (prev.type === "dir") throw new Error(`file-vs-dir conflict: ${prev.path} vs ${entry.name}`);
      if (prev.path === entry.name) throw new Error(`duplicate archive path: ${entry.name}`);
      throw new Error(`case-insensitive filename collision: ${prev.path} vs ${entry.name}`);
    }
    nodes.set(fullLower, { type: "file", exact: leaf, path: entry.name });
  }
}

/** Reads a NUL-terminated UTF-8 string from a ustar header. */
function readField(h, at, length) {
  const b = h.subarray(at, at + length);
  const end = b.indexOf(0);
  return b.subarray(0, end < 0 ? length : end).toString("utf8");
}

/** Reads an octal field from a ustar header. */
function readOctal(h, at, length, what) {
  const text = readField(h, at, length).trim();
  if (!/^[0-7]+$/.test(text)) throw new Error(`archive ${what} field is not octal`);
  return parseInt(text, 8);
}

/** Checks if a 512-byte block is all zero bytes. */
function isZeroBlock(buf, at) {
  for (let i = at; i < at + BLOCK; i += 1) if (buf[i] !== 0) return false;
  return true;
}

/** Decompresses and strictly parses a `.tar.gz` plugin archive in memory. */
export function parseArchiveGz(gzBuffer) {
  if (gzBuffer.length > MAX_GZ_BYTES)
    throw new Error(`compressed archive exceeds ${MAX_GZ_BYTES} bytes (${gzBuffer.length})`);
  let tar;
  try {
    tar = zlib.gunzipSync(gzBuffer, { maxOutputLength: MAX_TAR_BYTES });
  } catch (error) {
    if (error?.code === "ERR_BUFFER_TOO_LARGE") throw new Error(`decompressed archive exceeds ${MAX_TAR_BYTES} bytes`);
    throw new Error(`gzip decompression failed: ${error?.message ?? error}`);
  }
  if (tar.length > MAX_TAR_BYTES) throw new Error(`tar exceeds ${MAX_TAR_BYTES} bytes`);
  if (tar.length < 2 * BLOCK || tar.length % BLOCK !== 0) throw new Error(`invalid tar size ${tar.length}`);
  const entries = [];
  let at = 0;
  let closed = false;
  while (at + BLOCK <= tar.length) {
    if (isZeroBlock(tar, at)) {
      if (at + 2 * BLOCK > tar.length || !isZeroBlock(tar, at + BLOCK))
        throw new Error("tar archive missing second closing zero block");
      for (let i = at + 2 * BLOCK; i < tar.length; i += 1)
        if (tar[i] !== 0) throw new Error(`tar archive has non-zero trailing byte at ${i}`);
      closed = true;
      break;
    }
    const h = tar.subarray(at, at + BLOCK);
    let sum = 0;
    for (let i = 0; i < BLOCK; i += 1) sum += i >= 148 && i < 156 ? 32 : h[i];
    if (readOctal(h, 148, 8, "checksum") !== sum) throw new Error(`tar header at ${at} fails checksum`);
    if (readField(h, 257, 6) !== "ustar" || h[262] !== 0) throw new Error(`tar header at ${at} is not POSIX ustar`);
    const type = String.fromCharCode(h[156]);
    if (type !== "0") throw new Error(`tar entry at ${at} has type ${JSON.stringify(type)}, expected '0'`);
    const mode = readOctal(h, 100, 8, "mode");
    if (mode !== 0o644) throw new Error(`tar entry at ${at} has mode ${mode.toString(8)}, expected 644`);
    const prefix = readField(h, 345, 155);
    const namePart = readField(h, 0, 100);
    const name = prefix ? `${prefix}/${namePart}` : namePart;
    const size = readOctal(h, 124, 12, "size");
    if (size > MAX_FILE_BYTES) throw new Error(`tar entry ${name} exceeds ${MAX_FILE_BYTES} bytes`);
    const start = at + BLOCK;
    const padded = Math.ceil(size / BLOCK) * BLOCK;
    if (start + padded > tar.length) throw new Error(`tar archive truncated inside ${name}`);
    for (let i = start + size; i < start + padded; i += 1)
      if (tar[i] !== 0) throw new Error(`tar entry ${name} has non-zero padding byte`);
    if (entries.length >= MAX_FILES) throw new Error(`tar exceeds ${MAX_FILES} files`);
    entries.push({ name, data: Buffer.from(tar.subarray(start, start + size)) });
    at = start + padded;
  }
  if (!closed) throw new Error("tar archive missing two terminating zero blocks");
  validateEntries(entries);
  return entries;
}

/** Parses SHA256SUMS lines into Map<relPath, sha256>. */
export function parseSums(text) {
  const map = new Map();
  const lines = String(text ?? "").split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].replace(/\r$/, "");
    if (!line) {
      if (i === lines.length - 1) continue;
      throw new Error(`SHA256SUMS has blank line at ${i + 1}`);
    }
    const m = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!m) throw new Error(`SHA256SUMS malformed at line ${i + 1}`);
    validateRelPath(m[2], { allowMeta: false });
    if (map.has(m[2])) throw new Error(`SHA256SUMS duplicate: ${m[2]}`);
    map.set(m[2], m[1]);
  }
  return map;
}

/** What a path is, no link followed: `absent`, `dir`, `file`, `link`, `other`, or `error` with why. */
function itemAt(full) {
  try {
    const st = fs.lstatSync(full);
    return {
      state: st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : st.isFile() ? "file" : "other",
      nlink: st.nlink,
    };
  } catch (error) {
    return error?.code === "ENOENT" ? { state: "absent" } : { state: "error", error: said(error) };
  }
}

/** An error's code, or its message where it has none. */
const said = (error) => String(error?.code ?? error?.message ?? error);

/** A regular file's bytes in base64, read only where the name is that file itself: no link followed and, on POSIX, no second name for it; else why not. */
function bytesAt(full) {
  const item = itemAt(full);
  if (item.state !== "file") return { state: item.state, error: item.error ?? notAFile(item.state) };
  if (process.platform !== "win32" && item.nlink > 1)
    return { state: "file", error: `is a hard link (nlink=${item.nlink})` };
  try {
    return { state: "file", base64: fs.readFileSync(full).toString("base64") };
  } catch (error) {
    return { state: "file", error: said(error) };
  }
}

/** Why a path that is `state` holds no bytes to read. */
const notAFile = (state) => (state === "absent" ? "is missing" : "is not a regular file");

/** The bytes a file was read as; throws, saying why, for one not read. */
function bytesIn(file) {
  if (typeof file?.base64 !== "string") throw new Error(file?.error ?? "was not read");
  return Buffer.from(file.base64, "base64");
}

/** The JSON object a file was read as; throws, saying why, for one not read, not JSON (a byte-order mark is not) or no object. */
function objectIn(file) {
  const value = JSON.parse(bytesIn(file).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("is not an object");
  return value;
}

/** What this machine holds at a plugin root, as `verifyPointerFacts` reads it: the root, its releases folder, `current` with where its link leads, and current.json. */
export function readPointerFacts(root) {
  const real = (full) => {
    const item = itemAt(full);
    return item.state === "dir" ? { ...item, real: fs.realpathSync.native(full) } : item;
  };
  const cur = path.join(root, "current");
  const current = itemAt(cur);
  if (current.state === "link") {
    try {
      current.target = fs.readlinkSync(cur);
      current.real = fs.realpathSync.native(cur);
      current.leadsTo = fs.statSync(cur).isDirectory() ? "dir" : "file";
    } catch (error) {
      if (error?.code === "ENOENT") current.leadsTo = "nothing";
      else current.error = said(error);
    }
  }
  return {
    windows: process.platform === "win32",
    pluginRoot: root,
    root: real(root),
    releasesDir: real(path.join(root, "releases")),
    current,
    currentJson: bytesAt(path.join(root, CURRENT_META)),
  };
}

/** Whether a root and its releases folder are real directories, the second in the first. */
function rootState({ windows, pluginRoot, root, releasesDir }) {
  const p = windows ? path.win32 : path.posix;
  const bad = (why, realRoot = null) => ({ ok: false, why, realRoot, realReleases: null });
  const releases = p.join(pluginRoot, "releases");
  for (const [what, item, at] of [
    ["plugin root", root, pluginRoot],
    ["releases folder", releasesDir, releases],
  ]) {
    if (!item || item.state === "absent" || item.state === "error")
      return bad(`${what} ${at} is missing or unreadable (${item?.error ?? "not there"})`);
    if (item.state !== "dir") return bad(`${what} ${at} is not a real directory`);
  }
  if (!samePath(p.dirname(releasesDir.real), root.real, windows) || p.basename(releasesDir.real) !== "releases")
    return bad(`releases folder ${releases} resolves outside ${root.real}`, root.real);
  return { ok: true, why: null, realRoot: root.real, realReleases: releasesDir.real };
}

/** Where `current` leads, never throwing: ok|absent|dangling|not-a-link|outside|inaccessible. The PC names its link's type, and only a junction is one there. */
function pointerState({ windows, current }, rootValid) {
  const p = windows ? path.win32 : path.posix;
  const linkTarget = current?.target ?? null;
  const is = (state, why, realPath = null, targetId = null) => ({ state, targetId, realPath, linkTarget, why });
  if (!current) return is("inaccessible", "current pointer was not read");
  if (current.state === "absent") return is("absent", "current pointer is absent");
  if (current.error) return is("inaccessible", `current pointer is inaccessible (${current.error})`);
  if (current.state !== "link")
    return is("not-a-link", `current is a ${current.state === "dir" ? "real directory" : "regular file"}, not a link`);
  if ("linkType" in current && current.linkType !== "Junction")
    return is("not-a-link", `current is a reparse point but no junction (${current.linkType || "no link type"})`);
  if (current.leadsTo === "nothing") return is("dangling", `current is a dangling link to ${linkTarget}`);
  if (current.leadsTo !== "dir")
    return is("outside", `current points to a non-directory (${current.real})`, current.real);
  if (!rootValid.ok) return is("outside", rootValid.why, current.real);
  if (!samePath(p.dirname(current.real), rootValid.realReleases, windows))
    return is("outside", `current points outside ${rootValid.realReleases} (${current.real})`, current.real);
  return is("ok", null, current.real, p.basename(current.real));
}

/** What current.json holds: `{ exists, ok, meta, why }`. */
function currentMetaState(file) {
  const no = (why) => ({ exists: Boolean(file) && file.state !== "absent", ok: false, meta: null, why });
  if (file?.state === "absent") return no(`${CURRENT_META} is missing`);
  try {
    return { exists: true, ok: true, meta: objectIn(file), why: null };
  } catch (error) {
    return no(`${CURRENT_META}: ${error.message}`);
  }
}

/** Judges the facts of a plugin root read by `readPointerFacts` here or by the PC's probe there: whether the root is valid, where `current` leads and what current.json holds. @returns {{ rootValid: RootState, pointer: Pointer, currentMeta: CurrentMeta }} */
export function verifyPointerFacts(raw) {
  const rootValid = rootState(raw);
  return { rootValid, pointer: pointerState(raw, rootValid), currentMeta: currentMetaState(raw.currentJson) };
}

/** Where `<root>/current` of this machine leads, never throwing on an abnormal state. */
export const inspectPointer = (root) => verifyPointerFacts(readPointerFacts(root)).pointer;

/** Checks that `<root>` and `<root>/releases` are real directories, made first where `allowBootstrap` says so; throws where they are not. */
export function ensureRealRoot(root, allowBootstrap = false) {
  const releasesDir = path.join(root, "releases");
  if (allowBootstrap) for (const dir of [root, releasesDir]) if (!fs.existsSync(dir)) fs.mkdirSync(dir);
  const { ok, why } = verifyPointerFacts(readPointerFacts(root)).rootValid;
  if (!ok) throw new Error(why);
  return { releasesDir };
}

/** What this machine holds of a release folder, as `verifyReleaseFacts` reads it: the bytes of its three small files, and a row for each entry under it, every file hashed and no link followed. */
export function readReleaseFacts(root, targetDir) {
  const { ok, why, realReleases } = verifyPointerFacts(readPointerFacts(root)).rootValid;
  if (!ok) return { exists: false, error: why };
  const { state, error } = itemAt(targetDir);
  if (state === "absent") return { exists: false };
  if (state === "error") return { exists: false, error: `release folder ${targetDir} is unreadable (${error})` };
  if (state !== "dir") return { exists: true, error: `${targetDir} is not a real directory` };
  const realDir = fs.realpathSync.native(targetDir);
  if (!samePath(path.dirname(realDir), realReleases))
    return { exists: true, error: `${targetDir} resolves outside ${realReleases} (${realDir})` };
  const entries = [];
  const walk = (dir, under) => {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (failed) {
      entries.push({ type: "dir", path: under || ".", error: said(failed) });
      return;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      const rel = under ? `${under}/${name}` : name;
      const item = itemAt(full);
      const row = { type: item.state, path: rel };
      if (item.error) row.error = item.error;
      if (item.state === "file") {
        if (process.platform !== "win32") row.nlink = item.nlink;
        try {
          row.sha256 = sha256Hex(fs.readFileSync(full));
        } catch (failed) {
          row.error = said(failed);
        }
      }
      entries.push(row);
      if (item.state === "dir") walk(full, rel);
    }
  };
  walk(realDir, "");
  return {
    exists: true,
    files: Object.fromEntries(READ_WHOLE.map((n) => [n, bytesAt(path.join(realDir, n))])),
    entries,
  };
}

/** The facts of an archive's entries in memory, in the shape of a release folder's. */
export function archiveFacts(entries) {
  const byName = new Map(entries.map((entry) => [entry.name, entry.data]));
  return {
    exists: true,
    files: Object.fromEntries(
      READ_WHOLE.flatMap((name) => (byName.has(name) ? [[name, { base64: byName.get(name).toString("base64") }]] : [])),
    ),
    entries: entries.map(({ name, data }) => ({ type: "file", path: name, sha256: sha256Hex(data) })),
  };
}

/** What a release's three small files say of it: its metadata against its own form, its folder name `id` (null while it is staged under another) and the checksums, and the version its package.json names. */
function identityOf(id, files, problems) {
  const read = (name, what) => {
    try {
      return what(files?.[name]);
    } catch (error) {
      problems.push(`${name}: ${error.message}`);
      return null;
    }
  };
  const meta = read(META_FILE, objectIn);
  const bytes = read(SUMS_FILE, bytesIn);
  const actualSums = bytes && sha256Hex(bytes);
  const sums = bytes && read(SUMS_FILE, () => parseSums(bytes.toString("utf8")));
  const pkgVersion = read("package.json", (file) => objectIn(file).version ?? null);
  if (!meta) return { meta, sums, actualSums, pkgVersion };
  const tree = HEX40.test(meta.pluginTree ?? "");
  if (meta.schema !== SCHEMA) problems.push(`${META_FILE} schema is ${meta.schema}, expected ${SCHEMA}`);
  if (id !== null && meta.id !== id) problems.push(`${META_FILE} id ${meta.id} does not match folder name ${id}`);
  if (typeof meta.version !== "string" || !meta.version) problems.push(`${META_FILE} has no version`);
  if (!tree) problems.push(`${META_FILE} has invalid pluginTree`);
  if (typeof meta.version === "string" && meta.version && tree && meta.id !== releaseId(meta.version, meta.pluginTree))
    problems.push(`${META_FILE} id ${meta.id} does not match ${releaseId(meta.version, meta.pluginTree)}`);
  if (!HEX64.test(meta.sums ?? "")) problems.push(`${META_FILE} has invalid sums`);
  if (actualSums && meta.sums !== actualSums)
    problems.push(`${SUMS_FILE} sha256 ${actualSums} does not match ${META_FILE} sums ${meta.sums}`);
  if (sums && meta.files !== sums.size)
    problems.push(`${META_FILE} files count ${meta.files} does not match ${SUMS_FILE} (${sums.size})`);
  if (pkgVersion !== meta.version)
    problems.push(`package.json version ${pkgVersion} does not match ${META_FILE} version ${meta.version}`);
  return { meta, sums, actualSums, pkgVersion };
}

/** How a release differs from the external anchor `{ id, version, pluginTree, sums }`, each field the anchor names. */
function anchorProblems({ meta, actualSums, pkgVersion }, expected) {
  const no = [];
  if (expected.id && meta?.id !== expected.id) no.push(`expected release id ${expected.id}, got ${meta?.id}`);
  if (expected.version && (meta?.version !== expected.version || pkgVersion !== expected.version))
    no.push(`expected version ${expected.version}, got meta=${meta?.version} pkg=${pkgVersion}`);
  if (expected.pluginTree && meta?.pluginTree !== expected.pluginTree)
    no.push(`expected pluginTree ${expected.pluginTree}, got ${meta?.pluginTree}`);
  if (expected.sums && (meta?.sums !== expected.sums || actualSums !== expected.sums))
    no.push(`expected sums ${expected.sums}, got meta=${meta?.sums} actual=${actualSums}`);
  return no;
}

/** The entries of a release against the files its SHA256SUMS lists, by kind of difference; without a list only what no release may hold is found. */
function entriesAgainst(entries, sums) {
  const found = { links: [], hardLinks: [], extraDirs: [], unreadable: [], missing: [], extra: [], badHash: [] };
  const dirs = new Set();
  for (const rel of sums?.keys() ?? [])
    for (let at = rel.lastIndexOf("/"); at > 0; at = rel.lastIndexOf("/", at - 1)) dirs.add(rel.slice(0, at));
  const seen = new Set();
  for (const { type, path: rel, sha256, nlink, error } of entries) {
    if (error) found.unreadable.push(`${rel}: ${error}`);
    else if (type === "link") found.links.push(rel);
    else if (type === "dir") {
      if (sums && !dirs.has(rel)) found.extraDirs.push(rel);
    } else if (type !== "file") found.unreadable.push(`${rel}: not a regular file`);
    else if (nlink > 1) found.hardLinks.push(`${rel} (nlink=${nlink})`);
    else if (rel === META_FILE || rel === SUMS_FILE) continue;
    else if (sums && !sums.has(rel)) found.extra.push(rel);
    else {
      seen.add(rel);
      if (sums && sums.get(rel) !== sha256) found.badHash.push(rel);
    }
  }
  found.missing = [...(sums?.keys() ?? [])].filter((rel) => !seen.has(rel));
  return { ...found, files: seen.size };
}

/** Judges the facts of the release folder `id`, read by `readReleaseFacts` here or by the PC's probe there, against its own metadata and, where given, an external anchor: `{ exists, ok, problems, meta, actualSums, pkgVersion }` and the entries that differ. Never throws; what was not read is a problem. @returns {Release} */
export function verifyReleaseFacts(id, raw, { expected = null, allowStaging = false } = {}) {
  const none = { ok: false, meta: null, actualSums: null, pkgVersion: null };
  if (!raw?.exists) return { exists: false, problems: [raw?.error ?? `release folder ${id} is missing`], ...none };
  if (raw.error) return { exists: true, problems: [raw.error], ...none };
  const problems = [];
  const { sums, ...identity } = identityOf(allowStaging ? null : id, raw.files, problems);
  if (expected) problems.push(...anchorProblems(identity, expected));
  const found = entriesAgainst([].concat(raw.entries ?? []), sums);
  for (const [what, list] of Object.entries({
    "unexpected links": found.links,
    "hard links": found.hardLinks,
    "unexpected directories": found.extraDirs,
    "unreadable entries": found.unreadable,
    "missing files": found.missing,
    "extra files": found.extra,
    "modified files": found.badHash,
  }))
    if (list.length) problems.push(`${what} (${list.length}): ${list.slice(0, 10).join(", ")}`);
  return { exists: true, ok: problems.length === 0, problems, ...identity, ...found };
}

/** Reads and judges a release folder of this machine; `allowStaging` lets it bear another name than its id. */
export const verifyReleaseDir = (root, targetDir, expected = null, { allowStaging = false } = {}) =>
  verifyReleaseFacts(path.basename(targetDir), readReleaseFacts(root, targetDir), { expected, allowStaging });

/** Throws unless a release folder of this machine is whole and is the anchor's; returns its real path. */
export function assertReleaseDir(root, targetDir, expected, options) {
  assertVerified(verifyReleaseDir(root, targetDir, expected, options), "release");
  return fs.realpathSync.native(targetDir);
}

/** Throws with the first problems of `what` unless it was judged whole. */
export function assertVerified({ ok, problems }, what) {
  if (!ok) throw new Error(`${what} verification failed: ${problems.slice(0, 10).join("; ")}`);
}

/** How `<root>/current.json` disagrees with the pointer and with the active release's verified metadata. @param {CurrentMeta} state @param {Release} activeRelease @param {string} activeId */
export function currentMetaProblems(state, activeRelease, activeId) {
  if (!state.ok) return [state.why];
  const cm = state.meta;
  const no = [];
  if (cm.id !== activeId) no.push(`${CURRENT_META} id ${cm.id} does not match current pointer ${activeId}`);
  if (!["release", "candidate"].includes(cm.kind)) no.push(`${CURRENT_META} has invalid kind ${cm.kind}`);
  if (activeRelease?.meta)
    for (const k of ["id", "version", "pluginTree", "sums"])
      if (cm[k] !== activeRelease.meta[k])
        no.push(`${CURRENT_META} ${k} (${cm[k]}) disagrees with ${META_FILE} (${activeRelease.meta[k]})`);
  return no;
}
