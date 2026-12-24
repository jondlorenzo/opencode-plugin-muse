#!/usr/bin/env bash
# Rebuild dist/ from the committed lockfile and compare against the recorded hash.
set -euo pipefail
cd "$(dirname "$0")/.."

# 1.3.1 candidate: 1.3.0 plus the provider display rename (Muse Code ->
# Muse Agent), the @opencode/plugin pin bump to 2.6.7, and the
# glob/minimatch overrides. The published 0.1.9 and
# 1.0.0/1.0.1/1.1.0/1.2.0/1.2.1/1.3.0 recorded hashes stay in docs/provenance.md.
EXPECTED=83e0840a2029d9c89a87419a5ff8db461a2dc82ee6c4be61ece3a5baf1a14545

[[ -f package-lock.json ]] || { echo "missing package-lock.json" >&2; exit 1; }

npm ci --no-audit --no-fund
rm -rf dist
npx tsc -p tsconfig.json

ACTUAL="$(find dist -type f | sort | xargs sha256sum | sha256sum | cut -d' ' -f1)"
COUNT="$(find dist -type f | wc -l | tr -d ' ')"

echo "expected $EXPECTED"
echo "actual   $ACTUAL  ($COUNT files)"

if [[ "$ACTUAL" == "$EXPECTED" ]]; then
  echo PASS
else
  echo FAIL
  exit 1
fi
