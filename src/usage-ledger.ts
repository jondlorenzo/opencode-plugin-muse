import { statSync } from "node:fs";
import { appendFile, mkdir, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  cacheEpochOf,
  calibrateCacheShare,
  isEligibleSample,
  type CacheShareSource,
  type CacheShareStep,
} from "./context-budget.js";

/**
 * A local token ledger.
 *
 * The subscription's own meter is too coarse to see per-turn movement (three
 * probes of ~8,400 input tokens left it unchanged), so it cannot answer "what
 * did this session cost" or "how often did it reseed". The provider already
 * receives per-turn usage from the host; this appends it as JSONL beside the
 * other state. There is no prompt text, no tool output, and no file path.
 *
 * Turns are rows without a `type`. History and host facts carry a `type`, so
 * an old summary keeps counting turns exactly as before.
 */

type UsageKind = "primary" | "compaction" | "title" | "generate" | "probe";

export interface UsageEntry {
  readonly ts: string;
  readonly sessionID: string;
  readonly step: number;
  readonly kind: UsageKind;
  readonly model: string;
  /** Prompt tokens billed across the turn's completions, not the context max. */
  readonly input: number;
  readonly cached: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly toolCalls: number;
  readonly wallMs: number;
  readonly seed: "delta" | "full";
  /** Why this step seeded the native session; absent on legacy rows. */
  readonly seedReason?: string;
  /** Characters in the body sent to Muse for this step. */
  readonly renderedChars?: number;
  /** Messages in the OpenCode prompt for this step. */
  readonly promptMessages?: number;
  /** Tool call/result blocks in the rendered body. */
  readonly toolBlocks?: number;
  /**
   * True when bytes or turns were lost, whether or not a marker fit (L4b).
   * A starved cap reads `truncated: true, markers: 0`.
   */
  readonly truncated?: boolean;
  /** What kind of loss the markers describe. */
  readonly truncationKind?: "none" | "block" | "transcript" | "images" | "mixed";
  /** Omission markers emitted, one per loss. */
  readonly markers?: number;
  /** Characters omitted, summed across every marker: the wire length. */
  readonly charsOmitted?: number;
  /**
   * Source-body characters lost. Not the same quantity as `charsOmitted`: a
   * marker's own text is wire bytes, not input the turn lost. This is what
   * `truncated` is defined on.
   */
  readonly omittedBodyChars?: number;
  /** Whole transcript blocks the cap dropped. */
  readonly blocksDropped?: number;
  /** Role headers rewritten inside tool bodies; a defense counter, not a loss. */
  readonly headerRewrites?: number;
  /** Images attached to the turn, across both channels. */
  readonly imageCount?: number;
  /** Raw (decoded) bytes of those images. */
  readonly imageBytes?: number;
  /**
   * Coarse legacy switch, kept so rows written before the token basis existed
   * still read. `plan` covers every non-legacy basis; `basis` names which one.
   */
  readonly budgetBasis?: "legacy" | "plan";
  /**
   * Which rule produced the replay budget: a valid host snapshot (`host`), the
   * unmeasured class prior (`prior`), the fixed 120k/8k pair (`legacy`), or an
   * explicit operator limit (`override`). Optional so old rows stay valid.
   */
  readonly basis?: "host" | "prior" | "legacy" | "override";
  /**
   * The pre-dispatch input estimate for this step, in tokens. A planning
   * number, not a measurement: `input` is what the host billed, and neither is
   * derived from `renderedChars`.
   */
  readonly estimatedInputTokens?: number;
  /**
   * The host's reported context high-water mark at admission, in tokens. It is
   * the native session's context, never the sum of billed `input` calls.
   */
  readonly usedTokens?: number;
  /** Eviction level of the full-seed render; absent on delta steps (L4c). */
  readonly level?: number;
  /**
   * Calibrated cache-read share carried by this row: `cached / input` folded by
   * the token-weighted EWMA in `context-budget.ts`. Not a chars/token slope and
   * not window occupancy; `input` is the counted-once prompt total for the
   * step. Absent on rows written before T8.
   */
  readonly ratio?: number;
  /** Where `ratio` came from: a seed sample, an EWMA update, or the prior. */
  readonly ratioSource?: CacheShareSource;
  /** Sparse loss ledger: one entry per turn that lost source bytes (P-25). */
  readonly actions?: readonly {
    readonly turn: string;
    readonly action: "clipped" | "dropped";
    readonly chars: number;
  }[];
  /** The renderer's accounting verdict. Arithmetic, not accuracy or legibility. */
  readonly auditOk?: boolean;
  /** Whole turns dropped; carried by the gap marker, not by `actions`. */
  readonly turnsOmitted?: number;
  /** Whether the eviction seam moved relative to the previous render. */
  readonly seamMoved?: boolean;
  /** A loss was disclosed into a budget too small to hold the marker. */
  readonly budgetUnachievable?: boolean;
  /** sha256 of the system text. Never the text itself; used for E2 churn. */
  readonly systemHash?: string | null;
  /** sha256 of the agent/instruction preamble. Never the text itself. */
  readonly preambleHash?: string | null;
  /**
   * The render identity of the transcript this step delivered: the hash of the
   * body a fresh seed of the prompt would send, plus the settings that reach the
   * provider prefix. It is recorded on delta steps too, because churn is a
   * property of the whole conversation, not of the fragment on the wire. It is
   * **not** a cache-hit predictor: providers key on things a byte hash cannot
   * see. A re-sent body can still miss, and a new body can still hit.
   */
  readonly seedHash?: string | null;
  /** Characters in the string `seedHash` hashed: the full-seed render. */
  readonly seedBodyChars?: number;
  /**
   * Whether `renderedChars` counts the tool schemas. False today: the renderer
   * emits their JSON bodies but the schema list travels beside the body, so the
   * two counts describe different strings and must be read as such.
   */
  readonly renderedCharsIncludesSchemas?: boolean;
  /** The wire shape this step used. `msp` is Muse's native session protocol. */
  readonly endpointShape?: "messages" | "chat" | "responses" | "msp" | "unknown";
  /** True when an offered tool was provider-hosted rather than a local function. */
  readonly hostedTool?: boolean;
  /**
   * True when this step's `seedHash` differs from the session's previous one.
   * Absent on a step that delivered no turn. `false` after a rebuild that
   * re-sends identical bytes: the seed material did not change, even though the
   * native session did. That is why it is a churn signal, not a hit predictor.
   */
  readonly seedChanged?: boolean;
  /** Which rule produced the reconciliation verdict: hash equality, or the chain. */
  readonly seedBasis?: "hash" | "reconciled";
  /** Index of the first fingerprint that differed when this step reseeded. */
  readonly divergedAt?: number;
  /**
   * The layers that form the request prefix, so a cache bust can be attributed
   * without a Merkle chain. `seedHash` says "same bytes"; this says *which
   * layer* moved. `modelServed` is nullable because the host's served-model
   * field is optional: it is never the requested id in disguise. T8 uses this
   * block for the cache epoch; a null served model means the row cannot be
   * calibrated and falls back to the labelled prior.
   */
  readonly prefixKey?: {
    readonly modelRequested: string;
    readonly modelServed: string | null;
    readonly toolsHash: string;
    readonly systemHash: string | null;
    readonly preambleHash: string | null;
  };
  readonly hostFingerprint?: string | null;
  /** Wall ms from the `turn/start` send to its ack; includes a replay. Absent when the step steered. */
  readonly admitMs?: number;
  /** Characters that arrived as deltas; 0 when the surface streamed nothing. */
  readonly streamedChars?: number;
  /** Characters in the completed frames. The reply's true length. */
  readonly completedChars?: number;
  /** Characters only the completed frame supplied, i.e. the tail fill. */
  readonly fillChars?: number;
  /** Messages that needed a fill; a row may carry a parked step's fills. */
  readonly fillMessages?: number;
  /** The native Muse session this row was billed to, for cost attribution. */
  readonly nativeSessionId?: string;
  /** Cumulative-cost delta for the turn, in USD. */
  readonly costUsd?: number;
  /** At least one completion's price was provisional. */
  readonly costPartial?: boolean;
  readonly adapterVersion?: string;
  readonly contractVersion?: string;
}

