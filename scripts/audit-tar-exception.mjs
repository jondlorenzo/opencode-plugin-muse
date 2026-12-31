import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// Packed-install review, 2026-12-30. Reject changes in severity as well as
// unknown advisories, including changes that npm folds into a single finding.
const reviewed = {
  high: new Set([
    1251052, 1251100, 1251101, 1251102, 1251103, 1251104, 1251105, 1251106,
    1251107, 1251110, 1251111, 1251112, 1251114, 1251115, 1251116, 1251117,
    1251319, 1251320, 1251785, 1251786, 1253684,
  ]),
  moderate: new Set([1251113, 1255029, 1255070, 1255071, 1255082, 1255083, 1255085, 1255091]),
  low: new Set([1255020, 1255021, 1255028, 1255163]),
};

// npm explain starts at tar and walks toward the clean consumer. Every
// dependency path must end with these three parents, in this order.
function checkParents(node, chain = []) {
  assert(node.name && node.version && node.location, "incomplete dependency path");
  const path = [node, ...chain];
  assert(Array.isArray(node.dependents) && node.dependents.length, "missing dependency ancestry");
  for (const { from } of node.dependents) {
    if (from.name) {
      checkParents(from, path);
    } else {
      assert(from.location && !from.dependents, "missing consumer");
      assert.equal(path[0].name, "@jonathand34/opencode-plugin-muse");
      assert.equal(path[1]?.name, "@opencode/plugin");
      assert.equal(path[1]?.version, "2.6.7");
      assert.equal(path[2]?.name, "@opencode/util");
      assert.equal(path[2]?.version, "2.6.7");
    }
  }
}

export function checkAudit(report, explain, today) {
  const { high, critical, moderate, total } = report.metadata.vulnerabilities;
  const entries = Object.entries(report.vulnerabilities);
  assert.equal(total, entries.length, "inconsistent audit total");
  assert.equal(critical, 0, "critical dependency finding");
  for (const [name, item] of entries) {
    assert.equal(item.name, name);
    assert(["info", "low", "moderate", "high"].includes(item.severity), `unexpected severity: ${name}`);
    if (item.severity === "high") assert.equal(name, "tar", "unreviewed high finding");
  }
  const tar = report.vulnerabilities.tar;
  assert.equal(high, tar?.severity === "high" ? 1 : 0, "inconsistent high count");
  const summary = `audit: ${moderate} moderate, ${high} high, ${critical} critical`;
  if (!high) return summary;
  assert(today < "2027-02-28", "tar exception expired; review the packed install");
  assert.equal(tar.isDirect, false);
  assert(Array.isArray(tar.via) && tar.via.length, "missing tar advisories");
  const seen = new Set();
  for (const { source, severity, name } of tar.via) {
    assert(name === "tar" && reviewed[severity]?.has(source) && !seen.has(source), `review ${source} (${severity})`);
    seen.add(source);
  }
  assert(Array.isArray(explain) && explain.length, "missing npm explain tar output");
  assert(Array.isArray(tar.nodes) && tar.nodes.every(n => typeof n === "string" && n.length));
  assert.deepEqual(explain.map(n => n.location).sort(), [...tar.nodes].sort(), "unmatched tar location");
  for (const node of explain) {
    assert.equal(node.name, "tar");
    assert.equal(node.version, "7.5.24");
    checkParents(node);
  }
  return `${summary}; waived tar@7.5.24 through @opencode/util until 2027-02-28 UTC`;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const read = file => JSON.parse(readFileSync(file, "utf8"));
  const audit = read(process.argv[2]);
  const explain = audit.metadata.vulnerabilities.high ? read(process.argv[3]) : [];
  console.log(checkAudit(audit, explain, new Date().toISOString().slice(0, 10)));
}
