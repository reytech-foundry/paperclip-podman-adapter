#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  expectedReleaseAssetName,
  expectedReleaseUrl,
  findTool,
  loadManifest,
  parseManifestText,
  sha256File,
  stageToolEntry,
  validateManifest,
} from "../../image/runtime-tools.mjs";

const PLAIN_TAG = /^v[0-9]+\.[0-9]+\.[0-9]+$/;
const PLAIN_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;

function fail(message) {
  throw new Error(message);
}

function requireTag(tag, label = "tag") {
  if (typeof tag !== "string" || !PLAIN_TAG.test(tag)) {
    fail(`${label} is not a plain vX.Y.Z version tag: ${tag}`);
  }
  return tag;
}

function requireVersion(version, label = "version") {
  if (typeof version !== "string" || !PLAIN_VERSION.test(version)) {
    fail(`${label} is not a plain X.Y.Z version: ${version}`);
  }
  return version;
}

function compareVersion(a, b) {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] - right[i];
  }
  return 0;
}

export function planToolSelection({ manifest, eventName, dispatchPayload = {}, inputs = {} }) {
  validateManifest(manifest);
  const toPlan = (entry, requestedTag) => ({
    name: entry.name,
    source_repository: entry.source_repository,
    requested_tag: requestedTag,
  });
  if (eventName === "repository_dispatch") {
    const toolName = dispatchPayload.tool;
    const sourceRepository = dispatchPayload.source_repository;
    const tag = requireTag(dispatchPayload.tag, "dispatch tag");
    if (typeof toolName !== "string" || toolName.length === 0) fail("dispatch payload is missing tool");
    if (typeof sourceRepository !== "string" || sourceRepository.length === 0) {
      fail("dispatch payload is missing source_repository");
    }
    const entry = findTool(manifest, toolName);
    if (sourceRepository !== entry.source_repository) {
      fail(`dispatch source repository ${sourceRepository} does not match manifest ${entry.source_repository} for ${toolName}`);
    }
    return [toPlan(entry, tag)];
  }
  if (eventName === "workflow_dispatch") {
    const toolName = typeof inputs.tool === "string" ? inputs.tool.trim() : "";
    const tag = typeof inputs.tag === "string" ? inputs.tag.trim() : "";
    if (tag) requireTag(tag, "manual tag");
    if (tag && !toolName) fail("a pinned manual tag requires selecting exactly one tool");
    if (toolName) {
      const entry = findTool(manifest, toolName);
      return [toPlan(entry, tag)];
    }
    return manifest.tools.map((entry) => toPlan(entry, ""));
  }
  if (eventName === "schedule" || eventName === "workflow_call" || eventName === "push") {
    return manifest.tools.map((entry) => toPlan(entry, ""));
  }
  fail(`unsupported event for tool promotion: ${eventName}`);
}

function releaseAssets(release) {
  if (!release || typeof release !== "object" || Array.isArray(release)) fail("upstream release is not an object");
  if (!Array.isArray(release.assets)) fail("upstream release has no assets array");
  return release.assets;
}

function findReleaseAsset(release, name, { required = true } = {}) {
  const matches = releaseAssets(release).filter((asset) => asset && asset.name === name);
  if (matches.length === 0) {
    if (required) fail(`upstream release ${release.tag_name} is missing asset ${name}`);
    return null;
  }
  if (matches.length > 1) fail(`upstream release ${release.tag_name} lists asset ${name} more than once`);
  const asset = matches[0];
  if (asset.state !== undefined && asset.state !== "uploaded") fail(`upstream release asset ${name} is not uploaded`);
  return asset;
}

