#!/usr/bin/env bash
# image/check-no-secrets.sh — fail if the image definition carries credentials.
#
# Scans only files that would be built or reviewed as part of this deliverable.
# It is a tripwire, not a full secret scanner; the build window still runs the
# org's scanner over the pushed artifact.
set -euo pipefail

here="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

files=(
  "$here/Containerfile"
  "$here/pins.env"
  "$here/build.sh"
  "$here/pin-profile.mjs"
  "$here/check-build-lock.mjs"
  "$here/tools.json"
  "$here/runtime-tools.mjs"
  "$here/install-runtime-tools.mjs"
  "$here/check-runtime-tools.mjs"
  "$here/build.lock"
  "$here/README.md"
  "$here/../docs/runtime-image.md"
  "$here/../environment-plugin/src/config.js"
  "$here/../.github/scripts/tool-release-tools.mjs"
  "$here/../.github/workflows/promote-tool-release.yml"
)

fail=0
report() { printf 'check-no-secrets: FAIL %s:%s %s\n' "$1" "$2" "$3" >&2; fail=1; }

for f in "${files[@]}"; do
  [[ -f "$f" ]] || continue
  # Private key material of any type.
  if grep -nE -- '-----BEGIN [A-Z ]*PRIVATE KEY-----' "$f" >/dev/null; then
    report "$f" "?" "private key block"
  fi
  # Known credential prefixes.
  if grep -nEo -- '(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|sk-[A-Za-z0-9]{20,})' "$f" >/dev/null; then
    report "$f" "?" "credential-looking token"
  fi
  # Literal assignments to secret-like names (ignore ${VAR} indirection and env reads).
  while IFS=: read -r ln rest; do
    value="${rest#*=}"
    value="${value%%[[:space:]]*}"
    case "$value" in
      ''|'${'*|'"${'*|'$'*|'""'|"''") continue ;;
    esac
    if [[ ${#value} -ge 8 ]]; then
      report "$f" "$ln" "literal value assigned to a secret-like name"
    fi
  done < <(grep -nEi '^[[:space:]]*(export[[:space:]]+)?[A-Z0-9_]*(SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY|CREDENTIAL)[A-Z0-9_]*[[:space:]]*=' "$f" || true)
done

if [[ "$fail" -ne 0 ]]; then
  exit 1
fi
printf 'check-no-secrets: ok (%d files scanned)\n' "${#files[@]}"
