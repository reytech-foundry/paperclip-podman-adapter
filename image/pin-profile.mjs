#!/usr/bin/env node
// image/pin-profile.mjs — point the adapter runtime image pin at a registry digest.
//
// Run only in the approved build window, with the digest the registry reports
// for the pushed image (not a locally rebuilt digest). Refuses fabricated
// placeholder digests and refuses to change anything other than the pin.
//
// Usage:
//   node image/pin-profile.mjs --repo-root . \
//     --repo ghcr.io/reytech-foundry/paperclip-podman-runtime \
//     --digest sha256:<64 hex>

import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

function arg(name) {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

const repoRoot = resolve(arg("--repo-root") ?? ".");
const repo = arg("--repo");
const digest = arg("--digest");

if (!repo || !/^[a-z0-9./_-]+$/.test(repo)) {
  console.error("pin-profile: --repo must be a registry/repository path");
  process.exit(2);
}
if (!digest || !/^sha256:[0-9a-f]{64}$/.test(digest)) {
  console.error("pin-profile: --digest must be sha256:<64 lowercase hex>");
  process.exit(2);
}
if (/^sha256:(1{64}|0{64})$/.test(digest)) {
  console.error("pin-profile: refusing the fabricated placeholder digest");
  process.exit(2);
}

const configPath = resolve(repoRoot, "environment-plugin/src/config.js");
const raw = await readFile(configPath, "utf8");

const digestRe = /export const PINNED_IMAGE_DIGEST =\s*\n?\s*"sha256:[0-9a-f]{64}";/;
const imageRe = /(`ghcr\.io\/[^`@\s]+@\$\{PINNED_IMAGE_DIGEST\}`)/;
if (!digestRe.test(raw) || !imageRe.test(raw)) {
  console.error("pin-profile: cannot locate PINNED_IMAGE_DIGEST/PINNED_RUNTIME_IMAGE in config.js");
  process.exit(2);
}

const beforeDigest = raw.match(digestRe)[0];
let next = raw.replace(
  digestRe,
  `export const PINNED_IMAGE_DIGEST =\n  "${digest}";`
);
next = next.replace(imageRe, "`" + repo + "@${PINNED_IMAGE_DIGEST}`");

await writeFile(configPath, next, { mode: 0o644 });
console.log(`pin-profile: ${beforeDigest.replace(/\s+/g, " ")}`);
console.log(`pin-profile: ${repo}@${digest}`);
console.log(`pin-profile: wrote ${configPath}`);