export function selectUpstreamRelease({ manifest, toolName, releases, requestedTag = "" }) {
  validateManifest(manifest);
  const entry = findTool(manifest, toolName);
  if (!Array.isArray(releases)) fail("release list is not an array");
  if (requestedTag) requireTag(requestedTag, "requested tag");
  const candidates = releases.filter((release) => release && typeof release.tag_name === "string");
  let selected;
  if (requestedTag) {
    const matches = candidates.filter((release) => release.tag_name === requestedTag);
    if (matches.length !== 1) fail(`expected exactly one upstream release for ${requestedTag}, found ${matches.length}`);
    selected = matches[0];
  } else {
    const published = candidates
      .filter((release) => release.draft === false && release.prerelease === false && PLAIN_TAG.test(release.tag_name))
      .sort((a, b) => String(a.published_at ?? a.created_at ?? "").localeCompare(String(b.published_at ?? b.created_at ?? "")));
    selected = published.at(-1);
    if (!selected) fail(`no published plain vX.Y.Z release is available for ${entry.name}`);
  }
  if (selected.draft !== false) fail(`upstream release ${selected.tag_name} is not published (draft=${selected.draft})`);
  if (selected.prerelease !== false) fail(`upstream release ${selected.tag_name} is a prerelease`);
  requireTag(selected.tag_name, "upstream release tag");
  const version = requireVersion(selected.tag_name.slice(1));
  const assetName = expectedReleaseAssetName(entry, version);
  const checksumAssetName = `${assetName}.sha256`;
  findReleaseAsset(selected, assetName);
  findReleaseAsset(selected, checksumAssetName);
  return {
    tag: selected.tag_name,
    version,
    tool: entry.name,
    source_repository: entry.source_repository,
    asset_name: assetName,
    checksum_asset_name: checksumAssetName,
    release: selected,
  };
}

function parsePublishedChecksum(text, assetName) {
  const lines = String(text).replace(/\r\n/g, "\n").split("\n").filter((line) => line.trim().length > 0);
  if (lines.length !== 1) fail(`published checksum file must contain exactly one line`);
  const match = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(lines[0].trim());
  if (!match) fail(`published checksum file is malformed: ${lines[0]}`);
  if (match[2] !== assetName) {
    fail(`published checksum names ${match[2]}, expected ${assetName}`);
  }
  return match[1];
}

function verifySelectedRelease({ selected, tag, toolName }) {
  if (!selected || typeof selected !== "object" || Array.isArray(selected)) fail("selected release metadata is missing");
  const version = requireVersion(requireTag(tag).slice(1));
  if (selected.tag !== tag) fail(`selected release tag ${selected.tag} does not match ${tag}`);
  if (selected.tool !== toolName) fail(`selected release tool ${selected.tool} does not match ${toolName}`);
  if (selected.version !== version) fail(`selected release version ${selected.version} does not match ${version}`);
  return version;
}

