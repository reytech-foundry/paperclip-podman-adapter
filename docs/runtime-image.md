# Runtime image

Repository: `ghcr.io/reytech-foundry/paperclip-podman-runtime` (`linux/amd64`),
always consumed by immutable digest. The image supplies the only OpenCode
executable in this product; there is no host OpenCode installation.

## Contents

- Node.js 24 Alpine base, digest-pinned in `image/pins.env` and referenced
  directly by digest on the `Containerfile` `FROM` line so Dependabot can detect
  base updates while `check-containerfile.mjs` enforces exact parity.
- Exact-version Alpine packages including GNU tar 1.35 (required for stock
  workspace archive transfer with `--null -T`, including empty workspaces),
  git and ca-certificates. The Containerfile asserts GNU tar and creates an
  empty archive from an empty list at build time.
- OpenCode `1.18.34` (`opencode-linux-x64-musl`), verified by sha512 and sha1
  and by a build-time `--version` assertion.
- keycloak-mcp-helper `1.1.2`, installed only at `/opt/keycloak-mcp-helper/`
  from its separately verified canonical release tarball. The reviewed
  `image/build.lock` records the helper digest, source commit, provenance
  identity and installed inventory; helper-release synchronization updates
  every helper field from the independently verified helper release and
  rebuilds the image in a reviewed pull request.
- The helper tarball must also carry the bundled offline OpenCode auth plugin
  (`dist/plugin/opencode-agentgateway-auth.js`); `image/build.sh` and the
  Containerfile fail closed when it is missing or cannot be imported offline.
  See [opencode-model-enrollment.md](opencode-model-enrollment.md).
- Declarative pinned runtime tools from `image/tools.json` (first entry:
  ripwire `0.7.3`, verified by sha256 and by a build-time `--version` check).
  Adding a tool or promoting a release is a manifest entry change only:
  `image/build.sh` stages the verified asset, the generic installer writes it
  to the manifest's `install_path`, and build/release checks fail closed on
  checksum or version drift. The tool-release promotion workflow reads each
  manifest source repository's public release metadata and assets
  unauthenticated, verifies them, preserves the Release Please markers in
  `image/build.lock`, and syncs a proposed upstream release through a single
  reviewed pull request.
- A generic glibc compatibility layer staged from pinned Ubuntu 24.04 runtime
  packages (verified by sha256) side-by-side under `/usr/lib/x86_64-linux-gnu`
  with the loader at `/lib64/ld-linux-x86-64.so.2`. This lets glibc-linked
  tool assets run offline on the musl base without naming any tool in the
  Containerfile; the Alpine packages and musl binaries are untouched.
- No host OpenCode, no vendored helper copy, no bridge source in this repo.

## Build and release

Build only through `bash image/build.sh`, which verifies pins, refuses to push or
log in, uses `--pull=never` and `--timestamp`, removes the timestamped apk log after package installation, pre-creates a deterministic empty `/etc/resolv.conf` before network RUN layers so builder- and runtime-specific resolver mountpoint metadata never enters a layer, and emits `image/build.lock`.
The adapter pin in `environment-plugin/src/config.js` must equal the built image
digest, the release manifest, `versions.txt`, and the immutable GHCR digest.

`image/Containerfile` is intentionally release-version invariant: release bumps
must not change image config or labels, so the reviewed `image/build.lock`
digest and `config.js` pin stay valid across adapter versions. When the runtime
image inputs are unchanged, a new adapter release reuses that immutable digest
under its new tag. Any image input change requires a reviewed rebuild with
updated `image/build.lock` and `environment-plugin/src/config.js` pins.

The tag-driven `.github/workflows/release.yml` calls the reusable
`.github/workflows/publish-runtime-image.yml` stage from the same commit. That
stage pushes the image to GHCR, reads back the immutable digest, signs the
digest with the protected adapter key (key-based Cosign, no transparency log),
attests and verifies the CycloneDX JSON SBOM and SLSA provenance on GHCR,
confirms an authenticated pull by immutable digest, and returns the digest to
the plugin packaging job. The manual runtime-image trigger is not part of the
release path. Draft and published release assets remain governed by
`RELEASING.md`.

## Verification

```sh
cosign verify \
  --key release/paperclip-podman-adapter-cosign.pub \
  --insecure-ignore-tlog=true \
  ghcr.io/reytech-foundry/paperclip-podman-runtime@sha256:<digest>
cosign verify-attestation \
  --key release/paperclip-podman-adapter-cosign.pub \
  --insecure-ignore-tlog=true --type cyclonedx \
  ghcr.io/reytech-foundry/paperclip-podman-runtime@sha256:<digest>
gh attestation verify \
  oci://ghcr.io/reytech-foundry/paperclip-podman-runtime@sha256:<digest> \
  --repo reytech-foundry/paperclip-podman-adapter
```

Read-only root, dropped capabilities, `no-new-privileges`, fixed tmpfs
workspace and UID mapping are enforced by the adapter at run time, not by the
image alone.
