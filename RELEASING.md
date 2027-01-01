# Releasing

Maintainers publish immutable GitHub Releases from Conventional Commits through
Release Please and the tag-driven release workflow. Hosted workflow results are
build and release-asset evidence only; they are not live-host or integrated
compatibility evidence.

## Release automation flow

1. Every pull request title is validated as a Conventional Commit title
   (`feat`, `fix`, `chore`, `docs`, `refactor`, `test`, `ci`, `build`, `perf`,
   `revert`; optional scope; `!` or `BREAKING CHANGE:` for a major change).
   Squash merging preserves that title as the commit Release Please reads.
2. Merging to `main` runs `.github/workflows/release-please.yml`. It mints a
   short-lived token for the scoped `reytech-release-automation` GitHub App and
   updates one Release Please pull request with the next semantic version and
   `CHANGELOG.md`. `fix:` selects a patch, `feat:` a minor bump, and a
   breaking-change marker a major bump. The configured extra-file updaters keep
   `environment-plugin/package.json`, `package-lock.json`,
   `plugin.manifest.json`, `src/manifest.js`, `image/pins.env`, the image tag
   in `image/build.lock`, and `CHANGELOG.md` aligned with the tag. The runtime
   image `Containerfile` is deliberately not rewritten by Release Please: its
   image config must stay release-version invariant so the reviewed
   `image/build.lock` digest and `config.js` image pin remain valid across
   adapter version bumps. An unchanged runtime image is reused by digest for
   the new tag; any image input change requires a reviewed rebuild that updates
   the lock, pins, and plugin image pin together.
3. Merging the Release Please pull request creates the version tag and a
   **draft** GitHub Release (`draft: true`, `force-tag-creation: true`). No
   manual tag is created. Keep at most one unpublished versioned draft per
   repository; new commits accumulate in the next Release Please pull request,
   which is not merged until the previous draft is published or explicitly
   discarded before publication.
4. Tag creation triggers `.github/workflows/release.yml` against the exact tag
   commit. The workflow runs in the protected `release` environment, limited to
   `v*` tags and requiring a designated reviewer. It reruns checks, calls the
   reusable `.github/workflows/publish-runtime-image.yml` stage from the same
   commit to build, push, sign and attest the runtime image by immutable digest,
   then builds the plugin archive twice, creates the source archive and
   metadata, signs the plugin archive, attests file provenance, uploads the
   exact seven-asset set to the existing draft without overwriting anything,
   reads every asset back, and updates the draft notes. It never publishes the
   release and never changes repository or package visibility.
5. A person reviews the draft notes, asset inventory, checksums, signature,
   provenance, image digest, SBOM/SLSA evidence, and qualification results,
   then clicks **Publish release**. Publication is the only human gate that
   makes the release public; immutable releases lock the tag and assets. Never
   edit or replace a published release; fix forward with a new patch version.
   An unpublished draft may be discarded and recreated only through this
   documented maintainer flow: discard the unpublished draft and delete its
   unpublished tag, land the fix through a reviewed pull request that restores
   `.release-please-manifest.json` to the last published release state (an empty
   `{}` for the initial cutover) and removes the generated unpublished changelog
   section, then let Release Please open and merge a fresh release pull request.
   That regenerated release pull request creates the same version tag at the
   fixed commit and a fresh draft; never create or move a tag by hand and never
   discard or reuse a published immutable release (fix forward with a new patch
   version instead).

The initial cutover is bootstrapped at `v1.0.0` in
`release-please-config.json` (`initial-version: 1.0.0`) with an empty
`.release-please-manifest.json`. Release Please records `1.0.0` in the manifest
when the first release pull request merges.

## Required checks for dependency pull requests

