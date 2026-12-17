#!/usr/bin/env bash
# Build the deterministic public plugin release archive.
#
# Stages environment-plugin/ (runtime, manifest, checked-in lockfile, locked
# dependency closure, worker-load verifier, public license/notices), runs the
# real worker-load gate, and writes a deterministic tar.gz (GNU tar sorted
# names, fixed mtime/owner, gzip -n). Builds twice and requires identical
# SHA-256. Twice-written output is kept in OUT_DIR (default ../dist).
set -euo pipefail

pkg_dir="$(cd "$(dirname "$0")/.." && pwd)"
root="$(cd "$pkg_dir/.." && pwd)"
out="${OUT_DIR:-$root/dist}"
version="$(node -p "require('$pkg_dir/package.json').version")"
name="paperclip-podman-environment-${version}.tar.gz"
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$out"

stage_tree() {
  local dest="$1"
  mkdir -p "$dest/environment-plugin/scripts"
  cp "$pkg_dir/package.json" "$pkg_dir/plugin.manifest.json" "$pkg_dir/package-lock.json" \
     "$pkg_dir/README.md" "$dest/environment-plugin/"
  if [ -f "$root/LICENSE" ]; then cp "$root/LICENSE" "$dest/environment-plugin/LICENSE"; fi
  if [ -f "$root/NOTICE" ]; then cp "$root/NOTICE" "$dest/environment-plugin/NOTICE"; fi
  cp -R "$pkg_dir/src" "$dest/environment-plugin/src"
  cp "$pkg_dir/scripts/verify-worker-load.mjs" "$dest/environment-plugin/scripts/verify-worker-load.mjs"
  node "$pkg_dir/scripts/stage-sdk-deps.mjs" "$dest/environment-plugin/node_modules"
  node "$dest/environment-plugin/scripts/verify-worker-load.mjs" "$dest/environment-plugin"
}

build_once() {
  local dest="$1"
  stage_tree "$dest"
  tar --sort=name --mtime="@1767225600" --owner=0 --group=0 --numeric-owner \
      --format=gnu -cf - -C "$dest" environment-plugin | gzip -n -9 > "$1.tar.gz"
}

build_once "$stage/a"
build_once "$stage/b"
ha="$(sha256sum "$stage/a.tar.gz" | cut -d' ' -f1)"
hb="$(sha256sum "$stage/b.tar.gz" | cut -d' ' -f1)"
if [ "$ha" != "$hb" ]; then
  echo "build-bundle: non-deterministic archive: $ha != $hb" >&2
  exit 1
fi
cp "$stage/a.tar.gz" "$out/$name"
(
  cd "$out"
  printf '%s  %s\n' "$ha" "$name" > "$name.sha256"
)
echo "archive=$out/$name"
echo "sha256=$ha"
echo "deterministic=yes"