export function verifyAndUpdateToolManifest({
  manifestPath,
  toolName,
  tag,
  assetsDir,
  selected,
  outManifestPath = manifestPath,
  verifiedOut = null,
}) {
  const version = verifySelectedRelease({ selected, tag, toolName });
  const manifest = loadManifest(manifestPath);
  const entry = findTool(manifest, toolName);
  if (selected.source_repository !== entry.source_repository) {
    fail(`upstream source repository ${selected.source_repository} does not match manifest ${entry.source_repository}`);
  }
  const assetName = expectedReleaseAssetName(entry, version);
  const checksumName = `${assetName}.sha256`;
  if (selected.asset_name !== assetName) fail(`expected asset ${assetName}, got ${selected.asset_name}`);
  if (selected.checksum_asset_name !== checksumName) {
    fail(`expected checksum asset ${checksumName}, got ${selected.checksum_asset_name}`);
  }
  const assetPath = join(assetsDir, assetName);
  const checksumPath = join(assetsDir, checksumName);
  for (const [label, path] of [["asset", assetPath], ["checksum", checksumPath]]) {
    if (!existsSync(path)) fail(`downloaded ${label} is missing: ${path}`);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) fail(`downloaded ${label} is not a regular file: ${path}`);
  }
  const computed = sha256File(assetPath);
  const published = parsePublishedChecksum(readFileSync(checksumPath, "utf8"), assetName);
  if (computed !== published) {
    fail(`asset checksum mismatch for ${assetName}: computed ${computed} != published ${published}`);
  }
  const assetMeta = findReleaseAsset(selected.release, assetName);
  findReleaseAsset(selected.release, checksumName);
  if (assetMeta.digest !== undefined && assetMeta.digest !== null && assetMeta.digest !== "") {
    if (assetMeta.digest !== `sha256:${computed}`) {
      fail(`release asset digest ${assetMeta.digest} does not match downloaded sha256:${computed}`);
    }
  }
  if (typeof assetMeta.size === "number") {
    const size = lstatSync(assetPath).size;
    if (size !== assetMeta.size) fail(`release asset size ${assetMeta.size} does not match downloaded ${size}`);
  }
  const candidateEntry = validateManifest({
    schema_version: manifest.schema_version,
    tools: manifest.tools.map((tool) => {
      if (tool.name !== toolName) return tool;
      return {
        ...tool,
        version,
        source_url: expectedReleaseUrl(tool, version),
        sha256: computed,
      };
    }),
  }).find((tool) => tool.name === toolName);
  const tempDir = mkdtempSync(join(tmpdir(), "tool-promotion-stage-"));
  let versionOutput;
  try {
    const staged = stageToolEntry(candidateEntry, { artifactPath: assetPath, outDir: tempDir });
    versionOutput = staged.version_output;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  let changed = false;
  let updatedEntry = entry;
  if (version === entry.version) {
    if (computed !== entry.sha256) {
      fail(`published checksum for already pinned ${entry.name} ${version} does not match manifest: ${computed} != ${entry.sha256}`);
    }
    if (candidateEntry.source_url !== entry.source_url) {
      fail(`published source URL for already pinned ${entry.name} ${version} does not match manifest`);
    }
  } else {
    if (compareVersion(version, entry.version) <= 0) {
      fail(`tool release ${version} is not newer than pinned ${entry.version}`);
    }
    changed = true;
    updatedEntry = candidateEntry;
  }
  const nextManifest = {
    schema_version: manifest.schema_version,
    tools: manifest.tools.map((tool) => (tool.name === toolName ? updatedEntry : tool)),
  };
  validateManifest(nextManifest);
  if (outManifestPath) {
    writeFileSync(outManifestPath, `${JSON.stringify(nextManifest, null, 2)}\n`, "utf8");
  }
  const verified = {
    name: entry.name,
    tag,
    version,
    source_repository: entry.source_repository,
    source_url: updatedEntry.source_url,
    sha256: updatedEntry.sha256,
    asset_name: assetName,
    checksum_asset_name: checksumName,
    version_check: entry.version_check,
    version_check_output: versionOutput,
    changed,
    before: { ...entry },
    after: { ...updatedEntry },
  };
  if (verifiedOut) writeFileSync(verifiedOut, `${JSON.stringify(verified, null, 2)}\n`, "utf8");
  return verified;
}

export function selectOpenToolSyncPr(openPrs, toolName) {
  if (!Array.isArray(openPrs)) fail("open pull request list is not an array");
  const prefix = `tool-sync/${toolName}/`;
  const matches = openPrs.filter((pr) => pr && typeof pr.headRefName === "string" && pr.headRefName.startsWith(prefix));
  if (matches.length > 1) {
    fail(`multiple open tool-sync PRs exist for ${toolName} (${matches.length}); refusing to create a competing queue`);
  }
  if (matches.length === 0) return { count: 0, branch: null, number: null };
  return { count: 1, branch: matches[0].headRefName, number: matches[0].number };
}

export function toolSyncBranch(toolName, version) {
  return `tool-sync/${toolName}/v${version}`;
}

export function toolSyncTitle(toolName, version) {
  return `fix(tool): sync ${toolName} ${version}`;
}

const RELEASE_PLEASE_START = "# x-release-please-start-version";
const RELEASE_PLEASE_END = "# x-release-please-end";

export function ensureReleasePleaseMarkers(text) {
  if (typeof text !== "string") fail("build lock text is not a string");
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const imageIndex = lines.findIndex((line) => line.startsWith("image="));
  if (imageIndex === -1) fail("build lock has no image= line");
  if (
    lines[imageIndex - 1] === RELEASE_PLEASE_START &&
    lines[imageIndex + 1] === RELEASE_PLEASE_END
  ) {
    return { text: normalized, changed: false };
  }
  const withoutMarkers = lines.filter(
    (line) => line !== RELEASE_PLEASE_START && line !== RELEASE_PLEASE_END,
  );
  const strippedImageIndex = withoutMarkers.findIndex((line) => line.startsWith("image="));
  withoutMarkers.splice(strippedImageIndex, 0, RELEASE_PLEASE_START);
  withoutMarkers.splice(strippedImageIndex + 2, 0, RELEASE_PLEASE_END);
  return { text: withoutMarkers.join("\n"), changed: true };
}

