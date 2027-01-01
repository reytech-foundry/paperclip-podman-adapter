#!/usr/bin/env node
import { createHash, generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scanFiles } from "./scan-source.mjs";
import { validateManifest } from "../../image/runtime-tools.mjs";

const SCRIPT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

export const TRACKED_ADAPTER_KEY_SHA256 =
  "5ea25bf3571479ae087df7b56c63fbc896121f4b710ffc8957123baf91602008";
export const TRACKED_HELPER_KEY_SHA256 =
  "37f13c9dc614ae278201fe89850254f4c295742ee926daf022ea38be0bbb1cf2";
export const ADAPTER_KEY_PATH = "release/paperclip-podman-adapter-cosign.pub";
export const HELPER_KEY_PATH = "release/keycloak-mcp-helper-cosign.pub";
export const CHECKSUM_ORDER = ["pluginArchive", "source", "manifest", "versions"];
export const HELPER_ASSET_ORDER = ["tarball", "source", "bundle"];

export function shortShaOf(sourceSha) {
  if (!/^[0-9a-f]{40}$/.test(sourceSha)) {
    throw new Error(`source commit must be a full 40-character SHA: ${sourceSha}`);
  }
  return sourceSha.slice(0, 12);
}

export function assetNames(version, shortSha) {
  const archive = `paperclip-podman-environment-${version}.tar.gz`;
  return {
    archive,
    bundle: `paperclip-podman-environment-${version}.sigstore.json`,
    manifest: "release-manifest.json",
    source: `paperclip-podman-adapter-source-${shortSha}.tar.gz`,
    versions: "versions.txt",
    checksums: "SHA256SUMS",
    publicKey: "paperclip-podman-adapter-cosign.pub",
  };
}

export function expectedAssetNames(version, shortSha) {
  const names = assetNames(version, shortSha);
  return [
    names.archive,
    names.bundle,
    names.manifest,
    names.source,
    names.versions,
    names.checksums,
    names.publicKey,
  ];
}

export function checksumEntryNames(version, shortSha) {
  const names = assetNames(version, shortSha);
  return [names.archive, names.source, names.manifest, names.versions];
}

export function parseFlatEnv(text) {
  const out = {};
  for (const raw of String(text).split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: options.encoding ?? "utf8",
    cwd: options.cwd,
    env: options.env ?? process.env,
    input: options.input,
    maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  return result;
}

function mustRun(command, args, options = {}) {
  const result = run(command, args, options);
  if (result.status !== 0) {
    const stderr =
      typeof result.stderr === "string" ? result.stderr.trim() : String(result.stderr ?? "");
    throw new Error(`${command} ${args[0] ?? ""} failed (${result.status}): ${stderr.slice(0, 800)}`);
  }
  return result;
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function isSafeRelativePath(name) {
  if (typeof name !== "string" || name.length === 0) return false;
  if (name.startsWith("/") || name.includes("\\") || name.includes("\0")) return false;
  const trimmed = name.endsWith("/") ? name.slice(0, -1) : name;
  if (!trimmed) return false;
  const parts = trimmed.split("/");
  return !parts.some((part) => part === ".." || part === "." || part === "");
}

export function parseChecksumLines(text, expectedOrder, expectedCount = 4) {
  if (typeof text !== "string") throw new Error("SHA256SUMS is unreadable");
  const lines = text.replace(/\n$/, "").split("\n");
  if (lines.length !== expectedCount) {
    throw new Error(`SHA256SUMS must contain exactly ${expectedCount} entries, found ${lines.length}`);
  }
  const entries = lines.map((line, index) => {
    const match = /^([0-9a-f]{64}) {2}([^\s]+)$/.exec(line);
    if (!match) throw new Error(`SHA256SUMS line ${index + 1} is malformed`);
    const [, digest, name] = match;
    if (!isSafeRelativePath(name)) throw new Error(`SHA256SUMS line ${index + 1} has an unsafe name`);
    return { digest, name };
  });
  const names = entries.map((entry) => entry.name);
  if (JSON.stringify(names) !== JSON.stringify(expectedOrder)) {
    throw new Error(`SHA256SUMS order must be ${expectedOrder.join(", ")}; found ${names.join(", ")}`);
  }
  return entries;
}

export function writeChecksums(directory, version, shortSha) {
  const names = assetNames(version, shortSha);
  const order = checksumEntryNames(version, shortSha);
  for (const name of order) {
    const filePath = join(directory, name);
    if (!existsSync(filePath) || !statSync(filePath).isFile() || statSync(filePath).size === 0) {
      throw new Error(`cannot checksum missing or empty asset: ${name}`);
    }
  }
  const content = `${order.map((name) => `${sha256File(join(directory, name))}  ${name}`).join("\n")}\n`;
  writeFileSync(join(directory, names.checksums), content, "utf8");
  return parseChecksumLines(content, order);
}

export function verifyChecksums(directory, version, shortSha) {
  const names = assetNames(version, shortSha);
  const checksumPath = join(directory, names.checksums);
  if (!existsSync(checksumPath)) throw new Error(`missing checksum file: ${names.checksums}`);
  const entries = parseChecksumLines(
    readFileSync(checksumPath, "utf8"),
    checksumEntryNames(version, shortSha),
  );
  for (const entry of entries) {
    const filePath = join(directory, entry.name);
    if (!existsSync(filePath)) throw new Error(`missing checksummed file: ${entry.name}`);
    if (!statSync(filePath).isFile()) throw new Error(`checksummed path is not a file: ${entry.name}`);
    if (sha256File(filePath) !== entry.digest) throw new Error(`checksum mismatch for ${entry.name}`);
  }
  return entries;
}

export function assertExactAssets(directory, version, shortSha) {
  if (!existsSync(directory) || !statSync(directory).isDirectory()) {
    throw new Error(`asset directory does not exist: ${directory}`);
  }
  const actual = readdirSync(directory).sort();
  const expected = [...expectedAssetNames(version, shortSha)].sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`asset directory mismatch: expected [${expected.join(", ")}]; found [${actual.join(", ")}]`);
  }
  return expected;
}

function readTarListing(archivePath) {
  const namesResult = mustRun("tar", ["-tzf", archivePath]);
  const verboseResult = mustRun("tar", ["-tvzf", archivePath]);
  const names = namesResult.stdout.split("\n").filter((line) => line.length > 0);
  const verbose = verboseResult.stdout.split("\n").filter((line) => line.length > 0);
  if (names.length !== verbose.length) throw new Error("tar listing outputs disagree");
  return names.map((name, index) => ({ name, type: verbose[index][0] }));
}

