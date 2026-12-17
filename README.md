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

## Tests

```bash
cd environment-plugin
npm ci --offline --ignore-scripts
npm test
node --test ../image/offline.test.mjs
```

## License

MIT. See `LICENSE` and `NOTICE`.