export function renderToolSyncPrBody({
  verified,
  beforeManifest,
  afterManifest,
  beforeLock = {},
  afterLock = {},
  beforeDigest = "",
  afterDigest = "",
  headSha,
  baseSha,
}) {
  const before = verified.before;
  const after = verified.after;
  const lines = [
    `# Tool synchronization: ${verified.name} ${verified.version}`,
    "",
    "A reviewed runtime-tool synchronization PR produced by the adapter tool-release promotion workflow. This PR is never auto-merged and does not create, push, sign or publish a runtime image release.",
    "",
    "## Conventional Commit",
    "",
    `Title: \`${toolSyncTitle(verified.name, verified.version)}\``,
    "",
    "## Upstream release",
    "",
    `- Repository: \`${verified.source_repository}\``,
    `- Tag: \`${verified.tag}\``,
    `- Asset: \`${verified.asset_name}\` (SHA-256 \`${verified.sha256}\`)`,
    `- Published checksum asset: \`${verified.checksum_asset_name}\``,
    `- Version check: \`${verified.version_check}\` -> \`${verified.version_check_output}\``,
    "",
    "## Verification evidence",
    "",
    "- The selected release is published (not draft or prerelease) and matches the manifest's source repository.",
    "- The expected release asset and its published `.sha256` sidecar were downloaded; the sidecar filename, digest and release asset metadata all match the computed SHA-256.",
    "- The candidate binary was extracted into a temporary directory and its version-check command reported the tag version before the manifest was updated.",
    "- The runtime image was rebuilt locally from the updated manifest so the reviewed lock and adapter pin match; nothing was pushed, signed or released by this workflow.",
    "",
    "## Before / after",
    "",
    "| Field | Before | After |",
    "|---|---|---|",
    `| Tool version | \`${before.version}\` | \`${after.version}\` |`,
    `| Source URL | \`${before.source_url}\` | \`${after.source_url}\` |`,
    `| Archive SHA-256 | \`${before.sha256}\` | \`${after.sha256}\` |`,
    `| Install path | \`${before.install_path}\` | \`${after.install_path}\` |`,
    `| Version check | \`${before.version_check}\` | \`${after.version_check}\` |`,
    `| Runtime image digest | \`${beforeDigest}\` | \`${afterDigest}\` |`,
    "",
    "## Compatibility assessment",
    "",
    "Manifest-only tool refresh: no workflow, Containerfile, installer or adapter code changes are required. Adapter CI must still pass the complete host-independent suite, image checks and offline tests before a human merges this PR. No auto-merge and no automatic image release; the existing runtime image publish workflow builds from the merged reviewed manifest and pins.",
    "",
    "## Review checklist",
    "",
    `- [ ] \`image/tools.json\` pins ${verified.name} ${verified.version} to the verified release asset and checksum.`,
    "- [ ] `image/build.lock` and `environment-plugin/src/config.js` agree with the rebuilt runtime image inputs.",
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
    if (!arg.startsWith("--")) fail(`unknown argument: ${arg}`);
    const key = arg.slice(2);
    if (i + 1 >= argv.length) fail(`missing value for ${arg}`);
    options[key] = argv[++i];
  }
  return { command, options };
}

function required(options, key) {
  if (options[key] === undefined || options[key] === "") fail(`missing required option --${key}`);
  return options[key];
}