/** A compaction or reseed event, kept beside the turns it explains. */
export interface HistoryRow {
  readonly type: "history";
  readonly ts: string;
  readonly sessionID: string;
  readonly event: "compaction" | "reseed" | "pressure";
  readonly reason: string;
  readonly tokensBefore?: number;
  readonly tokensAfter?: number;
  readonly trigger?: string;
  readonly strategy?: string;
  readonly outcome?: string;
  readonly direction?: string;
  /** Who owns the history at this boundary. */
  readonly source?: "opencode" | "muse";
  /** True when opencode supplied the native window rather than reseeding. */
  readonly native?: boolean;
  /** Messages in a native window, when the row describes one. */
  readonly windowMessages?: number;
}

/** One startup snapshot of the host; no prompt text, no user paths. */
interface HostRow {
  readonly type: "host";
  readonly phase?: "discovery";
  readonly ts: string;
  readonly serverName: string | null;
  readonly serverVersion: string | null;
  readonly schemaVersion: number | null;
  readonly schemaFingerprint: string | null;
  readonly grantedCapabilities: readonly string[];
  readonly sessionDurability: string | null;
  readonly platform: string | null;
  readonly fingerprintWarning: boolean;
  readonly promptDelivery: string;
  readonly adapterVersion: string;
  readonly contractVersion: string;
}

