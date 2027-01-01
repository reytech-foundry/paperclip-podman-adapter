#!/usr/bin/env bash
# image/build.sh — reproducible builder for ghcr.io/reytech-foundry/paperclip-podman-runtime.
#
# Branches and docs may run only --verify offline. The approved build window
# runs --stage-base then --build (and optionally --pin-profile). This script
# never pushes, never logs in, and reads no credential.
#
# Usage:
#   bash image/build.sh --verify
#   bash image/build.sh --stage-base
#   bash image/build.sh --build [--tag <tag>]
#   bash image/build.sh --pin-profile <sha256:64hex>
#
# Determinism:
#   * base pinned by digest in image/pins.env, verified with --pull=never;
#   * opencode tarball pinned by sha512 + sha1 in image/pins.env;
#   * podman build --timestamp "$SOURCE_DATE_EPOCH" and fixed labels;
#   * no registry credentials, no login, no push.

set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd -- "$here/.." && pwd)"
pins="$here/pins.env"
containerfile="$here/Containerfile"
lock="$here/build.lock"
tools_manifest="$here/tools.json"

die() { printf 'build.sh: %s\n' "$*" >&2; exit 1; }
note() { printf 'build.sh: %s\n' "$*" >&2; }

# EXIT cleanup for the temporary build context. The variable is deliberately
# global: a trap installed inside build() expanded a `local` after the function
# had returned, so a successful build failed with "ctx: unbound variable" under
# `set -u` and a failed build lost its real exit status. The trap body guards
# the unset case and always returns 0 so it never masks or rewrites the status
# of the build itself; the temp context is still removed either way.
cleanup_ctx=""
cleanup_build_ctx() {
  local dir="${cleanup_ctx:-}"
  cleanup_ctx=""
  if [[ -n "$dir" ]]; then
    rm -rf -- "$dir" || true
  fi
  return 0
}
trap cleanup_build_ctx EXIT

