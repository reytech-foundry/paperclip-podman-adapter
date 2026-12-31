#!/usr/bin/env node
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { createWriteStream } from "node:fs";

export const MANIFEST_SCHEMA_VERSION = 1;
const ENTRY_FIELDS = new Set([
  "name",
  "version",
  "source_repository",
  "source_url",
  "sha256",
  "install_path",
  "version_check",
]);

function fail(message) {
  throw new Error(message);
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function outputMatchesVersion(output, version) {
  const escaped = String(version).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^0-9.])${escaped}([^0-9.]|$)`).test(String(output));
}

function validateInstallPath(value) {
  if (typeof value !== "string" || value.length === 0) fail("install_path must be a non-empty string");
  if (!/^\/(?:usr\/local\/bin|opt)\/[A-Za-z0-9._/-]+$/.test(value)) {
    fail(`install_path must be an absolute path under /usr/local/bin or /opt: ${value}`);
  }
  if (value.endsWith("/") || value.includes("//")) fail(`install_path is not normalized: ${value}`);
  const parts = value.split("/").slice(1);
  if (parts.some((part) => part === "." || part === ".." || part.length === 0)) {
    fail(`install_path contains an unsafe segment: ${value}`);
  }
}

export function expectedReleaseAssetName(entry, version) {
  const url = new URL(entry.source_url);
  const currentAsset = basename(url.pathname);
  if (!currentAsset.includes(entry.version)) {
    fail(`source_url asset name does not carry the pinned version: ${entry.source_url}`);
  }
  return currentAsset.replaceAll(entry.version, version);
}

export function expectedReleaseUrl(entry, version) {
  return `https://github.com/${entry.source_repository}/releases/download/v${version}/${expectedReleaseAssetName(entry, version)}`;
}

export function validateToolEntry(entry, index = 0) {
  if (!isPlainObject(entry)) fail(`tools[${index}] must be an object`);
  for (const key of Object.keys(entry)) {
    if (!ENTRY_FIELDS.has(key)) fail(`tools[${index}] has unknown field: ${key}`);
  }
  for (const field of ENTRY_FIELDS) {
    if (typeof entry[field] !== "string" || entry[field].length === 0) {
      fail(`tools[${index}] missing non-empty ${field}`);
    }
  }
  if (!/^[a-z][a-z0-9-]*$/.test(entry.name)) fail(`invalid tool name: ${entry.name}`);
  if (!/^[0-9]+\.[0-9]+\.[0-9]+$/.test(entry.version)) fail(`tool ${entry.name} version must be plain X.Y.Z: ${entry.version}`);
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(entry.source_repository)) {
    fail(`tool ${entry.name} source_repository must be owner/repository: ${entry.source_repository}`);
  }
  if (entry.source_repository.split("/").some((part) => part === "." || part === "..")) {
    fail(`tool ${entry.name} source_repository contains an unsafe segment`);
  }
  if (!/^[0-9a-f]{64}$/.test(entry.sha256)) fail(`tool ${entry.name} sha256 must be 64 lowercase hex characters`);
  validateInstallPath(entry.install_path);
  if (/[\r\n\0]/.test(entry.version_check)) fail(`tool ${entry.name} version_check must be a single line`);
  const checkToken = entry.version_check.trim().split(/\s+/)[0];
  if (checkToken !== basename(entry.install_path)) {
    fail(`tool ${entry.name} version_check must invoke the installed binary ${basename(entry.install_path)}`);
  }
  let url;
  try {
    url = new URL(entry.source_url);
  } catch {
    fail(`tool ${entry.name} source_url is not a valid URL: ${entry.source_url}`);
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.username || url.password || url.search || url.hash) {
    fail(`tool ${entry.name} source_url must be a canonical GitHub release asset URL`);
  }
  const asset = basename(url.pathname);
  if (!/^[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(asset) || !asset.includes(entry.version)) {
    fail(`tool ${entry.name} source_url asset must be a plain filename carrying ${entry.version}: ${asset}`);
  }
  const canonical = `https://github.com/${entry.source_repository}/releases/download/v${entry.version}/${asset}`;
  if (entry.source_url !== canonical) {
    fail(`tool ${entry.name} source_url is not canonical: expected ${canonical}, got ${entry.source_url}`);
  }
  return entry;
}

