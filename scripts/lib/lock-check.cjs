/** Whether what npm installed is what a package-lock.json pins: each package's lock entry against the lock npm keeps in node_modules, and the fork's packages unpacked there, not linked. */

const fs = require("node:fs");
const path = require("node:path");

const LOCK_FIELDS = ["version", "resolved", "integrity", "link"];
const FORK = /^node_modules\/@getpaseo\/[^/]+$/;

/** What an installed lock lacks of the wanted one, a line for each field that differs. */
function lockGaps(wanted, installed) {
  const gaps = [];
  for (const [name, entry] of Object.entries(wanted.packages ?? {})) {
    if (name === "") continue;
    const found = installed.packages?.[name];
    if (!found) gaps.push(`${name} is not installed`);
    else
      for (const field of LOCK_FIELDS)
        if (entry[field] !== found[field])
          gaps.push(`${name}: ${field} is ${found[field] ?? "absent"}, the lock's ${entry[field] ?? "absent"}`);
  }
  return gaps;
}

/** Stops unless `modulesDir` holds what the lock `wanted` pins; a fork package that is a link, or sits in a scope folder that is one, is refused too, whatever the installed lock says of it. */
function verifyInstalledLock(wanted, modulesDir) {
  const file = path.join(modulesDir, ".package-lock.json");
  const fix = `run npm ci in ${path.dirname(modulesDir)}`;
  if (!fs.existsSync(file)) throw new Error(`${file} is missing: ${fix}`);
  const gaps = lockGaps(wanted, JSON.parse(fs.readFileSync(file, "utf8")));
  const forks = Object.keys(wanted.packages ?? {}).filter((name) => FORK.test(name));
  for (const name of new Set(forks.flatMap((fork) => [path.posix.dirname(fork), fork]))) {
    const stat = fs.lstatSync(path.join(path.dirname(modulesDir), name), { throwIfNoEntry: false });
    if (!stat?.isDirectory())
      gaps.push(`${name} is ${stat ? "a link or a file" : "missing"}, not a folder npm unpacked`);
  }
  if (gaps.length) throw new Error(`${modulesDir} is not what the lock pins: ${fix}\n  ${gaps.join("\n  ")}`);
}

module.exports = { verifyInstalledLock };
