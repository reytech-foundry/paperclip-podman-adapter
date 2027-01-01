#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { validateManifest, parseManifestText } from "./runtime-tools.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}
function parseEnv(text) {
  const out = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq !== -1) out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return out;
}
function toolKey(name) {
  return name.replace(/[^a-z0-9]/g, "_");
}

const manifestPath = resolve(arg("--manifest") ?? resolve(here, "tools.json"));
const lockPath = resolve(arg("--lock") ?? resolve(here, "build.lock"));
const failures = [];
const checks = [];
const ok = (name, detail = "") => checks.push({ name, detail });
const fail = (name, detail) => failures.push({ name, detail });

const manifestText = await readFile(manifestPath, "utf8");
const manifest = parseManifestText(manifestText, manifestPath);
validateManifest(manifest);
ok(`manifest schema ${manifest.schema_version}`, `${manifest.tools.length} tool(s)`);

const cf = await readFile(resolve(here, "Containerfile"), "utf8");
const build = await readFile(resolve(here, "build.sh"), "utf8");
const installer = await readFile(resolve(here, "install-runtime-tools.mjs"), "utf8");
for (const marker of [
  "COPY glibc/ /",
  "test -x /lib64/ld-linux-x86-64.so.2",
  'for lib in libc.so.6 libm.so.6 libpthread.so.0 libgcc_s.so.1 libstdc++.so.6; do',
  "COPY runtime-tools.mjs /tmp/runtime-tools.mjs",
  "COPY install-runtime-tools.mjs /tmp/install-runtime-tools.mjs",
  "COPY tools/ /tmp/runtime-tools/",
  "node /tmp/install-runtime-tools.mjs /tmp/runtime-tools/staged-tools.json /tmp/runtime-tools",
  "rm -rf /tmp/runtime-tools /tmp/runtime-tools.mjs /tmp/install-runtime-tools.mjs",
]) {
  if (cf.includes(marker)) ok(`Containerfile generic tool step: ${marker}`);
  else fail("Containerfile tool step", `missing: ${marker}`);
}
for (const marker of [
  "fetch_glibc_runtime",
  "GLIBC_RUNTIME_LIBC6_SHA256",
  "GLIBC_RUNTIME_LIBGCC_SHA256",
  "GLIBC_RUNTIME_LIBSTDCXX_SHA256",
  'runtime-tools.mjs" stage --manifest "$tools_manifest" --out "$ctx/tools"',
  'install -m 0644 "$here/runtime-tools.mjs" "$ctx/runtime-tools.mjs"',
  'install -m 0644 "$here/install-runtime-tools.mjs" "$ctx/install-runtime-tools.mjs"',
  'runtime-tools.mjs" lock --manifest "$tools_manifest"',
  'runtime-tools.mjs" verify-image --manifest "$tools_manifest" --image "$ref"',
]) {
  if (build.includes(marker)) ok(`build.sh tool step: ${marker}`);
  else fail("build.sh tool step", `missing: ${marker}`);
}
const pins = await readFile(resolve(here, "pins.env"), "utf8");
for (const key of [
  "GLIBC_RUNTIME_LIBC6_URL",
  "GLIBC_RUNTIME_LIBC6_SHA256",
  "GLIBC_RUNTIME_LIBGCC_URL",
  "GLIBC_RUNTIME_LIBGCC_SHA256",
  "GLIBC_RUNTIME_LIBSTDCXX_URL",
  "GLIBC_RUNTIME_LIBSTDCXX_SHA256",
]) {
  if (new RegExp(`^${key}=\\S+$`, "m").test(pins)) ok(`pins.env declares ${key}`);
  else fail("glibc runtime pin", `pins.env is missing ${key}`);
}
if (installer.includes("installStagedTools") && !installer.includes("ripwire")) {
  ok("installer is generic and manifest-driven");
} else {
  fail("installer", "install-runtime-tools.mjs must delegate to the generic installer");
}
const runtimeTools = await readFile(resolve(here, "runtime-tools.mjs"), "utf8");
if (runtimeTools.includes('"--network", "none"')) ok("image tool verification runs with podman --network none");
else fail("image tool verification", "runtime-tools.mjs must run version checks with --network none");

for (const tool of manifest.tools) {
  if (cf.includes(tool.name)) fail("Containerfile hardcoded tool", `${tool.name} must not appear in Containerfile`);
  if (build.includes(tool.name)) fail("build.sh hardcoded tool", `${tool.name} must not appear in build.sh`);
  if (installer.includes(tool.name)) fail("installer hardcoded tool", `${tool.name} must not appear in install-runtime-tools.mjs`);
  ok(`runtime-tool ${tool.name} ${tool.version}`, `${tool.source_repository} -> ${tool.install_path} (${tool.version_check})`);
  if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\/v[0-9]+\.[0-9]+\.[0-9]+\/[A-Za-z0-9._+-]+$/.test(tool.source_url)) {
    fail("tool source_url", `not canonical GitHub release asset URL: ${tool.source_url}`);
  }
  if (!tool.source_url.includes(`/v${tool.version}/`) || !tool.source_url.includes(tool.version)) {
    fail("tool source_url version", `does not carry pinned version ${tool.version}`);
  }
}

let lockText = null;
try {
  lockText = await readFile(lockPath, "utf8");
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}
if (lockText !== null) {
  const lock = parseEnv(lockText);
  const manifestSha = createHash("sha256").update(manifestText).digest("hex");
  if (lock.tools_manifest_sha256 === manifestSha) {
    ok("build.lock tools_manifest_sha256 matches image/tools.json");
  } else {
    fail(
      "build.lock tools manifest parity",
      `${lock.tools_manifest_sha256 ?? "<missing>"} != ${manifestSha}`,
    );
  }
  for (const tool of manifest.tools) {
    const key = toolKey(tool.name);
    for (const [lockKey, value] of [
      [`tool_${key}_version`, tool.version],
      [`tool_${key}_source_repository`, tool.source_repository],
      [`tool_${key}_source_url`, tool.source_url],
      [`tool_${key}_sha256`, tool.sha256],
      [`tool_${key}_install_path`, tool.install_path],
      [`tool_${key}_version_check`, tool.version_check],
    ]) {
      if (lock[lockKey] === value) ok(`build.lock ${lockKey} matches manifest`);
      else fail("build.lock tool parity", `${lockKey}=${lock[lockKey] ?? "<missing>"} != ${value}`);
    }
  }
}

const pluginConfig = await readFile(resolve(repoRoot, "environment-plugin/src/config.js"), "utf8");
if (/networkMode:\s*"none"/.test(pluginConfig)) ok("adapter default sandbox network mode is none");
else fail("adapter network mode", "default config.networkMode must be none");

for (const c of checks) console.log(`ok   ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
for (const f of failures) console.error(`FAIL ${f.name}: ${f.detail}`);
console.log(`\ncheck-runtime-tools: ${checks.length} passed, ${failures.length} failed`);
process.exit(failures.length === 0 ? 0 : 1);