# Load the flat KEY=VALUE pin manifest as data. Never source it: values such as
# AGENT_ARGV contain spaces and words like "--format", and sourcing would try to
# execute them. Split on the first "=" only.
load_pins() {
  local line key value
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line#"${line%%[![:space:]]*}"}"
    [[ -z "$line" || "$line" == \#* ]] && continue
    key="${line%%=*}"
    [[ "$key" =~ ^[A-Z0-9_]+$ ]] || continue
    value="${line#*=}"
    printf -v "$key" '%s' "$value"
  done < "$pins"
  export BASE_IMAGE BASE_IMAGE_NAME BASE_IMAGE_DIGEST NODE_MAJOR \
    OPENCODE_VERSION OPENCODE_ASSET OPENCODE_TARBALL OPENCODE_TARBALL_INTEGRITY \
    OPENCODE_TARBALL_SHA1 OPENCODE_PACKAGE_PATH AGENT_ENTRYPOINT AGENT_ARGV \
    IMAGE_REPO IMAGE_VERSION IMAGE_PLATFORM SOURCE_DATE_EPOCH APK_PACKAGES \
    ALPINE_VERSION APK_GIT_PACKAGE APK_GIT_VERSION \
    APK_CA_CERTIFICATES_PACKAGE APK_CA_CERTIFICATES_VERSION \
    APK_TAR_PACKAGE APK_TAR_VERSION \
    GLIBC_RUNTIME_LIBC6_URL GLIBC_RUNTIME_LIBC6_SHA256 \
    GLIBC_RUNTIME_LIBGCC_URL GLIBC_RUNTIME_LIBGCC_SHA256 \
    GLIBC_RUNTIME_LIBSTDCXX_URL GLIBC_RUNTIME_LIBSTDCXX_SHA256 \
    HELPER_VERSION HELPER_TARBALL_URL HELPER_TARBALL_SHA256 HELPER_SOURCE_COMMIT \
    HELPER_PROVENANCE_BUNDLE_SHA256 HELPER_PROVENANCE_IDENTITY \
    SBOM_FORMAT SIGNING_MODE PROVENANCE_PREDICATE
  : "${BASE_IMAGE:?missing BASE_IMAGE}"
  : "${BASE_IMAGE_DIGEST:?missing BASE_IMAGE_DIGEST}"
  : "${OPENCODE_VERSION:?missing OPENCODE_VERSION}"
  : "${OPENCODE_TARBALL:?missing OPENCODE_TARBALL}"
  : "${OPENCODE_TARBALL_INTEGRITY:?missing OPENCODE_TARBALL_INTEGRITY}"
  : "${OPENCODE_TARBALL_SHA1:?missing OPENCODE_TARBALL_SHA1}"
  : "${OPENCODE_PACKAGE_PATH:?missing OPENCODE_PACKAGE_PATH}"
  : "${AGENT_ENTRYPOINT:?missing AGENT_ENTRYPOINT}"
  : "${IMAGE_REPO:?missing IMAGE_REPO}"
  : "${IMAGE_VERSION:?missing IMAGE_VERSION}"
  : "${IMAGE_PLATFORM:?missing IMAGE_PLATFORM}"
  : "${SOURCE_DATE_EPOCH:?missing SOURCE_DATE_EPOCH}"
  : "${ALPINE_VERSION:?missing ALPINE_VERSION}"
  : "${APK_GIT_VERSION:?missing APK_GIT_VERSION}"
  : "${APK_CA_CERTIFICATES_VERSION:?missing APK_CA_CERTIFICATES_VERSION}"

  [[ "$BASE_IMAGE" =~ ^[a-z0-9./_:-]+@sha256:[0-9a-f]{64}$ ]] \
    || die "BASE_IMAGE is not digest-pinned: $BASE_IMAGE"
  [[ "$BASE_IMAGE" == *"@$BASE_IMAGE_DIGEST" ]] \
    || die "BASE_IMAGE_DIGEST does not match BASE_IMAGE"
  [[ "$OPENCODE_TARBALL_INTEGRITY" == sha512-* ]] \
    || die "OPENCODE_TARBALL_INTEGRITY must be a sha512 SRI value"
  [[ "$OPENCODE_TARBALL_SHA1" =~ ^[0-9a-f]{40}$ ]] \
    || die "OPENCODE_TARBALL_SHA1 must be 40 hex chars"
  [[ "$SOURCE_DATE_EPOCH" =~ ^[0-9]+$ ]] \
    || die "SOURCE_DATE_EPOCH must be integer seconds"
  [[ "$ALPINE_VERSION" =~ ^[0-9]+\.[0-9]+$ ]] \
    || die "ALPINE_VERSION must be major.minor: $ALPINE_VERSION"
  [[ "$APK_GIT_VERSION" =~ ^[0-9][A-Za-z0-9._~+-]*-r[0-9]+$ ]] \
    || die "APK_GIT_VERSION is not an exact apk version: $APK_GIT_VERSION"
  [[ "$APK_CA_CERTIFICATES_VERSION" =~ ^[0-9][A-Za-z0-9._~+-]*-r[0-9]+$ ]] \
    || die "APK_CA_CERTIFICATES_VERSION is not an exact apk version: $APK_CA_CERTIFICATES_VERSION"
  [[ "$APK_TAR_VERSION" =~ ^[0-9][A-Za-z0-9._~+-]*-r[0-9]+$ ]] \
    || die "APK_TAR_VERSION is not an exact apk version: $APK_TAR_VERSION"
  [[ "$HELPER_TARBALL_SHA256" =~ ^[0-9a-f]{64}$ ]] \
    || die "HELPER_TARBALL_SHA256 must be 64 hex chars"
  [[ "$HELPER_SOURCE_COMMIT" =~ ^[0-9a-f]{40}$ ]] \
    || die "HELPER_SOURCE_COMMIT must be 40 hex chars"
  local key
  for key in GLIBC_RUNTIME_LIBC6_URL GLIBC_RUNTIME_LIBGCC_URL GLIBC_RUNTIME_LIBSTDCXX_URL; do
    [[ "${!key}" =~ ^https://[A-Za-z0-9./_%+~-]+\.deb$ ]] \
      || die "$key must be a pinned https .deb URL"
  done
  for key in GLIBC_RUNTIME_LIBC6_SHA256 GLIBC_RUNTIME_LIBGCC_SHA256 GLIBC_RUNTIME_LIBSTDCXX_SHA256; do
    [[ "${!key}" =~ ^[0-9a-f]{64}$ ]] \
      || die "$key must be 64 hex chars"
  done
}

need() { command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"; }

verify() {
  load_pins
  need node
  note "offline: checking Containerfile + pins"
  node "$here/check-containerfile.mjs"
  note "offline: checking declarative runtime tools"
  node "$here/check-runtime-tools.mjs" --manifest "$tools_manifest" --lock "$lock"
  note "offline: checking build.lock inventory (if a build has run)"
  node "$here/check-build-lock.mjs"
  note "offline: scanning for secret-like material"
  bash "$here/check-no-secrets.sh"
  note "verify ok (no build, no pull, no push, no network)"
}

stage_base() {
  load_pins
  need podman
  note "staging pinned base only: $BASE_IMAGE"
  podman pull "$BASE_IMAGE"
  local got
  got="$(podman image inspect --format '{{.Digest}}' "$BASE_IMAGE")"
  [[ "$got" == "$BASE_IMAGE_DIGEST" ]] \
    || die "staged base digest $got != pinned $BASE_IMAGE_DIGEST"
  note "base staged and digest-verified"
}

fetch_opencode() {
  local ctx="$1"
  local tgz="$ctx/opencode.tgz"
  need curl
  note "downloading pinned opencode tarball"
  curl --fail --silent --show-error --location --retry 3 --output "$tgz" "$OPENCODE_TARBALL"

  local want_sha512 want_sha1 got_sha512 got_sha1
  want_sha512="${OPENCODE_TARBALL_INTEGRITY#sha512-}"
  want_sha1="$OPENCODE_TARBALL_SHA1"
  got_sha512="$(openssl dgst -sha512 -binary "$tgz" | openssl base64 -A)"
  got_sha1="$(sha1sum "$tgz" | cut -d' ' -f1)"
  [[ "$got_sha512" == "$want_sha512" ]] \
    || die "opencode tarball sha512 mismatch (got $got_sha512)"
  [[ "$got_sha1" == "$want_sha1" ]] \
    || die "opencode tarball sha1 mismatch (got $got_sha1)"

  tar -xzf "$tgz" -C "$ctx" "$OPENCODE_PACKAGE_PATH"
  install -m 0755 "$ctx/$OPENCODE_PACKAGE_PATH" "$ctx/opencode"
  rm -rf "$ctx/package" "$tgz"
  note "opencode tarball verified (sha512 + sha1)"
}

fetch_helper() {
  local ctx="$1"
  local tgz="${HELPER_TARBALL_FILE:-}"
  if [[ -z "$tgz" ]]; then
    if [[ "$HELPER_TARBALL_URL" == file://* ]]; then
      tgz="${HELPER_TARBALL_URL#file://}"
    elif [[ "$HELPER_TARBALL_URL" == http://* || "$HELPER_TARBALL_URL" == https://* ]]; then
      tgz="$ctx/keycloak-mcp-helper.tgz"
      need curl
      curl --fail --silent --show-error --location --retry 3 --output "$tgz" "$HELPER_TARBALL_URL"
    else
      die "helper tarball URL is not directly fetchable; set HELPER_TARBALL_FILE to a local copy of keycloak-mcp-helper-${HELPER_VERSION}.tgz"
    fi
  fi
  [[ -f "$tgz" ]] || die "helper tarball not found: $tgz"
  local got
  got="$(sha256sum "$tgz" | cut -d' ' -f1)"
  [[ "$got" == "$HELPER_TARBALL_SHA256" ]] \
    || die "helper tarball sha256 mismatch (got $got, want $HELPER_TARBALL_SHA256)"
  mkdir -p "$ctx/helper"
  tar -xzf "$tgz" -C "$ctx/helper" --strip-components=1
  [[ -s "$ctx/helper/dist/bin/keycloak-mcp-bridge.js" ]] \
    || die "helper tarball does not contain the compiled bridge entrypoint"
  [[ -s "$ctx/helper/dist/plugin/opencode-agentgateway-auth.js" ]] \
    || die "helper tarball does not contain the bundled OpenCode auth plugin"
  note "helper ${HELPER_VERSION} verified (sha256 ${HELPER_TARBALL_SHA256})"
}

fetch_glibc_runtime() {
  local ctx="$1"
  need curl
  need dpkg-deb
  local work="$ctx/.glibc-runtime"
  mkdir -p "$work"
  local items=(
    "libc6|$GLIBC_RUNTIME_LIBC6_URL|$GLIBC_RUNTIME_LIBC6_SHA256"
    "libgcc|$GLIBC_RUNTIME_LIBGCC_URL|$GLIBC_RUNTIME_LIBGCC_SHA256"
    "libstdcxx|$GLIBC_RUNTIME_LIBSTDCXX_URL|$GLIBC_RUNTIME_LIBSTDCXX_SHA256"
  )
  local item name url want deb extract got
  for item in "${items[@]}"; do
    IFS='|' read -r name url want <<< "$item"
    deb="$work/$name.deb"
    note "downloading pinned glibc runtime package: $name"
    curl --fail --silent --show-error --location --retry 3 --output "$deb" "$url"
    got="$(sha256sum "$deb" | cut -d' ' -f1)"
    [[ "$got" == "$want" ]] \
      || die "glibc runtime $name package sha256 mismatch (got $got, want $want)"
    extract="$work/$name"
    mkdir -p "$extract"
    dpkg-deb -x "$deb" "$extract" \
      || die "could not extract glibc runtime package: $name"
    mkdir -p "$ctx/glibc/usr/lib/x86_64-linux-gnu"
    local entry
    for entry in "$extract/usr/lib/x86_64-linux-gnu"/*; do
      if [[ -f "$entry" || -L "$entry" ]]; then
        cp -a "$entry" "$ctx/glibc/usr/lib/x86_64-linux-gnu/"
      fi
    done
  done
  mkdir -p "$ctx/glibc/lib64"
  ln -s /usr/lib/x86_64-linux-gnu/ld-linux-x86-64.so.2 \
    "$ctx/glibc/lib64/ld-linux-x86-64.so.2"
  local lib
  for lib in libc.so.6 libm.so.6 libpthread.so.0 libgcc_s.so.1 libstdc++.so.6 ld-linux-x86-64.so.2; do
    [[ -e "$ctx/glibc/usr/lib/x86_64-linux-gnu/$lib" ]] \
      || die "glibc runtime layer is missing $lib"
  done
  rm -rf "$work"
  note "glibc compatibility layer verified (sha256) and staged"
}

fetch_tools() {
  local ctx="$1"
  need node
  node "$here/runtime-tools.mjs" stage --manifest "$tools_manifest" --out "$ctx/tools"
  install -m 0644 "$here/runtime-tools.mjs" "$ctx/runtime-tools.mjs"
  install -m 0644 "$here/install-runtime-tools.mjs" "$ctx/install-runtime-tools.mjs"
}

tool_lock_lines() {
  need node
  node "$here/runtime-tools.mjs" lock --manifest "$tools_manifest"
}

verify_tools_image() {
  local ref="$1"
  need node
  node "$here/runtime-tools.mjs" verify-image --manifest "$tools_manifest" --image "$ref"
}

build() {
  load_pins
  need podman
  need node
  need openssl
  need sha1sum
  need tar
  need sha256sum

  local tag="${1:-v$IMAGE_VERSION}"
  local ref="$IMAGE_REPO:$tag"

  # --pull=never means the base must already be in the service user's store.
  podman image inspect "$BASE_IMAGE" >/dev/null 2>&1 \
    || die "pinned base is not present locally; run image/build.sh --stage-base in the approved window first"

  cleanup_ctx="$(mktemp -d "${TMPDIR:-/tmp}/paperclip-podman-runtime.XXXXXX")"
  local ctx="$cleanup_ctx"

  fetch_opencode "$ctx"
  install -m 0644 "$containerfile" "$ctx/Containerfile"
  install -m 0644 /dev/null "$ctx/resolv.conf"
  fetch_helper "$ctx"
  fetch_glibc_runtime "$ctx"
  fetch_tools "$ctx"

  note "building $ref (pull=never, timestamp=$SOURCE_DATE_EPOCH, platform=$IMAGE_PLATFORM)"
  podman build \
    --pull=never \
    --timestamp "$SOURCE_DATE_EPOCH" \
    --platform "$IMAGE_PLATFORM" \
    --build-arg "BASE_IMAGE=$BASE_IMAGE" \
    --build-arg "SOURCE_DATE_EPOCH=$SOURCE_DATE_EPOCH" \
    --build-arg "OPENCODE_VERSION=$OPENCODE_VERSION" \
    --build-arg "ALPINE_VERSION=$ALPINE_VERSION" \
    --build-arg "APK_GIT_VERSION=$APK_GIT_VERSION" \
    --build-arg "APK_CA_CERTIFICATES_VERSION=$APK_CA_CERTIFICATES_VERSION" \
    --build-arg "APK_TAR_VERSION=$APK_TAR_VERSION" \
    --label "io.paperclip.build.sourceDateEpoch=$SOURCE_DATE_EPOCH" \
    --label "io.paperclip.build.opencodeTarballIntegrity=$OPENCODE_TARBALL_INTEGRITY" \
    --label "io.paperclip.build.alpineVersion=$ALPINE_VERSION" \
    --label "io.paperclip.build.apkGitVersion=$APK_GIT_VERSION" \
    --label "io.paperclip.build.apkCaCertificatesVersion=$APK_CA_CERTIFICATES_VERSION" \
    --label "io.paperclip.build.apkTarVersion=$APK_TAR_VERSION" \
    --label "io.paperclip.build.helperVersion=$HELPER_VERSION" \
    --label "io.paperclip.build.helperSha256=$HELPER_TARBALL_SHA256" \
    --tag "$ref" \
    --file "$ctx/Containerfile" \
    "$ctx"

  local local_digest digest image_id size
  local_digest="$(podman image inspect --format '{{.Digest}}' "$ref")"
  image_id="$(podman image inspect --format '{{.Id}}' "$ref")"
  size="$(podman image inspect --format '{{.Size}}' "$ref")"
  [[ "$local_digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "built image has no stable local digest: $local_digest"
  [[ "$image_id" =~ ^(sha256:)?[0-9a-f]{64}$ ]] || die "built image has no stable id: $image_id"

  # Podman stores a locally built image as an OCI manifest with uncompressed
  # layer descriptors, while a registry (and podman save --format oci-archive)
  # publishes the same layers gzip-compressed. The adapter pin/release manifest
  # must reference the registry/pulled manifest digest, not the local storage
  # digest. Derive that digest deterministically from an OCI archive; the
  # publish workflow fails closed unless the pushed registry digest equals it.
  local oci_archive="$ctx/image.oci.tar"
  podman save --format oci-archive -o "$oci_archive" "$ref" >/dev/null \
    || die "could not export $ref as an OCI archive to read its manifest digest"
  digest="$(tar -xOf "$oci_archive" index.json | node -e '
    let s = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => { s += d; });
    process.stdin.on("end", () => {
      const idx = JSON.parse(s);
      const m = idx && Array.isArray(idx.manifests) && idx.manifests[0];
      const d = m && m.digest;
      if (!/^sha256:[0-9a-f]{64}$/.test(d || "")) process.exit(1);
      process.stdout.write(d + "\n");
    });
  ')" || die "could not read the OCI manifest digest from $oci_archive"
  rm -f -- "$oci_archive"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || die "OCI archive has no stable manifest digest: $digest"

  # Emit the installed package inventory from the built image and verify the
  # exact pins are what actually landed. `apk info -v` prints one
  # "<name>-<version>" per installed package.
  local inventory raw
  raw="$(podman run --rm --network none "$ref" apk info -v 2>/dev/null)" \
    || die "could not read installed apk inventory from $ref"
  inventory="$(printf '%s\n' "$raw" | LC_ALL=C sort)"
  printf '%s\n' "$inventory" | grep -qx "${APK_GIT_PACKAGE}-${APK_GIT_VERSION}" \
    || die "built image does not contain ${APK_GIT_PACKAGE}=${APK_GIT_VERSION}"
  printf '%s\n' "$inventory" | grep -qx "${APK_CA_CERTIFICATES_PACKAGE}-${APK_CA_CERTIFICATES_VERSION}" \
    || die "built image does not contain ${APK_CA_CERTIFICATES_PACKAGE}=${APK_CA_CERTIFICATES_VERSION}"
  printf '%s\n' "$inventory" | grep -qx "${APK_TAR_PACKAGE}-${APK_TAR_VERSION}" \
    || die "built image does not contain ${APK_TAR_PACKAGE}=${APK_TAR_VERSION}"
  local helper_inventory helper_inventory_sha256
  helper_inventory="$(podman run --rm --network none "$ref" sh -c 'find /opt/keycloak-mcp-helper -type f | LC_ALL=C sort')" \
    || die "could not read installed helper inventory from $ref"
  helper_inventory_sha256="$(printf '%s\n' "$helper_inventory" | sha256sum | cut -d' ' -f1)"
  verify_tools_image "$ref"
  local inventory_sha256
  inventory_sha256="$(printf '%s\n' "$inventory" | sha256sum | cut -d' ' -f1)"

  {
    printf '# x-release-please-start-version\n'
    printf 'image=%s\n' "$ref"
    printf '# x-release-please-end\n'
    printf 'digest=%s\n' "$digest"
    printf 'local_image_digest=%s\n' "$local_digest"
    printf 'image_id=%s\n' "$image_id"
    printf 'size_bytes=%s\n' "$size"
    printf 'base_image=%s\n' "$BASE_IMAGE"
    printf 'opencode_version=%s\n' "$OPENCODE_VERSION"
    printf 'opencode_tarball_integrity=%s\n' "$OPENCODE_TARBALL_INTEGRITY"
    printf 'source_date_epoch=%s\n' "$SOURCE_DATE_EPOCH"
    printf 'platform=%s\n' "$IMAGE_PLATFORM"
    printf 'alpine_version=%s\n' "$ALPINE_VERSION"
    printf 'apk_git_version=%s\n' "$APK_GIT_VERSION"
    printf 'apk_ca_certificates_version=%s\n' "$APK_CA_CERTIFICATES_VERSION"
    printf 'apk_tar_version=%s\n' "$APK_TAR_VERSION"
    printf 'glibc_runtime_libc6_url=%s\n' "$GLIBC_RUNTIME_LIBC6_URL"
    printf 'glibc_runtime_libc6_sha256=%s\n' "$GLIBC_RUNTIME_LIBC6_SHA256"
    printf 'glibc_runtime_libgcc_url=%s\n' "$GLIBC_RUNTIME_LIBGCC_URL"
    printf 'glibc_runtime_libgcc_sha256=%s\n' "$GLIBC_RUNTIME_LIBGCC_SHA256"
    printf 'glibc_runtime_libstdcxx_url=%s\n' "$GLIBC_RUNTIME_LIBSTDCXX_URL"
    printf 'glibc_runtime_libstdcxx_sha256=%s\n' "$GLIBC_RUNTIME_LIBSTDCXX_SHA256"
    tool_lock_lines
    printf 'helper_version=%s\n' "$HELPER_VERSION"
    printf 'helper_tarball_url=%s\n' "$HELPER_TARBALL_URL"
    printf 'helper_tarball_sha256=%s\n' "$HELPER_TARBALL_SHA256"
    printf 'helper_source_commit=%s\n' "$HELPER_SOURCE_COMMIT"
    printf 'helper_provenance_bundle_sha256=%s\n' "$HELPER_PROVENANCE_BUNDLE_SHA256"
    printf 'helper_provenance_identity=%s\n' "$HELPER_PROVENANCE_IDENTITY"
    printf 'installed_helper_inventory_sha256=%s\n' "$helper_inventory_sha256"
    printf 'installed_helper_inventory_begin\n'
    printf '%s\n' "$helper_inventory"
    printf 'installed_helper_inventory_end\n'
    printf 'installed_inventory_sha256=%s\n' "$inventory_sha256"
    printf 'installed_inventory_begin\n'
    printf '%s\n' "$inventory"
    printf 'installed_inventory_end\n'
  } | tee "$lock"

  note "installed inventory: $(printf '%s\n' "$inventory" | wc -l | tr -d ' ') packages (sha256 $inventory_sha256)"
  note "IMAGE=$ref"
  note "IMAGE_DIGEST=$digest"
  note "wrote $lock"
}

pin_profile() {
  local digest="${1:-}"
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] \
    || die "usage: image/build.sh --pin-profile sha256:<64 hex>"
  load_pins
  need node
  node "$here/pin-profile.mjs" \
    --repo-root "$repo_root" \
    --repo "$IMAGE_REPO" \
    --digest "$digest"
  note "pinned $IMAGE_REPO@$digest in environment-plugin/src/config.js"
}

main() {
  local action="${1:-}"
  shift || true
  case "$action" in
    --verify) verify ;;
    --stage-base) stage_base ;;
    --build)
      local tag=""
      while [[ $# -gt 0 ]]; do
        case "$1" in
          --tag) tag="${2:-}"; shift 2 ;;
          *) die "unknown --build argument: $1" ;;
        esac
      done
      build "$tag"
      ;;
    --pin-profile) pin_profile "${1:-}" ;;
    ""|-h|--help)
      sed -n '2,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
      ;;
    *) die "unknown action: $action" ;;
  esac
}

# Run only when executed, not when sourced. The offline regression tests source
# this file to exercise build() and its EXIT trap with stubbed externals.
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
  main "$@"
fi
