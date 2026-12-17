# Releasing

Public visibility, registry publication and release publication are governed
actions and are not performed by ordinary development commands.

## Release candidate checks

1. Build the plugin archive twice and require identical SHA-256:

   ```bash
   cd environment-plugin
   OUT_DIR=../dist bash scripts/build-bundle.sh
   ```

2. Verify the archive contains top-level `environment-plugin/`, the worker
   entrypoint, manifest and locked dependency closure, and no tests, logs,
   credentials, references or vendored helpers.
3. Build the runtime image from the reviewed lock and require the recorded
   digest, installed inventory and helper inventory to match the release
   manifest. Pin the adapter to the exact image digest.
4. Run plugin tests, image offline checks, manifest-parity checks,
   supply-chain checks and real rootless-Podman acceptance gates on an isolated
   Ubuntu 24.04 amd64 host with cgroup v2, subuid/subgid, rootless Podman and
   crun.
5. Produce the release manifest, `SHA256SUMS`, image SBOM and Sigstore/SLSA
   provenance for the exact commit and image digest. Never clobber existing
   release assets or reuse unrelated provenance.

## Tag/source/package agreement

A release tag, the built commit and the archive/package versions must agree.
Workflows pin third-party actions by full commit SHA and refuse a build when
the checked-out HEAD, requested commit, image tree or manifest disagree.
