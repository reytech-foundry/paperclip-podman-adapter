import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { sha256File } from "../../image/runtime-tools.mjs";
import {
  ensureReleasePleaseMarkers,
  planToolSelection,
  renderToolSyncPrBody,
  selectOpenToolSyncPr,
  selectUpstreamRelease,
  toolSyncTitle,
  verifyAndUpdateToolManifest,
} from "./tool-release-tools.mjs";

const scriptRoot = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptRoot, "../..");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: "utf8", ...options });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
  }
  return result.stdout;
}

function sampleTool(overrides = {}) {
  return {
    name: "sampletool",
    version: "1.0.0",
    source_repository: "fixture-owner/sampletool",
    source_url: "https://github.com/fixture-owner/sampletool/releases/download/v1.0.0/sampletool-1.0.0-linux-x64.tar.gz",
    sha256: "a".repeat(64),
    install_path: "/usr/local/bin/sampletool",
    version_check: "sampletool --version",
    ...overrides,
  };
}

function sampleManifest(tools = [sampleTool()]) {
  return { schema_version: 1, tools };
}

function writeManifest(path, manifest) {
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

async function withTemp(fn) {
  const root = mkdtempSync(join(tmpdir(), "tool-release-test-"));
  try {
    return await fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function makeArchive(root, { name = "sampletool", version = "1.1.0", outputVersion = version } = {}) {
  const top = `${name}-${version}-linux-x64`;
  const src = join(root, "src");
  const dir = join(src, top);
  mkdirSync(dir, { recursive: true });
  const binary = join(dir, name);
  writeFileSync(binary, `#!/bin/sh\necho "${name} ${outputVersion}"\n`, "utf8");
  chmodSync(binary, 0o755);
  const assetName = `${name}-${version}-linux-x64.tar.gz`;
  const assetPath = join(root, assetName);
  run("tar", ["-czf", assetPath, "-C", src, top]);
  const digest = sha256File(assetPath);
  const checksumPath = join(root, `${assetName}.sha256`);
  writeFileSync(checksumPath, `${digest}  ${assetName}\n`, "utf8");
  return {
    assetName,
    checksumName: `${assetName}.sha256`,
    digest,
    assetPath,
    checksumPath,
    size: statSync(assetPath).size,
  };
}

function releaseMetadata(tag, archive, { digest = archive.digest, size = archive.size, extraAssets = [] } = {}) {
  return {
    tag_name: tag,
    draft: false,
    prerelease: false,
    published_at: "2026-12-22T00:00:00Z",
    assets: [
      { name: archive.assetName, state: "uploaded", size, digest: `sha256:${digest}` },
      { name: archive.checksumName, state: "uploaded", size: statSync(archive.checksumPath).size },
      ...extraAssets,
    ],
  };
}

function selectedFor(tag, archive, archiveOptions = {}) {
  const version = tag.replace(/^v/, "");
  return {
    tag,
    version,
    tool: "sampletool",
    source_repository: "fixture-owner/sampletool",
    asset_name: archive.assetName,
    checksum_asset_name: archive.checksumName,
    release: releaseMetadata(tag, archive, archiveOptions),
  };
}

function copyAssets(assetsDir, archive, { includeAsset = true, includeChecksum = true } = {}) {
  if (includeAsset) copyFileSync(archive.assetPath, join(assetsDir, archive.assetName));
  if (includeChecksum) copyFileSync(archive.checksumPath, join(assetsDir, archive.checksumName));
}

test("dispatch selection validates tool, source repository and plain tag", () => {
  const manifest = sampleManifest();
  const selected = planToolSelection({
    manifest,
    eventName: "repository_dispatch",
    dispatchPayload: { tool: "sampletool", source_repository: "fixture-owner/sampletool", tag: "v1.1.0" },
  });
  assert.deepEqual(selected, [
    { name: "sampletool", source_repository: "fixture-owner/sampletool", requested_tag: "v1.1.0" },
  ]);
  assert.throws(
    () =>
      planToolSelection({
        manifest,
        eventName: "repository_dispatch",
        dispatchPayload: { tool: "sampletool", source_repository: "other/sampletool", tag: "v1.1.0" },
      }),
    /does not match manifest/,
  );
  assert.throws(
    () =>
      planToolSelection({
        manifest,
        eventName: "repository_dispatch",
        dispatchPayload: { tool: "sampletool", source_repository: "fixture-owner/sampletool", tag: "1.1.0" },
      }),
    /plain vX\.Y\.Z/,
  );
  assert.throws(
    () =>
      planToolSelection({
        manifest,
        eventName: "repository_dispatch",
        dispatchPayload: { tool: "unknown", source_repository: "fixture-owner/unknown", tag: "v1.1.0" },
      }),
    /not declared in the manifest/,
  );
});

test("manual and scheduled selection stay manifest-driven", () => {
  const second = sampleTool({
    name: "othertool",
    install_path: "/usr/local/bin/othertool",
    source_repository: "fixture-owner/othertool",
    source_url:
      "https://github.com/fixture-owner/othertool/releases/download/v1.0.0/othertool-1.0.0-linux-x64.tar.gz",
    version_check: "othertool --version",
  });
  const manifest = sampleManifest([sampleTool(), second]);
  assert.equal(planToolSelection({ manifest, eventName: "schedule" }).length, 2);
  assert.deepEqual(
    planToolSelection({ manifest, eventName: "workflow_dispatch", inputs: { tool: "othertool", tag: "v2.0.0" } }),
    [{ name: "othertool", source_repository: "fixture-owner/othertool", requested_tag: "v2.0.0" }],
  );
  assert.equal(planToolSelection({ manifest, eventName: "workflow_dispatch", inputs: {} }).length, 2);
  assert.throws(
    () => planToolSelection({ manifest, eventName: "workflow_dispatch", inputs: { tool: "", tag: "v2.0.0" } }),
    /requires selecting exactly one tool/,
  );
  assert.throws(
    () => planToolSelection({ manifest, eventName: "workflow_dispatch", inputs: { tool: "othertool", tag: "latest" } }),
    /plain vX\.Y\.Z/,
  );
});

test("release selection picks the latest published plain release and requires assets", async () => {
  await withTemp(async (root) => {
    const manifest = sampleManifest();
    const archive = makeArchive(root);
    const archive100 = makeArchive(join(root, "older"), { version: "1.0.0" });
    const base = releaseMetadata("v1.1.0", archive);
    const releases = [
      { ...releaseMetadata("v1.2.0", archive), draft: true, published_at: "2026-12-24T00:00:00Z" },
      { ...releaseMetadata("v1.3.0", archive), prerelease: true, published_at: "2026-12-25T00:00:00Z" },
      base,
      { ...releaseMetadata("v1.0.0", archive100), published_at: "2026-12-01T00:00:00Z" },
    ];
    const selected = selectUpstreamRelease({ manifest, toolName: "sampletool", releases });
    assert.equal(selected.tag, "v1.1.0");
    assert.equal(selected.asset_name, archive.assetName);
    assert.equal(selected.checksum_asset_name, archive.checksumName);
    assert.equal(
      selectUpstreamRelease({ manifest, toolName: "sampletool", releases, requestedTag: "v1.0.0" }).version,
      "1.0.0",
    );
    const missingAssetRelease = {
      ...base,
      tag_name: "v1.4.0",
      published_at: "2026-12-26T00:00:00Z",
      assets: [{ name: "unrelated.txt", state: "uploaded" }],
    };
    assert.throws(
      () => selectUpstreamRelease({ manifest, toolName: "sampletool", releases: [missingAssetRelease] }),
      /missing asset/,
    );
    assert.throws(
      () =>
        selectUpstreamRelease({
          manifest,
          toolName: "sampletool",
          releases: [{ ...base, draft: true }],
          requestedTag: "v1.1.0",
        }),
      /not published/,
    );
    assert.throws(
      () =>
        selectUpstreamRelease({
          manifest,
          toolName: "sampletool",
          releases: [{ ...base, prerelease: true }],
          requestedTag: "v1.1.0",
        }),
      /prerelease/,
    );
    assert.throws(
      () =>
        selectUpstreamRelease({ manifest, toolName: "sampletool", releases, requestedTag: "v9.9.9" }),
      /expected exactly one/,
    );
    assert.throws(
      () => selectUpstreamRelease({ manifest, toolName: "sampletool", releases, requestedTag: "1.1.0" }),
      /plain vX\.Y\.Z/,
    );
  });
});

test("matching fake upstream release updates the manifest entry only", async () => {
  await withTemp(async (root) => {
    const assetsDir = join(root, "assets");
    mkdirSync(assetsDir);
    const archive = makeArchive(root);
    copyAssets(assetsDir, archive);
    const second = sampleTool({
      name: "othertool",
      install_path: "/usr/local/bin/othertool",
      source_repository: "fixture-owner/othertool",
      source_url: "https://github.com/fixture-owner/othertool/releases/download/v1.0.0/othertool-1.0.0-linux-x64.tar.gz",
      version_check: "othertool --version",
    });
    const manifestPath = join(root, "tools.json");
    const outPath = join(root, "updated-tools.json");
    const verifiedPath = join(root, "verified.json");
    writeManifest(manifestPath, sampleManifest([sampleTool(), second]));
    const beforeText = readFileSync(manifestPath, "utf8");
    const verified = verifyAndUpdateToolManifest({
      manifestPath,
      toolName: "sampletool",
      tag: "v1.1.0",
      assetsDir,
      selected: selectedFor("v1.1.0", archive),
      outManifestPath: outPath,
      verifiedOut: verifiedPath,
    });
    assert.equal(verified.changed, true);
    assert.equal(verified.version, "1.1.0");
    assert.equal(verified.sha256, archive.digest);
    assert.equal(
      verified.source_url,
      "https://github.com/fixture-owner/sampletool/releases/download/v1.1.0/sampletool-1.1.0-linux-x64.tar.gz",
    );
    assert.match(verified.version_check_output, /sampletool 1\.1\.0/);
    const updated = JSON.parse(readFileSync(outPath, "utf8"));
    assert.equal(updated.tools[0].version, "1.1.0");
    assert.equal(updated.tools[0].sha256, archive.digest);
    assert.deepEqual(updated.tools[1], second);
    assert.equal(readFileSync(manifestPath, "utf8"), beforeText, "source manifest is not mutated unless chosen as output");
    assert.equal(JSON.parse(readFileSync(verifiedPath, "utf8")).version, "1.1.0");
  });
});

test("missing or mismatched asset, checksum, version and release metadata fail closed", async () => {
  await withTemp(async (root) => {
    const archive = makeArchive(root);
    const manifestPath = join(root, "tools.json");
    writeManifest(manifestPath, sampleManifest());

    const missingDir = join(root, "missing");
    mkdirSync(missingDir);
    assert.throws(
      () =>
        verifyAndUpdateToolManifest({
          manifestPath,
          toolName: "sampletool",
          tag: "v1.1.0",
          assetsDir: missingDir,
          selected: selectedFor("v1.1.0", archive),
          outManifestPath: join(root, "out.json"),
        }),
      /asset is missing/,
    );

    const noChecksumDir = join(root, "no-checksum");
    mkdirSync(noChecksumDir);
    copyAssets(noChecksumDir, archive, { includeChecksum: false });
    assert.throws(
      () =>
        verifyAndUpdateToolManifest({
          manifestPath,
          toolName: "sampletool",
          tag: "v1.1.0",
          assetsDir: noChecksumDir,
          selected: selectedFor("v1.1.0", archive),
          outManifestPath: join(root, "out.json"),
        }),
      /checksum is missing/,
    );

    const badChecksumDir = join(root, "bad-checksum");
    mkdirSync(badChecksumDir);
    copyAssets(badChecksumDir, archive);
    writeFileSync(join(badChecksumDir, archive.checksumName), `${"b".repeat(64)}  ${archive.assetName}\n`, "utf8");
    assert.throws(
      () =>
        verifyAndUpdateToolManifest({
          manifestPath,
          toolName: "sampletool",
          tag: "v1.1.0",
          assetsDir: badChecksumDir,
          selected: selectedFor("v1.1.0", archive),
          outManifestPath: join(root, "out.json"),
        }),
      /checksum mismatch/,
    );

    const goodDir = join(root, "good");
    mkdirSync(goodDir);
    copyAssets(goodDir, archive);
    assert.throws(
      () =>
        verifyAndUpdateToolManifest({
          manifestPath,
          toolName: "sampletool",
          tag: "v1.1.0",
          assetsDir: goodDir,
          selected: selectedFor("v1.1.0", archive, { digest: "c".repeat(64) }),
          outManifestPath: join(root, "out.json"),
        }),
      /release asset digest/,
    );

    const wrongVersionArchive = makeArchive(join(root, "wrong-version"), {
      version: "1.1.0",
      outputVersion: "1.1.9",
    });
    assert.throws(
      () =>
        verifyAndUpdateToolManifest({
          manifestPath,
          toolName: "sampletool",
          tag: "v1.1.0",
          assetsDir: join(root, "wrong-version"),
          selected: selectedFor("v1.1.0", wrongVersionArchive),
          outManifestPath: join(root, "out.json"),
        }),
      /version check output does not report 1\.1\.0/,
    );

    const wrongRepo = selectedFor("v1.1.0", archive);
    wrongRepo.source_repository = "someone-else/sampletool";
    assert.throws(
      () =>
        verifyAndUpdateToolManifest({
          manifestPath,
          toolName: "sampletool",
          tag: "v1.1.0",
          assetsDir: goodDir,
          selected: wrongRepo,
          outManifestPath: join(root, "out.json"),
        }),
      /does not match manifest/,
    );
  });
});

test("already pinned checksum drift and downgrades fail closed", async () => {
  await withTemp(async (root) => {
    const assetsDir = join(root, "assets");
    mkdirSync(assetsDir);
    const archive = makeArchive(root);
    copyAssets(assetsDir, archive);

    const pinnedPath = join(root, "pinned.json");
    writeManifest(
      pinnedPath,
      sampleManifest([
        sampleTool({
          version: "1.1.0",
          source_url:
            "https://github.com/fixture-owner/sampletool/releases/download/v1.1.0/sampletool-1.1.0-linux-x64.tar.gz",
          sha256: "a".repeat(64),
        }),
      ]),
    );
    assert.throws(
      () =>
        verifyAndUpdateToolManifest({
          manifestPath: pinnedPath,
          toolName: "sampletool",
          tag: "v1.1.0",
          assetsDir,
          selected: selectedFor("v1.1.0", archive),
          outManifestPath: join(root, "out.json"),
        }),
      /does not match manifest/,
    );

    const newerPath = join(root, "newer.json");
    writeManifest(
      newerPath,
      sampleManifest([
        sampleTool({
          version: "2.0.0",
          source_url:
            "https://github.com/fixture-owner/sampletool/releases/download/v2.0.0/sampletool-2.0.0-linux-x64.tar.gz",
          sha256: "d".repeat(64),
        }),
      ]),
    );
    assert.throws(
      () =>
        verifyAndUpdateToolManifest({
          manifestPath: newerPath,
          toolName: "sampletool",
          tag: "v1.1.0",
          assetsDir,
          selected: selectedFor("v1.1.0", archive),
          outManifestPath: join(root, "out.json"),
        }),
      /is not newer/,
    );
  });
});

test("already synchronized release is verified with no manifest change", async () => {
  await withTemp(async (root) => {
    const assetsDir = join(root, "assets");
    mkdirSync(assetsDir);
    const archive = makeArchive(root);
    copyAssets(assetsDir, archive);
    const manifestPath = join(root, "tools.json");
    writeManifest(
      manifestPath,
      sampleManifest([
        sampleTool({
          version: "1.1.0",
          source_url:
            "https://github.com/fixture-owner/sampletool/releases/download/v1.1.0/sampletool-1.1.0-linux-x64.tar.gz",
          sha256: archive.digest,
        }),
      ]),
    );
    const verified = verifyAndUpdateToolManifest({
      manifestPath,
      toolName: "sampletool",
      tag: "v1.1.0",
      assetsDir,
      selected: selectedFor("v1.1.0", archive),
      outManifestPath: join(root, "out.json"),
    });
    assert.equal(verified.changed, false);
    assert.deepEqual(verified.before, verified.after);
  });
});

test("multiple open sync PRs for one tool fail closed", () => {
  assert.deepEqual(selectOpenToolSyncPr([], "sampletool"), { count: 0, branch: null, number: null });
  assert.deepEqual(
    selectOpenToolSyncPr(
      [
        { number: 7, headRefName: "tool-sync/sampletool/v1.1.0" },
        { number: 8, headRefName: "tool-sync/othertool/v2.0.0" },
      ],
      "sampletool",
    ),
    { count: 1, branch: "tool-sync/sampletool/v1.1.0", number: 7 },
  );
  assert.throws(
    () =>
      selectOpenToolSyncPr(
        [
          { number: 7, headRefName: "tool-sync/sampletool/v1.1.0" },
          { number: 9, headRefName: "tool-sync/sampletool/v1.2.0" },
        ],
        "sampletool",
      ),
    /multiple open tool-sync PRs/,
  );
});

test("PR body names the conventional tool sync title and no auto-merge", () => {
  const entry = sampleTool();
  const after = sampleTool({
    version: "1.1.0",
    source_url:
      "https://github.com/fixture-owner/sampletool/releases/download/v1.1.0/sampletool-1.1.0-linux-x64.tar.gz",
    sha256: "e".repeat(64),
  });
  const verified = {
    name: "sampletool",
    tag: "v1.1.0",
    version: "1.1.0",
    source_repository: entry.source_repository,
    asset_name: "sampletool-1.1.0-linux-x64.tar.gz",
    checksum_asset_name: "sampletool-1.1.0-linux-x64.tar.gz.sha256",
    sha256: after.sha256,
    version_check: "sampletool --version",
    version_check_output: "sampletool 1.1.0",
    before: entry,
    after,
  };
  const body = renderToolSyncPrBody({
    verified,
    beforeManifest: sampleManifest(),
    afterManifest: sampleManifest([after]),
    beforeDigest: "sha256:" + "1".repeat(64),
    afterDigest: "sha256:" + "2".repeat(64),
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
  });
  assert.equal(toolSyncTitle("sampletool", "1.1.0"), "fix(tool): sync sampletool 1.1.0");
  assert.match(body, /Title: `fix\(tool\): sync sampletool 1\.1\.0`/);
  assert.match(body, /never auto-merged/);
  assert.match(body, /does not create, push, sign or publish/);
  assert.match(body, /`1\.0\.0` \| `1\.1\.0`/);
});

test("release-please markers are restored around the lock image line", () => {
  const lock = "digest=sha256:abc\nimage=ghcr.io/example/runtime:v1.0.0\nnext=value\n";
  const restored = ensureReleasePleaseMarkers(lock);
  assert.equal(restored.changed, true);
  assert.equal(
    restored.text,
    "digest=sha256:abc\n# x-release-please-start-version\nimage=ghcr.io/example/runtime:v1.0.0\n# x-release-please-end\nnext=value\n",
  );
  const again = ensureReleasePleaseMarkers(restored.text);
  assert.equal(again.changed, false);
  assert.equal(again.text, restored.text);
  assert.throws(() => ensureReleasePleaseMarkers("digest=sha256:abc\n"), /no image= line/);
  const misplaced =
    "# x-release-please-start-version\nimage=ghcr.io/example/runtime:v1.0.0\nother=1\n# x-release-please-end\n";
  const normalized = ensureReleasePleaseMarkers(misplaced);
  assert.equal(normalized.changed, true);
  assert.equal(
    normalized.text,
    "# x-release-please-start-version\nimage=ghcr.io/example/runtime:v1.0.0\n# x-release-please-end\nother=1\n",
  );
});

function workflowStep(workflow, name) {
  const marker = `- name: ${name}`;
  const start = workflow.indexOf(marker);
  assert.notEqual(start, -1, `missing workflow step: ${name}`);
  const rest = workflow.slice(start + marker.length);
  const next = rest.search(/\n      - name: /);
  return next === -1 ? rest : rest.slice(0, next);
}

test("promotion workflow is tool-agnostic, reviewed-only and never auto-merges or publishes", () => {
  const workflow = readFileSync(resolve(repoRoot, ".github/workflows/promote-tool-release.yml"), "utf8");
  assert.match(workflow, /repository_dispatch:/);
  assert.match(workflow, /schedule:/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /tool-release-published/);
  assert.doesNotMatch(workflow, /ripwire/);
  assert.match(workflow, /node \.github\/scripts\/tool-release-tools\.mjs plan/);
  assert.match(workflow, /node \.github\/scripts\/tool-release-tools\.mjs select-release/);
  assert.match(workflow, /node \.github\/scripts\/tool-release-tools\.mjs verify-and-update/);
  assert.match(workflow, /node \.github\/scripts\/tool-release-tools\.mjs select-sync-pr/);
  assert.match(workflow, /node \.github\/scripts\/tool-release-tools\.mjs render-pr-body/);
  assert.match(workflow, /node \.github\/scripts\/tool-release-tools\.mjs restore-lock-markers/);
  assert.match(workflow, /permission-contents:\s*write/);
  assert.match(workflow, /permission-pull-requests:\s*write/);
  assert.doesNotMatch(workflow, /gh pr merge|--auto|publish-runtime-image\.yml|podman push|skopeo copy|cosign sign/);
});

test("promotion workflow reads upstream releases without the adapter-scoped token", () => {
  const workflow = readFileSync(resolve(repoRoot, ".github/workflows/promote-tool-release.yml"), "utf8");
  assert.doesNotMatch(workflow, /github\.token/, "the adapter-scoped token cannot read other repositories");
  const resolveStep = workflowStep(workflow, "Resolve and download the published tool release assets");
  assert.doesNotMatch(resolveStep, /\bgh\s+(?:api|release)\b|GH_TOKEN/);
  assert.match(resolveStep, /curl --fail/);
  assert.match(
    resolveStep,
    /https:\/\/api\.github\.com\/repos\/\$\{SOURCE_REPOSITORY\}\/releases\?per_page=100/,
  );
  assert.match(
    resolveStep,
    /https:\/\/github\.com\/\$\{SOURCE_REPOSITORY\}\/releases\/download\/\$\{tag\}\/\$\{asset\}/,
  );
  assert.match(
    resolveStep,
    /https:\/\/github\.com\/\$\{SOURCE_REPOSITORY\}\/releases\/download\/\$\{tag\}\/\$\{checksum_asset\}/,
  );
  const appTokenStep = workflowStep(workflow, "Mint scoped App token for adapter PR updates");
  assert.match(
    appTokenStep,
    /repositories: \|\s*\n\s+\$\{\{ github\.event\.repository\.name \}\}/,
    "the App token must stay scoped to the adapter repository",
  );
  assert.doesNotMatch(appTokenStep, /SOURCE_REPOSITORY|matrix\.source_repository/);
  const restore = workflow.indexOf("node .github/scripts/tool-release-tools.mjs restore-lock-markers");
  const copyLock = workflow.indexOf('cp image/build.lock "$WORK/after-build.lock"');
  assert.ok(restore !== -1 && copyLock !== -1 && restore < copyLock, "markers must be restored before copying the lock");
});
