#!/usr/bin/env bash
# Preview by default. Only mirror a public, stable npm latest on an existing tag.
set -euo pipefail
repo=jondlorenzo/opencode-plugin-muse
pkg=@jonathand34/opencode-plugin-muse
registry=https://registry.npmjs.org/@jonathand34%2fopencode-plugin-muse/latest
metadata=$(curl -fsS --retry 2 "$registry")
version=$(jq -er --arg pkg "$pkg" 'select(.name == $pkg) | .version' <<<"$metadata")
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "Expected a stable npm version" >&2; exit 1; }
tag=v$version
previous=$(gh release view -R "$repo" --json tagName --jq .tagName)
if [[ $previous == "$tag" ]]; then
  echo "$tag is already the latest GitHub Release."
  exit 0
fi

sha=$(gh api "repos/$repo/git/ref/tags/$tag" --jq '.object | select(.type == "commit") | .sha')
if [[ ! $sha =~ ^[0-9a-f]{40}$ ]] || ! jq -e --arg sha "$sha" '
  .gitHead == $sha and .dist.attestations.provenance.predicateType == "https://slsa.dev/provenance/v1"
' <<<"$metadata" >/dev/null; then
  echo "Missing npm provenance or tag/commit mismatch for $tag" >&2
  exit 1
fi
gh api "repos/$repo/compare/$previous...$sha" --jq .status | grep -qx ahead
gh api "repos/$repo/compare/$sha...main" --jq .status | grep -Eqx 'ahead|identical'

changes=$(gh api "repos/$repo/contents/CHANGELOG.md?ref=$sha" -H 'Accept: application/vnd.github.raw+json' |
  awk -v heading="## $version" '/^## / { show = ($0 == heading); next } show { print }')
[[ $changes =~ [^[:space:]] ]] || { echo "Missing changelog for $tag" >&2; exit 1; }
notes=$(cat <<EOF
Install [Muse Bridge for OpenCode](https://www.npmjs.com/package/$pkg/v/$version) with a signed-in Muse Code CLI:

\`\`\`sh
opencode plugin add $pkg@$version
\`\`\`
$changes

[All changes since $previous](https://github.com/$repo/compare/$previous...$tag) · [Compatibility](https://github.com/$repo/blob/$tag/docs/compatibility.md)
EOF
)
if [[ ${1:-} == --create ]]; then
  gh release create "$tag" -R "$repo" --verify-tag --latest --title "Muse Bridge for OpenCode $tag" --notes-file - <<<"$notes"
else
  printf '%s\n' "$notes"
fi
