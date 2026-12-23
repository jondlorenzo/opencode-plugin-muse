#!/usr/bin/env bash
# Rebuild dist/ from the committed lockfile and compare against the recorded hash.
set -euo pipefail
cd "$(dirname "$0")/.."

# 1.3.0 candidate: 1.2.1 plus the agent-switch rebuild on the pass lane, the
# tool-less one-off placeholder fix, and the lean refactors (boolean delivered
# flag, historyState snapshot, recordStep). The published 0.1.9 and
# 1.0.0/1.0.1/1.1.0/1.2.0/1.2.1 recorded hashes stay in docs/provenance.md.
EXPECTED=91ca1f0b5639f6dd2c4f131287b334bc9e33039e2f76faa76b0704a1af5e7a80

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
