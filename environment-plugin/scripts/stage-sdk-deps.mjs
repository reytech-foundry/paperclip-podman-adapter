#!/usr/bin/env node
// Stage the worker runtime dependency closure from the checked-in lockfile.
//
// Uses `npm ci --offline --ignore-scripts` against package-lock.json in an
// isolated temp directory, so the closure is the reviewed locked set and never
// the first matching cache entry. Nothing is fetched.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const packageRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const destination = process.argv[2];
if (!destination) {
  console.error("usage: stage-sdk-deps.mjs <destination-node_modules>");
  process.exit(2);
}

const lockPath = path.join(packageRoot, "package-lock.json");
const pkgPath = path.join(packageRoot, "package.json");
const lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
let pkg;
try {
  pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
} catch {
  pkg = {};
}
if (lock.name !== pkg.name || lock.version !== pkg.version) {
  throw new Error("package-lock.json does not match package.json name/version");
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pc-plugin-deps-"));
try {
  fs.copyFileSync(pkgPath, path.join(tmp, "package.json"));
  fs.copyFileSync(lockPath, path.join(tmp, "package-lock.json"));
  execFileSync("npm", ["ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: tmp,
    stdio: "inherit"
  });
  fs.rmSync(destination, { recursive: true, force: true });
  fs.mkdirSync(destination, { recursive: true });
  fs.cpSync(path.join(tmp, "node_modules"), destination, { recursive: true, dereference: true });
  // npm writes absolute dev-bin symlinks; the runtime closure needs none.
  fs.rmSync(path.join(destination, ".bin"), { recursive: true, force: true });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

const locked = Object.entries(lock.packages ?? {})
  .filter(([key]) => key.startsWith("node_modules/"))
  .map(([key, entry]) => ({ name: key.slice("node_modules/".length), version: entry.version }));
for (const { name, version } of locked) {
  const installed = JSON.parse(fs.readFileSync(path.join(destination, name, "package.json"), "utf8"));
  if (installed.version !== version) {
    throw new Error(`${name} version ${installed.version} != locked ${version}`);
  }
}
console.log(`staged ${locked.length} locked packages into ${destination}`);