Dependabot version updates are configured in `.github/dependabot.yml` for
`npm` at `/environment-plugin`, `docker` at `/image` for the digest-pinned
base reference in `image/Containerfile`, and `github-actions` at `/`. The
Containerfile's `FROM` line is a direct `node:24-alpine@sha256:...` reference
so Dependabot detects base updates; `image/pins.env` carries the same exact
digest and `image/check-containerfile.mjs` fails closed on any drift, along
with the reproducible-build guards. Dependabot only opens reviewable pull
requests; no dependency pull request auto-merges, and release secrets are
absent from dependency jobs. Dependabot PR titles use `fix(deps):` for
production/runtime updates and `chore(deps):`/`chore(deps-dev):` for
development or CI updates; a maintainer may retitle a pull request before
squash when the real change warrants another Conventional Commit type.

The `protect-main` ruleset requires an up-to-date branch and these exact check
names for every pull request, including `dependabot[bot]`, with no bot bypass
and no auto-merge:

- `Conventional PR title`
- `Pinned actions and no-overwrite`
- `Checks / Plugin, image, supply-chain and archive checks` — plugin tests from
  the lockfile, offline image/build-lock/Containerfile checks, SLSA and
  release-tool negative tests, the publication gate, `image/build.sh --verify`,
  source/secret scans, and the deterministic twice-built plugin archive

### Publication gate

`.github/scripts/publication-gate.mjs` runs as a step inside the required check
for pull requests and branch pushes. It scans only proposed new commits and the
files they touch for generic secret patterns and generic tenant-reference
rules; existing history and already-merged content are never scanned, rewritten
or touched. The gate requires no operator-supplied secret or manual
configuration beyond the repository identity provided by GitHub Actions. It
fails closed on any proposed line, path, touched file or commit message that
matches a secret pattern or a tenant-reference rule: non-placeholder email
addresses (outside the `example.com`, `example.org`, `example.net`, `.example`,
`.test`, `.invalid` and `.localhost` placeholders and GitHub noreply
addresses), GitHub repository URLs for the repository owner outside the three
public repositories, internal-only hostname URLs, and non-example inventory or
export file paths. Specific installation, agent and project names that cannot
be matched by a generic rule remain the responsibility of the pull-request
checklist and review. Merge commits are excluded from the per-commit scan so
already-merged base content is not evaluated; the net proposed diff and touched
files are still checked. Findings print only rule identifiers and a
non-sensitive location (path/line, commit, or a `path-sha256:` anchor when a
path itself matches a secret or tenant-reference rule), never the matched
value. Issue identifiers such as `REYA-591` remain allowed in commit messages
and comments. Pull requests use
`.github/pull_request_template.md` for the public-repository hygiene checklist.

A failed, missing, cancelled, or stale required check blocks merge.

## Draft assets and checksum layout

The tag-driven workflow produces exactly seven assets for
`paperclip-podman-environment-X.Y.Z`:

| Draft asset | Production |
|---|---|
| `paperclip-podman-environment-X.Y.Z.tar.gz` | Existing deterministic plugin build (`environment-plugin/scripts/build-bundle.sh`), run twice with identical SHA-256, worker-load verified and lockfile-checked |
| `paperclip-podman-environment-X.Y.Z.sigstore.json` | Key-based Cosign blob signature for that exact plugin archive (`--tlog-upload=false`, no transparency log) |
| `release-manifest.json` | Generated from actual plugin, helper, image-registry, SDK, OpenCode, host-compatibility, network-profile, build-tool and source-commit outputs; matches the image lock and inspected installed inventory |
| `paperclip-podman-adapter-source-<short-sha>.tar.gz` | Deterministic `git archive` of the tagged commit with a single root prefix, built twice identically; includes tracked public keys and excludes `.git` and generated output |
| `versions.txt` | Generated from the same release run: source commit, build tools, plugin identity/archive/lockfile digests, runtime image tag/digest/platform/inventories, helper version/digest/commit/key identity, OpenCode, minimum host, network profiles, source archive digest |
| `SHA256SUMS` | Exactly four lines in this order: plugin archive, source archive, `release-manifest.json`, `versions.txt` |
| `paperclip-podman-adapter-cosign.pub` | Byte-for-byte copy of tracked `release/paperclip-podman-adapter-cosign.pub` |

`SHA256SUMS` layout (four entries, two-space delimiter):