export type LedgerRow = UsageEntry | HistoryRow | HostRow | Record<string, unknown>;

export interface UsageSummary {
  readonly turns: number;
  readonly input: number;
  readonly cached: number;
  readonly cacheWrite: number;
  readonly output: number;
  readonly toolCalls: number;
  /**
   * USD from the turns that reported a price. Postpaid sessions only: a
   * subscription turn reports no per-token price, so a zero here means
   * "unpriced", never "free". Tokens and turns are the primary numbers.
   */
  readonly costUsd: number;
  /**
   * How to read `costUsd`: `postpaid` when at least one turn carried a price,
   * `unpriced` when none did — the flat-rate shape, not a $0 bill. `muse usage`
   * is the only authoritative allowance read.
   */
  readonly costBasis: "postpaid" | "unpriced";
  /** Turns that carried a priced cumulative delta, out of all turns. */
  readonly pricedTurns: number;
  /** Turns whose cost was provisional. */
  readonly partialCost: number;
  readonly reseeds: number;
  readonly reseedRate: number;
  readonly p50Input: number;
  readonly p90Input: number;
  /** Non-turn rows (compactions, reseeds, startup facts). */
  readonly historyRows: number;
  readonly compactions: number;
  /** Full seeds by reason; empty on legacy files. */
  readonly reseedReasons: Readonly<Record<string, number>>;
  /** Turns that carried a seed reason, out of all turns. */
  readonly seedReasons: number;
}

/** `$XDG_STATE_HOME/opencode-muse`, or the home fallback. */
export function stateDirectory(env: NodeJS.ProcessEnv = process.env): string {
  const state = env.XDG_STATE_HOME?.trim();
  const base = state !== undefined && state.length > 0 ? state : join(homedir(), ".local", "state");
  return join(base, "opencode-muse");
}

/** `usage-YYYY-MM-DD.jsonl` inside the ledger directory. */
export function ledgerPath(date: Date = new Date(), env: NodeJS.ProcessEnv = process.env): string {
  return join(stateDirectory(env), `usage-${date.toISOString().slice(0, 10)}.jsonl`);
}

