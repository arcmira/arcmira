#!/usr/bin/env node
/**
 * Keep the native C23 CLI version in lockstep with root package.json.
 *   node scripts/sync-native-version.mjs          # update files in place
 *   node scripts/sync-native-version.mjs --check  # exit 1 on any drift (for CI)
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(new URL("..", import.meta.url).pathname);
const checkOnly = process.argv.includes("--check");
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;

if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error(`invalid version in package.json: ${version}`);
  process.exit(2);
}

const targets = [
  {
    path: "native-cli/src/text.h",
    re: /(^#define\s+VERSION\s+")([^"]+)(")/m,
    replace: `$1${version}$3`,
  },
];

let drifted = false;
for (const t of targets) {
  const full = join(root, t.path);
  const src = readFileSync(full, "utf8");
  if (!t.re.test(src)) {
    console.error(`version anchor not found in ${t.path}`);
    process.exit(2);
  }
  const next = src.replace(t.re, t.replace);
  if (next !== src) {
    drifted = true;
    if (checkOnly) {
      console.error(`version drift in ${t.path}: expected ${version}`);
    } else {
      writeFileSync(full, next);
      console.log(`updated ${t.path} -> ${version}`);
    }
  }
}

if (checkOnly && drifted) {
  console.error("run: node scripts/sync-native-version.mjs");
  process.exit(1);
}
if (!drifted) {
  console.log(`native-cli version matches package.json (${version})`);
}
