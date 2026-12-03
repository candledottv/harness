#!/usr/bin/env bash
# Rewrites Formula/candle-harness.rb in a checkout of candledottv/homebrew-tap from the template
# and a release's SHA256SUMS, commits, and pushes. Run by release.yaml after the GitHub Release exists:
#   scripts/release/bump-tap.sh <version> <dist dir with SHA256SUMS> <tap checkout dir> <release repository>
set -euo pipefail

version="${1:-}"
dist="${2:-}"
tap="${3:-}"
repository="${4:-}"

printf '%s' "$version" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+$' \
  || { echo "bump-tap.sh: the first argument must be <major>.<minor>.<patch>, got '${version}'" >&2; exit 1; }
[ -n "$dist" ] && [ -f "$dist/SHA256SUMS" ] \
  || { echo "bump-tap.sh: SHA256SUMS not found in '${dist}'" >&2; exit 1; }
[ -n "$tap" ] && [ -d "$tap" ] \
  || { echo "bump-tap.sh: tap checkout directory not found: '${tap}'" >&2; exit 1; }
printf '%s' "$repository" | grep -Eq '^candledottv/[a-z0-9-]+$' \
  || { echo "bump-tap.sh: the fourth argument must be the release repository (candledottv/<name>), got '${repository}'" >&2; exit 1; }

template="$(dirname "$0")/candle-harness.rb.template"
sum_for() { awk -v a="candle-harness-${version}-$1.tar.gz" '$2 == a {print $1}' "$dist/SHA256SUMS"; }

sha_darwin_arm64="$(sum_for darwin-arm64)"
sha_darwin_x64="$(sum_for darwin-x64)"
sha_linux_arm64="$(sum_for linux-arm64)"
sha_linux_x64="$(sum_for linux-x64)"

# Resolve and validate all four sums before touching the template.
for pair in \
  "darwin-arm64:$sha_darwin_arm64" \
  "darwin-x64:$sha_darwin_x64" \
  "linux-arm64:$sha_linux_arm64" \
  "linux-x64:$sha_linux_x64"; do
  sum="${pair#*:}"
  if ! printf '%s' "$sum" | grep -Eq '^[0-9a-f]{64}$'; then
    echo "bump-tap.sh: no valid SHA-256 for candle-harness-${version}-${pair%%:*}.tar.gz in $dist/SHA256SUMS" >&2
    exit 1
  fi
done

formula="$(sed \
  -e "s/__VERSION__/${version}/g" \
  -e "s|__RELEASE_REPOSITORY__|${repository}|g" \
  -e "s/__SHA_darwin_arm64__/${sha_darwin_arm64}/" \
  -e "s/__SHA_darwin_x64__/${sha_darwin_x64}/" \
  -e "s/__SHA_linux_arm64__/${sha_linux_arm64}/" \
  -e "s/__SHA_linux_x64__/${sha_linux_x64}/" \
  "$template")"

if printf '%s' "$formula" | grep -q "__SHA_\|__VERSION__\|__RELEASE_REPOSITORY__"; then
  echo "bump-tap.sh: unresolved placeholder left in rendered formula" >&2
  exit 1
fi

mkdir -p "$tap/Formula"
printf '%s\n' "$formula" > "$tap/Formula/candle-harness.rb"

cd "$tap"
git add Formula/candle-harness.rb
if git diff --cached --quiet; then
  echo "formula already at ${version}"
  exit 0
fi
git -c user.name="candle-release-bot" -c user.email="release-bot@candle.tv" commit -m "candle-harness ${version}"
git push origin HEAD
echo "tap bumped to ${version}"
