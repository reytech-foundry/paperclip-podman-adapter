# paperclip-podman-environment

Paperclip environment plugin that provisions a per-run rootless Podman
container as a `sandbox_provider` environment driver.

- Package: `paperclip-podman-environment` (version 1.0.0, MIT)
- Plugin id: `paperclip.podman-environment`
- Driver key: `paperclip-podman`
- Minimum stock Paperclip host: `2026.1214.0`

The plugin never pulls an image, never exposes the Podman socket to workload
code, and has no host bind mounts. Each run gets a digest-pinned, read-only root
filesystem, dropped capabilities, `no-new-privileges`, a fixed-size tmpfs
workspace and resource limits. `networkMode: none` is the default and provides
no route, resolver or proxy.

## Test

```bash
cd environment-plugin
npm ci --offline --ignore-scripts
npm test
```

`register-sdk.mjs` resolves `@paperclipai/plugin-sdk` from the installed
dependency closure. Set `PAPERCLIP_PACKAGES_ROOT` to a `node_modules` directory
to override.

## Release archive

`scripts/build-bundle.sh` stages the plugin runtime, manifest, checked-in
lockfile, locked dependency closure, worker-load verifier and public
license/notices, verifies the worker entrypoint, and writes a deterministic
`paperclip-podman-environment-1.0.0.tar.gz` with top-level `environment-plugin/`.
It builds twice and requires identical SHA-256.

```bash
cd environment-plugin
OUT_DIR=../dist bash scripts/build-bundle.sh
```

The worker-load verifier starts the real manifest entrypoint as a child process
with Node's real ESM resolver, sends an `initialize` JSON-RPC request, and
requires a successful response (`worker-load:ok`). An entrypoint that exits
without calling `runWorker()` fails the gate.

## Network profiles

`networkMode` defaults to `none` (`--network none`). The opt-in
`restricted_egress` profile prepares a per-attempt allowlisting proxy path,
injects a short-lived per-attempt token through a private env-file, and revokes
the token and removes the attempt bridge on release, failure, cancellation and
worker restart. Attempts serialize on the reviewed subnet/gateway. See
`../docs/networking.md`.

## Configuration

See `../docs/configuration.md`. Provider configuration is self-contained in the
lease config (inline values or environment variables); the driver ignores host
bookkeeping fields and rejects any option that would widen the container
profile.