```text
<sha256>  paperclip-podman-environment-X.Y.Z.tar.gz
<sha256>  paperclip-podman-adapter-source-<short-sha>.tar.gz
<sha256>  release-manifest.json
<sha256>  versions.txt
```

The signature bundle remains a required asset but is not part of this
established checksum layout.

## Runtime image stage

`.github/workflows/publish-runtime-image.yml` is a reusable `workflow_call`
stage called only by the tag-driven release workflow; the separate manual
image trigger was removed from the release path. From the same tag commit it
downloads the exact locked helper tarball, builds the image from the reviewed
pins, pushes it to GHCR, reads back the immutable digest, signs that digest with
the adapter key, signs and verifies the CycloneDX SBOM and SLSA provenance,
verifies an authenticated pull of the immutable digest, and returns the digest
to the plugin packaging job. The plugin release manifest and `versions.txt` are
generated only after that image digest is available and must all agree with
`image/build.lock`, `image/pins.env`, and `environment-plugin/src/config.js`.
The image build uses `--timestamp` and removes the timestamped
`/var/log/apk.log` after package installation so two independent builds produce
the same reviewed digest; the SBOM step scans the immutable registry digest
with the ephemeral registry auth configuration rather than an unsupported CLI
flag, and dry runs scan the local OCI archive.

## Helper-release promotion (helper -> adapter -> provisioning)

Drafts and prereleases never trigger promotion. A human-published helper release
runs the helper repository's notification workflow, which sends only the source
repository and explicit tag. The adapter receiver,
`.github/workflows/promote-helper-release.yml`, also runs daily and through
`workflow_dispatch` so missed notifications are reconciled and manual promotion
is possible. It serializes with cancellation disabled and independently resolves
the helper release before changing any lock.

The receiver downloads the six helper assets, checks the exact three-line
`SHA256SUMS`, verifies the key-based tarball bundle with the tracked helper key
copy at `release/keycloak-mcp-helper-cosign.pub`, verifies the source commit
and required GitHub build provenance, updates every helper field in
`image/pins.env` and `image/build.lock`, rebuilds the runtime image from the
verified tarball, and updates the reviewed image digest in
`environment-plugin/src/config.js`. It then opens or updates **one**
`helper-sync/` pull request containing before/after versions and digests,
verification evidence and compatibility assessment. It never auto-merges, never
merges a Release Please PR, and never publishes a release. Adapter CI rebuilds
and rejects mixed old/new helper material; a person reviews and merges the PR.
Release Please then accumulates the adapter change normally.

The receiver's GitHub App token explicitly requests `contents: write` and
`pull-requests: write` for the reviewed synchronization PR and
`attestations: read` for the cross-repository provenance lookup. The
`reytech-release-automation` App installation must grant **Attestations: Read**
in addition to its Contents and Pull requests permissions; without it GitHub
returns HTTP 403 `Resource not accessible by integration` from the upstream
attestations API.

A new helper is not promoted directly into provisioning by itself. Provisioning
receives the helper only together with the adapter/image release whose lock and
installed inventory contain that same helper.

For initial coordinated staging only, a manual `workflow_dispatch` run of the
receiver may explicitly set `allow_draft=true` to verify the unpublished helper
draft candidate; the lock still records the final canonical public URL and exact
digest. Drafts are never selected by notification or schedule runs.

## Adapter-release notification (adapter -> provisioning)

`.github/workflows/notify-provisioning-release.yml` runs only on a
human-published, non-prerelease `release: published` event. It uses a
short-lived scoped GitHub App token and sends a `repository_dispatch` with event
type `adapter-release-published` and a payload containing only
`source_repository` (`reytech-foundry/paperclip-podman-adapter`) and the
explicit `tag`. It receives no signing secrets or draft permissions and sends
no artifacts, digests, keys, or trust decisions. Provisioning resolves and
verifies the release independently.

## Workflow verification gates

- The tag resolves to one full source commit; package, lock, manifest,
  `image/pins.env`, `image/build.lock`, `CHANGELOG.md`, plugin image pin, draft
  release `target_commitish`, and `versions.txt`/`release-manifest.json` agree.
