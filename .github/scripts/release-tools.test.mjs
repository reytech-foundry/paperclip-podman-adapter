import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CHECKSUM_ORDER,
  assetNames,
  checksumEntryNames,
  expectedAssetNames,
  parseChecksumLines,
  selectDraftRelease,
  shortShaOf,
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
