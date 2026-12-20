# Runtime image checks

The runtime image is defined by `Containerfile`, `pins.env`, `build.sh` and the
portable checks in this directory. Build it only through `image/build.sh`; see
`../docs/runtime-image.md` for contents and the release contract.

| File | Purpose |
| --- | --- |
| `Containerfile` | Dependabot-visible digest-pinned Node 24 Alpine base with exact-pinned GNU tar 1.35, git, CA roots, verified OpenCode 1.18.34, and the verified keycloak-mcp-helper release tarball at `/opt/keycloak-mcp-helper/`. Non-root, no ENTRYPOINT, fixed mount targets. |
| `pins.env` | Reviewed pins: base digest, OpenCode tarball, exact apk versions, image repository/version, helper version/digest/source commit/provenance, SBOM and key-based signing mode. |
| `build.sh` | Repro builder: `--verify` (offline), `--stage-base`, `--build`, `--pin-profile`. Uses `--pull=never`, `--timestamp`, removes the timestamped apk log for reproducible layers, writes `build.lock`, never pushes or logs in. |
| `build.lock` | Emitted installed inventory plus helper digest/source/inventory and image digest. |
| `check-containerfile.mjs` | Offline lint tying the Containerfile and pins to the plugin contract and runtime facts. |
| `check-build-lock.mjs` | Offline verifier for `build.lock` installed-package inventory and hash. |
| `check-no-secrets.sh` | Tripwire for credential material in reviewed files. |
| `pin-profile.mjs` | Updates only the runtime image digest pin in `environment-plugin/src/config.js` after a reviewed image rebuild. |
| `offline.test.mjs` | Host-free `node:test` suite over all of the above. |

```sh
node --test image/offline.test.mjs
bash image/build.sh --verify
```
