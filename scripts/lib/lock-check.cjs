/** Whether what npm installed is what a package-lock.json pins: each package's lock entry against the lock npm keeps in node_modules, and the fork's packages unpacked there, not linked. */

const fs = require("node:fs");
const path = require("node:path");

const LOCK_FIELDS = ["version", "resolved", "integrity", "link"];
const FORK = /^node_modules\/@getpaseo\/[^/]+$/;

/** What an installed lock lacks of the wanted one, a line for each field that differs; `allowFork` passes over the fork's own packages. */
function lockGaps(wanted, installed, { allowFork = false } = {}) {
  const gaps = [];
  for (const [name, entry] of Object.entries(wanted.packages ?? {})) {
    if (name === "" || (allowFork && FORK.test(name))) continue;
    const found = installed.packages?.[name];
    if (!found) gaps.push(`${name} is not installed`);
    else
      for (const field of LOCK_FIELDS)
        if (entry[field] !== found[field])
          gaps.push(`${name}: ${field} is ${found[field] ?? "absent"}, the lock's ${entry[field] ?? "absent"}`);
  }
  return gaps;
}

/** Stops unless `modulesDir` holds what the lock `wanted` pins; without `allowFork`, a fork package that is a link is refused too, whatever the installed lock says of it. */
function verifyInstalledLock(wanted, modulesDir, { allowFork = false } = {}) {
  const file = path.join(modulesDir, ".package-lock.json");
  const fix = `run npm ci in ${path.dirname(modulesDir)}`;
  if (!fs.existsSync(file)) throw new Error(`${file} is missing: ${fix}`);
  const gaps = lockGaps(wanted, JSON.parse(fs.readFileSync(file, "utf8")), { allowFork });
  if (!allowFork)
    for (const name of Object.keys(wanted.packages ?? {}).filter((key) => FORK.test(key))) {
      const stat = fs.lstatSync(path.join(path.dirname(modulesDir), name), { throwIfNoEntry: false });
      if (!stat?.isDirectory()) gaps.push(`${name} is ${stat ? "a link" : "missing"}, not an unpacked package`);
    }
  if (gaps.length) throw new Error(`${modulesDir} is not what the lock pins: ${fix}\n  ${gaps.join("\n  ")}`);
}

module.exports = { LOCK_FIELDS, lockGaps, verifyInstalledLock };
