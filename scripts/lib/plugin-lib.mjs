// What a packed Seatwork plugin release may hold and how it is named: the bounds, the path rules, the release id and the checksum its packer uses. CommonJS scripts require it, so it awaits nothing at the top.
import { createHash } from "node:crypto";

export const BLOCK = 512;
export const MAX_GZ_BYTES = 16 * 1024 * 1024;
export const MAX_TAR_BYTES = 64 * 1024 * 1024;
export const MAX_FILES = 2000;
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_DEPTH = 16;
const MAX_REL_PATH = 140;
export const META_FILE = "seatwork-release.json";
export const SUMS_FILE = "SHA256SUMS";
export const SCHEMA = 1;
export const HEX40 = /^[0-9a-f]{40}$/;
const VERSION = /^(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9._+-]*$/;
const WIN_DEVICE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const FORBIDDEN_CHARS = /[\x00-\x1f\x7f\\:*?"<>|]/;
const RESERVED_META_LOWER = new Set([SUMS_FILE.toLowerCase(), META_FILE.toLowerCase()]);

/** Lowercase SHA-256 hex digest of a Buffer or UTF-8 string. */
export const sha256Hex = (data) => createHash("sha256").update(data).digest("hex");

/** The name of a release's folder and archive: its version, refused where it could lead out of the folder the archive is written to, and the first 8 of its plugin tree. */
export function releaseId(version, pluginTree) {
  if (typeof version !== "string" || !VERSION.test(version))
    throw new Error(`invalid version: ${JSON.stringify(version)}`);
  if (!HEX40.test(pluginTree ?? "")) throw new Error(`invalid pluginTree: ${pluginTree}`);
  return `${version}-${pluginTree.slice(0, 8)}`;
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
