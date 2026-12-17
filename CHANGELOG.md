# Changelog

## 1.0.0

- Paperclip environment plugin `paperclip-podman-environment` with provider
  `paperclip-podman`, targeting stock Paperclip host `2026.1214.0` and plugin
  SDK `2026.1214.0`.
- Event-driven cancellation cleanup via `events.subscribe` (per-company
  subscription, idempotent cleanup by `io.paperclip.podman.run` label).
- Multi-company configuration support (`multiCompanyConfig: true`).
- Default `networkMode: none` and opt-in `restricted_egress` profile with
  per-attempt bridge, short-lived token, single-attempt serialization and
  idempotent teardown.
- Per-agent read-only credential/config activation binds (one sandbox exposes
  only its own agent's tree).
- Runtime image `ghcr.io/reytech-foundry/paperclip-podman-runtime` pinned by
  digest, with GNU tar 1.35, OpenCode 1.18.34, Node.js 24 and verified
  keycloak-mcp-helper 1.0.0 installed only at `/opt/keycloak-mcp-helper/`.
- Checked-in plugin lockfile constructing the dependency closure from reviewed
  packages, plus deterministic release archive and worker-load verification.
