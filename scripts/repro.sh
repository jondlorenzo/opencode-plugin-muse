#!/usr/bin/env bash
# Rebuild dist/ from the committed lockfile and compare against the recorded hash.
set -euo pipefail
cd "$(dirname "$0")/.."

# 1.3.2 candidate: 1.3.1 plus backend-first compaction (Muse soft/hard
# thresholds derived from opencode's compaction.buffer, so Muse compacts
# before opencode's emergency digest), limit.input reported alongside
# limit.context, pinned provider meta, and compaction-live regression gate.
# The published 0.1.9 and
# 1.0.0/1.0.1/1.1.0/1.2.0/1.2.1/1.3.0/1.3.1 recorded hashes stay in docs/provenance.md.
EXPECTED=a2097c89bce276b2e2bbba25573c2f575341c586a3e94d5f6a77a5184e12da45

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
