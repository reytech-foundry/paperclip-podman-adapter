// image/offline.test.mjs — synthetic, host-free checks for paperclip-podman-runtime.
//
// Run with: node --test image/offline.test.mjs
// No builder, container, registry, network or host write is involved.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { chmod, mkdtemp, mkdir, cp, readFile, writeFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");

function sh(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: "utf8", stdio: "pipe", ...opts });
}

function shAll(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  return `${r.stdout ?? ""}${r.stderr ?? ""}`;
}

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

const pins = parseEnv(await readFile(resolve(here, "pins.env"), "utf8"));
const configSrc = await readFile(resolve(repoRoot, "environment-plugin/src/config.js"), "utf8");
const pkg = JSON.parse(await readFile(resolve(repoRoot, "environment-plugin/package.json"), "utf8"));
const manifest = JSON.parse(await readFile(resolve(repoRoot, "environment-plugin/plugin.manifest.json"), "utf8"));
const lock = parseEnv(await readFile(resolve(here, "build.lock"), "utf8"));
const pinnedDigest = configSrc.match(/export const PINNED_IMAGE_DIGEST =\s*\n?\s*"(sha256:[0-9a-f]{64})";/)?.[1];

test("Containerfile + pins + plugin contract pass the offline parser", () => {
  const out = sh("node", [resolve(here, "check-containerfile.mjs")]);
  assert.match(out, /0 failed/);
});

test("secret tripwire passes", () => {
  const out = sh("bash", [resolve(here, "check-no-secrets.sh")]);
  assert.match(out, /check-no-secrets: ok/);
});