export function validateManifest(manifest) {
  if (!isPlainObject(manifest)) fail("tool manifest must be a JSON object");
  if (manifest.schema_version !== MANIFEST_SCHEMA_VERSION) {
    fail(`tool manifest schema_version must be ${MANIFEST_SCHEMA_VERSION}`);
  }
  if (!Array.isArray(manifest.tools) || manifest.tools.length === 0) fail("tool manifest tools must be a non-empty array");
  const names = new Set();
  const installPaths = new Set();
  const sourceUrls = new Set();
  for (const [index, entry] of manifest.tools.entries()) {
    validateToolEntry(entry, index);
    if (names.has(entry.name)) fail(`duplicate tool name: ${entry.name}`);
    if (installPaths.has(entry.install_path)) fail(`duplicate tool install_path: ${entry.install_path}`);
    if (sourceUrls.has(entry.source_url)) fail(`duplicate tool source_url: ${entry.source_url}`);
    names.add(entry.name);
    installPaths.add(entry.install_path);
    sourceUrls.add(entry.source_url);
  }
  return manifest.tools;
}

export function parseManifestText(text, label = "tool manifest") {
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch (error) {
    fail(`${label} is not valid JSON: ${error.message}`);
  }
  validateManifest(manifest);
  return manifest;
}

export function loadManifest(manifestPath) {
  if (!existsSync(manifestPath)) fail(`tool manifest not found: ${manifestPath}`);
  return parseManifestText(readFileSync(manifestPath, "utf8"), manifestPath);
}

export function findTool(manifest, name) {
  const entry = manifest.tools.find((tool) => tool.name === name);
  if (!entry) fail(`tool is not declared in the manifest: ${name}`);
  return entry;
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
  if (result.error) fail(`${command} failed: ${result.error.message}`);
  return result;
}

function isSafeArchiveEntry(name) {
  if (!name || name.startsWith("/") || name.includes("\\") || name.includes("\0")) return false;
  const parts = name.replace(/\/$/, "").split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

function listArchiveEntries(archivePath, kind) {
  if (kind === "tar") {
    const result = run("tar", ["-tzf", archivePath]);
    if (result.status !== 0) fail(`could not list tool archive: ${String(result.stderr).trim()}`);
    return result.stdout.split("\n").filter(Boolean);
  }
  if (kind === "zip") {
    const result = run("unzip", ["-Z1", archivePath]);
    if (result.status !== 0) fail(`could not list tool zip archive: ${String(result.stderr).trim()}`);
    return result.stdout.split("\n").filter(Boolean);
  }
  return [];
}

function archiveKindFor(url, artifactPath) {
  const lower = basename(new URL(url).pathname).toLowerCase();
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tar";
  if (lower.endsWith(".zip")) return "zip";
  if (artifactPath.toLowerCase().endsWith(".tar.gz") || artifactPath.toLowerCase().endsWith(".tgz")) return "tar";
  if (artifactPath.toLowerCase().endsWith(".zip")) return "zip";
  return "raw";
}

function extractArchive(archivePath, destination, kind) {
  const entries = listArchiveEntries(archivePath, kind);
  for (const entry of entries) {
    if (!isSafeArchiveEntry(entry)) fail(`tool archive contains unsafe path: ${entry}`);
  }
  const result = kind === "tar"
    ? run("tar", ["-xzf", archivePath, "-C", destination, "--no-same-owner", "--no-same-permissions"])
    : run("unzip", ["-q", artifactPathForUnzip(archivePath), "-d", destination]);
  if (result.status !== 0) fail(`could not extract tool archive: ${String(result.stderr).trim()}`);
}

function artifactPathForUnzip(path) {
  return path;
}

function walkFiles(root) {
  const files = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) fail(`tool archive contains a symlink: ${path}`);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile()) files.push(path);
      else fail(`tool archive contains an unsupported entry: ${path}`);
    }
  };
  visit(root);
  return files;
}

