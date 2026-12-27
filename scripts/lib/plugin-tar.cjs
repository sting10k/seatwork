/** The deterministic POSIX ustar writer of Seatwork plugin release archives; what an archive may hold is `plugin-lib.mjs`'s to say. */

const zlib = require("node:zlib");

const { BLOCK, MAX_GZ_BYTES, MAX_TAR_BYTES, validateEntries } = require("./plugin-lib.mjs");

/** Binary code-point comparator for deterministic archive ordering across locales. */
const compareNames = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** Splits a UTF-8 relative path into POSIX ustar `prefix` (<=155 bytes) and `name` (<=100 bytes). */
function splitUstarName(rel) {
  if (Buffer.byteLength(rel, "utf8") <= 100) return { prefix: "", name: rel };
  let splitAt = rel.lastIndexOf("/");
  while (splitAt > 0) {
    const prefix = rel.slice(0, splitAt);
    const name = rel.slice(splitAt + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) return { prefix, name };
    splitAt = rel.lastIndexOf("/", splitAt - 1);
  }
  throw new Error(`archive path cannot fit in POSIX ustar name+prefix fields: ${rel}`);
}

/** Writes an ASCII/UTF-8 field into a 512-byte ustar header buffer. */
function putString(buf, offset, length, value) {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length > length) throw new Error(`ustar field overflow at ${offset}`);
  bytes.copy(buf, offset);
}

/** Writes a NUL-terminated zero-padded octal integer into a ustar header buffer. */
function putOctal(buf, offset, length, value) {
  const octal = value.toString(8);
  if (octal.length > length - 1) throw new Error(`ustar octal overflow for ${value}`);
  putString(buf, offset, length, `${octal.padStart(length - 1, "0")}\0`);
}

/** Builds one deterministic 512-byte POSIX ustar regular-file header (mode 0644, uid/gid/mtime 0). */
function makeHeader(rel, size) {
  const h = Buffer.alloc(BLOCK);
  const { prefix, name } = splitUstarName(rel);
  putString(h, 0, 100, name);
  putOctal(h, 100, 8, 0o644);
  putOctal(h, 108, 8, 0);
  putOctal(h, 116, 8, 0);
  putOctal(h, 124, 12, size);
  putOctal(h, 136, 12, 0);
  h.fill(32, 148, 156);
  h[156] = 48; // '0' regular file
  putString(h, 257, 6, "ustar\0");
  putString(h, 263, 2, "00");
  putOctal(h, 329, 8, 0);
  putOctal(h, 337, 8, 0);
  if (prefix) putString(h, 345, 155, prefix);
  let sum = 0;
  for (let i = 0; i < BLOCK; i += 1) sum += h[i];
  const chk = `${sum.toString(8).padStart(6, "0")}\0 `;
  putString(h, 148, 8, chk);
  return h;
}

/** Builds a deterministic POSIX ustar buffer from `{ name, data }[]` sorted by binary name order. */
function createTar(entries) {
  validateEntries(entries);
  const sorted = [...entries].sort((a, b) => compareNames(a.name, b.name));
  const chunks = [];
  let totalSize = 0;
  for (const entry of sorted) {
    const header = makeHeader(entry.name, entry.data.length);
    const pad = (BLOCK - (entry.data.length % BLOCK)) % BLOCK;
    totalSize += BLOCK + entry.data.length + pad;
    if (totalSize + 2 * BLOCK > MAX_TAR_BYTES) throw new Error(`tar archive exceeds ${MAX_TAR_BYTES} bytes`);
    chunks.push(header, entry.data);
    if (pad > 0) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(2 * BLOCK));
  return Buffer.concat(chunks);
}

/** Builds a deterministic `.tar.gz` buffer (zeroed gzip mtime and normalized Unix OS byte). */
function createTarGz(entries) {
  const tar = createTar(entries);
  const gz = zlib.gzipSync(tar, { level: 9 });
  if (gz.length < 10) throw new Error("gzip output too short");
  gz[4] = 0;
  gz[5] = 0;
  gz[6] = 0;
  gz[7] = 0;
  gz[9] = 3;
  if (gz.length > MAX_GZ_BYTES) throw new Error(`compressed archive exceeds ${MAX_GZ_BYTES} bytes (${gz.length})`);
  return gz;
}

module.exports = { compareNames, createTar, createTarGz };