test("check-build-lock passes on an absent lock and on a valid lock, fails on drift", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "pc-lock-"));
  try {
    const checker = resolve(here, "check-build-lock.mjs");
    const absentPath = join(tmp, "absent.lock");
    const absent = sh("node", [checker, "--lock", absentPath]);
    assert.match(absent, /absent .*skip, pass/);

    const inventory = [
      "alpine-baselayout-3.7.0-r0",
      "busybox-1.37.0-r0",
      `${pins.APK_GIT_PACKAGE}-${pins.APK_GIT_VERSION}`,
      `${pins.APK_CA_CERTIFICATES_PACKAGE}-${pins.APK_CA_CERTIFICATES_VERSION}`,
    ].sort();
    const invHash = createHash("sha256").update(`${inventory.join("\n")}\n`).digest("hex");
    const good = [
      "# x-release-please-start-version",
      `image=${pins.IMAGE_REPO}:${pins.IMAGE_VERSION}`,
      "# x-release-please-end",
      `digest=sha256:${"c".repeat(64)}`,
      "image_id=abc",
      "size_bytes=123",
      `base_image=${pins.BASE_IMAGE}`,
      `opencode_version=${pins.OPENCODE_VERSION}`,
      "source_date_epoch=1767225600",
      "platform=linux/amd64",
      `alpine_version=${pins.ALPINE_VERSION}`,
      `apk_git_version=${pins.APK_GIT_VERSION}`,
      `apk_ca_certificates_version=${pins.APK_CA_CERTIFICATES_VERSION}`,
      `installed_inventory_sha256=${invHash}`,
      "installed_inventory_begin",
      ...inventory,
      "installed_inventory_end",
      "",
    ].join("\n");
    const goodPath = join(tmp, "good.lock");
    await writeFile(goodPath, good);
    const goodOut = sh("node", [checker, "--lock", goodPath]);
    assert.match(goodOut, /0 failed/);

    const drift = good.replace(`${pins.APK_GIT_VERSION}`, "0.0.1-r0");
    const driftPath = join(tmp, "drift.lock");
    await writeFile(driftPath, drift);
    let failed = false;
    try {
      sh("node", [checker, "--lock", driftPath]);
    } catch {
      failed = true;
    }
    assert.equal(failed, true, "a drifted inventory must fail closed");

    const noMarkers = good
      .split("\n")
      .filter((line) => !line.startsWith("# x-release-please-"))
      .join("\n");
    const noMarkersPath = join(tmp, "no-markers.lock");
    await writeFile(noMarkersPath, noMarkers);
    assert.throws(
      () => sh("node", [checker, "--lock", noMarkersPath]),
      /must be surrounded by # x-release-please-start-version/,
      "a lock without release-please markers must fail closed",
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("build.sh parses with a bash shebang, and never pushes/logs in", async () => {
  sh("bash", ["-n", resolve(here, "build.sh")]);
  const text = await readFile(resolve(here, "build.sh"), "utf8");
  assert.match(text, /^#!\/usr\/bin\/env bash\n/, "build.sh should have a bash shebang");
  assert.doesNotMatch(text, /podman\s+push|skopeo\s+copy|podman\s+login|docker\s+login/);
});

function buildShProgram() {
  return [
    "set -euo pipefail",
    'source "$BUILD_SH"',
    "fetch_opencode() { :; }",
    "fetch_helper() { mkdir -p \"$1/helper/dist/bin\" \"$1/helper/dist/plugin\"; : > \"$1/helper/dist/bin/keycloak-mcp-bridge.js\"; : > \"$1/helper/dist/plugin/opencode-agentgateway-auth.js\"; }",
    "fetch_glibc_runtime() { :; }",
    "fetch_tools() { :; }",
    "verify_tools_image() { :; }",
    "podman() {",
    '  case "$1" in',
    "    image)",
    '      case "$2" in',
    "        inspect)",
    '          if [ "${3:-}" = "--format" ]; then',
    '            case "${4:-}" in',
    '              *Digest*) printf \'sha256:%s\\n\' "$FAKE_DIGEST" ;;',
    '              *Id*) printf \'sha256:%s\\n\' "$FAKE_ID" ;;',
    '              *Size*) printf \'123\\n\' ;;',
    '              *) printf \'sha256:%s\\n\' "$FAKE_DIGEST" ;;',
    "            esac",
    "          fi",
    "          return 0",
    "          ;;",
    "      esac",
    "      ;;",
    "    build)",
    '      if [ "${FAIL_BUILD:-0}" = "1" ]; then',
    "        printf 'podman build: simulated refusal\\n' >&2",
    "        return 42",
    "      fi",
    "      return 0",
    "      ;;",
    "    save)",
    "      local out=\"\"",
    "      shift",
    "      while [ $# -gt 0 ]; do",
    "        case \"$1\" in",
    "          -o|--output) out=\"$2\"; shift 2 ;;",
    "          *) shift ;;",
    "        esac",
    "      done",
    "      mkdir -p \"${out}.d\"",
    "      printf '{\"manifests\":[{\"digest\":\"sha256:%s\"}]}' \"$FAKE_DIGEST\" > \"${out}.d/index.json\"",
    "      tar -cf \"$out\" -C \"${out}.d\" index.json",
    "      rm -rf \"${out}.d\"",
    "      return 0",
    "      ;;",
    "    run)",
    '      case "$*" in',
    "        *apk\\ info*)",
    '          printf \'%s\\n\' alpine-baselayout-3.7.2-r1 "$APK_GIT_PACKAGE-$APK_GIT_VERSION" "$APK_CA_CERTIFICATES_PACKAGE-$APK_CA_CERTIFICATES_VERSION" "$APK_TAR_PACKAGE-$APK_TAR_VERSION" ;;',
    "        *)",
    '          printf \'/opt/keycloak-mcp-helper/dist/bin/keycloak-mcp-bridge.js\\n\' ;;',
    "      esac",
    "      return 0",
    "      ;;",
    "    *) return 0 ;;",
    "  esac",
    "}",
    'mktemp() { mkdir -p "$TEST_CTX"; printf \'%s\\n\' "$TEST_CTX"; }',
    'lock="$TEST_LOCK"',
    "build test",
    "",
  ].join("\n");
}

test("build.sh EXIT trap keeps a successful build at exit 0 and removes the temp context", async () => {
  const parent = await mkdtemp(join(tmpdir(), "pc-trap-ok-"));
  const ctx = join(parent, "ctx");
  const lockFile = join(parent, "build.lock");
  try {
    const r = spawnSync("bash", ["-c", buildShProgram()], {
      encoding: "utf8",
      env: {
        ...process.env,
        BUILD_SH: resolve(here, "build.sh"),
        TEST_CTX: ctx,
        TEST_LOCK: lockFile,
        FAKE_DIGEST: "c".repeat(64),
        FAKE_ID: "d".repeat(64),
      },
    });
    assert.equal(r.status, 0, `expected exit 0, got ${r.status}\n${r.stderr}`);
    assert.doesNotMatch(r.stderr, /unbound variable/);
    assert.equal(existsSync(ctx), false, "temp context must be removed on success");
    assert.equal(existsSync(lockFile), true, "build.lock must be written on success");
    const writtenLock = await readFile(lockFile, "utf8");
    assert.match(
      writtenLock,
      /# x-release-please-start-version\nimage=.*\n# x-release-please-end\n/,
      "build.lock must keep the release-please markers around the image line",
    );
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("build.sh EXIT trap preserves a failed build's real exit status and message", async () => {
  const parent = await mkdtemp(join(tmpdir(), "pc-trap-fail-"));
  const ctx = join(parent, "ctx");
  const lockFile = join(parent, "build.lock");
  try {
    const r = spawnSync("bash", ["-c", buildShProgram()], {
      encoding: "utf8",
      env: {
        ...process.env,
        BUILD_SH: resolve(here, "build.sh"),
        TEST_CTX: ctx,
        TEST_LOCK: lockFile,
        FAKE_DIGEST: "c".repeat(64),
        FAKE_ID: "d".repeat(64),
        FAIL_BUILD: "1",
      },
    });
    assert.equal(r.status, 42, `expected the real exit 42, got ${r.status}\n${r.stderr}`);
    assert.match(r.stderr, /podman build: simulated refusal/);
    assert.doesNotMatch(r.stderr, /unbound variable/);
    assert.equal(existsSync(ctx), false, "temp context must still be removed on failure");
    assert.equal(existsSync(lockFile), false, "no lock is written when the build fails");
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test("base is pinned by a real digest, not the placeholder", () => {
  assert.match(pins.BASE_IMAGE, /^node:24-alpine@sha256:[0-9a-f]{64}$/);
  assert.doesNotMatch(pins.BASE_IMAGE, /sha256:(1111)/);
  assert.equal(pins.BASE_IMAGE_DIGEST, pins.BASE_IMAGE.split("@")[1]);
});

test("opencode pin is 1.18.34 and invoked as run --format json", () => {
  assert.equal(pins.OPENCODE_VERSION, "1.18.34");
  assert.equal(pins.AGENT_ENTRYPOINT, "/usr/local/bin/opencode");
  assert.deepEqual(pins.AGENT_ARGV.split(" "), ["run", "--format", "json"]);

  const bin = process.env.OPENCODE_BIN || "opencode";
  let version;
  try {
    version = sh(bin, ["--version"]).trim();
  } catch {
    version = undefined;
  }
  if (version !== undefined) {
    assert.equal(version, pins.OPENCODE_VERSION, "installed opencode must match the pinned version");
    const help = shAll(bin, ["run", "--help"]);
    assert.match(help, /--format/);
    assert.match(help, /json/);
  }
});

test("image hardcodes no service uid, so it works for any adapter uid", async () => {
  const cf = await readFile(resolve(here, "Containerfile"), "utf8");
  for (const uid of ["999:988", "1001:1001", "1000:1000"]) {
    const uses = [...cf.matchAll(new RegExp(uid, "g"))].length;
    if (uid === "1000:1000") assert.equal(uses, 1, "only the default USER may name 1000:1000");
    else assert.equal(uses, 0, `image must not hardcode ${uid}`);
  }
});

test("plugin pin, image lock, package, manifest and pins agree", () => {
  assert.match(pinnedDigest, /^sha256:[0-9a-f]{64}$/);
  assert.equal(lock.digest, pinnedDigest);
  assert.equal(pins.IMAGE_REPO, "ghcr.io/reytech-foundry/paperclip-podman-runtime");
  assert.equal(pins.IMAGE_VERSION, pkg.version);
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.minimumHostVersion, pkg.peerDependencies["@paperclipai/plugin-sdk"]);
  assert.equal(manifest.id, "paperclip.podman-environment");
  assert.equal(manifest.environmentDrivers[0].driverKey, "paperclip-podman");
  assert.equal(lock.image, `${pins.IMAGE_REPO}:v${pkg.version}`);
});

test("build.lock keeps release-please markers around the image line", async () => {
  const raw = await readFile(resolve(here, "build.lock"), "utf8");
  assert.match(
    raw,
    /^# x-release-please-start-version\nimage=.*\n# x-release-please-end\n/m,
    "Release Please generic updater needs the markers around image= in image/build.lock",
  );
});

test("helper lock agrees with pins and installed inventory", () => {
  for (const key of [
    "helper_version",
    "helper_tarball_sha256",
    "helper_source_commit",
    "helper_provenance_bundle_sha256",
    "helper_provenance_identity",
  ]) {
    assert.ok(lock[key], `missing build.lock key ${key}`);
  }
  assert.equal(lock.helper_version, pins.HELPER_VERSION);
  assert.equal(lock.helper_tarball_sha256, pins.HELPER_TARBALL_SHA256);
  assert.equal(lock.helper_source_commit, pins.HELPER_SOURCE_COMMIT);
  assert.equal(lock.helper_provenance_bundle_sha256, pins.HELPER_PROVENANCE_BUNDLE_SHA256);
  assert.match(lock.installed_helper_inventory_sha256 ?? "", /^[0-9a-f]{64}$/);
});

test("public tree omits internal, reference, hotfix and vendored-helper material", async () => {
  for (const forbidden of [
    "authorization",
    "contracts",
    "evidence",
    "bundle",
    "sandbox-hotfixes",
    "image/bridge",
    "src",
    "test",
  ]) {
    let present = true;
    try {
      await stat(resolve(repoRoot, forbidden));
    } catch {
      present = false;
    }
    assert.equal(present, false, `forbidden path present: ${forbidden}`);
  }
  const docs = await import("node:fs").then((m) =>
    m.readdirSync(resolve(repoRoot, "docs")).sort()
  );
  assert.deepEqual(docs, ["configuration.md", "installation.md", "networking.md", "opencode-model-enrollment.md", "runtime-image.md"]);
});

test("pin-profile rewrites only the runtime image pin", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "pc-pin-"));
  try {
    await cp(resolve(repoRoot, "environment-plugin/src/config.js"), join(tmp, "environment-plugin/src/config.js"));
    const configFile = join(tmp, "environment-plugin/src/config.js");
    const before = await readFile(configFile, "utf8");
    const digest = `sha256:${"b".repeat(64)}`;
    sh("node", [
      resolve(here, "pin-profile.mjs"),
      "--repo-root", tmp,
      "--repo", "ghcr.io/reytech-foundry/paperclip-podman-runtime",
      "--digest", digest,
    ]);
    const after = await readFile(configFile, "utf8");
    assert.ok(after.includes(`"${digest}"`));
    assert.equal(after.replace(digest, pinnedDigest), before);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("pin-profile refuses fabricated placeholder digests", () => {
  for (const d of [`sha256:${"1".repeat(64)}`, `sha256:${"0".repeat(64)}`]) {
    assert.throws(() =>
      sh("node", [
        resolve(here, "pin-profile.mjs"),
        "--repo-root", repoRoot,
        "--repo", "ghcr.io/reytech-foundry/paperclip-podman-runtime",
        "--digest", d,
      ]),
    );
  }
});

test("build.sh --pin-profile loads IMAGE_REPO from pins in a clean environment", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "pc-pin-cli-"));
  try {
    await mkdir(join(tmp, "image"), { recursive: true });
    await mkdir(join(tmp, "environment-plugin/src"), { recursive: true });
    await cp(resolve(here, "build.sh"), join(tmp, "image/build.sh"));
    await cp(resolve(here, "pins.env"), join(tmp, "image/pins.env"));
    await cp(resolve(here, "pin-profile.mjs"), join(tmp, "image/pin-profile.mjs"));
    await cp(resolve(repoRoot, "environment-plugin/src/config.js"), join(tmp, "environment-plugin/src/config.js"));
    const digest = `sha256:${"e".repeat(64)}`;
    const r = spawnSync("bash", [join(tmp, "image/build.sh"), "--pin-profile", digest], {
      encoding: "utf8",
      env: { PATH: process.env.PATH },
    });
    assert.equal(r.status, 0, `pin-profile failed: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /unbound variable/);
    assert.match(r.stdout, /ghcr\.io\/reytech-foundry\/paperclip-podman-runtime@sha256:e{64}/);
    const config = await readFile(join(tmp, "environment-plugin/src/config.js"), "utf8");
    assert.ok(config.includes(`"${digest}"`));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("runtime tools manifest pins ripwire 0.7.3 and declarative generic checks pass", async () => {
  const tools = JSON.parse(await readFile(resolve(here, "tools.json"), "utf8"));
  assert.equal(tools.schema_version, 1);
  const ripwire = tools.tools.find((tool) => tool.name === "ripwire");
  assert.ok(ripwire, "ripwire must be the first declared runtime tool");
  assert.equal(ripwire.version, "0.7.3");
  assert.equal(ripwire.source_repository, "redhat-et/ripwire");
  assert.equal(
    ripwire.source_url,
    "https://github.com/redhat-et/ripwire/releases/download/v0.7.3/ripwire-0.7.3-linux-x64.tar.gz",
  );
  assert.equal(ripwire.sha256, "96d9d14467af645f0d1183a19b52b71292d02b59e28fbcac1cd6c508c07df14b");
  assert.equal(ripwire.install_path, "/usr/local/bin/ripwire");
  assert.equal(ripwire.version_check, "ripwire --version");
  const out = sh("node", [
    resolve(here, "check-runtime-tools.mjs"),
    "--manifest", resolve(here, "tools.json"),
    "--lock", resolve(here, "build.lock"),
  ]);
  assert.match(out, /0 failed/);
  assert.match(out, /runtime-tool ripwire 0\.7\.3/);
});

test("glibc compatibility layer is generic, pinned by sha256 and needs no tool name", async () => {
  const cf = await readFile(resolve(here, "Containerfile"), "utf8");
  const build = await readFile(resolve(here, "build.sh"), "utf8");
  assert.ok(cf.includes("COPY glibc/ /"));
  assert.ok(cf.includes("test -x /lib64/ld-linux-x86-64.so.2"));
  for (const key of [
    "GLIBC_RUNTIME_LIBC6_URL",
    "GLIBC_RUNTIME_LIBC6_SHA256",
    "GLIBC_RUNTIME_LIBGCC_URL",
    "GLIBC_RUNTIME_LIBGCC_SHA256",
    "GLIBC_RUNTIME_LIBSTDCXX_URL",
    "GLIBC_RUNTIME_LIBSTDCXX_SHA256",
  ]) {
    assert.match(
      pins[key] ?? "",
      key.endsWith("_URL") ? /^https:\/\/[A-Za-z0-9./_%+~-]+\.deb$/ : /^[0-9a-f]{64}$/,
    );
    assert.ok(build.includes(key), `build.sh must verify ${key}`);
  }
  assert.ok(build.includes("dpkg-deb -x"));
  const tools = JSON.parse(await readFile(resolve(here, "tools.json"), "utf8"));
  for (const tool of tools.tools) {
    assert.doesNotMatch(cf, new RegExp(tool.name), "glibc layer must not name a tool");
    assert.doesNotMatch(build, new RegExp(tool.name), "glibc layer must not name a tool");
  }
  assert.match(lock.glibc_runtime_libc6_sha256 ?? "", /^[0-9a-f]{64}$/);
});

test("runtime tools stage/install are generic and fail closed on checksum or version mismatch", async () => {
  const tmp = await mkdtemp(join(tmpdir(), "pc-tools-"));
  try {
    const makeArchive = async (dirName, binaryName, version, outputVersion) => {
      const base = join(tmp, dirName);
      const top = `${binaryName}-${version}-linux-x64`;
      const src = join(base, "src");
      await mkdir(join(src, top), { recursive: true });
      const binary = join(src, top, binaryName);
      await writeFile(binary, `#!/bin/sh\necho "${binaryName} ${outputVersion}"\n`);
      await chmod(binary, 0o755);
      const archive = join(base, `${top}.tar.gz`);
      execFileSync("tar", ["-czf", archive, "-C", src, top]);
      const digest = createHash("sha256").update(await readFile(archive)).digest("hex");
      return { archive, digest };
    };
    const manifestFor = (version, digest) => ({
      schema_version: 1,
      tools: [
        {
          name: "faketool",
          version,
          source_repository: "fixture-owner/faketool",
          source_url: `https://github.com/fixture-owner/faketool/releases/download/v${version}/faketool-${version}-linux-x64.tar.gz`,
          sha256: digest,
          install_path: "/usr/local/bin/faketool",
          version_check: "faketool --version",
        },
      ],
    });

    const good = await makeArchive("good", "faketool", "1.2.3", "1.2.3");
    const manifestFile = join(tmp, "tools.json");
    await writeFile(manifestFile, `${JSON.stringify(manifestFor("1.2.3", good.digest), null, 2)}\n`);
    const stageDir = join(tmp, "stage");
    const staged = sh("node", [
      resolve(here, "runtime-tools.mjs"),
      "stage", "--manifest", manifestFile, "--out", stageDir, "--file", `faketool=${good.archive}`,
    ]);
    assert.match(staged, /runtime-tool: staged faketool 1\.2\.3/);
    const installRoot = join(tmp, "root");
    const installed = sh("node", [
      resolve(here, "install-runtime-tools.mjs"),
      join(stageDir, "staged-tools.json"), stageDir, "--root", installRoot,
    ]);
    assert.match(installed, /runtime-tool: faketool 1\.2\.3 -> \/usr\/local\/bin\/faketool/);
    const installedBin = join(installRoot, "usr/local/bin/faketool");
    assert.ok(statSync(installedBin).isFile());
    assert.notEqual(statSync(installedBin).mode & 0o111, 0, "installed tool must be executable");
    const containerfile = await readFile(resolve(here, "Containerfile"), "utf8");
    assert.doesNotMatch(containerfile, /faketool/, "adding a manifest entry must not require Containerfile edits");

    const badChecksumManifest = join(tmp, "bad-checksum.json");
    await writeFile(
      badChecksumManifest,
      `${JSON.stringify(manifestFor("1.2.3", "0".repeat(64)), null, 2)}\n`,
    );
    const checksumRun = spawnSync(
      "node",
      [
        resolve(here, "runtime-tools.mjs"),
        "stage", "--manifest", badChecksumManifest, "--out", join(tmp, "bad-stage-a"),
        "--file", `faketool=${good.archive}`,
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(checksumRun.status, 0, "a checksum mismatch must fail the build");
    assert.match(`${checksumRun.stdout}${checksumRun.stderr}`, /checksum mismatch/);

    const wrongVersion = await makeArchive("wrong-version", "faketool", "1.2.3", "9.9.9");
    const wrongVersionManifest = join(tmp, "wrong-version.json");
    await writeFile(
      wrongVersionManifest,
      `${JSON.stringify(manifestFor("1.2.3", wrongVersion.digest), null, 2)}\n`,
    );
    const versionRun = spawnSync(
      "node",
      [
        resolve(here, "runtime-tools.mjs"),
        "stage", "--manifest", wrongVersionManifest, "--out", join(tmp, "bad-stage-b"),
        "--file", `faketool=${wrongVersion.archive}`,
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(versionRun.status, 0, "a version mismatch must fail the build");
    assert.match(`${versionRun.stdout}${versionRun.stderr}`, /version check output does not report 1\.2\.3/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("deliverable file hashes are computable (evidence input)", async () => {
  const files = [
    "image/Containerfile",
    "image/pins.env",
    "image/build.sh",
    "image/build.lock",
    "image/pin-profile.mjs",
    "image/check-containerfile.mjs",
    "image/check-build-lock.mjs",
    "image/check-no-secrets.sh",
    "image/tools.json",
    "image/runtime-tools.mjs",
    "image/install-runtime-tools.mjs",
    "image/check-runtime-tools.mjs",
    "image/offline.test.mjs",
    "image/README.md",
    "docs/runtime-image.md",
    "environment-plugin/package.json",
    "environment-plugin/package-lock.json",
    "environment-plugin/plugin.manifest.json",
  ];
  for (const f of files) {
    const buf = await readFile(resolve(repoRoot, f));
    assert.match(createHash("sha256").update(buf).digest("hex"), /^[0-9a-f]{64}$/);
  }
});
