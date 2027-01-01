#!/usr/bin/env node
// image/check-build-lock.mjs — verify the installed-package inventory that
// image/build.sh emits into image/build.lock.
//
// Offline and host-free. On the branch there is no build, so an absent
// build.lock is a pass (nothing to verify). Once a build has run, this proves
// the pinned apk versions are exactly what landed in the image, and that the
// recorded inventory hash matches the recorded inventory.
//
// Usage: node image/check-build-lock.mjs [--lock <path>]

import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}
const lockPath = arg("--lock") ?? resolve(here, "build.lock");
const pinsPath = resolve(here, "pins.env");

function parseEnv(text) {
  const out = {};
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq !== -1) out[t.slice(0, eq)] = t.slice(eq + 1);
  }
  return out;
}

const failures = [];
const checks = [];
const ok = (n) => checks.push(n);
const bad = (n, d) => failures.push({ n, d });

const pins = parseEnv(await readFile(pinsPath, "utf8"));

let text;
try {
  text = await readFile(lockPath, "utf8");
} catch (e) {
  if (e.code === "ENOENT") {
    console.log(`check-build-lock: ${lockPath} absent (no build yet) — skip, pass`);
    process.exit(0);
  }
  throw e;
}

const lines = text.split("\n");
const scalar = {};
const inventory = [];
let inInv = false;
let sawBegin = false;
let sawEnd = false;
for (const line of lines) {
  if (line === "installed_inventory_begin") { inInv = true; sawBegin = true; continue; }
  if (line === "installed_inventory_end") { inInv = false; sawEnd = true; continue; }
  if (inInv) { if (line !== "") inventory.push(line); continue; }
  const eq = line.indexOf("=");
  if (eq === -1) continue;
  scalar[line.slice(0, eq)] = line.slice(eq + 1);
}

const required = [
  "image", "digest", "image_id", "size_bytes", "base_image",
  "opencode_version", "alpine_version", "apk_git_version",
  "apk_ca_certificates_version", "installed_inventory_sha256",
];
for (const k of required) {
  if (scalar[k] === undefined || scalar[k] === "") bad("missing", k);
}
if (failures.length === 0) ok("all required build.lock keys present");

const imageLine = lines.findIndex((line) => line.startsWith("image="));
if (
  imageLine > 0 &&
  lines[imageLine - 1] === "# x-release-please-start-version" &&
  lines[imageLine + 1] === "# x-release-please-end"
) {
  ok("release-please markers surround the image line");
} else {
  bad("release-please markers", "image= line must be surrounded by # x-release-please-start-version and # x-release-please-end");
}

if (/^sha256:[0-9a-f]{64}$/.test(scalar.digest ?? "")) ok("digest is sha256:<64hex>");
else bad("digest", `not a digest: ${scalar.digest}`);

if (scalar.alpine_version === pins.ALPINE_VERSION) ok("lock alpine_version matches pins");
else bad("alpine_version", `${scalar.alpine_version} != ${pins.ALPINE_VERSION}`);

if (scalar.apk_git_version === pins.APK_GIT_VERSION) ok("lock git version matches pins");
else bad("apk_git_version", `${scalar.apk_git_version} != ${pins.APK_GIT_VERSION}`);

if (scalar.apk_ca_certificates_version === pins.APK_CA_CERTIFICATES_VERSION) {
  ok("lock ca-certificates version matches pins");
} else {
  bad("apk_ca_certificates_version", `${scalar.apk_ca_certificates_version} != ${pins.APK_CA_CERTIFICATES_VERSION}`);
}

if (sawBegin && sawEnd && inventory.length > 0) ok(`inventory block present (${inventory.length} packages)`);
else bad("inventory", "installed_inventory block missing or empty");

const wantGit = `${pins.APK_GIT_PACKAGE}-${pins.APK_GIT_VERSION}`;
const wantCa = `${pins.APK_CA_CERTIFICATES_PACKAGE}-${pins.APK_CA_CERTIFICATES_VERSION}`;
if (inventory.includes(wantGit)) ok(`inventory contains ${wantGit}`);
else bad("inventory git", `missing ${wantGit}`);
if (inventory.includes(wantCa)) ok(`inventory contains ${wantCa}`);
else bad("inventory ca-certificates", `missing ${wantCa}`);

const norm = `${[...inventory].sort().join("\n")}\n`;
const got = createHash("sha256").update(norm).digest("hex");
if (got === scalar.installed_inventory_sha256) ok("inventory sha256 matches recorded value");
else bad("inventory sha256", `${got} != ${scalar.installed_inventory_sha256}`);

for (const c of checks) console.log(`ok   ${c}`);
for (const f of failures) console.error(`FAIL ${f.n}: ${f.d}`);
console.log(`\ncheck-build-lock: ${checks.length} passed, ${failures.length} failed`);
process.exit(failures.length === 0 ? 0 : 1);
