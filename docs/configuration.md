# Configuration

The provider config is self-contained in each lease's config: inline values,
environment variable references resolved by the host, or sandbox-visible paths.
Do not use host-only `{file:/abs/host/path}` placeholders in the OpenCode
config; values needed inside the sandbox must be staged in the sandbox-visible
config tree.

## Required fields

- `image` — digest-pinned runtime image `repository@sha256:<64 hex>`. It must
  equal the adapter's approved runtime image digest exactly. The provider never
  pulls.
- `runtimeDir` — service runtime directory (default `/run/paperclip`).
- `cgroupRoot` — delegated cgroup subtree containing `cgroup.controllers`.

## Common fields

- `podmanBinary` (default `/usr/bin/podman`)
- `rootless` (must remain `true`; a rootful engine is refused)
- `networkMode`: `none` (default) or `restricted_egress`
- `cpuLimit`, `memoryLimitMb`, `pidsLimit`
- `remoteCwd` (default `/workspace`), `workspaceSizeMb` (64–65536, default 4096)
- `subuidUser` — account whose subuid/subgid ranges rootless Podman uses

## Restricted-egress fields

When `networkMode: restricted_egress`, a `restrictedEgress` block is required:
`policyGatePath`, `varsPath`, `proxyUser`, `proxyPort`, `bridgeSubnet`,
`bridgeGateway`, and the bridge/attach/token settings documented in the plugin
manifest (`environment-plugin/plugin.manifest.json`). Paths are absolute and
operator-owned; shell-like or relative paths are refused.

## Refused options

Any option that would widen the container profile (privileged, capability add,
devices, extra mounts/volumes, arbitrary network, sysctls, hooks, etc.) is
rejected fail-closed before container creation.