export function runVersionCheck(command, version, options = {}) {
  const timeout = options.timeoutMs ?? 30000;
  const result = spawnSync("/bin/sh", ["-c", command], {
    encoding: "utf8",
    env: { ...process.env, ...(options.env ?? {}) },
    cwd: options.cwd,
    timeout,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) fail(`version check failed to run (${command}): ${result.error.message}`);
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
  if (result.status !== 0) fail(`version check exited ${result.status} (${command}): ${output}`);
  if (!outputMatchesVersion(output, version)) {
    fail(`version check output does not report ${version} (${command}): ${output}`);
  }
  return output;
}

export function stageToolEntry(entry, { artifactPath, outDir }) {
  validateToolEntry(entry);
  if (!existsSync(artifactPath)) fail(`tool artifact not found for ${entry.name}: ${artifactPath}`);
  const archiveSha = sha256File(artifactPath);
  if (archiveSha !== entry.sha256) {
    fail(`checksum mismatch for ${entry.name}: got ${archiveSha}, want ${entry.sha256}`);
  }
  const tempDir = mkdtempSync(join(tmpdir(), `runtime-tool-${entry.name}-`));
  try {
    const kind = archiveKindFor(entry.source_url, artifactPath);
    const targetBase = basename(entry.install_path);
    let candidate = artifactPath;
    if (kind !== "raw") {
      const extractDir = join(tempDir, "extract");
      mkdirSync(extractDir, { recursive: true });
      extractArchive(artifactPath, extractDir, kind);
      const matches = walkFiles(extractDir).filter((path) => basename(path) === targetBase);
      if (matches.length !== 1) {
        fail(`tool archive for ${entry.name} must contain exactly one ${targetBase}; found ${matches.length}`);
      }
      candidate = matches[0];
    } else if (basename(artifactPath) !== targetBase) {
      fail(`raw tool artifact for ${entry.name} must be named ${targetBase}`);
    }
    const toolDir = join(outDir, entry.name);
    mkdirSync(toolDir, { recursive: true });
    const stagedPath = join(toolDir, targetBase);
    copyFileSync(candidate, stagedPath);
    chmodSync(stagedPath, 0o755);
    const binarySha = sha256File(stagedPath);
    const versionOutput = runVersionCheck(entry.version_check, entry.version, {
      cwd: toolDir,
      env: { PATH: `${toolDir}:${process.env.PATH ?? ""}` },
    });
    return {
      name: entry.name,
      version: entry.version,
      source_repository: entry.source_repository,
      source_url: entry.source_url,
      sha256: entry.sha256,
      binary_sha256: binarySha,
      install_path: entry.install_path,
      version_check: entry.version_check,
      version_output: versionOutput.split("\n")[0],
      file: `${entry.name}/${targetBase}`,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

export function validateStagedManifest(staged) {
  if (!isPlainObject(staged) || staged.schema_version !== MANIFEST_SCHEMA_VERSION) {
    fail(`staged tool manifest schema_version must be ${MANIFEST_SCHEMA_VERSION}`);
  }
  if (!Array.isArray(staged.tools) || staged.tools.length === 0) fail("staged tool manifest tools must be non-empty");
  for (const tool of staged.tools) {
    if (!isPlainObject(tool)) fail("staged tool entry must be an object");
    for (const field of ["name", "version", "install_path", "version_check", "file", "binary_sha256"]) {
      if (typeof tool[field] !== "string" || tool[field].length === 0) fail(`staged tool missing ${field}`);
    }
    validateInstallPath(tool.install_path);
    if (!/^[0-9a-f]{64}$/.test(tool.binary_sha256)) fail(`staged tool ${tool.name} has invalid binary_sha256`);
    if (!isSafeArchiveEntry(tool.file)) fail(`staged tool ${tool.name} has unsafe file path`);
  }
  return staged.tools;
}

export function installStagedTools({ stagedManifestPath, toolsDir, root = null }) {
  const staged = JSON.parse(readFileSync(stagedManifestPath, "utf8"));
  const tools = validateStagedManifest(staged);
  const rootResolved = root ? resolve(root) : null;
  for (const tool of tools) {
    const source = join(toolsDir, tool.file);
    if (!existsSync(source)) fail(`staged tool file not found: ${source}`);
    const stat = lstatSync(source);
    if (!stat.isFile() || stat.isSymbolicLink()) fail(`staged tool is not a regular file: ${source}`);
    const got = sha256File(source);
    if (got !== tool.binary_sha256) fail(`staged tool ${tool.name} checksum mismatch: ${got} != ${tool.binary_sha256}`);
    const target = rootResolved ? join(rootResolved, tool.install_path) : tool.install_path;
    if (rootResolved && !resolve(target).startsWith(`${rootResolved}${sep}`)) {
      fail(`install path escapes test root: ${tool.install_path}`);
    }
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(source, target);
    chmodSync(target, 0o755);
    const output = runVersionCheck(tool.version_check, tool.version, {
      cwd: dirname(target),
      env: { PATH: `${dirname(target)}:${process.env.PATH ?? ""}` },
    });
    process.stdout.write(`runtime-tool: ${tool.name} ${tool.version} -> ${tool.install_path} (${output.split("\n")[0]})\n`);
  }
  return tools;
}

function toolKey(name) {
  return name.replace(/[^a-z0-9]/g, "_");
}

export function lockToolLines(manifestPath) {
  const manifest = loadManifest(manifestPath);
  const manifestSha = sha256File(manifestPath);
  const lines = [`tools_manifest_sha256=${manifestSha}`];
  for (const tool of manifest.tools) {
    const key = toolKey(tool.name);
    lines.push(
      `tool_${key}_version=${tool.version}`,
      `tool_${key}_source_repository=${tool.source_repository}`,
      `tool_${key}_source_url=${tool.source_url}`,
      `tool_${key}_sha256=${tool.sha256}`,
      `tool_${key}_install_path=${tool.install_path}`,
      `tool_${key}_version_check=${tool.version_check}`,
    );
  }
  return lines;
}

export function verifyToolsInImage({ manifestPath, image, podman = "podman" }) {
  const manifest = loadManifest(manifestPath);
  for (const tool of manifest.tools) {
    const result = run(podman, ["run", "--rm", "--network", "none", image, "sh", "-c", tool.version_check], {
      timeout: 60000,
    });
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim();
    if (result.status !== 0) {
      fail(`offline version check failed in image for ${tool.name} (exit ${result.status}): ${output}`);
    }
    if (!outputMatchesVersion(output, tool.version)) {
      fail(`offline version check in image for ${tool.name} does not report ${tool.version}: ${output}`);
    }
    process.stdout.write(
      `runtime-tool: verified ${tool.name} ${tool.version} offline in image (network=none, ${output.split("\n")[0]})\n`,
    );
  }
  return manifest.tools;
}

function toolFileEnvName(name) {
  return `RUNTIME_TOOL_FILE_${name.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase()}`;
}

async function downloadTool(url, destination) {
  const response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(180000) });
  if (!response.ok || !response.body) fail(`could not download ${url}: HTTP ${response.status}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(destination));
}

export async function stageManifest({ manifestPath, outDir, files = {}, download = downloadTool }) {
  const manifest = loadManifest(manifestPath);
  mkdirSync(outDir, { recursive: true });
  const staged = [];
  const workDir = mkdtempSync(join(tmpdir(), "runtime-tools-stage-"));
  try {
    for (const tool of manifest.tools) {
      const override = files[tool.name] ?? process.env[toolFileEnvName(tool.name)] ?? "";
      let artifactPath = override;
      if (!artifactPath) {
        artifactPath = join(workDir, `${tool.name}-${basename(new URL(tool.source_url).pathname)}`);
        process.stdout.write(`runtime-tool: downloading ${tool.name} ${tool.version} from ${tool.source_url}\n`);
        await download(tool.source_url, artifactPath);
      }
      const record = stageToolEntry(tool, { artifactPath, outDir });
      staged.push(record);
      process.stdout.write(
        `runtime-tool: staged ${tool.name} ${tool.version} sha256=${tool.sha256} (${record.version_output})\n`,
      );
    }
    const stagedManifest = { schema_version: MANIFEST_SCHEMA_VERSION, tools: staged };
    writeFileSync(join(outDir, "staged-tools.json"), `${JSON.stringify(stagedManifest, null, 2)}\n`, "utf8");
    return stagedManifest;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const command = argv[0];
  const options = { _files: [] };
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) fail(`unknown argument: ${arg}`);
    const key = arg.slice(2);
    if (key === "json") options.json = true;
    else if (key === "file") {
      const value = argv[++i];
      if (!value || !value.includes("=")) fail("--file expects name=path");
      const index = value.indexOf("=");
      options._files.push([value.slice(0, index), value.slice(index + 1)]);
    } else {
      if (i + 1 >= argv.length) fail(`missing value for ${arg}`);
      options[key] = argv[++i];
    }
  }
  return { command, options };
}

function required(options, key) {
  if (options[key] === undefined || options[key] === "") fail(`missing required option --${key}`);
  return options[key];
}

async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (command === "validate") {
    const manifestPath = required(options, "manifest");
    const manifest = loadManifest(manifestPath);
    if (options.json) {
      process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
    } else {
      for (const tool of manifest.tools) {
        process.stdout.write(
          `runtime-tool: ${tool.name} ${tool.version} ${tool.source_repository} -> ${tool.install_path} (${tool.version_check})\n`,
        );
      }
    }
    return;
  }
  if (command === "stage") {
    const files = Object.fromEntries(options._files);
    await stageManifest({
      manifestPath: required(options, "manifest"),
      outDir: required(options, "out"),
      files,
    });
    return;
  }
  if (command === "install") {
    installStagedTools({
      stagedManifestPath: required(options, "manifest"),
      toolsDir: required(options, "tools-dir"),
      root: options.root ?? null,
    });
    return;
  }
  if (command === "lock") {
    const text = `${lockToolLines(required(options, "manifest")).join("\n")}\n`;
    if (options.out) writeFileSync(options.out, text, "utf8");
    else process.stdout.write(text);
    return;
  }
  if (command === "verify-image") {
    verifyToolsInImage({
      manifestPath: required(options, "manifest"),
      image: required(options, "image"),
      podman: options.podman ?? "podman",
    });
    return;
  }
  fail("usage: runtime-tools.mjs <validate|stage|install|lock|verify-image> [options]");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`runtime-tools: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
