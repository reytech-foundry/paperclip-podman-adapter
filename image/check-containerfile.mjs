#!/usr/bin/env node
// Offline lint/parse for paperclip-podman-runtime. No builder, registry or host change.
import { readFile, stat } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const pinsPath = resolve(here, "pins.env");
const containerfilePath = resolve(here, "Containerfile");
const buildScriptPath = resolve(here, "build.sh");
const lockPath = resolve(here, "build.lock");
const pluginRoot = resolve(repoRoot, "environment-plugin");
const configSrcPath = resolve(pluginRoot, "src/config.js");
const podmanSrcPath = resolve(pluginRoot, "src/podman.js");
const pluginSrcPath = resolve(pluginRoot, "src/plugin.js");
const manifestPath = resolve(pluginRoot, "plugin.manifest.json");
const pkgPath = resolve(pluginRoot, "package.json");

const failures = [];
const checks = [];
const ok = (name, detail = "") => checks.push({ name, detail });
const fail = (name, detail) => failures.push({ name, detail });

function parseEnv(text) {
  const out = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return out;
}

const pins = parseEnv(await readFile(pinsPath, "utf8"));
const cf = await readFile(containerfilePath, "utf8");
const build = await readFile(buildScriptPath, "utf8");
const configSrc = await readFile(configSrcPath, "utf8");
const podmanSrc = await readFile(podmanSrcPath, "utf8");
const pluginSrc = await readFile(pluginSrcPath, "utf8");
const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
let lock = null;
try {
  lock = parseEnv(await readFile(lockPath, "utf8"));
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}

const MOUNT_TARGETS = [
  "/workspace",
  "/paperclip/instructions",
  "/paperclip/agent-files",
  "/paperclip/state",
  "/run/paperclip/config",
];

if (/^node:24-alpine@sha256:[0-9a-f]{64}$/.test(pins.BASE_IMAGE ?? "")) {
  ok("base image is node:24-alpine pinned by digest");
} else {
  fail("base image pin", `BASE_IMAGE is not node:24-alpine@sha256:<64hex>: ${pins.BASE_IMAGE}`);
}
const fromLines = cf.split("\n").filter((l) => /^\s*FROM\s+/i.test(l));
if (fromLines.length === 1 && fromLines[0].trim() === `FROM ${pins.BASE_IMAGE}`) {
  ok("Containerfile has exactly one Dependabot-visible digest-pinned FROM equal to pins.env");
} else {
  fail("FROM", `expected one 'FROM ${pins.BASE_IMAGE}', got: ${JSON.stringify(fromLines)}`);
}
const baseArg = cf.match(/^\s*ARG\s+BASE_IMAGE=(\S+)\s*$/m);
if (baseArg && baseArg[1] === pins.BASE_IMAGE) {
  ok("ARG BASE_IMAGE default equals pins.env BASE_IMAGE");
} else {
  fail("ARG BASE_IMAGE", `default ${baseArg?.[1] ?? "<missing>"} != ${pins.BASE_IMAGE}`);
}
if (cf.includes(`org.opencontainers.image.base.digest="${pins.BASE_IMAGE_DIGEST}"`)) {
  ok("base digest label equals pins.env");
} else {
  fail("base digest label", "org.opencontainers.image.base.digest does not match pins.env");
}

if (pins.OPENCODE_VERSION === "1.18.34") ok("opencode version is 1.18.34");
else fail("opencode version", `expected 1.18.34, got ${pins.OPENCODE_VERSION}`);
if (/^sha512-[A-Za-z0-9+/=]+$/.test(pins.OPENCODE_TARBALL_INTEGRITY ?? "")) {
  ok("opencode tarball has a sha512 SRI pin");
} else fail("opencode integrity", "OPENCODE_TARBALL_INTEGRITY is not sha512 SRI");
if (/^[0-9a-f]{40}$/.test(pins.OPENCODE_TARBALL_SHA1 ?? "")) ok("opencode tarball has a sha1 pin");
else fail("opencode sha1", "OPENCODE_TARBALL_SHA1 is not 40 hex chars");
if (cf.includes(`ARG OPENCODE_VERSION=${pins.OPENCODE_VERSION}`)) ok("ARG OPENCODE_VERSION matches pins");
else fail("ARG OPENCODE_VERSION", "does not match pins.env");

