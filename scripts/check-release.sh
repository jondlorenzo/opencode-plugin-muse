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
const required = ["dist/index.js", "dist/plugin.js", "dist/tui.js", "package.json", "README.md", "LICENSE"];
const forbidden = [
  ["src/", (path) => path.startsWith("src/")],
  ["test/", (path) => path.startsWith("test/")],
  ["scratch/", (path) => path.startsWith("scratch/")],
  ["private SDK declarations", (path) => path.endsWith("/plugin.d.ts")],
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
# Preserve the regression checks for the 1.6.0 release branch. New installs
# must pass the audit without its tar waiver.
node "$ROOT/scripts/audit-tar-exception.test.mjs"
npm audit --omit=dev --audit-level=high --json > "$ROOT/scratch/r31-audit.json"
node --input-type=module - "$ROOT/scratch/r31-audit.json" <<'NODE'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const report = JSON.parse(readFileSync(process.argv[2], "utf8"));
const { high, critical, moderate, total } = report.metadata.vulnerabilities;
assert.equal(total, Object.keys(report.vulnerabilities).length);
assert.equal(high, 0);
assert.equal(critical, 0);
const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
for (const path of Object.keys(lock.packages)) {
  assert(!path.endsWith("node_modules/@opencode/plugin"), `runtime SDK dependency: ${path}`);
}
console.log(`audit: ${moderate} moderate, ${high} high, ${critical} critical`);
NODE

echo "== installed package import =="
node --input-type=module -e '
const name = "@jonathand34/opencode-plugin-muse";
const imported = await import(name);
if (typeof imported.default?.setup !== "function" || imported.default !== imported.MusePlugin)
  throw new Error("missing server setup or mismatched exports");
console.log(`${name}: default export loaded (${typeof imported.default})`);
const tui = await import(`${name}/tui`);
if (typeof tui.default.setup !== "function") throw new Error("missing TUI setup");
'

echo "== standalone TypeScript consumer =="
cat > consumer.mts <<'TS'
import server from "@jonathand34/opencode-plugin-muse";
import tui from "@jonathand34/opencode-plugin-muse/tui";
const ids: string[] = [server.id, tui.id];
TS
"$ROOT/node_modules/.bin/tsc" --strict --noEmit --module nodenext --target es2022 --typeRoots ./empty-types consumer.mts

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
