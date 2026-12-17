# Installation

## Host prerequisites

- Ubuntu 24.04 amd64 with cgroup v2, `/etc/subuid` and `/etc/subgid` ranges for
  the service account, and lingering enabled for that account.
- Rootless Podman with crun (verified with Podman 4.9.3 and crun 1.14.1).
- A stock Paperclip host at version `2026.1214.0` or later containing the
  plugin SDK and environment-driver APIs this plugin declares.
- Node.js 24 for the plugin worker.

## Install the plugin

Build or unpack `paperclip-podman-environment-1.0.0.tar.gz`. It contains a
top-level `environment-plugin/` with runtime source, manifest, checked-in
lockfile, locked dependency closure and the worker-load verifier.

Verify before installing:

```bash
node environment-plugin/scripts/verify-worker-load.mjs environment-plugin
# worker-load:ok
```

Register the plugin (`paperclip.podman-environment`, driver
`paperclip-podman`) with the Paperclip host and supply the provider config
described in `configuration.md`. The runtime image is pulled only by its
digest, never at acquire time.

## Prerequisites for restricted egress

`networkMode: none` needs no extra host setup. Opt-in `restricted_egress`
requires the operator-owned policy gate, bridge helper, proxy account/listener
and token helper paths declared in the provider config. See `networking.md`.