- The tag workflow requires exactly one existing draft for the tag, not a
  published release or prerelease, with no existing assets. Missing,
  published, or already-populated drafts fail closed before upload. Uploads
  never use overwrite flags; duplicate upload is rejected and the workflow also
  proves that rejection before proceeding.
- Tests and scans from `.github/workflows/checks.yml` rerun before packaging.
  The plugin archive is built twice and inspected for allowlisted contents,
  traversal, symlinks, secrets, and forbidden files; the source archive
  inventory is compared with the tracked tree at the exact tag and scanned.
- Helper lock freshness is checked before packaging: version, canonical URL,
  tarball digest, source commit, bundle digest, key identity, and installed
  helper inventory must agree across `image/pins.env`, `image/build.lock`, and
  the tracked helper public key. A stale helper fails closed.
- The plugin signature is verified with tracked
  `release/paperclip-podman-adapter-cosign.pub` (SHA-256
  `5ea25bf3571479ae087df7b56c63fbc896121f4b710ffc8957123baf91602008`);
  tampered archives and wrong-key verification both fail. Image digest equality
  is asserted across build lock, GHCR registry/tag readback, manifest,
  `versions.txt`, and the plugin pin; the image signature, CycloneDX SBOM
  attestation, and SLSA provenance are verified before the manifest is ready.
- GitHub SLSA build provenance is created for plugin archive, source archive,
  release manifest and versions with pinned `actions/attest`, and all are
  verified before upload and again after authenticated draft readback.

All third-party Actions are pinned by full 40-character commit SHA, downloaded
tools are pinned by version and digest (Cosign v2.5.2), checkouts use
`persist-credentials: false`, and only the protected `release` environment jobs
receive signing, GHCR write, or draft-release write permissions. Pull-request
and dependency jobs are read-only and receive no signing or environment secrets.

## Signing key and environment boundary

Signing material lives only in the protected GitHub `release` environment
secrets `COSIGN_PRIVATE_KEY` and `COSIGN_PASSWORD`; values are never written to
source, logs, release notes, or comments, and are materialized only as a mode
`0600` temporary key file inside signing steps and removed on exit. Tracked
`release/paperclip-podman-adapter-cosign.pub` remains the consumer verification
key for the plugin archive and runtime image. The scoped GitHub App only
creates Release Please branches, pull requests, labels, tags, drafts, and
helper-sync pull requests; it has no environment secret access. Only a human can
click **Publish release**.

## Consumer verification

Download the published release assets and verify from a checkout containing the
tracked public keys:

```sh
sha256sum -c SHA256SUMS
cosign verify-blob \
  --key release/paperclip-podman-adapter-cosign.pub \
  --bundle paperclip-podman-environment-1.0.0.sigstore.json \
  --insecure-ignore-tlog=true \
  paperclip-podman-environment-1.0.0.tar.gz
cosign verify \
  --key release/paperclip-podman-adapter-cosign.pub \
  --insecure-ignore-tlog=true \
  ghcr.io/reytech-foundry/paperclip-podman-runtime@sha256:<digest>
gh attestation verify oci://ghcr.io/reytech-foundry/paperclip-podman-runtime@sha256:<digest> \
  --repo reytech-foundry/paperclip-podman-adapter
gh attestation verify paperclip-podman-environment-1.0.0.tar.gz \
  --repo reytech-foundry/paperclip-podman-adapter \
  --signer-workflow reytech-foundry/paperclip-podman-adapter/.github/workflows/release.yml
```

Compatibility statement: hosted CI and release-workflow success is not a
substitute for the separate disposable-host integrated qualification gate.
Publication remains blocked until security review, readiness review,
disposable-host qualification, and fresh human publication approval pass.

## Local checks

```sh
node --version   # v24.x
(cd environment-plugin && npm ci --ignore-scripts && npm test)
node --test image/offline.test.mjs
node --test .github/scripts/slsa-provenance.test.mjs
node --test .github/scripts/release-tools.test.mjs
bash image/build.sh --verify
node .github/scripts/scan-source.mjs --root .
```
