import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHECKSUM_ORDER,
  TRACKED_HELPER_KEY_SHA256,
  assertExactAssets,
  assertReleaseState,
  assetNames,
  checksumEntryNames,
  expectedAssetNames,
  parseChecksumLines,
  selectDraftRelease,
  shortShaOf,
  writeReleaseNotes,
} from "./release-tools.mjs";

test("adapter release has exactly seven named assets and four checksum entries in order", () => {
  const names = assetNames("1.2.3", "abcdef012345");
  assert.equal(names.archive, "paperclip-podman-environment-1.2.3.tar.gz");
  assert.equal(names.bundle, "paperclip-podman-environment-1.2.3.sigstore.json");
  assert.equal(names.manifest, "release-manifest.json");
  assert.equal(names.source, "paperclip-podman-adapter-source-abcdef012345.tar.gz");
  assert.equal(names.versions, "versions.txt");
  assert.equal(names.checksums, "SHA256SUMS");
  assert.equal(names.publicKey, "paperclip-podman-adapter-cosign.pub");
  assert.equal(CHECKSUM_ORDER.length, 4);
  assert.deepEqual(expectedAssetNames("1.2.3", "abcdef012345").length, 7);
  assert.deepEqual(checksumEntryNames("1.2.3", "abcdef012345"), [
    names.archive,
    names.source,
    names.manifest,
    names.versions,
  ]);
});

test("four-line SHA256SUMS parser enforces exact count, order and safe names", () => {
  const names = assetNames("1.0.0", "aaaaaaaaaaaa");
  const order = checksumEntryNames("1.0.0", "aaaaaaaaaaaa");
  const line = (name, n) => `${String(n).repeat(64)}  ${name}`;
  const text = `${[names.archive, names.source, names.manifest, names.versions].map((n, i) => line(n, i + 1)).join("\n")}\n`;
  const parsed = parseChecksumLines(text, order);
  assert.equal(parsed.length, 4);
  assert.deepEqual(parsed.map((e) => e.name), order);
  assert.throws(() => parseChecksumLines(`${text}${line("extra.txt", 5)}\n`, order), /exactly 4/);
  assert.throws(
    () => parseChecksumLines(text, [names.archive, names.manifest, names.source, names.versions]),
    /order must be/,
  );
  assert.throws(
    () => parseChecksumLines(text.replace(names.versions, "../escape"), order),
    /unsafe name/,
  );
});

test("draft validation accepts only an unpublished draft targeting the exact commit", () => {
  const sha = "b".repeat(40);
  const base = {
    id: 7,
    tag_name: "v1.0.0",
    draft: true,
    prerelease: false,
    target_commitish: sha,
    html_url: "https://example.invalid/release",
    body: "",
    assets: [],
  };
  const selected = selectDraftRelease([base], { tag: "v1.0.0", sourceSha: sha });
  assert.equal(selected.id, 7);
  assert.throws(
    () => selectDraftRelease([{ ...base, draft: false }], { tag: "v1.0.0", sourceSha: sha }),
    /not an unpublished draft/,
  );
  assert.throws(
    () => selectDraftRelease([{ ...base, target_commitish: "c".repeat(40) }], { tag: "v1.0.0", sourceSha: sha }),
    /does not match source commit/,
  );
  assert.throws(
    () => selectDraftRelease([{ ...base, assets: [{ name: "existing", size: 1 }] }], { tag: "v1.0.0", sourceSha: sha }),
    /refusing to overwrite/,
  );
});

test("shortShaOf requires a full lowercase commit and returns twelve hex characters", () => {
  assert.equal(shortShaOf("a".repeat(40)), "a".repeat(12));
  assert.throws(() => shortShaOf("main"), /full 40-character SHA/);
  assert.throws(() => shortShaOf("A".repeat(40)), /full 40-character SHA/);
});

