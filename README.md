# Paperclip Podman adapter

A rootless-Podman execution backend for Paperclip: an environment plugin that
runs each agent run in an isolated, digest-pinned container, plus the runtime
image that supplies OpenCode and the verified helper.

This repository is the real product. It is not a skeleton: the plugin manages
a full rootless Podman lifecycle (`validate`, `probe`, `acquire`, `start`,
`inspect`, `realize`, `execute`, `release`, `destroy`), event-driven
cancellation cleanup and restricted-egress teardown. The runtime image is built
from a reviewed lock and consumed by digest; there is no host OpenCode install
in this product.

## Layout

- `environment-plugin/` — Paperclip environment plugin package
  (`paperclip-podman-environment`), manifest (`paperclip.podman-environment`),
  provider driver (`paperclip-podman`), tests and release-archive script.
- `image/` — runtime image Containerfile, pinned build script/lock/checks and
  portable offline tests.
- `docs/` — installation, configuration, networking and runtime-image docs.
- `.github/workflows/` — public-safe CI, checks, release and runtime-image
  publication definitions.

## Compatibility

- Minimum stock Paperclip host: `2026.1214.0` (`@paperclipai/plugin-sdk`
  `2026.1214.0`).
- Platform: `linux/amd64`, Ubuntu 24.04 host with cgroup v2, subuid/subgid,
  rootless Podman and crun.
- Runtime image: `ghcr.io/reytech-foundry/paperclip-podman-runtime`, pulled
  only by digest.
- Network profiles: `none` (default) and opt-in `restricted_egress`.

## Quick start

1. Read `docs/installation.md` for host prerequisites and plugin installation.
2. Configure the provider from `docs/configuration.md`.
3. Review network behavior in `docs/networking.md`.
4. Review the image contract in `docs/runtime-image.md`.

## Upgrade and rollback

On managed hosts, the supported managed upgrade and rollback path is
`paperclip-provisioning`'s side-by-side upgrade and rollback flow
(`docs/operations.md` in `paperclip-provisioning`: stage the new version beside
the deployed one, rebind the environment to the new locked image/archive, and
roll back to the prior binding with `playbooks/rollback.yml`). Do not overwrite
an installed version or edit its pinned image digest in place.

For an unmanaged installation, upgrade and roll back the adapter and runtime
image as one unit:

1. Verify the target release assets (`SHA256SUMS`, plugin signature bundle,
   build provenance, runtime image signature/SBOM, and the immutable image
   digest recorded in `release-manifest.json` and `versions.txt`).
2. Keep the current plugin version directory and its configuration state
   intact, and install the new plugin version in a new side-by-side directory.
3. Point the provider at the new release's runtime image digest (the plugin
   pulls only by that exact digest and fails closed on mismatch), then run
   `environment-plugin/scripts/verify-worker-load.mjs` and the plugin tests.
4. To roll back, rebind the host configuration to the prior plugin version and
   its recorded runtime image digest, then re-run the worker-load verifier and
   tests. Remove the newer version directory only after the rollback is
   verified.

The runtime image is immutable and consumed only by digest, so rollback never
replaces an image tag. Never edit an installed version in place or replace a
published release asset; fix forward with a new patch version.

## Tests

```bash
cd environment-plugin
npm ci --offline --ignore-scripts
npm test
node --test ../image/offline.test.mjs
```

## License

MIT. See `LICENSE` and `NOTICE`.
