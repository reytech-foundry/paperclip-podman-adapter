# Runtime image checks

The runtime image is defined by `Containerfile`, `pins.env`, `build.sh` and the
portable checks in this directory. Build it only through `image/build.sh`; see
`../docs/runtime-image.md` for contents and the release contract.

| File | Purpose |
| --- | --- |
| `Containerfile` | Dependabot-visible digest-pinned Node 24 Alpine base with exact-pinned GNU tar 1.35, git, CA roots, verified OpenCode 1.18.34, the verified keycloak-mcp-helper release tarball at `/opt/keycloak-mcp-helper/`, a generic glibc compatibility layer, and declarative pinned runtime tools from `tools.json`. Non-root, no ENTRYPOINT, fixed mount targets. |
| `pins.env` | Reviewed pins: base digest, OpenCode tarball, exact apk versions, glibc compatibility package URLs/sha256, image repository/version, helper version/digest/source commit/provenance, SBOM and key-based signing mode. |
| `build.sh` | Repro builder: `--verify` (offline), `--stage-base`, `--build`, `--pin-profile`. Uses `--pull=never`, `--timestamp`, removes the timestamped apk log and stages a deterministic empty `resolv.conf` so layers do not capture builder- or runtime-specific resolver mountpoints, writes `build.lock`, never pushes or logs in. Requires `curl`, `dpkg-deb`, `tar`, `openssl`, `node` and `podman` for a build. |
| `build.lock` | Emitted installed inventory plus helper digest/source/inventory, tool pins, glibc compatibility pins and image digest. |
| `tools.json` | Declarative pinned runtime-tool manifest: name, version, repository, source URL, sha256, install path and version-check command. Adding a tool is a manifest entry only. |
| `runtime-tools.mjs` | Generic tool stage/install/lock/verify implementation; fails closed on checksum or version mismatch and verifies version checks with `podman --network none`. |
| `install-runtime-tools.mjs` | Generic in-image installer invoked by the Containerfile for the staged tool manifest. |
| `check-runtime-tools.mjs` | Offline verifier tying `tools.json`, `pins.env`, `Containerfile`, `build.sh`, `build.lock` and the glibc layer to the generic declarative contract. |
| `check-containerfile.mjs` | Offline lint tying the Containerfile and pins to the plugin contract and runtime facts. |
| `check-build-lock.mjs` | Offline verifier for `build.lock` installed-package inventory and hash. |
| `check-no-secrets.sh` | Tripwire for credential material in reviewed files. |
| `pin-profile.mjs` | Updates only the runtime image digest pin in `environment-plugin/src/config.js` after a reviewed image rebuild. |
| `offline.test.mjs` | Host-free `node:test` suite over all of the above. |

```sh
node --test image/offline.test.mjs
bash image/build.sh --verify
```