test("helper promotion App token requests scoped permissions including cross-repo attestations read", () => {
  const workflow = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), "../workflows/promote-helper-release.yml"),
    "utf8",
  );
  const start = workflow.indexOf("- name: Mint scoped App token for helper release reads and adapter PR updates");
  assert.notEqual(start, -1, "promotion App token step not found");
  const step = workflow.slice(start, workflow.indexOf("\n      - name: ", start + 1));
  assert.match(step, /permission-contents:\s*write/);
  assert.match(step, /permission-pull-requests:\s*write/);
  assert.match(step, /permission-attestations:\s*read/);
  assert.match(workflow, /GH_TOKEN:\s*\$\{\{\s*steps\.app-token\.outputs\.token\s*\}\}/);
});

test("helper promotion builds and validates against the adapter release version, not the helper version", () => {
  const workflow = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), "../workflows/promote-helper-release.yml"),
    "utf8",
  );
  const start = workflow.indexOf("- name: Rebuild the runtime image from the verified helper candidate");
  assert.notEqual(start, -1, "helper promotion rebuild step not found");
  const step = workflow.slice(start, workflow.indexOf("\n      - name: ", start + 1));
  assert.match(step, /adapter_version="\$\(sed -n 's\/\^IMAGE_VERSION=\/\/p' image\/pins\.env \| head -n1\)"/);
  assert.match(step, /--build --tag "\$adapter_tag"/);
  assert.match(step, /--version "\$adapter_version"/);
  assert.match(step, /--tag "\$adapter_tag"/);
  assert.doesNotMatch(step, /--build --tag "v\$\{VERSION\}"/);
  assert.doesNotMatch(step, /--version "\$VERSION"/);
  assert.doesNotMatch(step, /--tag "v\$\{VERSION\}"/);
});

test("release job warms the npm cache from the lockfile before offline plugin packaging", () => {
  const workflow = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), "../workflows/release.yml"),
    "utf8",
  );
  const releaseStart = workflow.indexOf("\n  release:\n");
  assert.notEqual(releaseStart, -1, "release job not found");
  const releaseJob = workflow.slice(releaseStart);
  const warmStart = releaseJob.indexOf("- name: Warm the npm cache from the checked-in plugin lockfile");
  assert.notEqual(warmStart, -1, "npm cache warm step not found in release job");
  const packageStart = releaseJob.indexOf("release-tools.mjs package");
  assert.notEqual(packageStart, -1, "package step not found in release job");
  assert.ok(warmStart < packageStart, "npm cache must be warmed before the package step runs offline");
  const warmStep = releaseJob.slice(warmStart, packageStart);
  assert.match(warmStep, /working-directory:\s*environment-plugin/);
  assert.match(warmStep, /npm ci --ignore-scripts --no-audit --no-fund/);
});

