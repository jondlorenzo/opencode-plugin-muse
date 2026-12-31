import assert from "node:assert/strict";
import { checkAudit } from "./audit-tar-exception.mjs";

const child = (name, version, ...parents) => ({
  name, version, location: `node_modules/${name}`, dependents: parents.map(from => ({ from })),
});
const bridge = child("@jonathand34/opencode-plugin-muse", "1.6.0", { location: "/consumer" });
const plugin = child("@opencode/plugin", "2.6.7", bridge);
const util = child("@opencode/util", "2.6.7", plugin);
const tar = child("tar", "7.5.24", util, child("nested", "1", util));
const finding = {
  name: "tar", severity: "high", isDirect: false, nodes: [tar.location],
  via: [{ source: 1251052, severity: "high", name: "tar" }],
};
const report = {
  metadata: { vulnerabilities: { high: 1, critical: 0, moderate: 0, total: 1 } },
  vulnerabilities: { tar: finding },
};
const check = (audit, paths, date = "2026-12-30") => checkAudit(audit, paths, date);
assert.match(check(report, [tar]), /waived/);
assert.throws(() => check(report, [tar], "2027-02-28"));
assert.throws(() => check(report, []));
for (const mutate of [
  ({ tar }) => { tar.version = "7.5.25"; },
  ({ tar }) => { tar.dependents.push({ from: plugin }); },
  ({ tar }) => { tar.dependents[1].from.dependents = []; },
  ({ report }) => { report.metadata.vulnerabilities.critical = 1; },
  ({ report }) => { report.vulnerabilities.tar.nodes.push("unknown"); },
  ({ report }) => { report.vulnerabilities.tar.isDirect = true; },
  ({ report }) => { report.vulnerabilities.tar.via[0].source = 42; },
  ({ report }) => { report.vulnerabilities.tar.via[0].severity = "critical"; },
]) {
  const copy = structuredClone({ report, tar });
  mutate(copy);
  assert.throws(() => check(copy.report, [copy.tar]));
}
assert.doesNotMatch(check({
  metadata: { vulnerabilities: { high: 0, critical: 0, moderate: 0, total: 0 } },
  vulnerabilities: {},
}, [], "2027-03-01"), /waived/);
