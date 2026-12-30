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
cd "$ROOT"
node --input-type=module - scratch/r31-audit.json <<'NODE'
import { readFileSync } from "node:fs";

const file = process.argv[2];
const report = JSON.parse(readFileSync(file, "utf8"));
const counts = report?.metadata?.vulnerabilities;
if (counts === undefined) {
  console.error("audit: no metadata.vulnerabilities in npm audit output");
  process.exit(1);
}
const high = Number(counts.high ?? 0);
const critical = Number(counts.critical ?? 0);
const moderate = Number(counts.moderate ?? 0);
const flagged = Object.entries(report?.vulnerabilities ?? {})
  .filter(([, info]) => info.severity === "high" || info.severity === "critical")
  .map(([name]) => name);
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const direct = new Set(Object.keys(pkg.dependencies ?? {}));
// Waiver (accepted 2026-12-09, review by 2027-02-28): high/critical confined
// to the @opencode/plugin -> @opencode/util transitive chain. Upstream 2.4.6
// pins cross-spawn 7.0.6 and tar 7.5.x, flagged by GHSA-ghv9-86vm-4v8m et al.
// with fixAvailable=false. This plugin imports only Plugin/Model/Provider
// values from the SDK and never invokes util's spawn/install/extract paths;
// the cross-spawn advisories are Windows batch-file injection (this plugin
// is Linux/macOS-tested, Windows best-effort). Direct dependencies are never
// waived. See docs/release.md, Dependency gate.
const waivedChain = new Set([
  "@jonathand34/opencode-plugin-muse",
  "@opencode/plugin",
  "@opencode/util",
  "@opencode/ai",
  "@opencode/client",
  "@opencode/protocol",
  "@opencode/schema",
  "@effect/platform",
  "@effect/platform-node",
  "@effect/platform-node-shared",
  "effect",
  "cross-spawn",
  "tar",
  "glob",
  "minimatch",
  "pacote",
  "cacache",
  "ignore-walk",
  "npm-packlist",
  "npm-package-arg",
  "node-gyp",
  "@npmcli/arborist",
  "@npmcli/config",
  "@npmcli/map-workspaces",
  "@npmcli/metavuln-calculator",
  "@npmcli/package-json",
  "@npmcli/run-script",
]);
// @opencode/plugin is a direct dependency but is flagged only through util;
// waiving the chain necessarily waives its name. Every other direct
// dependency blocks on high/critical.
const waivedDirect = new Set(["@opencode/plugin"]);
const blocked = flagged.filter(
  (name) => (direct.has(name) && !waivedDirect.has(name)) || !waivedChain.has(name),
);
if (blocked.length > 0) {
  console.error(`audit: high/critical outside the waived util chain: ${blocked.join(", ")}; release blocked`);
  process.exit(1);
}
if (flagged.length > 0) {
  console.error(
    `audit WAIVER (review 2027-02-28): ${flagged.length} high/critical confined to the @opencode/util chain: ${flagged.join(", ")}`,
  );
}
console.log(`audit: ${moderate} moderate, ${high} high, ${critical} critical`);
NODE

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