test("release notes are written outside the exact seven-asset directory", () => {
  const root = mkdtempSync(join(tmpdir(), "adapter-release-notes-"));
  try {
    const outDir = join(root, "release-work/out");
    const notesFile = join(root, "release-work/RELEASE-NOTES.md");
    mkdirSync(outDir, { recursive: true });
    for (const [index, name] of expectedAssetNames("1.0.0", "aaaaaaaaaaaa").entries()) {
      writeFileSync(join(outDir, name), `asset-${index}\n`, "utf8");
    }
    const digest = `sha256:${"1".repeat(64)}`;
    const args = {
      outDir,
      notesFile,
      baseBody: "## 1.0.0 (2026-12-20)\n\nRelease notes.",
      version: "1.0.0",
      shortSha: "aaaaaaaaaaaa",
      sourceSha: "a".repeat(40),
      nodeVersion: "v24.22.3",
      repo: "reytech-foundry/paperclip-podman-adapter",
      tag: "v1.0.0",
      workflowRunUrl: "https://github.com/reytech-foundry/paperclip-podman-adapter/actions/runs/1",
      imageWorkflowRunUrl: "https://github.com/reytech-foundry/paperclip-podman-adapter/actions/runs/1",
      attestationUrl: "https://github.com/reytech-foundry/paperclip-podman-adapter/attestations/1",
      imageDigest: digest,
      imageRef: `ghcr.io/reytech-foundry/paperclip-podman-runtime@${digest}`,
      imageSbomSha256: "2".repeat(64),
      adapterKeyFingerprint: "3".repeat(64),
      helperKeyFingerprint: TRACKED_HELPER_KEY_SHA256,
    };
    const content = writeReleaseNotes(args);
    assert.match(content, /## Release automation metadata/);
    assert.match(content, /### Asset digests/);
    assert.match(content, /not an uploaded release asset/);
    for (const [index, name] of expectedAssetNames("1.0.0", "aaaaaaaaaaaa").entries()) {
      const digest = createHash("sha256").update(`asset-${index}\n`).digest("hex");
      assert.ok(
        content.includes(`| \`${name}\` | \`${digest}\` |`),
        `release notes must list the digest for ${name}`,
      );
    }
    assert.ok(readFileSync(notesFile, "utf8").includes("## Release automation metadata"));
    assert.equal(readdirSync(outDir).length, 7);
    assert.ok(!readdirSync(outDir).includes("RELEASE-NOTES.md"));
    assert.equal(assertExactAssets(outDir, "1.0.0", "aaaaaaaaaaaa").length, 7);
    assert.throws(
      () => writeReleaseNotes({ ...args, notesFile: join(outDir, "RELEASE-NOTES.md") }),
      /asset directory mismatch/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("release workflow keeps draft notes outside the seven-asset upload set", () => {
  const workflow = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), "../workflows/release.yml"),
    "utf8",
  );
  assert.doesNotMatch(workflow, /release-work\/out\/RELEASE-NOTES\.md/);
  const notesFileArgs = workflow.match(/--notes-file "\$RUNNER_TEMP\/release-work\/RELEASE-NOTES\.md"/g) ?? [];
  assert.ok(notesFileArgs.length >= 4, "notes creation, both verifications and draft edit must use the external notes file");
  const uploadStart = workflow.indexOf("- name: Upload the exact seven-asset set to the existing draft");
  assert.notEqual(uploadStart, -1, "upload step not found");
  const uploadEnd = workflow.indexOf("\n      - name: ", uploadStart + 1);
  const uploadStep = workflow.slice(uploadStart, uploadEnd === -1 ? undefined : uploadEnd);
  assert.doesNotMatch(uploadStep, /RELEASE-NOTES\.md/);
});

test("release state reads the version field from package manifests and lockfile", () => {
  const root = mkdtempSync(join(tmpdir(), "adapter-release-state-"));
  const repoRoot = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
  try {
    const digest = `sha256:${"1".repeat(64)}`;
    const helperSha = "2".repeat(64);
    const helperCommit = "3".repeat(40);
    const bundleSha = "4".repeat(64);
    mkdirSync(join(root, "environment-plugin/src"), { recursive: true });
    mkdirSync(join(root, "image"), { recursive: true });
    mkdirSync(join(root, "release"), { recursive: true });
    copyFileSync(
      join(repoRoot, "release/keycloak-mcp-helper-cosign.pub"),
      join(root, "release/keycloak-mcp-helper-cosign.pub"),
    );
    copyFileSync(
      join(repoRoot, "release/paperclip-podman-adapter-cosign.pub"),
      join(root, "release/paperclip-podman-adapter-cosign.pub"),
    );
    const writeJson = (rel, value) => writeFileSync(join(root, rel), `${JSON.stringify(value, null, 2)}\n`, "utf8");
    writeJson("environment-plugin/package.json", { name: "paperclip-podman-environment", version: "1.0.0" });
    writeJson("environment-plugin/plugin.manifest.json", { id: "paperclip.podman-environment", version: "1.0.0" });
    writeJson("environment-plugin/package-lock.json", {
      name: "paperclip-podman-environment",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: { "": { name: "paperclip-podman-environment", version: "1.0.0" } },
    });
    writeFileSync(
      join(root, "image/pins.env"),
      [
        `HELPER_VERSION=1.0.0`,
        `HELPER_TARBALL_URL=https://github.com/reytech-foundry/keycloak-mcp-helper/releases/download/v1.0.0/keycloak-mcp-helper-1.0.0.tgz`,
        `HELPER_TARBALL_SHA256=${helperSha}`,
        `HELPER_SOURCE_COMMIT=${helperCommit}`,
        `HELPER_PROVENANCE_BUNDLE_SHA256=${bundleSha}`,
        `HELPER_PROVENANCE_IDENTITY=key:release/cosign.pub@sha256:${TRACKED_HELPER_KEY_SHA256}`,
        `IMAGE_REPO=ghcr.io/reytech-foundry/paperclip-podman-runtime`,
        `IMAGE_VERSION=1.0.0`,
        "",
      ].join("\n"),
      "utf8",
    );
    const toolsManifest = {
      schema_version: 1,
      tools: [
        {
          name: "sampletool",
          version: "1.0.0",
          source_repository: "fixture-owner/sampletool",
          source_url:
            "https://github.com/fixture-owner/sampletool/releases/download/v1.0.0/sampletool-1.0.0-linux-x64.tar.gz",
          sha256: "7".repeat(64),
          install_path: "/usr/local/bin/sampletool",
          version_check: "sampletool --version",
        },
      ],
    };
    const toolsManifestText = `${JSON.stringify(toolsManifest, null, 2)}\n`;
    writeFileSync(join(root, "image/tools.json"), toolsManifestText, "utf8");
    const toolsManifestSha = createHash("sha256").update(toolsManifestText).digest("hex");
    writeFileSync(
      join(root, "image/build.lock"),
      [
        `image=ghcr.io/reytech-foundry/paperclip-podman-runtime:v1.0.0`,
        `digest=${digest}`,
        `platform=linux/amd64`,
        `tools_manifest_sha256=${toolsManifestSha}`,
        `tool_sampletool_version=1.0.0`,
        `tool_sampletool_source_repository=fixture-owner/sampletool`,
        `tool_sampletool_source_url=https://github.com/fixture-owner/sampletool/releases/download/v1.0.0/sampletool-1.0.0-linux-x64.tar.gz`,
        `tool_sampletool_sha256=${"7".repeat(64)}`,
        `tool_sampletool_install_path=/usr/local/bin/sampletool`,
        `tool_sampletool_version_check=sampletool --version`,
        `helper_version=1.0.0`,
        `helper_tarball_sha256=${helperSha}`,
        `helper_source_commit=${helperCommit}`,
        `helper_provenance_bundle_sha256=${bundleSha}`,
        `helper_provenance_identity=key:release/cosign.pub@sha256:${TRACKED_HELPER_KEY_SHA256}`,
        `installed_helper_inventory_sha256=${"5".repeat(64)}`,
        `installed_inventory_sha256=${"6".repeat(64)}`,
        "",
      ].join("\n"),
      "utf8",
    );
    writeFileSync(
      join(root, "environment-plugin/src/config.js"),
      `export const PINNED_IMAGE_DIGEST = "${digest}";\n`,
      "utf8",
    );
    writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n\n## 1.0.0\n", "utf8");
    const args = {
      repoRoot: root,
      version: "1.0.0",
      tag: "v1.0.0",
      sourceSha: "a".repeat(40),
      shortSha: "aaaaaaaaaaaa",
    };
    assert.equal(assertReleaseState(args).imageDigest, digest);
    writeJson("environment-plugin/package.json", { name: "paperclip-podman-environment", version: "1.0.1" });
    assert.throws(
      () => assertReleaseState(args),
      /environment-plugin\/package\.json version 1\.0\.1 does not match 1\.0\.0/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
