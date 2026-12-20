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

## Upgrade and rollback

The supported managed upgrade and rollback path for deployed hosts is the
`paperclip-provisioning` side-by-side upgrade and `playbooks/rollback.yml`
flow. It stages a new version beside the deployed version, rebinds the
environment to the new locked image/archive, and restores the prior
environment binding on rollback. Do not overwrite an installed version or edit
its pinned runtime image digest in place.

For a standalone (unmanaged) installation, treat the plugin version and its
pinned runtime image digest as one unit:

1. Verify the target release assets (`SHA256SUMS`, plugin signature, build
   provenance, image signature/SBOM, and the immutable image digest in
   `release-manifest.json` and `versions.txt`).
2. Install the new plugin version in a new side-by-side directory while keeping
   the current version directory and provider configuration state intact.
3. Configure the provider with the new release's exact runtime image digest and
   run:

   ```bash
   node environment-plugin/scripts/verify-worker-load.mjs environment-plugin
   ```

4. To roll back, restore the prior plugin version and its recorded runtime
   image digest, then rerun the verifier and tests. Remove the newer version
   directory only after the rollback is verified.

Runtime images are immutable and pulled only by digest, so rollback does not
replace or move an image tag. Never edit an installed version in place or
replace a published release asset; fix forward with a new patch version.

## Prerequisites for restricted egress

`networkMode: none` needs no extra host setup. Opt-in `restricted_egress`
requires the operator-owned policy gate, bridge helper, proxy account/listener
and token helper paths declared in the provider config. See `networking.md`.
