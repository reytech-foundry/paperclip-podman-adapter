# Runtime image

Repository: `ghcr.io/reytech-foundry/paperclip-podman-runtime` (`linux/amd64`),
always consumed by immutable digest. The image supplies the only OpenCode
executable in this product; there is no host OpenCode installation.

## Contents

- Node.js 24 Alpine base, digest-pinned in `image/pins.env`.
- Exact-version Alpine packages including GNU tar 1.35 (required for stock
  workspace archive transfer with `--null -T`, including empty workspaces),
  git and ca-certificates. The Containerfile asserts GNU tar and creates an
  empty archive from an empty list at build time.
- OpenCode `1.18.34` (`opencode-linux-x64-musl`), verified by sha512 and sha1
  and by a build-time `--version` assertion.
- keycloak-mcp-helper `1.0.0`, installed only at `/opt/keycloak-mcp-helper/`
  from its separately verified canonical release tarball. The reviewed
  `image/build.lock` records the helper digest, source commit, provenance
  identity and installed inventory.
- No host OpenCode, no vendored helper copy, no bridge source in this repo.

## Build

Build only through `bash image/build.sh`, which verifies pins, refuses to push or
log in, uses `--pull=never` and `--timestamp`, and emits `image/build.lock`.
The adapter pin in `environment-plugin/src/config.js` must equal the built image
digest and the release manifest.

Read-only root, dropped capabilities, `no-new-privileges`, fixed tmpfs
workspace and UID mapping are enforced by the adapter at run time, not by the
image alone.