/**
 * How the ledger file's permissions can honestly be described.
 *
 * On POSIX the plugin writes `0600` and the mode can be read back. On Windows
 * Node's `fs.chmod` "only the write permission can be changed, and the
 * distinction among the permissions of group, owner, or others is not
 * implemented", so printing `0600` there would report a guarantee the file does
 * not have: it inherits the directory's ACL.
 */
export function describeFilePermissions(
  path: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") return "inherited ACL (Windows chmod changes only the write bit)";
  try {
    const mode = statSync(path).mode & 0o777;
    return mode.toString(8).padStart(4, "0");
  } catch {
    return "unknown (no file yet)";
  }
}

/**
 * Append one arbitrary ledger row. Best effort by design: a ledger failure
 * (read-only home, full disk) must never fail the turn it was measuring.
 */
export async function appendLedgerRow(
  row: LedgerRow,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  // Test turns are not usage: keeping them would pollute the percentiles and
  // the reseed rate for the real sessions in the same file.
  if (env.NODE_ENV === "test") return;
  try {
    await mkdir(stateDirectory(env), { recursive: true, mode: 0o700 });
    const at = new Date(String((row as { ts?: unknown }).ts ?? ""));
    const file = ledgerPath(Number.isNaN(at.getTime()) ? new Date() : at, env);
    await appendFile(file, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  } catch {
    // Ignored: measurement must not break the measured turn.
  }
}

/**
 * Append one turn's usage. Before writing, enrich the row with the calibrated
 * cache-read share and its provenance. The estimate is folded from the ledger's
 * own prior rows, so it survives a process restart with no in-memory state.
 *
 * Rows written before T8 have no `ratio`; a caller that already computed one
 * keeps it. The enrichment is additive: the turn's billed counters are never
 * rewritten.
 */
export async function appendUsage(
  entry: UsageEntry,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  if (entry.ratio !== undefined) {
    await appendLedgerRow(entry, env);
    return;
  }
  const enriched = env.NODE_ENV === "test" ? entry : await withCacheShareRatio(entry, env);
  await appendLedgerRow(enriched, env);
}

const LEDGER_FILE = /^usage-\d{4}-\d{2}-\d{2}\.jsonl$/;

/**
 * Read prior turn rows in append order. Files are sorted by their UTC date
 * name, then lines kept as written. A torn tail is skipped, never treated as a
 * reset of the other rows.
 */
async function readUsageHistory(env: NodeJS.ProcessEnv): Promise<Record<string, unknown>[]> {
  let names: string[];
  try {
    names = await readdir(stateDirectory(env));
  } catch {
    return [];
  }
  const rows: Record<string, unknown>[] = [];
  for (const name of names.filter((candidate) => LEDGER_FILE.test(candidate)).sort()) {
    let raw: string;
    try {
      raw = await readFile(join(stateDirectory(env), name), "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      if (line.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
      const row = parsed as Record<string, unknown>;
      if (typeof row.type === "string") continue;
      if (typeof row.ts !== "string" || typeof row.kind !== "string") continue;
      rows.push(row);
    }
  }
  return rows;
}

function finiteOrNaN(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : Number.NaN;
}

function cacheShareStepOf(source: object): CacheShareStep {
  const row = source as Record<string, unknown>;
  const prefix = row.prefixKey as
    | {
        modelServed?: unknown;
        toolsHash?: unknown;
        systemHash?: unknown;
        preambleHash?: unknown;
      }
    | null
    | undefined;
  const epochPrefix =
    prefix !== null && prefix !== undefined && typeof prefix.toolsHash === "string"
      ? {
          modelServed: typeof prefix.modelServed === "string" ? prefix.modelServed : null,
          toolsHash: prefix.toolsHash,
          systemHash: typeof prefix.systemHash === "string" ? prefix.systemHash : null,
          preambleHash: typeof prefix.preambleHash === "string" ? prefix.preambleHash : null,
          ...(typeof row.endpointShape === "string" ? { endpointShape: row.endpointShape } : {}),
          ...(typeof row.hostedTool === "boolean" ? { hostedTool: row.hostedTool } : {}),
        }
      : undefined;
  return {
    sessionID: typeof row.sessionID === "string" ? row.sessionID : "",
    step: typeof row.step === "number" ? row.step : Number.NaN,
    input: finiteOrNaN(row.input),
    cached: finiteOrNaN(row.cached),
    seed: typeof row.seed === "string" ? row.seed : undefined,
    kind: typeof row.kind === "string" ? row.kind : undefined,
    ...(typeof row.imageCount === "number" ? { imageCount: row.imageCount } : {}),
    modelServed: epochPrefix?.modelServed ?? null,
    epoch: cacheEpochOf(epochPrefix),
  };
}

async function withCacheShareRatio(
  entry: UsageEntry,
  env: NodeJS.ProcessEnv,
): Promise<UsageEntry> {
  const target = cacheShareStepOf(entry);
  // Ineligible targets always report the prior, independent of the history.
  const history = isEligibleSample(target) ? await readUsageHistory(env) : [];
  const estimate = calibrateCacheShare(history.map(cacheShareStepOf), target);
  return {
    ...entry,
    ratio: estimate.ratio,
    ratioSource: estimate.ratioSource,
  };
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(fraction * sorted.length) - 1));
  return sorted[rank] ?? 0;
}

function numberOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Aggregate a ledger file. Malformed lines are skipped, not fatal. */
export async function summarizeUsage(file: string = ledgerPath()): Promise<UsageSummary> {
  let raw = "";
  try {
    raw = await readFile(file, "utf8");
  } catch {
    raw = "";
  }
  let turns = 0;
  let input = 0;
  let cached = 0;
  let cacheWrite = 0;
  let output = 0;
  let toolCalls = 0;
  let costUsd = 0;
  let pricedTurns = 0;
  let partialCost = 0;
  let reseeds = 0;
  let historyRows = 0;
  let compactions = 0;
  let seedReasons = 0;
  const reseedReasons: Record<string, number> = {};
  const inputs: number[] = [];

  for (const line of raw.split("\n")) {
    if (line.trim().length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
    const entry = parsed as Record<string, unknown>;
    if (typeof entry.type === "string") {
      // History or host row: counted, never folded into turn totals.
      historyRows += 1;
      if (entry.type === "history" && entry.event === "compaction") compactions += 1;
      continue;
    }
    // A well-formed turn always names its time and kind; an empty object is
    // debris from a partial write, not a turn.
    if (typeof entry.ts !== "string" || typeof entry.kind !== "string") continue;
    turns += 1;
    if (entry.seed === "full") {
      reseeds += 1;
      const reason = typeof entry.seedReason === "string" ? entry.seedReason : "unrecorded";
      reseedReasons[reason] = (reseedReasons[reason] ?? 0) + 1;
      if (typeof entry.seedReason === "string") seedReasons += 1;
    } else if (typeof entry.seedReason === "string") {
      seedReasons += 1;
    }
    const turnInput = numberOrZero(entry.input);
    input += turnInput;
    cached += numberOrZero(entry.cached);
    cacheWrite += numberOrZero(entry.cacheWrite);
    output += numberOrZero(entry.output);
    toolCalls += numberOrZero(entry.toolCalls);
    if (typeof entry.costUsd === "number" && Number.isFinite(entry.costUsd)) {
      costUsd += entry.costUsd;
      pricedTurns += 1;
      if (entry.costPartial === true) partialCost += 1;
    }
    inputs.push(turnInput);
  }

  inputs.sort((left, right) => left - right);
  return {
    turns,
    input,
    cached,
    cacheWrite,
    output,
    toolCalls,
    costUsd,
    costBasis: pricedTurns > 0 ? "postpaid" : "unpriced",
    pricedTurns,
    partialCost,
    reseeds,
    reseedRate: turns === 0 ? 0 : reseeds / turns,
    p50Input: percentile(inputs, 0.5),
    p90Input: percentile(inputs, 0.9),
    historyRows,
    compactions,
    reseedReasons,
    seedReasons,
  };
}