export function inspectPluginArchive(archivePath, version) {
  const listing = readTarListing(archivePath);
  const names = new Set();
  for (const entry of listing) {
    if (!isSafeRelativePath(entry.name)) throw new Error(`plugin archive contains unsafe path: ${entry.name}`);
    if (!(entry.type === "-" || entry.type === "d")) {
      throw new Error(`plugin archive contains non-regular entry: ${entry.name}`);
    }
    if (entry.type === "-") names.add(entry.name);
  }
  const top = [...new Set([...names].map((name) => name.split("/")[0]))];
  if (JSON.stringify(top) !== JSON.stringify(["environment-plugin"])) {
    throw new Error("plugin archive must have top-level environment-plugin/ only");
  }
  for (const forbidden of [
    "environment-plugin/authorization/",
    "environment-plugin/contracts/",
    "environment-plugin/evidence/",
    "environment-plugin/bundle/",
    "environment-plugin/sandbox-hotfixes/",
    "environment-plugin/image/",
    "environment-plugin/node_modules/.bin/",
    "environment-plugin/.github/",
  ]) {
    for (const name of names) {
      if (name.startsWith(forbidden) || name.includes("/hotfix-") || name.endsWith("/vault.yml")) {
        throw new Error(`plugin archive contains forbidden path: ${name}`);
      }
    }
  }
  for (const required of [
    "environment-plugin/package.json",
    "environment-plugin/package-lock.json",
    "environment-plugin/plugin.manifest.json",
    "environment-plugin/src/index.js",
    "environment-plugin/scripts/verify-worker-load.mjs",
    "environment-plugin/LICENSE",
    "environment-plugin/NOTICE",
  ]) {
    if (!names.has(required)) throw new Error(`plugin archive is missing ${required}`);
  }
  const pkg = JSON.parse(mustRun("tar", ["-xOzf", archivePath, "environment-plugin/package.json"]).stdout);
  if (pkg.name !== "paperclip-podman-environment") throw new Error(`unexpected plugin package name: ${pkg.name}`);
  if (pkg.version !== version) throw new Error(`plugin archive version ${pkg.version} does not match ${version}`);
  const tempRoot = mkdtempSync(join(tmpdir(), "adapter-plugin-scan-"));
  try {
    mustRun("tar", ["-xzf", archivePath, "-C", tempRoot]);
    const files = [...names].map((name) => name.replace(/^environment-plugin\//, ""));
    const findings = scanFiles(join(tempRoot, "environment-plugin"), files);
    if (findings.length > 0) {
      throw new Error(`plugin archive failed source scan: ${findings.map((f) => `${f.path}(${f.rule})`).join(", ")}`);
    }
    mustRun("node", [join(tempRoot, "environment-plugin/scripts/verify-worker-load.mjs"), join(tempRoot, "environment-plugin")]);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
  return { files: [...names].sort() };
}

export function buildPluginArchive({ repoRoot, version, outDir }) {
  const tempA = mkdtempSync(join(tmpdir(), "adapter-plugin-a-"));
  const tempB = mkdtempSync(join(tmpdir(), "adapter-plugin-b-"));
  try {
    const archiveName = assetNames(version, "000000000000").archive;
    mustRun("bash", ["environment-plugin/scripts/build-bundle.sh"], {
      cwd: repoRoot,
      env: { ...process.env, OUT_DIR: tempA },
    });
    mustRun("bash", ["environment-plugin/scripts/build-bundle.sh"], {
      cwd: repoRoot,
      env: { ...process.env, OUT_DIR: tempB },
    });
    const hashA = sha256File(join(tempA, archiveName));
    const hashB = sha256File(join(tempB, archiveName));
    if (hashA !== hashB) throw new Error(`plugin archive is not reproducible: ${hashA} != ${hashB}`);
    mkdirSync(outDir, { recursive: true });
    const destination = join(outDir, archiveName);
    copyFileSync(join(tempA, archiveName), destination);
    inspectPluginArchive(destination, version);
    return { path: destination, sha256: hashA };
  } finally {
    rmSync(tempA, { recursive: true, force: true });
    rmSync(tempB, { recursive: true, force: true });
  }
}

const SOURCE_FORBIDDEN_SEGMENTS = new Set([
  ".git",
  "node_modules",
  "dist",
  "out",
  "evidence",
  "sandbox-hotfixes",
  "host-readiness",
  "coverage",
]);

export function inspectSourceArchive(archivePath, { repoRoot, sourceSha, shortSha }) {
  const prefix = `paperclip-podman-adapter-source-${shortSha}`;
  const listing = readTarListing(archivePath);
  const files = [];
  for (const entry of listing) {
    if (!isSafeRelativePath(entry.name)) throw new Error(`source archive contains unsafe path: ${entry.name}`);
    if (!entry.name.startsWith(`${prefix}/`)) {
      throw new Error(`source archive entry is outside the single root prefix: ${entry.name}`);
    }
    if (entry.type === "d") continue;
    if (entry.type !== "-") throw new Error(`source archive contains non-regular entry: ${entry.name}`);
    const rel = entry.name.slice(prefix.length + 1);
    if (rel.split("/").some((seg) => SOURCE_FORBIDDEN_SEGMENTS.has(seg))) {
      throw new Error(`source archive contains forbidden path: ${rel}`);
    }
    files.push(rel);
  }
  if (files.length === 0) throw new Error("source archive is empty");
  const tracked = mustRun("git", ["-C", repoRoot, "ls-tree", "-r", "--name-only", "-z", sourceSha])
    .stdout.split("\0")
    .filter(Boolean)
    .sort();
  const archiveSorted = [...files].sort();
  if (JSON.stringify(tracked) !== JSON.stringify(archiveSorted)) {
    const missing = tracked.filter((entry) => !archiveSorted.includes(entry));
    const extra = archiveSorted.filter((entry) => !tracked.includes(entry));
    throw new Error(
      `source archive inventory differs from tracked tree (missing: ${missing.slice(0, 5).join(", ") || "none"}; extra: ${extra.slice(0, 5).join(", ") || "none"})`,
    );
  }
  for (const required of [ADAPTER_KEY_PATH, HELPER_KEY_PATH]) {
    if (!archiveSorted.includes(required)) throw new Error(`source archive is missing tracked ${required}`);
  }
  const tempRoot = mkdtempSync(join(tmpdir(), "adapter-source-scan-"));
  try {
    mustRun("tar", ["-xzf", archivePath, "-C", tempRoot]);
    const findings = scanFiles(join(tempRoot, prefix), files);
    if (findings.length > 0) {
      throw new Error(`source archive failed source scan: ${findings.map((f) => `${f.path}(${f.rule})`).join(", ")}`);
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
  return { files: archiveSorted };
}

export function buildSourceArchive({ repoRoot, sourceSha, shortSha, outDir }) {
  const prefix = `paperclip-podman-adapter-source-${shortSha}`;
  const make = () => {
    const tarResult = mustRun("git", ["-C", repoRoot, "archive", "--format=tar", `--prefix=${prefix}/`, sourceSha], {
      encoding: "buffer",
    });
    return Buffer.from(
      mustRun("gzip", ["-n", "-9", "-c"], { encoding: "buffer", input: tarResult.stdout }).stdout,
    );
  };
  const first = make();
  const second = make();
  if (!first.equals(second)) throw new Error("source archive is not byte-reproducible across two builds");
  mkdirSync(outDir, { recursive: true });
  const destination = join(outDir, `${prefix}.tar.gz`);
  writeFileSync(destination, first);
  inspectSourceArchive(destination, { repoRoot, sourceSha, shortSha });
  return { path: destination, sha256: createHash("sha256").update(first).digest("hex") };
}

export function verifyTrackedKey(repoRoot, relPath, expectedSha) {
  const filePath = join(repoRoot, relPath);
  if (!existsSync(filePath)) throw new Error(`tracked verification key missing: ${relPath}`);
  const digest = sha256File(filePath);
  if (digest !== expectedSha) {
    throw new Error(`tracked key ${relPath} digest ${digest} does not match recorded ${expectedSha}`);
  }
  return { path: filePath, digest };
}

export function validateLockFreshness(repoRoot) {
  const pins = parseFlatEnv(readFileSync(join(repoRoot, "image/pins.env"), "utf8"));
  const lock = parseFlatEnv(readFileSync(join(repoRoot, "image/build.lock"), "utf8"));
  const toolsManifestPath = join(repoRoot, "image/tools.json");
  if (!existsSync(toolsManifestPath)) throw new Error("missing image/tools.json runtime tool manifest");
  const toolsManifestText = readFileSync(toolsManifestPath, "utf8");
  let toolsManifest;
  try {
    toolsManifest = JSON.parse(toolsManifestText);
  } catch (error) {
    throw new Error(`image/tools.json is not valid JSON: ${error.message}`);
  }
  validateManifest(toolsManifest);
  const toolsManifestSha256 = createHash("sha256").update(toolsManifestText).digest("hex");
  if (lock.tools_manifest_sha256 !== toolsManifestSha256) {
    throw new Error(
      `stale lock: build.lock tools_manifest_sha256=${lock.tools_manifest_sha256} != image/tools.json ${toolsManifestSha256}`,
    );
  }
  for (const tool of toolsManifest.tools) {
    const key = tool.name.replace(/[^a-z0-9]/g, "_");
    for (const [suffix, value] of [
      ["version", tool.version],
      ["source_repository", tool.source_repository],
      ["source_url", tool.source_url],
      ["sha256", tool.sha256],
      ["install_path", tool.install_path],
      ["version_check", tool.version_check],
    ]) {
      const lockKey = `tool_${key}_${suffix}`;
      if (lock[lockKey] !== value) {
        throw new Error(`stale lock: build.lock ${lockKey}=${lock[lockKey]} != image/tools.json ${value}`);
      }
    }
  }
  const configSrc = readFileSync(join(repoRoot, "environment-plugin/src/config.js"), "utf8");
  const configDigest = configSrc.match(/export const PINNED_IMAGE_DIGEST =\s*\n?\s*"(sha256:[0-9a-f]{64})";/)?.[1];
  const helperKey = verifyTrackedKey(repoRoot, HELPER_KEY_PATH, TRACKED_HELPER_KEY_SHA256);
  verifyTrackedKey(repoRoot, ADAPTER_KEY_PATH, TRACKED_ADAPTER_KEY_SHA256);
  for (const [lockKey, pinKey] of [
    ["helper_version", "HELPER_VERSION"],
    ["helper_tarball_sha256", "HELPER_TARBALL_SHA256"],
    ["helper_source_commit", "HELPER_SOURCE_COMMIT"],
    ["helper_provenance_bundle_sha256", "HELPER_PROVENANCE_BUNDLE_SHA256"],
    ["helper_provenance_identity", "HELPER_PROVENANCE_IDENTITY"],
  ]) {
    if (!pins[pinKey] || lock[lockKey] !== pins[pinKey]) {
      throw new Error(`stale lock: build.lock ${lockKey}=${lock[lockKey]} != pins.env ${pinKey}=${pins[pinKey]}`);
    }
  }
  const expectedIdentity = `key:release/cosign.pub@sha256:${helperKey.digest}`;
  if (pins.HELPER_PROVENANCE_IDENTITY !== expectedIdentity) {
    throw new Error(
      `stale helper key identity: ${pins.HELPER_PROVENANCE_IDENTITY} != ${expectedIdentity}`,
    );
  }
  const canonicalHelperUrl = `https://github.com/reytech-foundry/keycloak-mcp-helper/releases/download/v${pins.HELPER_VERSION}/keycloak-mcp-helper-${pins.HELPER_VERSION}.tgz`;
  if (pins.HELPER_TARBALL_URL !== canonicalHelperUrl) {
    throw new Error(`helper URL is not the canonical release URL: ${pins.HELPER_TARBALL_URL}`);
  }
  for (const [label, value, re] of [
    ["helper tarball sha256", pins.HELPER_TARBALL_SHA256, /^[0-9a-f]{64}$/],
    ["helper source commit", pins.HELPER_SOURCE_COMMIT, /^[0-9a-f]{40}$/],
    ["helper bundle sha256", pins.HELPER_PROVENANCE_BUNDLE_SHA256, /^[0-9a-f]{64}$/],
    ["helper inventory sha256", lock.installed_helper_inventory_sha256, /^[0-9a-f]{64}$/],
    ["image digest", lock.digest, /^sha256:[0-9a-f]{64}$/],
    ["image installed inventory sha256", lock.installed_inventory_sha256, /^[0-9a-f]{64}$/],
  ]) {
    if (!re.test(value ?? "")) throw new Error(`invalid ${label}: ${value}`);
  }
  if (lock.digest !== configDigest) {
    throw new Error(`build.lock digest ${lock.digest} != plugin pin ${configDigest}`);
  }
  if (lock.image !== `${pins.IMAGE_REPO}:v${pins.IMAGE_VERSION}`) {
    throw new Error(`build.lock image ${lock.image} != ${pins.IMAGE_REPO}:v${pins.IMAGE_VERSION}`);
  }
  return { pins, lock, helperKey, imageDigest: lock.digest };
}

export function assertReleaseState({ repoRoot, version, tag, sourceSha, shortSha }) {
  if (tag !== `v${version}`) throw new Error(`tag ${tag} does not match version ${version}`);
  for (const [label, file, get] of [
    ["environment-plugin/package.json", "environment-plugin/package.json", (v) => v.version],
    ["environment-plugin/plugin.manifest.json", "environment-plugin/plugin.manifest.json", (v) => v.version],
    ["environment-plugin/package-lock.json top-level", "environment-plugin/package-lock.json", (v) => v.version],
    ["environment-plugin/package-lock.json root package", "environment-plugin/package-lock.json", (v) => v.packages[""].version],
  ]) {
    const json = JSON.parse(readFileSync(join(repoRoot, file), "utf8"));
    if (get(json) !== version) throw new Error(`${label} version ${get(json)} does not match ${version}`);
  }
  const pins = parseFlatEnv(readFileSync(join(repoRoot, "image/pins.env"), "utf8"));
  if (pins.IMAGE_VERSION !== version) throw new Error(`image/pins.env IMAGE_VERSION ${pins.IMAGE_VERSION} != ${version}`);
  const changelog = readFileSync(join(repoRoot, "CHANGELOG.md"), "utf8");
  const escaped = version.replaceAll(".", "\\.");
  if (!new RegExp(`^## \\[?${escaped}\\]?([\\s(]|$)`, "m").test(changelog)) {
    throw new Error(`CHANGELOG.md has no heading for version ${version}`);
  }
  const fresh = validateLockFreshness(repoRoot);
  if (!/^[0-9a-f]{40}$/.test(sourceSha)) throw new Error(`invalid source commit ${sourceSha}`);
  if (shortShaOf(sourceSha) !== shortSha) throw new Error(`short SHA ${shortSha} does not match ${sourceSha}`);
  return fresh;
}

export function renderVersionsTxt({
  sourceSha,
  shortSha,
  version,
  pluginArchiveSha256,
  lockfileSha256,
  imageRef,
  imageDigest,
  imagePlatform,
  lock,
  pins,
  manifestFields,
  buildTools,
  sourceArchiveSha256,
}) {
  const lines = [
    `source_commit=${sourceSha}`,
    `source_short_sha=${shortSha}`,
    `plugin_name=paperclip-podman-environment`,
    `plugin_id=${manifestFields.pluginId}`,
    `driver_key=${manifestFields.driverKey}`,
    `plugin_version=${version}`,
    `plugin_archive=paperclip-podman-environment-${version}.tar.gz`,
    `plugin_archive_sha256=${pluginArchiveSha256}`,
    `plugin_lockfile_sha256=${lockfileSha256}`,
    `source_archive_sha256=${sourceArchiveSha256}`,
    `runtime_image_repository=${pins.IMAGE_REPO}`,
    `runtime_image_tag=v${version}`,
    `runtime_image_ref=${imageRef}`,
    `runtime_image_digest=${imageDigest}`,
    `runtime_image_platform=${imagePlatform}`,
    `runtime_image_installed_inventory_sha256=${lock.installed_inventory_sha256}`,
    `helper_version=${lock.helper_version}`,
    `helper_tarball_url=${lock.helper_tarball_url}`,
    `helper_tarball_sha256=${lock.helper_tarball_sha256}`,
    `helper_source_commit=${lock.helper_source_commit}`,
    `helper_provenance_bundle_sha256=${lock.helper_provenance_bundle_sha256}`,
    `helper_provenance_identity=${lock.helper_provenance_identity}`,
    `helper_installed_inventory_sha256=${lock.installed_helper_inventory_sha256}`,
    `opencode_version=${lock.opencode_version}`,
    `minimum_host_version=${manifestFields.minimumHostVersion}`,
    `plugin_sdk=${manifestFields.pluginSdk}`,
    `network_profiles=none,restricted_egress`,
    `supported_platform=ubuntu-24.04-amd64`,
    `source_date_epoch=${pins.SOURCE_DATE_EPOCH}`,
    `build_node_version=${buildTools.node}`,
    `build_cosign_version=${buildTools.cosign}`,
    `build_syft_version=${buildTools.syft}`,
  ];
  return `${lines.join("\n")}\n`;
}

export function applyPackageAndMetadata({
  repoRoot,
  outDir,
  version,
  sourceSha,
  shortSha,
  imageDigest,
  imageRef,
  imageSbomSha256,
  imageProvenanceUrl,
  imageWorkflowRunUrl,
  buildTools,
}) {
  const names = assetNames(version, shortSha);
  mkdirSync(outDir, { recursive: true });
  const plugin = buildPluginArchive({ repoRoot, version, outDir });
  const source = buildSourceArchive({ repoRoot, sourceSha, shortSha, outDir });
  const adapterKey = verifyTrackedKey(repoRoot, ADAPTER_KEY_PATH, TRACKED_ADAPTER_KEY_SHA256);
  copyFileSync(adapterKey.path, join(outDir, names.publicKey));
  if (sha256File(join(outDir, names.publicKey)) !== TRACKED_ADAPTER_KEY_SHA256) {
    throw new Error("copied adapter public key does not match tracked key identity");
  }
  const fresh = validateLockFreshness(repoRoot);
  const { lock, pins } = fresh;
  if (imageDigest !== lock.digest) {
    throw new Error(`release image digest ${imageDigest} does not match reviewed build.lock ${lock.digest}`);
  }
  const expectedRef = `${pins.IMAGE_REPO}@${imageDigest}`;
  if (imageRef && imageRef !== expectedRef) throw new Error(`image ref ${imageRef} != ${expectedRef}`);
  const pkg = JSON.parse(readFileSync(join(repoRoot, "environment-plugin/package.json"), "utf8"));
  const manifest = JSON.parse(readFileSync(join(repoRoot, "environment-plugin/plugin.manifest.json"), "utf8"));
  const pluginLock = JSON.parse(readFileSync(join(repoRoot, "environment-plugin/package-lock.json"), "utf8"));
  const manifestFields = {
    pluginId: manifest.id,
    driverKey: manifest.environmentDrivers[0].driverKey,
    minimumHostVersion: manifest.minimumHostVersion,
    pluginSdk: pkg.peerDependencies["@paperclipai/plugin-sdk"],
  };
  const lockfileSha256 = sha256File(join(repoRoot, "environment-plugin/package-lock.json"));
  const versionsText = renderVersionsTxt({
    sourceSha,
    shortSha,
    version,
    pluginArchiveSha256: plugin.sha256,
    lockfileSha256,
    imageRef: expectedRef,
    imageDigest,
    imagePlatform: lock.platform,
    lock,
    pins,
    manifestFields,
    buildTools,
    sourceArchiveSha256: source.sha256,
  });
  writeFileSync(join(outDir, names.versions), versionsText, "utf8");
  const out = {
    schemaVersion: 1,
    plugin: {
      name: pkg.name,
      version: pkg.version,
      pluginId: manifestFields.pluginId,
      driverKey: manifestFields.driverKey,
      archive: names.archive,
      archiveSha256: plugin.sha256,
      lockfileSha256,
    },
    source: {
      commit: sourceSha,
      shortSha,
      archive: names.source,
      archiveSha256: source.sha256,
    },
    runtimeImage: {
      repository: pins.IMAGE_REPO,
      tag: `v${version}`,
      reference: expectedRef,
      digest: imageDigest,
      platform: lock.platform,
      installedInventorySha256: lock.installed_inventory_sha256,
      helperInventorySha256: lock.installed_helper_inventory_sha256,
      sbomFormat: "cyclonedx-json",
      sbomSha256: imageSbomSha256 || null,
      provenanceIdentity:
        `key:${ADAPTER_KEY_PATH}@sha256:${TRACKED_ADAPTER_KEY_SHA256}`,
      provenanceAttestationUrl: imageProvenanceUrl || null,
      imageWorkflowRunUrl: imageWorkflowRunUrl || null,
    },
    helper: {
      version: lock.helper_version,
      tarballUrl: lock.helper_tarball_url,
      tarballSha256: lock.helper_tarball_sha256,
      sourceCommit: lock.helper_source_commit,
      provenanceBundleSha256: lock.helper_provenance_bundle_sha256,
      provenanceIdentity: lock.helper_provenance_identity,
      installedInventorySha256: lock.installed_helper_inventory_sha256,
    },
    opencode: { version: lock.opencode_version },
    sdk: {
      pluginSdk: manifestFields.pluginSdk,
      minimumHostVersion: manifestFields.minimumHostVersion,
      devDependencies: pluginLock.packages[""].devDependencies,
    },
    supportedPlatform: {
      os: "ubuntu-24.04",
      arch: "amd64",
      ociPlatform: lock.platform,
      runtime: "rootless Podman with crun, cgroup v2, subuid/subgid",
    },
    networkProfiles: ["none", "restricted_egress"],
    buildTools: {
      node: buildTools.node,
      cosign: buildTools.cosign,
      syft: buildTools.syft,
    },
    sourceCommit: sourceSha,
    sourceDateEpoch: pins.SOURCE_DATE_EPOCH,
  };
  writeFileSync(join(outDir, names.manifest), `${JSON.stringify(out, null, 2)}\n`, "utf8");
  return { plugin, source, keyDigest: adapterKey.digest, lock, pins };
}

export function validateDraftRelease(raw, { tag, sourceSha, expectedAssets = null }) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("release lookup did not return a release object");
  }
  if (raw.tag_name !== tag) throw new Error(`draft release tag ${raw.tag_name} does not match ${tag}`);
  if (raw.draft !== true) throw new Error(`release ${tag} is not an unpublished draft`);
  if (raw.prerelease === true) throw new Error(`draft release ${tag} is marked prerelease`);
  if (raw.target_commitish !== sourceSha) {
    throw new Error(`draft release target ${raw.target_commitish} does not match source commit ${sourceSha}`);
  }
  const assets = Array.isArray(raw.assets) ? raw.assets : [];
  if (expectedAssets === null) {
    if (assets.length !== 0) {
      throw new Error(`draft release ${tag} already has ${assets.length} asset(s); refusing to overwrite`);
    }
  } else {
    const actual = assets.map((a) => a.name).sort();
    const expected = [...expectedAssets].sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      throw new Error(`draft release asset inventory mismatch: expected ${expected.join(", ")}; found ${actual.join(", ")}`);
    }
    for (const asset of assets) {
      if (!(typeof asset.size === "number" && asset.size > 0)) throw new Error(`draft asset ${asset.name} has no uploaded bytes`);
      if (asset.state !== undefined && asset.state !== "uploaded") throw new Error(`draft asset ${asset.name} is not uploaded`);
    }
    if (typeof raw.body !== "string" || !raw.body.includes("## Release automation metadata")) {
      throw new Error("draft release body is missing release automation metadata");
    }
  }
  return { id: raw.id, url: raw.html_url ?? raw.url, body: typeof raw.body === "string" ? raw.body : "", assets };
}

export function selectDraftRelease(releases, options) {
  if (!Array.isArray(releases)) throw new Error("release listing is not an array");
  const matching = releases.filter((release) => release && release.tag_name === options.tag);
  if (matching.length !== 1) throw new Error(`expected exactly one release for tag ${options.tag}, found ${matching.length}`);
  return validateDraftRelease(matching[0], options);
}

export function renderReleaseNotes({
  baseBody,
  version,
  sourceSha,
  shortSha,
  nodeVersion,
  repo,
  tag,
  workflowRunUrl,
  imageWorkflowRunUrl,
  attestationUrl,
  imageDigest,
  imageRef,
  imageSbomSha256,
  adapterKeyFingerprint,
  helperKeyFingerprint,
  assetDigests,
}) {
  const names = assetNames(version, shortSha);
  const base = (baseBody ?? "").trim();
  const lines = [];
  lines.push(base.length > 0 ? base : `# paperclip-podman-adapter ${version}`);
  lines.push(
    "",
    "---",
    "",
    "## Release automation metadata",
    "",
    `- Plugin: \`paperclip-podman-environment\` \`${version}\``,
    `- Source commit: \`${sourceSha}\` (\`${shortSha}\`)`,
    `- Runtime: Node.js \`${nodeVersion}\` (ESM; engine >= 24)`,
    "- Compatibility: minimum stock Paperclip host and plugin SDK \`2026.1214.0\`; supported platform Ubuntu 24.04 amd64 with rootless Podman/crun, cgroup v2, subuid/subgid; network profiles \`none\` and \`restricted_egress\`. Hosted build evidence is not live-host compatibility evidence; disposable-host qualification remains a separate gate.",
    `- Runtime image: \`${imageRef}\``,
    `- Runtime image immutable digest: \`${imageDigest}\``,
    `- Runtime image SBOM (CycloneDX JSON, SHA-256): \`${imageSbomSha256 || "(pending)"}\`; attestation and signature are attached to the GHCR digest.`,
    `- Adapter verification key: \`${ADAPTER_KEY_PATH}\` (SHA-256 \`${adapterKeyFingerprint}\`)`,
    `- Helper verification key: \`${HELPER_KEY_PATH}\` (SHA-256 \`${helperKeyFingerprint}\`)`,
    `- Plugin signature bundle: \`${names.bundle}\` (key-based Cosign, no transparency log)`,
    `- Checksums: https://github.com/${repo}/releases/download/${tag}/${names.checksums}`,
    `- Build provenance attestation: ${attestationUrl || "(pending)"}`,
    `- Release workflow run: ${workflowRunUrl}`,
    `- Runtime image workflow run: ${imageWorkflowRunUrl || "(pending)"}`,
    "- Qualification status: Hosted checks verified plugin archive reproducibility, source archive reproducibility, helper-lock freshness, image digest equality across build lock/registry/manifest/versions/plugin pin, key-based plugin signature, image signature and SBOM/SLSA attestations, build provenance, four-line checksums, and authenticated draft readback. Remaining gates: independent security/readiness review, disposable-host integrated qualification, and a fresh human publication approval. This draft is unpublished and no visibility change has occurred.",
    "",
    "### Verify the candidate plugin archive",
    "",
    "```sh",
    "sha256sum -c SHA256SUMS",
    `cosign verify-blob --key release/paperclip-podman-adapter-cosign.pub --bundle ${names.bundle} --insecure-ignore-tlog=true paperclip-podman-environment-${version}.tar.gz`,
    `cosign verify --key release/paperclip-podman-adapter-cosign.pub --insecure-ignore-tlog=true ${imageRef}`,
    `gh attestation verify oci://${imageRef} --repo ${repo}`,
    "```",
    "",
    "### Asset digests",
    "",
    "| Asset | SHA-256 |",
    "|---|---|",
  );
  for (const [name, digest] of Object.entries(assetDigests)) lines.push(`| \`${name}\` | \`${digest}\` |`);
  lines.push(
    "",
    "_Release notes are generated by the release workflow from the verified assets and recorded as this draft's body; they are not an uploaded release asset._",
    "",
  );
  return lines.join("\n");
}

export function writeReleaseNotes({
  outDir,
  notesFile,
  baseBody,
  version,
  shortSha,
  sourceSha,
  nodeVersion,
  repo,
  tag,
  workflowRunUrl,
  imageWorkflowRunUrl,
  attestationUrl,
  imageDigest,
  imageRef,
  imageSbomSha256,
  adapterKeyFingerprint,
  helperKeyFingerprint,
}) {
  const names = assetNames(version, shortSha);
  const digestNames = [
    names.archive,
    names.bundle,
    names.manifest,
    names.source,
    names.versions,
    names.checksums,
    names.publicKey,
  ];
  const assetDigests = {};
  for (const name of digestNames) {
    const filePath = join(outDir, name);
    if (!existsSync(filePath)) throw new Error(`missing asset for release notes: ${name}`);
    assetDigests[name] = sha256File(filePath);
  }
  if (!notesFile) throw new Error("missing release notes output path");
  const content = renderReleaseNotes({
    baseBody, version, sourceSha, shortSha, nodeVersion, repo, tag, workflowRunUrl,
    imageWorkflowRunUrl, attestationUrl, imageDigest, imageRef, imageSbomSha256,
    adapterKeyFingerprint, helperKeyFingerprint, assetDigests,
  });
  mkdirSync(dirname(notesFile), { recursive: true });
  writeFileSync(notesFile, content, "utf8");
  assertExactAssets(outDir, version, shortSha);
  return content;
}

export function assertReadbackMatches({ outDir, readbackDir, version, shortSha }) {
  const expected = assertExactAssets(outDir, version, shortSha);
  const actualReadback = assertExactAssets(readbackDir, version, shortSha);
  for (const name of expected) {
    const local = join(outDir, name);
    const downloaded = join(readbackDir, name);
    if (statSync(local).size !== statSync(downloaded).size) throw new Error(`readback byte length differs for ${name}`);
    if (sha256File(local) !== sha256File(downloaded)) throw new Error(`readback checksum differs for ${name}`);
  }
  return actualReadback;
}

export function ephemeralPublicKeyPem() {
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  return publicKey.export({ type: "spki", format: "pem" });
}

export function runCosignVerify({ cosign, key, bundle, blob }) {
  return run(cosign, ["verify-blob", "--key", key, "--bundle", bundle, "--insecure-ignore-tlog=true", blob]);
}

function verifyKeySignature({ cosign, keyPath, keyDigest, expectedDigest, bundle, blob, label }) {
  if (sha256File(keyPath) !== expectedDigest) throw new Error(`${label} verification key digest changed`);
  const positive = runCosignVerify({ cosign, key: keyPath, bundle, blob });
  if (positive.status !== 0) throw new Error(`${label} signature verification failed: ${String(positive.stderr).slice(0, 500)}`);
  const tempRoot = mkdtempSync(join(tmpdir(), "adapter-negative-"));
  try {
    const tampered = join(tempRoot, "tampered");
    copyFileSync(blob, tampered);
    appendFileSync(tampered, "tampered\n");
    if (runCosignVerify({ cosign, key: keyPath, bundle, blob: tampered }).status === 0) {
      throw new Error(`${label} tampered artifact unexpectedly verified`);
    }
    const wrongKey = join(tempRoot, "wrong.pub");
    writeFileSync(wrongKey, ephemeralPublicKeyPem(), "utf8");
    if (runCosignVerify({ cosign, key: wrongKey, bundle, blob }).status === 0) {
      throw new Error(`${label} signature unexpectedly verified with a wrong key`);
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
  return keyDigest;
}

export function verifyProvenance({ repo, files, signerWorkflow }) {
  for (const file of files) {
    const result = run("gh", ["attestation", "verify", file, "--repo", repo, "--signer-workflow", signerWorkflow]);
    if (result.status !== 0) {
      throw new Error(`provenance verification failed for ${file}: ${String(result.stderr || result.stdout).slice(0, 500)}`);
    }
  }
}

export function verifyReleaseAssets({
  cosign,
  outDir,
  notesFile,
  readbackDir = null,
  repoRoot,
  version,
  shortSha,
  repo,
  imageDigest,
  verifyProvenanceEnabled = true,
}) {
  const names = assetNames(version, shortSha);
  assertExactAssets(outDir, version, shortSha);
  verifyChecksums(outDir, version, shortSha);
  const fresh = validateLockFreshness(repoRoot);
  if (fresh.imageDigest !== imageDigest) throw new Error(`build.lock digest ${fresh.imageDigest} != release image ${imageDigest}`);
  const trackedKey = join(repoRoot, ADAPTER_KEY_PATH);
  const copiedKey = join(outDir, names.publicKey);
  if (!readFileSync(trackedKey).equals(readFileSync(copiedKey))) {
    throw new Error("adapter public key asset is not a byte-for-byte copy of tracked key");
  }
  const keyFingerprint = verifyKeySignature({
    cosign, keyPath: trackedKey, keyDigest: TRACKED_ADAPTER_KEY_SHA256, expectedDigest: TRACKED_ADAPTER_KEY_SHA256,
    bundle: join(outDir, names.bundle), blob: join(outDir, names.archive), label: "plugin",
  });
  const manifest = JSON.parse(readFileSync(join(outDir, names.manifest), "utf8"));
  const versions = parseFlatEnv(readFileSync(join(outDir, names.versions), "utf8"));
  if (manifest.runtimeImage.digest !== imageDigest || versions.runtime_image_digest !== imageDigest) {
    throw new Error("manifest/versions image digest does not match release image digest");
  }
  if (manifest.runtimeImage.reference !== `${manifest.runtimeImage.repository}@${imageDigest}`) {
    throw new Error("manifest runtime image reference does not use the immutable digest");
  }
  if (versions.helper_version !== fresh.lock.helper_version || manifest.helper.version !== fresh.lock.helper_version ||
      versions.helper_tarball_sha256 !== fresh.lock.helper_tarball_sha256 ||
      manifest.helper.tarballSha256 !== fresh.lock.helper_tarball_sha256 ||
      versions.helper_source_commit !== fresh.lock.helper_source_commit ||
      manifest.helper.sourceCommit !== fresh.lock.helper_source_commit ||
      versions.helper_provenance_bundle_sha256 !== fresh.lock.helper_provenance_bundle_sha256 ||
      manifest.helper.provenanceBundleSha256 !== fresh.lock.helper_provenance_bundle_sha256 ||
      manifest.helper.provenanceIdentity !== `key:release/cosign.pub@sha256:${TRACKED_HELPER_KEY_SHA256}`) {
    throw new Error("manifest or versions helper material is stale or disagrees with the reviewed lock");
  }
  if (manifest.plugin.archiveSha256 !== sha256File(join(outDir, names.archive))) {
    throw new Error("manifest plugin archive digest does not match actual archive");
  }
  if (manifest.source.archiveSha256 !== sha256File(join(outDir, names.source))) {
    throw new Error("manifest source archive digest does not match actual archive");
  }
  if (!notesFile) throw new Error("missing release notes path");
  const notes = readFileSync(notesFile, "utf8");
  for (const required of [
    "## Release automation metadata",
    "Runtime image immutable digest:",
    "Helper verification key:",
    "Qualification status:",
    "### Asset digests",
  ]) {
    if (!notes.includes(required)) throw new Error(`release notes missing ${required}`);
  }
  const provenanceFiles = [
    join(outDir, names.archive),
    join(outDir, names.source),
    join(outDir, names.manifest),
    join(outDir, names.versions),
  ];
  if (readbackDir) {
    assertReadbackMatches({ outDir, readbackDir, version, shortSha });
    verifyChecksums(readbackDir, version, shortSha);
    if (runCosignVerify({
      cosign, key: trackedKey, bundle: join(readbackDir, names.bundle), blob: join(readbackDir, names.archive),
    }).status !== 0) throw new Error("readback plugin archive failed tracked-key signature verification");
    provenanceFiles.push(
      join(readbackDir, names.archive),
      join(readbackDir, names.source),
      join(readbackDir, names.manifest),
      join(readbackDir, names.versions),
    );
  }
  if (verifyProvenanceEnabled) {
    verifyProvenance({ repo, files: provenanceFiles, signerWorkflow: `${repo}/.github/workflows/release.yml` });
  }
  return { keyFingerprint, helperKeyFingerprint: TRACKED_HELPER_KEY_SHA256, checkedProvenance: verifyProvenanceEnabled ? provenanceFiles.length : 0 };
}

export function computeHelperInventoryHash(tarballPath) {
  const listing = mustRun("tar", ["-tzf", tarballPath]).stdout.split("\n").filter(Boolean);
  const files = [];
  for (const entry of listing) {
    const trimmed = entry.endsWith("/") ? entry.slice(0, -1) : entry;
    if (!trimmed.startsWith("package/")) throw new Error(`helper tarball entry outside package/: ${entry}`);
    const rel = trimmed.slice("package/".length);
    if (!rel) continue;
    if (!isSafeRelativePath(rel)) throw new Error(`helper tarball contains unsafe path: ${entry}`);
    if (entry.endsWith("/")) continue;
    files.push(`/opt/keycloak-mcp-helper/${rel}`);
  }
  files.sort();
  if (files.length === 0) throw new Error("helper tarball is empty");
  const hash = createHash("sha256").update(`${files.join("\n")}\n`).digest("hex");
  return { files, hash };
}

export function verifyHelperRelease({
  directory,
  repoRoot,
  repo,
  tag,
  version,
  sourceSha,
  verifyProvenanceEnabled = true,
}) {
  const shortSha = shortShaOf(sourceSha).slice(0, 12);
  const tarball = `keycloak-mcp-helper-${version}.tgz`;
  const bundle = `${tarball}.sigstore.json`;
  const source = `keycloak-mcp-helper-source-${shortSha}.tar.gz`;
  const expected = [tarball, bundle, source, "SHA256SUMS", "RELEASE-NOTES.md", "cosign-release.pub"].sort();
  const actual = readdirSync(directory).sort();
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`helper release asset mismatch: expected [${expected.join(", ")}]; found [${actual.join(", ")}]`);
  }
  const entries = parseChecksumLines(readFileSync(join(directory, "SHA256SUMS"), "utf8"), [tarball, source, bundle], 3);
  for (const entry of entries) {
    if (sha256File(join(directory, entry.name)) !== entry.digest) throw new Error(`helper checksum mismatch for ${entry.name}`);
  }
  const notes = readFileSync(join(directory, "RELEASE-NOTES.md"), "utf8");
  const sourceMatch = notes.match(/- Source commit: `([0-9a-f]{40})`/);
  if (!sourceMatch || sourceMatch[1] !== sourceSha) throw new Error("helper release notes source commit does not match resolved tag commit");
  for (const required of ["## Release automation metadata", "Build provenance attestation:", "### Asset digests"]) {
    if (!notes.includes(required)) throw new Error(`helper RELEASE-NOTES.md missing ${required}`);
  }
  const helperKeyPath = join(repoRoot, HELPER_KEY_PATH);
  if (!readFileSync(helperKeyPath).equals(readFileSync(join(directory, "cosign-release.pub")))) {
    throw new Error("helper release cosign-release.pub is not a byte-for-byte copy of tracked helper key");
  }
  verifyKeySignature({
    cosign: process.env.COSIGN_BIN || "cosign",
    keyPath: helperKeyPath,
    keyDigest: TRACKED_HELPER_KEY_SHA256,
    expectedDigest: TRACKED_HELPER_KEY_SHA256,
    bundle: join(directory, bundle),
    blob: join(directory, tarball),
    label: "helper",
  });
  if (verifyProvenanceEnabled) {
    verifyProvenance({
      repo,
      files: [join(directory, tarball), join(directory, source)],
      signerWorkflow: `${repo}/.github/workflows/release.yml`,
    });
  }
  const inventory = computeHelperInventoryHash(join(directory, tarball));
  const tarballSha = sha256File(join(directory, tarball));
  const sourceSha256 = sha256File(join(directory, source));
  const bundleSha = sha256File(join(directory, bundle));
  const notesSha = sha256File(join(directory, "RELEASE-NOTES.md"));
  const sumsSha = sha256File(join(directory, "SHA256SUMS"));
  return {
    tag,
    version,
    versionTag: `v${version}`,
    sourceCommit: sourceSha,
    sourceShortSha: shortSha,
    tarballName: tarball,
    tarballUrl: `https://github.com/${repo}/releases/download/${tag}/${tarball}`,
    tarballSha256: tarballSha,
    sourceArchive: source,
    sourceArchiveSha256: sourceSha256,
    bundle: bundle,
    bundleSha256: bundleSha,
    checksumsSha256: sumsSha,
    notesSha256: notesSha,
    provenanceIdentity: `key:release/cosign.pub@sha256:${TRACKED_HELPER_KEY_SHA256}`,
    keyFingerprint: TRACKED_HELPER_KEY_SHA256,
    installedInventorySha256: inventory.hash,
    installedInventoryFiles: inventory.files,
    repo,
  };
}

export function updateHelperPins(repoRoot, verified) {
  const pinsPath = join(repoRoot, "image/pins.env");
  let text = readFileSync(pinsPath, "utf8");
  const updates = {
    HELPER_VERSION: verified.version,
    HELPER_TARBALL_URL: verified.tarballUrl,
    HELPER_TARBALL_SHA256: verified.tarballSha256,
    HELPER_SOURCE_COMMIT: verified.sourceCommit,
    HELPER_PROVENANCE_BUNDLE_SHA256: verified.bundleSha256,
    HELPER_PROVENANCE_IDENTITY: verified.provenanceIdentity,
  };
  for (const [key, value] of Object.entries(updates)) {
    const re = new RegExp(`^${key}=.*$`, "m");
    if (!re.test(text)) throw new Error(`image/pins.env is missing ${key}`);
    text = text.replace(re, `${key}=${value}`);
  }
  writeFileSync(pinsPath, text, "utf8");
  return updates;
}

export function renderHelperSyncPrBody({ verified, beforePins, afterPins, beforeLock, afterLock, beforeDigest, afterDigest, repo, headSha, baseSha }) {
  const lines = [
    `# Helper synchronization: keycloak-mcp-helper ${verified.versionTag}`,
    "",
    "A reviewed helper-synchronization PR produced by the adapter published-release receiver. This PR is never auto-merged and does not create or publish a release.",
    "",
    "## Conventional Commit",
    "",
    `Title: \`fix(helper): sync keycloak-mcp-helper ${verified.version}\``,
    "",
    "## Upstream release",
    "",
    `- Repository: \`${repo}\``,
    `- Tag: \`${verified.tag}\``,
    `- Source commit: \`${verified.sourceCommit}\``,
    `- Tarball: \`${verified.tarballName}\` (SHA-256 \`${verified.tarballSha256}\`)`,
    `- Signature bundle: \`${verified.bundle}\` (SHA-256 \`${verified.bundleSha256}\`)`,
    `- Source archive: \`${verified.sourceArchive}\` (SHA-256 \`${verified.sourceArchiveSha256}\`)`,
    `- Verification key: \`release/cosign.pub\` (SHA-256 \`${verified.keyFingerprint}\`)`,
    `- Installed helper inventory SHA-256: \`${verified.installedInventorySha256}\``,
    "",
    "## Verification evidence",
    "",
    "- Exactly six helper assets were downloaded and checked against the three-line `SHA256SUMS` (tarball, source archive, signature bundle).",
    "- The key-based Cosign bundle verified with the tracked adapter key copy; tampered tarball and wrong-key probes were rejected.",
    "- GitHub SLSA build provenance verified for the helper tarball and source archive with the upstream release workflow pinned.",
    "- The runtime image was rebuilt from the verified helper tarball and exact reviewed pins; the image digest and installed helper inventory were regenerated.",
    "",
    "## Before / after",
    "",
    "| Field | Before | After |",
    "|---|---|---|",
    `| Helper version | \`${beforePins.HELPER_VERSION}\` | \`${afterPins.HELPER_VERSION}\` |`,
    `| Helper tarball SHA-256 | \`${beforePins.HELPER_TARBALL_SHA256}\` | \`${afterPins.HELPER_TARBALL_SHA256}\` |`,
    `| Helper source commit | \`${beforePins.HELPER_SOURCE_COMMIT}\` | \`${afterPins.HELPER_SOURCE_COMMIT}\` |`,
    `| Helper bundle SHA-256 | \`${beforePins.HELPER_PROVENANCE_BUNDLE_SHA256}\` | \`${afterPins.HELPER_PROVENANCE_BUNDLE_SHA256}\` |`,
    `| Helper key identity | \`${beforePins.HELPER_PROVENANCE_IDENTITY}\` | \`${afterPins.HELPER_PROVENANCE_IDENTITY}\` |`,
    `| Installed helper inventory SHA-256 | \`${beforeLock.installed_helper_inventory_sha256}\` | \`${afterLock.installed_helper_inventory_sha256}\` |`,
    `| Runtime image digest | \`${beforeDigest}\` | \`${afterDigest}\` |`,
    "",
    "## Compatibility assessment",
    "",
    "Routine compatible helper refresh: the helper package version remains a published/signed `1.0.0`-series artifact with unchanged Profile-A interface, same exact Node 24 base, pinned OpenCode, pinned Alpine packages, and unchanged helper install path. Adapter CI must still pass the complete host-independent suite and installed-inventory checks before a human merges this PR. No auto-merge and no automatic adapter release; a maintainer merges this PR and later Release Please opens the adapter release PR normally.",
    "",
    "## Review checklist",
    "",
    "- [ ] `image/pins.env` and `image/build.lock` agree on every helper field and canonical URL.",
    "- [ ] `environment-plugin/src/config.js` pins the rebuilt runtime image digest.",
    "- [ ] Required adapter checks passed on the current head commit; a person reviewed and merges this PR.",
    `- Branch head: \`${headSha}\`; base: \`${baseSha}\``,
    "",
  ];
  return lines.join("\n");
}

function parseArgs(argv) {
  const command = argv[0];
  const options = {};
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`unknown argument: ${arg}`);
    const key = arg.slice(2);
    if (["skip-provenance"].includes(key)) options[key] = true;
    else {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      options[key] = argv[++i];
    }
  }
  return { command, options };
}

