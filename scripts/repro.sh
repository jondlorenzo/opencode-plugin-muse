#!/usr/bin/env bash
# Rebuild dist/ from the committed lockfile and compare against the recorded hash.
set -euo pipefail
cd "$(dirname "$0")/.."

# 1.4.1 candidate: documentation-only over 1.4.0 (supported-version range
# statement); dist/ is unchanged from 1.4.0. 1.4.0 candidate: 1.3.3 plus
# attachments completion (video upload, opt-in
# audio transcription, PDF staging with poppler text), the runtime
# double-load guard, TUI footer status tokens, the shipped doctor, and the
# @muse-code/sdk ^1.5.5 pin. The published 0.1.9 and
# 1.0.0/1.0.1/1.1.0/1.2.0/1.2.1/1.3.0/1.3.1/1.3.2/1.3.3/1.4.0 recorded hashes stay in docs/provenance.md.
EXPECTED=4950646f6b155f9105d5b971ce00634cbb04c860f9f71bd2354fb10add7225f8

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