if (cf.includes(`COPY opencode ${pins.AGENT_ENTRYPOINT}`)) {
  ok(`opencode is copied to the adapter entrypoint ${pins.AGENT_ENTRYPOINT}`);
} else fail("COPY entrypoint", `expected 'COPY opencode ${pins.AGENT_ENTRYPOINT}'`);
if (cf.includes(`test "$(${pins.AGENT_ENTRYPOINT} --version)" = "\${OPENCODE_VERSION}"`)) {
  ok("build fails unless the agent binary reports the pinned version");
} else fail("entrypoint version proof", "missing the build-time entrypoint --version assertion");
if (!/^\s*ENTRYPOINT\s+/im.test(cf)) ok("no ENTRYPOINT (adapter supplies argv[0] exactly)");
else fail("ENTRYPOINT", "an ENTRYPOINT would corrupt the adapter's fixed argv");
for (const target of MOUNT_TARGETS) {
  if (cf.includes(target)) ok(`mount target present: ${target}`);
  else fail("mount target", `Containerfile is missing ${target}`);
}

const digestMatch = configSrc.match(/export const PINNED_IMAGE_DIGEST =\s*\n?\s*"(sha256:[0-9a-f]{64})";/);
const repoMatch = configSrc.match(/`(ghcr\.io\/[^`@\s]+)@\$\{PINNED_IMAGE_DIGEST\}`/);
if (digestMatch) ok(`plugin pins runtime image ${digestMatch[1]}`);
else fail("plugin image pin", "config.js PINNED_IMAGE_DIGEST missing or malformed");
if (repoMatch) ok(`plugin runtime image repository is ${repoMatch[1]}`);
else fail("plugin image repo", "config.js PINNED_RUNTIME_IMAGE missing");
if (repoMatch && repoMatch[1] === pins.IMAGE_REPO) ok("plugin repository equals pins.env IMAGE_REPO");
else fail("image repository parity", `${repoMatch?.[1]} != ${pins.IMAGE_REPO}`);
if (pins.IMAGE_VERSION === pkg.version) ok("pins.env IMAGE_VERSION equals plugin package version");
else fail("image version parity", `${pins.IMAGE_VERSION} != ${pkg.version}`);
if (manifest.version === pkg.version) ok("manifest version equals package version");
else fail("manifest version parity", `${manifest.version} != ${pkg.version}`);
if (!cf.includes("IMAGE_VERSION") && !cf.includes("x-release-please")) {
  ok("Containerfile is release-version invariant so the pinned digest survives version bumps");
} else {
  fail(
    "release-version invariant Containerfile",
    "Containerfile must not embed release version text or release-please markers; any image config change alters the reviewed digest",
  );
}
if (!build.includes('--build-arg "IMAGE_VERSION=')) {
  ok("build.sh does not pass the adapter release version into image config");
} else {
  fail("build.sh release-version invariant", "build.sh must not pass IMAGE_VERSION as a build arg");
}
if (manifest.minimumHostVersion === pkg.peerDependencies?.["@paperclipai/plugin-sdk"]) {
  ok(`minimumHostVersion ${manifest.minimumHostVersion} equals SDK peer version`);
} else fail("minimumHostVersion parity", `${manifest.minimumHostVersion} != ${pkg.peerDependencies?.["@paperclipai/plugin-sdk"]}`);
if (pkg.name === "paperclip-podman-environment" && manifest.id === "paperclip.podman-environment") {
  ok("neutral package and plugin identifiers");
} else fail("identifiers", `unexpected package/plugin identifiers: ${pkg.name} / ${manifest.id}`);
if (lock) {
  if (lock.digest === digestMatch?.[1]) ok("build.lock digest equals plugin image pin");
  else fail("build.lock digest parity", `${lock.digest} != ${digestMatch?.[1]}`);
  if (lock.image === `${pins.IMAGE_REPO}:v${pins.IMAGE_VERSION}` || lock.image === `${pins.IMAGE_REPO}:${pins.IMAGE_VERSION}`) {
    ok("build.lock image reference matches pins");
  } else fail("build.lock image", `unexpected image reference: ${lock.image}`);
  for (const [lockKey, pinKey] of [
    ["helper_version", "HELPER_VERSION"],
    ["helper_tarball_sha256", "HELPER_TARBALL_SHA256"],
    ["helper_source_commit", "HELPER_SOURCE_COMMIT"],
    ["helper_provenance_bundle_sha256", "HELPER_PROVENANCE_BUNDLE_SHA256"],
    ["helper_provenance_identity", "HELPER_PROVENANCE_IDENTITY"],
    ["glibc_runtime_libc6_url", "GLIBC_RUNTIME_LIBC6_URL"],
    ["glibc_runtime_libc6_sha256", "GLIBC_RUNTIME_LIBC6_SHA256"],
    ["glibc_runtime_libgcc_url", "GLIBC_RUNTIME_LIBGCC_URL"],
    ["glibc_runtime_libgcc_sha256", "GLIBC_RUNTIME_LIBGCC_SHA256"],
    ["glibc_runtime_libstdcxx_url", "GLIBC_RUNTIME_LIBSTDCXX_URL"],
    ["glibc_runtime_libstdcxx_sha256", "GLIBC_RUNTIME_LIBSTDCXX_SHA256"],
  ]) {
    if (lock[lockKey] === pins[pinKey]) ok(`build.lock ${lockKey} matches pins.env ${pinKey}`);
    else fail("lock parity", `${lockKey}=${lock[lockKey]} != ${pins[pinKey]}`);
  }
}

const helperPinChecks = [
  ["HELPER_VERSION", /^\d+\.\d+\.\d+$/],
  ["HELPER_TARBALL_SHA256", /^[0-9a-f]{64}$/],
  ["HELPER_SOURCE_COMMIT", /^[0-9a-f]{40}$/],
  ["HELPER_PROVENANCE_BUNDLE_SHA256", /^[0-9a-f]{64}$/],
];
for (const [key, re] of helperPinChecks) {
  if (re.test(pins[key] ?? "")) ok(`pins.env pins ${key}`);
  else fail("helper pin", `pins.env ${key} missing or malformed`);
}
if (cf.includes("COPY helper/ /opt/keycloak-mcp-helper/")) {
  ok("helper installed only at /opt/keycloak-mcp-helper/");
} else fail("helper install", "Containerfile must COPY staged helper/ only to /opt/keycloak-mcp-helper/");
for (const marker of [
  "/opt/keycloak-mcp-helper/dist/plugin/opencode-agentgateway-auth.js",
  "p.default?.server"
]) {
  if (cf.includes(marker)) ok(`bundled OpenCode auth plugin marker present: ${marker}`);
  else fail("bundled auth plugin", `Containerfile must validate the helper OpenCode auth plugin (${marker})`);
}
if (build.includes("HELPER_TARBALL_SHA256") && build.includes("sha256sum")) {
  ok("build.sh verifies the pinned helper tarball before staging");
} else fail("helper verification", "build.sh must verify HELPER_TARBALL_SHA256");
for (const [key, re] of [
  ["GLIBC_RUNTIME_LIBC6_URL", /^https:\/\/[A-Za-z0-9./_%+~-]+\.deb$/],
  ["GLIBC_RUNTIME_LIBGCC_URL", /^https:\/\/[A-Za-z0-9./_%+~-]+\.deb$/],
  ["GLIBC_RUNTIME_LIBSTDCXX_URL", /^https:\/\/[A-Za-z0-9./_%+~-]+\.deb$/],
  ["GLIBC_RUNTIME_LIBC6_SHA256", /^[0-9a-f]{64}$/],
  ["GLIBC_RUNTIME_LIBGCC_SHA256", /^[0-9a-f]{64}$/],
  ["GLIBC_RUNTIME_LIBSTDCXX_SHA256", /^[0-9a-f]{64}$/],
]) {
  if (re.test(pins[key] ?? "")) ok(`pins.env pins ${key}`);
  else fail("glibc runtime pin", `pins.env ${key} missing or malformed`);
}
for (const key of [
  "GLIBC_RUNTIME_LIBC6_SHA256",
  "GLIBC_RUNTIME_LIBGCC_SHA256",
  "GLIBC_RUNTIME_LIBSTDCXX_SHA256",
]) {
  if (build.includes(key) && build.includes("sha256sum")) {
    ok(`build.sh verifies ${key} before staging`);
  } else fail("glibc runtime verification", `build.sh must verify ${key}`);
}
for (const marker of [
  "COPY glibc/ /",
  "test -x /lib64/ld-linux-x86-64.so.2",
  'for lib in libc.so.6 libm.so.6 libpthread.so.0 libgcc_s.so.1 libstdc++.so.6; do',
]) {
  if (cf.includes(marker)) ok(`glibc compatibility layer marker present: ${marker}`);
  else fail("glibc compatibility layer", `Containerfile is missing ${marker}`);
}
if (build.includes("dpkg-deb -x") && build.includes("fetch_glibc_runtime")) {
  ok("build.sh stages the generic glibc compatibility layer");
} else fail("glibc compatibility layer", "build.sh must stage the generic glibc layer");
let bridgePresent = true;
try {
  await stat(resolve(here, "bridge"));
} catch {
  bridgePresent = false;
}
if (!bridgePresent) ok("no vendored helper/bridge source in image/");
else fail("vendored helper", "image/bridge must not exist");

const runtimeFacts = [
  ["--read-only", "--read-only"],
  ['"--network"', "--network with a fixed value"],
  ['"none"', "network none"],
  ["--cap-drop", "--cap-drop"],
  ['"ALL"', "ALL"],
  ["no-new-privileges", "no-new-privileges"],
  ['"--pull", "never"', "--pull never"],
  ["--tmpfs", "fixed tmpfs"],
  ["--userns", "userns mapping"],
  ["--entrypoint", "explicit entrypoint"],
];
for (const [needle, label] of runtimeFacts) {
  if (podmanSrc.includes(needle)) ok(`adapter emits ${label}`);
  else fail("adapter runtime fact", `environment-plugin/src/podman.js is missing ${needle}`);
}
if (pluginSrc.includes("image_digest_mismatch") && pluginSrc.includes("PINNED_IMAGE_DIGEST")) {
  ok("adapter refuses an unstaged or mismatched image digest");
} else fail("adapter image guard", "plugin.js must verify the image digest without pulling");

const exactVer = /^[0-9][A-Za-z0-9._~+-]*-r[0-9]+$/;
if (exactVer.test(pins.APK_GIT_VERSION ?? "")) ok(`git pinned to exact version ${pins.APK_GIT_VERSION}`);
else fail("apk git pin", `APK_GIT_VERSION is not an exact apk version: ${pins.APK_GIT_VERSION}`);
if (exactVer.test(pins.APK_CA_CERTIFICATES_VERSION ?? "")) ok(`ca-certificates pinned to exact version ${pins.APK_CA_CERTIFICATES_VERSION}`);
else fail("apk ca-certificates pin", `APK_CA_CERTIFICATES_VERSION is not an exact apk version: ${pins.APK_CA_CERTIFICATES_VERSION}`);
if (exactVer.test(pins.APK_TAR_VERSION ?? "")) ok(`tar pinned to exact version ${pins.APK_TAR_VERSION}`);
else fail("apk tar pin", `APK_TAR_VERSION is not an exact apk version: ${pins.APK_TAR_VERSION}`);
if (/^[0-9]+\.[0-9]+$/.test(pins.ALPINE_VERSION ?? "")) ok(`alpine line pinned to ${pins.ALPINE_VERSION}`);
else fail("alpine pin", `ALPINE_VERSION is not major.minor: ${pins.ALPINE_VERSION}`);
for (const [argName, pinName] of [
  ["ALPINE_VERSION", "ALPINE_VERSION"],
  ["APK_GIT_VERSION", "APK_GIT_VERSION"],
  ["APK_CA_CERTIFICATES_VERSION", "APK_CA_CERTIFICATES_VERSION"],
  ["APK_TAR_VERSION", "APK_TAR_VERSION"],
]) {
  if (cf.includes(`ARG ${argName}=${pins[pinName]}`)) ok(`ARG ${argName} matches pins`);
  else fail(`ARG ${argName}`, "does not match pins.env");
}
if (
  cf.includes(`git=\${APK_GIT_VERSION}`) &&
  cf.includes(`ca-certificates=\${APK_CA_CERTIFICATES_VERSION}`) &&
  cf.includes(`tar=\${APK_TAR_VERSION}`)
) ok("apk add uses exact version substitutions");
else fail("apk install", "expected exact version substitutions for git, ca-certificates and tar");
if (!/apk add --no-cache\s+(?:git|ca-certificates|tar)\b/.test(cf)) ok("no floating apk add of unpinned packages");
else fail("apk install", "a floating 'apk add ... git/ca-certificates/tar' is present");
if (/\/etc\/alpine-release/.test(cf) && cf.includes("${ALPINE_VERSION}.")) ok("Containerfile guards the base alpine line");
else fail("alpine guard", "Containerfile must assert /etc/alpine-release matches ${ALPINE_VERSION}.");
if (cf.includes("tar --version | head -1 | grep -q 'GNU tar'") && cf.includes("--null -T")) {
  ok("Containerfile asserts GNU tar and empty-list --null -T compatibility");
} else fail("GNU tar build check", "Containerfile must assert GNU tar and an empty --null -T list");
const apkAddIndex = cf.indexOf("apk add --no-cache");
const apkLogRemovalIndex = cf.indexOf("rm -f /var/log/apk.log");
if (apkAddIndex !== -1 && apkLogRemovalIndex > apkAddIndex) {
  ok("Containerfile removes the timestamped apk log so image layers are reproducible");
} else {
  fail("apk reproducibility", "Containerfile must remove /var/log/apk.log after apk add");
}
const resolvCopyIndex = cf.indexOf("COPY resolv.conf /etc/resolv.conf");
if (apkAddIndex !== -1 && resolvCopyIndex !== -1 && resolvCopyIndex < apkAddIndex) {
  ok("Containerfile pre-creates a deterministic /etc/resolv.conf before network RUN layers");
} else {
  fail("resolver reproducibility", "Containerfile must COPY resolv.conf /etc/resolv.conf before the apk RUN");
}
if (build.includes('install -m 0644 /dev/null "$ctx/resolv.conf"')) {
  ok("build.sh stages a deterministic empty resolv.conf for the build context");
} else {
  fail("resolver reproducibility", "build.sh must stage the empty resolv.conf in the build context");
}

for (const key of ["SBOM_FORMAT", "SIGNING_MODE", "PROVENANCE_PREDICATE"]) {
  if (pins[key]) ok(`pins.env declares ${key}=${pins[key]}`);
  else fail("sbom/provenance", `pins.env is missing ${key}`);
}
if (pins.SIGNING_MODE === "cosign-key") ok("runtime image signing is key-based Cosign");
else fail("signing mode", `expected SIGNING_MODE=cosign-key, got ${pins.SIGNING_MODE}`);
if (!/^\s*ADD\s+https?:/im.test(cf) && !/\bcurl\b|\bwget\b/.test(cf)) ok("no network fetch inside the Containerfile");
else fail("network fetch", "Containerfile must not ADD/curl/wget a URL");
if (!/^\s*VOLUME\s+/im.test(cf)) ok("no VOLUME (adapter owns the mount manifest)");
else fail("VOLUME", "VOLUME would create anonymous volumes outside the manifest");
if (!/^\s*EXPOSE\s+/im.test(cf)) ok("no EXPOSE (network is none at run)");
else fail("EXPOSE", "the image must not expose a port");
if (!/:latest\b/.test(cf) && !/:latest\b/.test(pins.BASE_IMAGE ?? "")) ok("no :latest tag");
else fail(":latest", "a floating :latest tag is present");
const secretName = /(SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY|API_KEY)/;
const envArgLines = cf.split("\n").filter((l) => /^\s*(ENV|ARG)\s+/i.test(l)).filter((l) => secretName.test(l));
if (envArgLines.length === 0) ok("no secret-like ENV/ARG name");
else fail("secret-like ENV/ARG", envArgLines.join(" | "));
const home = cf.match(/\bHOME=(\S+)/);
if (home && ["/tmp", "/paperclip/state", "/workspace"].includes(home[1])) ok(`HOME is a run-writable path (${home[1]})`);
else fail("HOME", `HOME must be /tmp (fixed tmpfs) - got ${home?.[1] ?? "<missing>"}`);
const user = cf.match(/^\s*USER\s+(\S+)\s*$/m);
if (user && !/^(0|root|0:0|root:root)$/i.test(user[1])) ok(`non-root default user: ${user[1]}`);
else fail("USER", `expected a non-root USER, got ${user?.[1] ?? "<missing>"}`);

for (const needle of ["--pull=never", "--timestamp", "--platform", "OPENCODE_TARBALL_INTEGRITY", "sha512"]) {
  if (build.includes(needle)) ok(`build.sh uses ${needle}`);
  else fail("build.sh", `missing ${needle}`);
}
for (const needle of ["apk info -v", "installed_inventory_sha256", "installed_helper_inventory_sha256", "ALPINE_VERSION", "APK_GIT_VERSION", "APK_CA_CERTIFICATES_VERSION", "APK_TAR_VERSION"]) {
  if (build.includes(needle)) ok(`build.sh emits/uses ${needle}`);
  else fail("build.sh inventory", `missing ${needle}`);
}
if (!/podman\s+push|skopeo\s+copy|docker\s+push|podman\s+login/.test(build)) ok("build.sh never pushes or logs in");
else fail("build.sh", "build.sh must not push or log in");

for (const c of checks) console.log(`ok   ${c.name}${c.detail ? ` — ${c.detail}` : ""}`);
for (const f of failures) console.error(`FAIL ${f.name}: ${f.detail}`);
console.log(`\ncheck-containerfile: ${checks.length} passed, ${failures.length} failed`);
process.exit(failures.length === 0 ? 0 : 1);
