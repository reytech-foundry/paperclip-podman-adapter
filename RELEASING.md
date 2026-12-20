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

## Release automation foundation policy

This repository is being migrated to Conventional Commits plus Release Please
(draft releases only) under the approved release-automation plan. Until the
pipeline implementation lands, these conventions are already enforced:

- Every pull request title is validated as a Conventional Commit title
  (`feat`, `fix`, `chore`, `docs`, `refactor`, `test`, `ci`, `build`, `perf`,
  `revert`; optional scope; `!` or `BREAKING CHANGE:` for a major change).
  Squash merging preserves that title. Release Please will map `fix:` to patch,
  `feat:` to minor, and a breaking-change marker to major, and will create a
  **draft** GitHub Release that only a person may publish.
- Protect `main` and `v*` tags; require an up-to-date branch and the named
  required checks for every dependency pull request. Dependabot and release
  automation receive no bypass, and no dependency pull request auto-merges or
  auto-publishes.
- Signing keys and passphrases live only in protected GitHub `release`
  environment secrets (`COSIGN_PRIVATE_KEY`, `COSIGN_PASSWORD`). Values are
  never written to source, logs, release notes, or comments; tracked public
  keys remain the consumer verification keys.
- Pin every third-party Action by full 40-character commit SHA and every
  downloaded tool by version and digest. Checkouts use
  `persist-credentials: false`. Release jobs never use overwrite flags such as
  `--clobber`; a missing, published, or already-populated draft fails closed.
- Dependabot version updates are configured in `.github/dependabot.yml` for
  environment-plugin npm, image Containerfile, and GitHub Actions. It only
  opens reviewable pull requests.

## Tag/source/package agreement

A release tag, the built commit and the archive/package versions must agree.
Workflows pin third-party actions by full commit SHA and refuse a build when
the checked-out HEAD, requested commit, image tree or manifest disagree.
