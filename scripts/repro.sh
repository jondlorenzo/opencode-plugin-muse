#!/usr/bin/env bash
# Rebuild dist/ from the committed lockfile and compare against the recorded hash.
set -euo pipefail
cd "$(dirname "$0")/.."

# 1.3.3 candidate: 1.3.2 plus the step-cap fix (a tool call handed to a step
# that already closed is detected and its turn closed instead of parking
# forever; handed-off calls are rejected on close, queued calls untouched).
# The published 0.1.9 and
# 1.0.0/1.0.1/1.1.0/1.2.0/1.2.1/1.3.0/1.3.1/1.3.2 recorded hashes stay in docs/provenance.md.
EXPECTED=c14df2da294432781db2e9cabb2286c8e4f2a6c4eb9092f4da6a03bdb56defd0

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