function requireOption(options, key) {
  if (options[key] === undefined) throw new Error(`missing required option --${key}`);
  return options[key];
}

function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  const repoRoot = resolve(options["repo-root"] ?? SCRIPT_ROOT);
  const outDir = options.out ? resolve(options.out) : undefined;

  if (command === "assert-state") {
    assertReleaseState({
      repoRoot,
      version: requireOption(options, "version"),
      tag: requireOption(options, "tag"),
      sourceSha: requireOption(options, "source-sha"),
      shortSha: requireOption(options, "short-sha"),
    });
    const fresh = validateLockFreshness(repoRoot);
    process.stdout.write(`release state verified: helper=${fresh.lock.helper_version} image=${fresh.imageDigest}\n`);
    return;
  }
  if (command === "check-draft") {
    const releases = JSON.parse(readFileSync(requireOption(options, "releases"), "utf8"));
    const mode = requireOption(options, "mode");
    const expectedAssets = mode === "filled"
      ? expectedAssetNames(requireOption(options, "version"), requireOption(options, "short-sha"))
      : null;
    if (mode !== "filled" && mode !== "empty") throw new Error(`unknown draft mode: ${mode}`);
    const release = selectDraftRelease(releases, {
      tag: requireOption(options, "tag"),
      sourceSha: requireOption(options, "source-sha"),
      expectedAssets,
    });
    if (options["body-out"]) writeFileSync(options["body-out"], release.body, "utf8");
    process.stdout.write(`draft release verified: id=${release.id} mode=${mode}\n`);
    return;
  }
  if (command === "package") {
    const version = requireOption(options, "version");
    const sourceSha = requireOption(options, "source-sha");
    const shortSha = requireOption(options, "short-sha");
    if (shortShaOf(sourceSha) !== shortSha) throw new Error("short SHA does not match source SHA");
    const out = requireOption(options, "out");
    const result = applyPackageAndMetadata({
      repoRoot,
      outDir: out,
      version,
      sourceSha,
      shortSha,
      imageDigest: requireOption(options, "image-digest"),
      imageRef: options["image-ref"] ?? "",
      imageSbomSha256: options["image-sbom-sha256"] ?? "",
      imageProvenanceUrl: options["image-provenance-url"] ?? "",
      imageWorkflowRunUrl: options["image-workflow-url"] ?? "",
      buildTools: {
        node: requireOption(options, "node-version"),
        cosign: requireOption(options, "cosign-version"),
        syft: requireOption(options, "syft-version"),
      },
    });
    process.stdout.write(`prepared plugin archive, source archive, manifest and versions (archive=${result.plugin.sha256})\n`);
    return;
  }
  if (command === "checksums") {
    writeChecksums(requireOption(options, "out"), requireOption(options, "version"), requireOption(options, "short-sha"));
    process.stdout.write("wrote four-line SHA256SUMS\n");
    return;
  }
  if (command === "notes") {
    const bodyPath = requireOption(options, "body");
    writeReleaseNotes({
      outDir: requireOption(options, "out"),
      notesFile: requireOption(options, "notes-file"),
      baseBody: existsSync(bodyPath) ? readFileSync(bodyPath, "utf8") : "",
      version: requireOption(options, "version"),
      shortSha: requireOption(options, "short-sha"),
      sourceSha: requireOption(options, "source-sha"),
      nodeVersion: requireOption(options, "node-version"),
      repo: requireOption(options, "repo"),
      tag: requireOption(options, "tag"),
      workflowRunUrl: requireOption(options, "run-url"),
      imageWorkflowRunUrl: options["image-workflow-url"] ?? "",
      attestationUrl: options["attestation-url"] ?? "",
      imageDigest: requireOption(options, "image-digest"),
      imageRef: requireOption(options, "image-ref"),
      imageSbomSha256: options["image-sbom-sha256"] ?? "",
      adapterKeyFingerprint: TRACKED_ADAPTER_KEY_SHA256,
      helperKeyFingerprint: TRACKED_HELPER_KEY_SHA256,
    });
    process.stdout.write("wrote release notes\n");
    return;
  }
  if (command === "verify-assets") {
    const result = verifyReleaseAssets({
      cosign: options.cosign ?? "cosign",
      outDir: requireOption(options, "out"),
      notesFile: requireOption(options, "notes-file"),
      readbackDir: options.readback ? resolve(options.readback) : null,
      repoRoot,
      version: requireOption(options, "version"),
      shortSha: requireOption(options, "short-sha"),
      repo: requireOption(options, "repo"),
      imageDigest: requireOption(options, "image-digest"),
      verifyProvenanceEnabled: !options["skip-provenance"],
    });
    process.stdout.write(
      `release assets verified: adapter_key=${result.keyFingerprint} helper_key=${result.helperKeyFingerprint} provenance_files=${result.checkedProvenance}\n`,
    );
    return;
  }
  if (command === "verify-helper-release") {
    const result = verifyHelperRelease({
      directory: requireOption(options, "dir"),
      repoRoot,
      repo: requireOption(options, "repo"),
      tag: requireOption(options, "tag"),
      version: requireOption(options, "version"),
      sourceSha: requireOption(options, "source-sha"),
      verifyProvenanceEnabled: !options["skip-provenance"],
    });
    const out = requireOption(options, "out");
    writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`, "utf8");
    process.stdout.write(`helper release verified: version=${result.version} tarball=${result.tarballSha256} inventory=${result.installedInventorySha256}\n`);
    return;
  }
  if (command === "update-helper-pins") {
    const verified = JSON.parse(readFileSync(requireOption(options, "verified"), "utf8"));
    updateHelperPins(repoRoot, verified);
    process.stdout.write(`updated helper pins to ${verified.version} (${verified.tarballSha256})\n`);
    return;
  }
  if (command === "sync-pr-body") {
    const verified = JSON.parse(readFileSync(requireOption(options, "verified"), "utf8"));
    const body = renderHelperSyncPrBody({
      verified,
      beforePins: parseFlatEnv(readFileSync(requireOption(options, "before-pins"), "utf8")),
      afterPins: parseFlatEnv(readFileSync(requireOption(options, "after-pins"), "utf8")),
      beforeLock: parseFlatEnv(readFileSync(requireOption(options, "before-lock"), "utf8")),
      afterLock: parseFlatEnv(readFileSync(requireOption(options, "after-lock"), "utf8")),
      beforeDigest: requireOption(options, "before-digest"),
      afterDigest: requireOption(options, "after-digest"),
      repo: requireOption(options, "repo"),
      headSha: requireOption(options, "head-sha"),
      baseSha: requireOption(options, "base-sha"),
    });
    writeFileSync(requireOption(options, "out"), body, "utf8");
    process.stdout.write("wrote helper sync PR body\n");
    return;
  }
  if (command === "check-helper-release-selection") {
    const releases = JSON.parse(readFileSync(requireOption(options, "releases"), "utf8"));
    const tag = requireOption(options, "tag");
    const allowDraft = requireOption(options, "allow-draft") === "true";
    const matches = releases.filter((r) => r && r.tag_name === tag);
    if (matches.length !== 1) throw new Error(`expected exactly one helper release for ${tag}, found ${matches.length}`);
    const raw = matches[0];
    if (raw.prerelease === true) throw new Error(`helper release ${tag} is a prerelease`);
    if (raw.draft === true && !allowDraft) throw new Error(`helper release ${tag} is an unpublished draft; only explicit manual staging may select it`);
    if (raw.draft !== true && raw.draft !== false) throw new Error(`helper release ${tag} has unknown draft state`);
    if (!/^v[0-9]+\.[0-9]+\.[0-9]+$/.test(raw.tag_name)) throw new Error(`helper tag is not vX.Y.Z: ${raw.tag_name}`);
    writeFileSync(requireOption(options, "out"), `${JSON.stringify({ id: raw.id, tag_name: raw.tag_name, draft: raw.draft, prerelease: raw.prerelease, target_commitish: raw.target_commitish, html_url: raw.html_url }, null, 2)}\n`, "utf8");
    process.stdout.write(`helper release selected: id=${raw.id} tag=${raw.tag_name} draft=${raw.draft}\n`);
    return;
  }
  throw new Error("usage: release-tools.mjs <assert-state|check-draft|package|checksums|notes|verify-assets|verify-helper-release|update-helper-pins|sync-pr-body|check-helper-release-selection> [options]");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
