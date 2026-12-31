/**
 * Every skipped test must be declared with a reason and the row it leaves
 * unmeasured.
 *
 * The suite-list guard checks that a listed file runs at all; it cannot see a
 * file that runs and skips half its cases. On Windows that was five tests, and
 * only three of them were behaviour. This table makes the difference visible:
 * a new `.skip`/`skipIf`/`posixOnly` without an entry fails offline, and an
 * entry whose skip disappeared also fails, so the table cannot outlive the code.
 *
 * The scanner is deliberately shallow — source text, not an AST — because the
 * patterns are few and the failure is a missing entry, not a false negative in a
 * generated call. It skips its own file, whose patterns would otherwise match
 * themselves.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export interface PlatformSkip {
  file: string;
  name: string;
  platform: "win32" | "all";
  reason: string;
  /** The decision row this skip leaves unmeasured. */
  decisionRow: string;
}

function shellFixtures(file: string, names: string[]): PlatformSkip[] {
  return names.map(name => ({
    file, name, platform: "win32",
    reason: "the fake CLI needs a POSIX shell and executable bit",
    decisionRow: "1.6.0 attachment fixtures",
  }));
}

export const PLATFORM_SKIPS: readonly PlatformSkip[] = [
  ...shellFixtures("test/doctor.test.ts", ["the pdf-text row finds pdftotext on PATH and warns without it"]),
  ...shellFixtures("test/media-attachments.test.ts", [
    "an over-capacity batch still renders every part from its snapshot",
    "the aggregate character budget evicts even under the count cap",
    "simultaneous transcriptions have private input files",
    "prewarmed audio renders its transcript from the cache",
    "MUSE_AUDIO_TRANSCRIBE=1 runs the transcriber and caches the transcript",
  ]),
  ...shellFixtures("test/pdf-staging.test.ts", [
    "an over-capacity batch still extracts every PDF from its snapshot",
    "extracted text rides the turn and the staged path stays named",
    "a failing extractor keeps the staged-path pointer, no text",
    "empty extraction (a scanned PDF) keeps the staged-path pointer",
    "extraction past the cap is truncated and says so",
  ]),
  {
    file: "test/host-config.test.ts",
    name: "keeps the directory and file private",
    platform: "win32",
    reason: "POSIX mode 0700 is not modelled by Windows ACLs; chmod changes only the write bit",
    decisionRow: "U23",
  },
  {
    file: "test/host-process.test.ts",
    name: "a transport EOF leaves the process alive until something closes it",
    platform: "win32",
    reason: "E34 run 45302325853: the pid dies, but the SDK's close promise does not settle after EOF; E16c measures close of a live host",
    decisionRow: "U22",
  },
  {
    file: "test/platform.test.ts",
    name: "POSIX reports the mode the plugin writes",
    platform: "win32",
    reason: "POSIX mode reporting is not a Windows behaviour; the win32 row is tested separately",
    decisionRow: "U23",
  },
  {
    file: "test/login-status.test.ts",
    name: "reads a signed-in CLI from exit 0",
    platform: "win32",
    reason: "the fixture is a POSIX shell script; execFile cannot start it on Windows, and the probe correctly reports unknown there",
    decisionRow: "U24",
  },
  {
    file: "test/login-status.test.ts",
    name: "reads a signed-out CLI from its stderr",
    platform: "win32",
    reason: "the fixture is a POSIX shell script; execFile cannot start it on Windows, and the probe correctly reports unknown there",
    decisionRow: "U24",
  },
  {
    file: "test/login-status.test.ts",
    name: "a transient failure does not accuse the user",
    platform: "win32",
    reason: "the fixture is a POSIX shell script; on Windows the probe would report ENOENT, passing for the wrong reason",
    decisionRow: "U24",
  },
  {
    file: "test/login-status.test.ts",
    name: "a timeout is unknown",
    platform: "win32",
    reason: "sleep is not a Windows command; the probe would report ENOENT, not a timeout",
    decisionRow: "U24",
  },
];

export interface SkipHit {
  file: string;
  name: string;
}

const PATTERNS: readonly RegExp[] = [
  /test\.skipIf\s*\([^)]*\)\s*\(\s*"([^"]+)"/g,
  /test\.skip\s*\(\s*"([^"]+)"/g,
  /(?:describe|it)\.skip\s*\(\s*"([^"]+)"/g,
  /posixOnly\s*\(\s*"([^"]+)"/g,
];

/** Find skipped test names in one source file. */
export function scanSource(source: string): string[] {
  const names: string[] = [];
  // An early return counts as a pass in JUnit, even without assertions.
  if (/if\s*\(\s*process\.platform\s*[!=]==?\s*["'][^"']+["']\s*\)\s*\{?\s*return\s*;/.test(source)) {
    names.push("silent platform return: use test.skipIf");
  }
  for (const pattern of PATTERNS) {
    for (const match of source.matchAll(pattern)) names.push(match[1]!);
  }
  return names;
}

/** Walk the test tree and return every skip with its file. */
export function scanTree(root: string, dir = join(root, "test")): SkipHit[] {
  const hits: SkipHit[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      hits.push(...scanTree(root, path));
      continue;
    }
    if (!entry.endsWith(".ts") || entry === "skip-ledger.test.ts") continue;
    const file = relative(root, path).replaceAll("\\", "/");
    for (const name of scanSource(readFileSync(path, "utf8"))) hits.push({ file, name });
  }
  return hits.sort((a, b) => `${a.file}:${a.name}`.localeCompare(`${b.file}:${b.name}`));
}

/**
 * Problems with the ledger: an undeclared hit, a declared entry with no hit, or
 * a missing reason/row. Empty means the table and the tree agree.
 */
export function ledgerProblems(
  hits: readonly SkipHit[],
  ledger: readonly PlatformSkip[] = PLATFORM_SKIPS,
): string[] {
  const problems: string[] = [];
  const key = (hit: { file: string; name: string }) => `${hit.file}\u0000${hit.name}`;
  const declared = new Map(ledger.map((entry) => [key(entry), entry]));
  for (const hit of hits) {
    const entry = declared.get(key(hit));
    if (entry === undefined) {
      problems.push(`undeclared skip: ${hit.file} > "${hit.name}" (add reason and decisionRow)`);
      continue;
    }
    if (entry.reason.trim() === "") problems.push(`missing reason: ${hit.file} > "${hit.name}"`);
    if (entry.decisionRow.trim() === "") problems.push(`missing decisionRow: ${hit.file} > "${hit.name}"`);
  }
  const hitKeys = new Set(hits.map(key));
  for (const entry of ledger) {
    if (!hitKeys.has(key(entry))) {
      problems.push(`stale ledger entry: ${entry.file} > "${entry.name}" (skip is gone; remove it)`);
    }
  }
  return problems;
}
