#!/usr/bin/env bash
# Release gate: build, strict claims, pack inspection, clean install/import, audit.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
mkdir -p scratch

TMP="$(mktemp -d "${TMPDIR:-/tmp}/opencode-plugin-muse-release.XXXXXX")"
cleanup() {
  rm -rf "$TMP"
}
trap cleanup EXIT

echo "== build =="
npm run build

echo "== strict claims =="
bun scripts/check-claims.ts --strict

echo "== public docs and claims =="
npm run check:docs

echo "== packed file list =="
npm pack --dry-run --json > scratch/r31-pack.json
node --input-type=module - scratch/r31-pack.json <<'NODE'
import { readFileSync } from "node:fs";

const file = process.argv[2];
const report = JSON.parse(readFileSync(file, "utf8"));
const entry = Array.isArray(report) ? report[0] : report;
const paths = (entry?.files ?? []).map((item) => item.path);
const required = ["dist/index.js", "package.json", "README.md", "LICENSE"];
const forbidden = [
  ["src/", (path) => path.startsWith("src/")],
  ["test/", (path) => path.startsWith("test/")],
  ["scratch/", (path) => path.startsWith("scratch/")],
  ["docs/", (path) => path.startsWith("docs/")],
  [".env", (path) => path === ".env" || path.startsWith(".env.")],
];
const errors = [];
for (const path of required) {
  if (!paths.includes(path)) errors.push(`missing required file: ${path}`);
}
for (const [label, matches] of forbidden) {
  const hit = paths.find(matches);
  if (hit !== undefined) errors.push(`forbidden file (${label}): ${hit}`);
}
if (errors.length > 0) {
  console.error(errors.join("\n"));
  process.exit(1);
}
console.log(`pack: ${paths.length} files; required present; no forbidden paths`);
NODE

echo "== clean packed install =="
TARBALL_NAME="$(npm pack --pack-destination "$TMP" --silent | tail -n 1)"
TARBALL="$TMP/$TARBALL_NAME"
APP="$TMP/app"
mkdir -p "$APP"
cd "$APP"
npm init -y >/dev/null
npm install --no-audit --no-fund "$TARBALL" >/dev/null

echo "== dependency audit =="
npm audit --omit=dev --json > "$ROOT/scratch/r31-audit.json" || true
npm explain tar --json > "$ROOT/scratch/r31-explain.json" || true
cd "$ROOT"
# Narrow tar exception (tar@7.5.24 only, review by 2027-02-28); see docs/release.md.
# The helper fails closed on critical/other highs, new advisories, changed
# versions or ancestry, missing or malformed evidence, and expiry. A clean
# audit needs no waiver and passes without explain evidence.
node scripts/audit-tar-exception.test.mjs
node scripts/audit-tar-exception.mjs scratch/r31-audit.json scratch/r31-explain.json

echo "== installed package import =="
cd "$APP"
node --input-type=module -e '
const name = "@jonathand34/opencode-plugin-muse";
const imported = await import(name);
if (typeof imported.default !== "object" && typeof imported.default !== "function") {
  console.error(`${name}: missing default export`);
  process.exit(1);
}
console.log(`${name}: default export loaded (${typeof imported.default})`);
'

echo "== packaged doctor without Bun =="
node --input-type=module <<'NODE'
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
const doctor = "node_modules/@jonathand34/opencode-plugin-muse/bin/opencode-plugin-muse-doctor.mjs";
const report = JSON.parse(execFileSync(process.execPath, [doctor, "--offline", "--no-strict", "--json"], {
  env: { ...process.env, PATH: "" }, encoding: "utf8",
}));
assert(report.checks.some(check => check.id === "versions" && check.status === "ok"));
NODE

echo "== diff check =="
cd "$ROOT"
git diff --check

echo "PASS release gate"