function parseFlatEnvText(text = "") {
  const out = {};
  if (!text) return out;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq !== -1) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (command === "plan") {
    const manifest = loadManifest(required(options, "manifest"));
    const payloadPath = options["dispatch-payload"];
    const dispatchPayload = payloadPath && existsSync(payloadPath)
      ? JSON.parse(readFileSync(payloadPath, "utf8") || "{}")
      : {};
    const plan = planToolSelection({
      manifest,
      eventName: required(options, "event-name"),
      dispatchPayload,
      inputs: { tool: options["input-tool"] ?? "", tag: options["input-tag"] ?? "" },
    });
    const text = `${JSON.stringify({ tools: plan }, null, 2)}\n`;
    if (options.out) writeFileSync(options.out, text, "utf8");
    else process.stdout.write(text);
    process.stdout.write(`tool promotion plan: ${plan.map((item) => item.name).join(", ")}\n`);
    return;
  }
  if (command === "select-release") {
    const manifest = loadManifest(required(options, "manifest"));
    const releases = JSON.parse(readFileSync(required(options, "releases"), "utf8"));
    const selected = selectUpstreamRelease({
      manifest,
      toolName: required(options, "tool"),
      releases,
      requestedTag: options["requested-tag"] ?? "",
    });
    const text = `${JSON.stringify(selected, null, 2)}\n`;
    if (options.out) writeFileSync(options.out, text, "utf8");
    else process.stdout.write(text);
    process.stdout.write(`selected upstream release: ${selected.tool} ${selected.tag} asset=${selected.asset_name}\n`);
    return;
  }
  if (command === "verify-and-update") {
    const selected = JSON.parse(readFileSync(required(options, "release-json"), "utf8"));
    const verified = verifyAndUpdateToolManifest({
      manifestPath: required(options, "manifest"),
      toolName: required(options, "tool"),
      tag: required(options, "tag"),
      assetsDir: required(options, "assets-dir"),
      selected,
      outManifestPath: options["out-manifest"] ?? options.manifest,
      verifiedOut: options["verified-out"] ?? null,
    });
    process.stdout.write(
      `tool release verified: ${verified.name} ${verified.version} sha256=${verified.sha256} changed=${verified.changed}\n`,
    );
    return;
  }
  if (command === "select-sync-pr") {
    const openPrs = JSON.parse(readFileSync(required(options, "prs"), "utf8"));
    const selected = selectOpenToolSyncPr(openPrs, required(options, "tool"));
    const text = `${JSON.stringify(selected, null, 2)}\n`;
    if (options.out) writeFileSync(options.out, text, "utf8");
    else process.stdout.write(text);
    process.stdout.write(`open tool-sync PRs for ${options.tool}: ${selected.count}\n`);
    return;
  }
  if (command === "render-pr-body") {
    const verified = JSON.parse(readFileSync(required(options, "verified"), "utf8"));
    const beforeManifest = parseManifestText(readFileSync(required(options, "before-manifest"), "utf8"));
    const afterManifest = parseManifestText(readFileSync(required(options, "after-manifest"), "utf8"));
    const body = renderToolSyncPrBody({
      verified,
      beforeManifest,
      afterManifest,
      beforeLock: parseFlatEnvText(options["before-lock"] ? readFileSync(options["before-lock"], "utf8") : ""),
      afterLock: parseFlatEnvText(options["after-lock"] ? readFileSync(options["after-lock"], "utf8") : ""),
      beforeDigest: options["before-digest"] ?? "",
      afterDigest: options["after-digest"] ?? "",
      headSha: required(options, "head-sha"),
      baseSha: required(options, "base-sha"),
    });
    writeFileSync(required(options, "out"), body, "utf8");
    process.stdout.write(`wrote tool sync PR body for ${verified.name} ${verified.version}\n`);
    return;
  }
  if (command === "title") {
    process.stdout.write(`${toolSyncTitle(required(options, "tool"), required(options, "version"))}\n`);
    return;
  }
  if (command === "restore-lock-markers") {
    const lockPath = required(options, "lock");
    const restored = ensureReleasePleaseMarkers(readFileSync(lockPath, "utf8"));
    if (restored.changed) writeFileSync(lockPath, restored.text, "utf8");
    process.stdout.write(
      `release-please markers ${restored.changed ? "restored" : "present"} in ${lockPath}\n`,
    );
    return;
  }
  fail("usage: tool-release-tools.mjs <plan|select-release|verify-and-update|select-sync-pr|render-pr-body|restore-lock-markers|title> [options]");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
