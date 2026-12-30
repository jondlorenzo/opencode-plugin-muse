import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  hookGateRefusal,
  hooksDigest,
  hooksFileHandlers,
  hooksFilePath,
  hooksFileTrusted,
} from "../src/hooks.js";
import { parseAllowance, type AllowanceUsage } from "../src/allowance.js";
import {
  allowanceRow,
  cliAllowance,
  configDiagnostics,
  configRow,
  exitCode,
  hooksRow,
  pdfTextRow,
  PLUGIN_HOOK_LIMITATION,
  pluginRow,
  policyRow,
  type ConfigLog,
  type Gate,
} from "../scripts/doctor.js";

/**
 * E-D12: is the doctor's output stable and secret-free?
 *
 * Every run is `--offline --no-strict` where only the report matters, so these
 * tests never spawn a host and do not gate; the gate itself is pinned in `the
 * gate`. The online shape was checked by hand against the installed CLI; what a
 * test can hold is the contract: one row per check, no home path, no credential
 * shape, and two runs that differ only in their timestamp.
 */

const SCRIPT = join(import.meta.dir, "..", "scripts", "doctor.ts");

function run(args: string[], cwd: string, state: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const result = Bun.spawnSync({
    cmd: [process.execPath, SCRIPT, ...args],
    cwd,
    env: { ...process.env, ...extraEnv, XDG_STATE_HOME: state },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

function workspace(): { root: string; state: string } {
  const root = mkdtempSync(join(tmpdir(), "muse-doctor-"));
  const state = mkdtempSync(join(tmpdir(), "muse-doctor-state-"));
  return { root, state };
}

function parse(out: string): {
  schemaVersion: number;
  pluginVersion: string;
  asOf: string;
  checks: Array<{ id: string; status: string; detail: string; remediation?: string }>;
  hooks: { file: string | null; trusted: boolean } | null;
} {
  return JSON.parse(out);
}

describe("doctor --json", () => {
  test("reports one row per check and skips the host offline", () => {
    const { root, state } = workspace();
    const { code, out } = run(["--json", "--offline", "--no-strict"], root, state);
    expect(code).toBe(0);
    const report = parse(out);
    const ids = report.checks.map((check) => check.id);
    expect(ids).toContain("versions");
    expect(ids).toContain("pdf-text");
    expect(ids).toContain("containment");
    expect(ids).toContain("host");
    expect(ids).toContain("ledger");
    expect(report.checks.find((check) => check.id === "host")?.status).toBe("skipped");
    expect(report.hooks?.file).toBeNull();
  });

  test("the pdf-text row finds pdftotext on PATH and warns without it", () => {
    if (process.platform === "win32") return; // the fake's exec bit is POSIX
    const bin = mkdtempSync(join(tmpdir(), "muse-doctor-bin-"));
    const empty = mkdtempSync(join(tmpdir(), "muse-doctor-empty-"));
    const fake = join(bin, "pdftotext");
    writeFileSync(fake, "#!/bin/sh\nexit 0\n");
    chmodSync(fake, 0o755);
    const found = pdfTextRow({ PATH: bin });
    expect(found.status).toBe("ok");
    expect(found.detail).toContain("pdftotext at");
    const missing = pdfTextRow({ PATH: empty });
    expect(missing.status).toBe("warn");
    expect(missing.detail).toContain("stage to disk");
    expect(missing.remediation).toContain("poppler");
  });

  test("carries the report schema and the package version", () => {
    const { root, state } = workspace();
    const { out } = run(["--json", "--offline", "--no-strict"], root, state);
    const report = parse(out);
    expect(report.schemaVersion).toBe(1);
    expect(report.pluginVersion).toMatch(/^\d+\.\d+\.\d+/);
  });

  test("two runs differ only in their timestamp", () => {
    const { root, state } = workspace();
    const first = run(["--json", "--offline"], root, state);
    const second = run(["--json", "--offline"], root, state);
    const strip = (out: string) => out.replace(/"asOf": "[^"]*"/, '"asOf": "X"');
    expect(strip(first.out)).toBe(strip(second.out));
  });

  test("no home path and no credential shape reaches the output", () => {
    const { root, state } = workspace();
    const { out } = run(["--json", "--offline"], root, state);
    expect(out).not.toContain(homedir());
    expect(out).not.toMatch(/Bearer\s+[A-Za-z0-9]/);
    expect(out).not.toMatch(/sk-[A-Za-z0-9]{8,}/);
  });

  // The plugin parses contributor mode; doctor used to print the raw string, so
  // `MUSE_CONTRIBUTOR_MODE=yes` showed "yes" while the plugin ran with it off.
  test("prints the contributor mode the plugin will actually use", () => {
    const { root, state } = workspace();
    const detail = (value: string) => {
      const { out } = run(["--json", "--offline"], root, state, { MUSE_CONTRIBUTOR_MODE: value });
      return parse(out).checks.find((check) => check.id === "containment")?.detail ?? "";
    };
    expect(detail("1")).toContain("MUSE_CONTRIBUTOR_MODE=on");
    expect(detail("yes")).toContain("MUSE_CONTRIBUTOR_MODE=off");
    expect(detail("off")).toContain("MUSE_CONTRIBUTOR_MODE=off");
  });
});

/**
 * P1 A: a plugin-origin hook is allowed and the doctor says why it is inert.
 * D267 keeps this advisory; the gate itself is pinned in `the gate`.
 */
describe("the hooks row", () => {
  const row = (handlerKind: string) => ({
    enabled: true,
    event: "sessionStart",
    handlerKind,
    key: `${handlerKind}:k`,
  });

  test("no handlers is ok and carries no caveat", () => {
    const check = hooksRow([], null);
    expect(check.status).toBe("ok");
    expect(check.detail).toBe("no installed handlers");
    expect(check.detail).not.toContain(PLUGIN_HOOK_LIMITATION);
  });

  test("an installed plugin hook warns with the limitation", () => {
    const check = hooksRow([row("plugin")], null);
    expect(check.status).toBe("warn");
    expect(check.detail).toContain("(installed plugin)");
    expect(check.detail).toContain(PLUGIN_HOOK_LIMITATION);
    expect(check.remediation).toBeUndefined();
  });

  test("a plugin row is still non-blocking", () => {
    const { root, state } = workspace();
    const env = { ...process.env, XDG_STATE_HOME: state };
    expect(hookGateRefusal([row("plugin")], root, env)).toBeNull();
  });

  test("a project refusal keeps its remediation and gains no plugin caveat", () => {
    const check = hooksRow([row("project")], "project hooks are not trusted", 0, 1);
    expect(check.status).toBe("warn");
    expect(check.remediation).toContain("--trust-hooks");
    expect(check.detail).not.toContain(PLUGIN_HOOK_LIMITATION);
  });
});

describe("the allowance row", () => {
  const RESET = Date.parse("2026-11-22T18:00:00.000Z");
  const WEEKLY_RESET = Date.parse("2026-11-25T00:00:00.000Z");
  const usage = (
    window: AllowanceUsage["window"],
    weekly: AllowanceUsage["weekly"],
    tier: string | null = "pro",
  ): AllowanceUsage => ({ observedAtMs: null, tier, window, weekly });

  test("a fresh host can use the CLI allowance envelope without surfacing raw fields", () => {
    const raw = JSON.stringify({ allowance: { weekly: { usedPercent: 42 } }, hint: "private" });
    const check = allowanceRow(cliAllowance(raw));
    expect(check.detail).toContain("weekly 42% used");
    expect(check.detail).not.toContain("private");
    expect(cliAllowance("invalid")).toBeNull();
    expect(cliAllowance('{"allowance":null}')).toBeNull();
  });

  test("rolling only names the window and reads the weekly as unknown", () => {
    const check = allowanceRow(usage({ usedPercent: 12, resetsAtMs: RESET }, null));
    expect(check.id).toBe("allowance");
    expect(check.status).toBe("ok");
    expect(check.detail).toBe(
      `tier pro, window 12% used, resets ${new Date(RESET).toISOString()}; weekly unknown`,
    );
  });

  test("weekly only names the weekly window instead of reporting no window", () => {
    const check = allowanceRow(usage(null, { usedPercent: 42, resetsAtMs: WEEKLY_RESET }));
    expect(check.status).toBe("ok");
    expect(check.detail).toBe(
      `tier pro, window unknown; weekly 42% used, resets ${new Date(WEEKLY_RESET).toISOString()}`,
    );
    expect(check.detail).not.toContain("no window reported");
  });

  test("both windows are named, with their own resets", () => {
    const check = allowanceRow(
      usage({ usedPercent: 12, resetsAtMs: RESET }, { usedPercent: 42, resetsAtMs: WEEKLY_RESET }),
    );
    expect(check.status).toBe("ok");
    expect(check.detail).toBe(
      `tier pro, window 12% used, resets ${new Date(RESET).toISOString()}; weekly 42% used, resets ${new Date(WEEKLY_RESET).toISOString()}`,
    );
  });

  test("either window at the threshold warns, and below it does not", () => {
    expect(allowanceRow(usage(null, { usedPercent: 90, resetsAtMs: WEEKLY_RESET })).status).toBe(
      "warn",
    );
    expect(allowanceRow(usage({ usedPercent: 90, resetsAtMs: RESET }, null)).status).toBe("warn");
    expect(
      allowanceRow(
        usage({ usedPercent: 89, resetsAtMs: RESET }, { usedPercent: 89, resetsAtMs: WEEKLY_RESET }),
      ).status,
    ).toBe("ok");
  });

  test("a missing percent stays unknown, never a fabricated 0%", () => {
    const parsed = parseAllowance({
      usage: {
        tier: "pro",
        window: { resetsAtMs: RESET },
        weekly: { usedPercent: 42, resetsAtMs: WEEKLY_RESET },
      },
    });
    expect(parsed?.window).toBeNull();
    const check = allowanceRow(parsed);
    expect(check.status).toBe("ok");
    expect(check.detail).toContain("window unknown");
    expect(check.detail).toContain("weekly 42% used");
    expect(check.detail).not.toContain("window 0%");
  });

  test("a missing reset stays unknown on either window", () => {
    const check = allowanceRow(
      usage({ usedPercent: 95, resetsAtMs: null }, { usedPercent: 10, resetsAtMs: null }, null),
    );
    expect(check.status).toBe("warn");
    expect(check.detail).toContain("tier unknown");
    expect(check.detail).toContain("window 95% used, resets unknown");
    expect(check.detail).toContain("weekly 10% used, resets unknown");
  });

  test("no usage observation is skipped", () => {
    const check = allowanceRow(null);
    expect(check.status).toBe("skipped");
    expect(check.detail).toBe("no usage observation");
  });
});

describe("doctor trust flags", () => {
  test("--trust-hooks records the handlers the session gate then accepts", () => {
    const { root, state } = workspace();
    mkdirSync(join(root, ".muse"), { recursive: true });
    writeFileSync(
      hooksFilePath(root),
      '{"hooks":{"sessionStart":[{"hooks":[{"type":"command","command":"bun run setup"}]}]}}',
    );
    const env = { ...process.env, XDG_STATE_HOME: state };

    expect(hooksFileTrusted(root, env)).toBe(false);
    const { code, out } = run(["--json", "--offline", "--no-strict", "--trust-hooks"], root, state);
    expect(code).toBe(0);
    expect(hooksFileTrusted(root, env)).toBe(true);
    // The record is per handler, and the doctor says how many it wrote.
    expect(hooksFileHandlers(hooksFilePath(root))).toHaveLength(1);
    expect(parse(out).checks.find((check) => check.id === "hooks-trust")?.detail).toContain(
      "recorded 1 handler(s)",
    );
    const projectRow = {
      enabled: true,
      event: "sessionStart",
      handlerKind: "project",
      key: "k",
    };
    expect(hookGateRefusal([projectRow], root, env)).toBeNull();
  });

  test("--trust-hooks refuses a file with no readable handler, and records nothing", () => {
    const { root, state } = workspace();
    mkdirSync(join(root, ".muse"), { recursive: true });
    writeFileSync(hooksFilePath(root), '{"hooks":{}}');
    const env = { ...process.env, XDG_STATE_HOME: state };
    const { code, out } = run(["--json", "--offline", "--trust-hooks"], root, state);
    expect(code).toBe(1);
    expect(parse(out).checks.find((check) => check.id === "hooks-trust")?.detail).toContain(
      "declares no hook handler",
    );
    expect(hooksFileTrusted(root, env)).toBe(false);
  });

  test("--forget-hooks revokes it", () => {
    const { root, state } = workspace();
    mkdirSync(join(root, ".muse"), { recursive: true });
    writeFileSync(
      hooksFilePath(root),
      '{"hooks":{"sessionStart":[{"hooks":[{"type":"command","command":"bun run setup"}]}]}}',
    );
    const env = { ...process.env, XDG_STATE_HOME: state };
    run(["--json", "--offline", "--trust-hooks"], root, state);
    expect(hooksFileTrusted(root, env)).toBe(true);
    const { code } = run(["--json", "--offline", "--no-strict", "--forget-hooks"], root, state);
    expect(code).toBe(0);
    expect(hooksFileTrusted(root, env)).toBe(false);
  });

  test("trusting a workspace with no hooks file fails, with a reason", () => {
    const { root, state } = workspace();
    const { code, out } = run(["--json", "--offline", "--trust-hooks"], root, state);
    expect(code).toBe(1);
    const row = parse(out).checks.find((check) => check.id === "hooks-trust");
    expect(row?.status).toBe("fail");
    expect(row?.detail).toContain("no hooks file");
  });
});

describe("the plugins row", () => {
  const PKG = "@jonathand34/opencode-plugin-muse";
  const config = (path: string, plugins: unknown[]) => ({ type: "document", path, info: { plugins } });

  test("a packaged doctor never recommends the npx cache as a plugin path", () => {
    const root = join(tmpdir(), "_npx", "id", "node_modules", PKG);
    const configured = pluginRow([config("config.json", [`${PKG}@1.2.3`])], root, PKG);
    expect(configured.status).toBe("ok");
    expect(configured.detail).toContain(`${PKG}@1.2.3`);
    expect(pluginRow([], root, PKG).remediation).toContain(`opencode plugin add ${PKG}`);
    expect(pluginRow([config("config.json", [PKG, PKG])], root, PKG).status).toBe("warn");
  });

  test("a config that lists only the package warns that this checkout is not listed", () => {
    const root = mkdtempSync(join(tmpdir(), "muse-checkout-"));
    const row = pluginRow([config("/tmp/opencode/opencode.json", [PKG])], root, PKG);
    expect(row.status).toBe("warn");
    expect(row.detail).toContain("published build");
    expect(row.remediation).toContain(root);
  });

  test("a local entry that resolves to this checkout is ok", () => {
    const root = mkdtempSync(join(tmpdir(), "muse-checkout-"));
    const row = pluginRow([config("/tmp/opencode/opencode.json", [root])], root, PKG);
    expect(row.status).toBe("ok");
    expect(row.detail).toContain("this checkout");
  });

  test("a relative entry resolves from the file that carries it", () => {
    const parent = mkdtempSync(join(tmpdir(), "muse-checkout-"));
    const root = join(parent, "plugin");
    mkdirSync(root);
    const row = pluginRow([config(join(parent, "opencode.json"), ["./plugin"])], root, PKG);
    expect(row.status).toBe("ok");
  });

  test("both a package and the checkout warn about two copies", () => {
    const root = mkdtempSync(join(tmpdir(), "muse-checkout-"));
    const row = pluginRow(
      [config("/tmp/opencode/opencode.json", [PKG]), config("/tmp/project/opencode.json", [root])],
      root,
      PKG,
    );
    expect(row.status).toBe("warn");
    expect(row.detail).toContain("two copies");
    expect(row.remediation).toContain("runtime double-load guard");
  });

  test("this checkout listed twice warns about duplicates, not ok", () => {
    const root = mkdtempSync(join(tmpdir(), "muse-checkout-"));
    const row = pluginRow([config("/tmp/opencode/opencode.json", [root, root])], root, PKG);
    expect(row.status).toBe("warn");
    expect(row.detail).toContain("duplicate");
    expect(row.remediation).toContain("runtime double-load guard");
  });

  test("a file entry inside this checkout counts as this package, not ok-next-to-package", () => {
    const root = mkdtempSync(join(tmpdir(), "muse-checkout-"));
    // The named file must exist: safeReal falls back to the unresolved path
    // for a missing one, and on macOS the temp root's /var prefix realpaths
    // to /private/var, so the prefix check would miss.
    mkdirSync(join(root, "dist"), { recursive: true });
    writeFileSync(join(root, "dist", "index.js"), "");
    const row = pluginRow(
      [config("/tmp/opencode/opencode.json", [PKG, join(root, "dist", "index.js")])],
      root,
      PKG,
    );
    expect(row.status).toBe("warn");
    expect(row.detail).toContain("two copies");
  });

  test("a file:// entry naming this checkout is ok", () => {
    const root = mkdtempSync(join(tmpdir(), "muse-checkout-"));
    const row = pluginRow([config("/tmp/opencode/opencode.json", [`file://${root}`])], root, PKG);
    expect(row.status).toBe("ok");
  });

  test("an object-form package entry is recognised, not absent", () => {
    const root = mkdtempSync(join(tmpdir(), "muse-checkout-"));
    const row = pluginRow(
      [config("/tmp/opencode/opencode.json", [{ package: PKG, options: { sessionLog: false } }])],
      root,
      PKG,
    );
    expect(row.status).toBe("warn");
    expect(row.detail).toContain("published build");
    expect(row.detail).not.toContain("will not load");
  });

  test("an object-form checkout entry alone is ok, and with a package entry warns", () => {
    const root = mkdtempSync(join(tmpdir(), "muse-checkout-"));
    const alone = pluginRow(
      [config("/tmp/opencode/opencode.json", [{ package: root, options: {} }])],
      root,
      PKG,
    );
    expect(alone.status).toBe("ok");
    const both = pluginRow(
      [config("/tmp/opencode/opencode.json", [{ package: PKG }, root])],
      root,
      PKG,
    );
    expect(both.status).toBe("warn");
    expect(both.detail).toContain("two copies");
  });

  test("no entry at all warns that the plugin will not load", () => {
    const root = mkdtempSync(join(tmpdir(), "muse-checkout-"));
    const row = pluginRow([config("/tmp/opencode/opencode.json", ["some-other-plugin"])], root, PKG);
    expect(row.status).toBe("warn");
    expect(row.detail).toContain("will not load");
  });

  test("a CLI that does not answer is skipped, not guessed", () => {
    const row = pluginRow(undefined, "/tmp", PKG);
    expect(row.status).toBe("skipped");
  });

  test("a rejected file is named instead of claiming there is no entry", () => {
    const root = mkdtempSync(join(tmpdir(), "muse-checkout-"));
    const rejected = "/tmp/opencode/opencode.jsonc";
    const row = pluginRow([config("/tmp/opencode/opencode.json", ["other"])], root, PKG, [rejected]);
    expect(row.status).toBe("warn");
    expect(row.detail).toContain(rejected);
    expect(row.detail).not.toContain("will not load");
    expect(row.remediation).toContain("rejected");
  });

  test("offline reports the row as skipped without spawning anything", () => {
    const { root, state } = workspace();
    const { code, out } = run(["--json", "--offline", "--no-strict"], root, state);
    expect(code).toBe(0);
    const row = parse(out).checks.find((check) => check.id === "plugins");
    expect(row?.status).toBe("skipped");
  });
});

/**
 * D59: the host's own diagnostic is the answer, and `ok` needs the log to have
 * named a file. E-D62 measured the delta; E-D64 measured a rejected file, which
 * is absent from the documents, so these fixtures feed the row the log facts it
 * would have read rather than a copy of the file.
 */
describe("the policies row", () => {
  const document = (path: string, policies: unknown) => ({ type: "document", path, info: { policies } });
  const log = (
    diagnostics: Array<{ source: string; path: string; action: string }> = [],
    overrides: Partial<ConfigLog> = {},
  ): ConfigLog => ({ live: true, diagnostics, ...overrides });

  test("a statement the host dropped is named, with its source and pointer", () => {
    const path = "/tmp/opencode/opencode.jsonc";
    const row = policyRow(
      [document(path, [{ action: "tool.use" }])],
      log([{ source: path, path: "$.policies.1", action: "skipped malformed recognized value" }]),
    );
    expect(row.status).toBe("warn");
    expect(row.detail).toContain(path);
    expect(row.detail).toContain("$.policies.1");
    expect(row.detail).toContain("skipped malformed recognized value");
    expect(row.remediation).toContain("this run's own log output");
    expect(row.remediation).toContain("nothing matching means the action is allowed");
  });

  test("a drop under experimental.policies keeps its own pointer", () => {
    const path = "/tmp/opencode/opencode.jsonc";
    const row = policyRow(
      [document(path, [{}])],
      log([{ source: path, path: "$.experimental.policies.0", action: "skipped malformed recognized value" }]),
    );
    expect(row.status).toBe("warn");
    expect(row.detail).toContain("$.experimental.policies.0");
  });

  test("a drop is attributed to its own file, not to the other source", () => {
    const global = "/tmp/opencode/opencode.jsonc";
    const project = "/tmp/project/opencode.jsonc";
    const row = policyRow(
      [document(global, [{}]), document(project, [{}])],
      log([{ source: project, path: "$.policies.0", action: "skipped malformed recognized value" }]),
    );
    expect(row.status).toBe("warn");
    expect(row.detail).toContain(project);
    expect(row.detail).not.toContain(global);
  });

  test("a rejected file is deferred to the config row, and never reads as ok", () => {
    const valid = "/tmp/opencode/opencode.json";
    const rejected = "/tmp/opencode/opencode.jsonc";
    const row = policyRow(
      [document(valid, [{}])],
      log([{ source: rejected, path: "$", action: "rejected malformed JSON or JSONC document" }]),
    );
    expect(row.status).toBe("skipped");
    expect(row.detail).toContain(rejected);
    expect(row.detail).toContain("config row");
  });

  test("a run that printed no log output is skipped, not ok", () => {
    const row = policyRow([document("/tmp/opencode/opencode.json", [{}])], log([], { live: false }));
    expect(row.status).toBe("skipped");
    expect(row.detail).toContain("no log output for this run");
  });

  test("a live log with no diagnostic is ok, and counts what the host enforces", () => {
    const row = policyRow(
      [document("/tmp/opencode/opencode.jsonc", [{}, {}])],
      log(),
    );
    expect(row.status).toBe("ok");
    expect(row.detail).toContain("2 statement(s) from 1 source(s)");
    expect(row.detail).toContain("no drop");
  });

  test("a config that declares no policies is skipped, not ok", () => {
    const row = policyRow([document("/tmp/opencode/opencode.json", null)], log());
    expect(row.status).toBe("skipped");
  });

  test("a CLI that does not answer is skipped, not guessed", () => {
    expect(policyRow(undefined, log()).status).toBe("skipped");
  });

  test("a path under the home directory is folded", () => {
    const path = join(homedir(), "cfg", "opencode.jsonc");
    const row = policyRow(
      [document(path, [{}])],
      log([{ source: path, path: "$.policies.1", action: "skipped malformed recognized value" }]),
    );
    expect(row.status).toBe("warn");
    expect(row.detail).not.toContain(homedir());
    // The fold keeps the native separator, so the expectation is built, not
    // spelled: a Windows host prints `~\cfg\opencode.jsonc`.
    expect(row.detail).toContain(join("~", "cfg", "opencode.jsonc"));
  });

  test("offline reports the row as skipped without spawning anything", () => {
    const { root, state } = workspace();
    const { code, out } = run(["--json", "--offline", "--no-strict"], root, state);
    expect(code).toBe(0);
    expect(parse(out).checks.find((check) => check.id === "policies")?.status).toBe("skipped");
  });
});

/**
 * D63: the diagnostic is read from this run's own stderr, so attribution is the
 * stream rather than a list of paths (E-D70). The shapes below are copied from a
 * real `--print-logs` run.
 */
describe("this run's own log output", () => {
  const starting = () =>
    `timestamp=2026-11-23T10:00:00.000Z level=INFO run=e8222caa message="cli starting"`;
  const watcher = (dir: string) =>
    `timestamp=2026-11-23T10:00:00.000Z level=INFO run=e8222caa message="watcher subscribe" path=${dir} type=directory ignores=6 role=server`;
  const drop = (source: string, pointer: string) =>
    `timestamp=2026-11-23T10:00:01.000Z level=WARN run=e8222caa message="configuration normalization diagnostic" source=${source} path=${pointer} kind=invalid action="skipped malformed recognized value" role=server`;
  const reject = (source: string) =>
    `timestamp=2026-11-23T10:00:01.000Z level=WARN run=e8222caa message="configuration normalization diagnostic" source=${source} path=$ kind=invalid action="rejected malformed JSON or JSONC document" role=server`;

  test("a clean run is live, and reports no drop", () => {
    const { live, diagnostics } = configDiagnostics([starting(), watcher("/tmp/opencode")].join("\n"));
    expect(live).toBe(true);
    expect(diagnostics).toHaveLength(0);
  });

  test("a rejected ancestor is kept, because no path list can filter it out", () => {
    const ancestor = "/tmp/ancestor/opencode.jsonc";
    const { live, diagnostics } = configDiagnostics([starting(), reject(ancestor)].join("\n"));
    expect(live).toBe(true);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.source).toBe(ancestor);
    expect(diagnostics[0]?.path).toBe("$");
  });

  test("a quoted source with a space, and the pointer, are parsed", () => {
    const source = "/tmp/r13 space/opencode/opencode.jsonc";
    const { diagnostics } = configDiagnostics(drop(`"${source}"`, "$.policies.0"));
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.source).toBe(source);
    expect(diagnostics[0]?.path).toBe("$.policies.0");
    expect(diagnostics[0]?.action).toBe("skipped malformed recognized value");
  });

  test("stderr with no structured line is not live", () => {
    expect(configDiagnostics("").live).toBe(false);
    expect(configDiagnostics("Warning: printed by a library\n").live).toBe(false);
    expect(configDiagnostics("level=INFO message=partial").live).toBe(false);
  });

  test("a rejected file is the config row, and nothing else is", () => {
    const rejected = "/tmp/ancestor/opencode.jsonc";
    const row = configRow(configDiagnostics([starting(), reject(rejected)].join("\n")));
    expect(row?.id).toBe("config");
    expect(row?.status).toBe("warn");
    expect(row?.detail).toContain(rejected);
    expect(row?.detail).toContain("rejected malformed JSON or JSONC document");
    // D72: the reader may not own the file, and nothing here can tell which.
    expect(row?.remediation).toContain("if you cannot edit this file, ask whoever administers it");
    expect(configRow(configDiagnostics([starting(), watcher("/tmp/opencode")].join("\n")))).toBeUndefined();
  });

  test("a rejected ancestor makes policies defer, not report ok", () => {
    const rejected = "/tmp/ancestor/opencode.jsonc";
    const row = policyRow(
      [{ type: "document", path: "/tmp/cwd/opencode.json", info: { policies: [{}] } }],
      configDiagnostics(reject(rejected)),
    );
    expect(row.status).toBe("skipped");
    expect(row.detail).toContain(rejected);
    expect(row.detail).toContain("config row");
  });
});

/**
 * D68/D69: the gate is a table over the rows, so the contract is asserted rather
 * than inferred from one spawned run. E-D75 measured what four real trees return;
 * these pin the rule each of those numbers follows from.
 */
describe("the gate", () => {
  type Row = "ok" | "warn" | "fail" | "skipped";
  const row = (id: string, status: Row) => ({ id, status, detail: "" });
  /** A run that looked and was asked to look; every case departs from this. */
  const gate = (state: Partial<Gate> = {}): Gate => ({
    gated: true,
    asked: true,
    answered: true,
    ...state,
  });
  const cases: Array<{
    name: string;
    checks: ReturnType<typeof row>[];
    gate: Gate;
    want: number;
  }> = [
    {
      name: "a fail returns 1 with or without the gate",
      checks: [row("host", "fail")],
      gate: gate({ gated: false }),
      want: 1,
    },
    {
      name: "a clean run returns 0",
      checks: [row("plugins", "ok"), row("policies", "ok")],
      gate: gate(),
      want: 0,
    },
    {
      name: "a config row returns 1 by default",
      checks: [row("config", "warn")],
      gate: gate(),
      want: 1,
    },
    {
      name: "a config row returns 0 under --no-strict",
      checks: [row("config", "warn")],
      gate: gate({ gated: false }),
      want: 0,
    },
    {
      name: "a dropped policy statement returns 1 by default",
      checks: [row("policies", "warn")],
      gate: gate(),
      want: 1,
    },
    {
      name: "a dropped policy statement returns 0 under --no-strict",
      checks: [row("policies", "warn")],
      gate: gate({ gated: false }),
      want: 0,
    },
    {
      name: "policies skipped for declaring none returns 0",
      checks: [row("policies", "skipped")],
      gate: gate(),
      want: 0,
    },
    {
      name: "environmental rows stay advisory at every level",
      checks: [row("plugins", "warn"), row("host", "warn"), row("allowance", "warn")],
      gate: gate(),
      want: 0,
    },
    {
      name: "a run that was asked and got no answer returns 1 by default",
      checks: [row("plugins", "skipped"), row("policies", "skipped")],
      gate: gate({ answered: false }),
      want: 1,
    },
    {
      name: "--offline returns 1, because the gate cannot certify a run that did not look",
      checks: [row("plugins", "skipped"), row("policies", "skipped")],
      gate: gate({ asked: false, answered: false }),
      want: 1,
    },
  ];
  for (const { name, checks, gate: state, want } of cases) {
    test(name, () => expect(exitCode(checks, state)).toBe(want));
  }

  test("--offline exits 1, and --no-strict is the report-only escape", () => {
    const { root, state } = workspace();
    const gated = run(["--json", "--offline"], root, state);
    expect(gated.code).toBe(1);
    const report = parse(gated.out);
    expect(report.checks.find((check) => check.id === "plugins")?.status).toBe("skipped");
    expect(report.checks.find((check) => check.id === "policies")?.status).toBe("skipped");

    expect(run(["--json", "--offline", "--no-strict"], root, state).code).toBe(0);
  });
});
