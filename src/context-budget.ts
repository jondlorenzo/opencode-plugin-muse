import {
  FALLBACK_CONTEXT_LIMIT,
  FALLBACK_OUTPUT_LIMIT,
  type ModelLimits,
} from "./model-limits.js";

/**
 * How much of the conversation a full replay may carry, and how that size was
 * derived.
 *
 * The legacy basis is the pair the renderer has always used: 120k characters
 * total and an 8k cap per tool call or result. It is a character proxy, not a
 * token count.
 * ponytail: the character proxy stands in for token counting on the legacy
 * basis; its ceiling is mis-sized replays on dense or non-Latin text.
 * Upgrade path: measured chars-per-token per class (the priors below), then
 * drop the legacy basis. The token fields beside it are plumbing: they name the window,
 * the reserves, and the estimate a caller used so a ledger row can say which
 * one produced the decision. They are not a measured accuracy claim.
 *
 * Admission order is deliberate:
 *
 * 1. an explicit operator override (a `MUSE_*` limit) is its own basis;
 * 2. otherwise a valid host snapshot (`usedTokens` + `windowTokens`) is
 *    preferred, with the step's delta estimated on top;
 * 3. otherwise a class prior over the body this step sends;
 * 4. otherwise an unknown window keeps the legacy character proxy.
 *
 * A snapshot is used only when its numbers are finite, in range, and not
 * marked stale. A rejected snapshot is never silently treated as absent: the
 * plan says `snapshotStatus: "rejected"` and why.
 *
 * `PRIOR_CHARS_PER_TOKEN` is the plan's unmeasured fallback (v13 §D3 names
 * 2.73 for classes E1 has not measured). It is a stated default, never a
 * fitted E1 slope: E1 owns the measured table, and T11 owns publishing it.
 */
export type BudgetBasis = "host" | "prior" | "legacy" | "override";

export interface BudgetPlan {
  /**
   * Which rule produced this plan. `legacy` means the window is unknown and
   * the character caps still govern; it is not a token fit check.
   */
  readonly basis: BudgetBasis;
  /** Whole-transcript cap, in characters. */
  readonly maxTotalChars: number;
  /** Per tool-call input or tool-result output cap, in characters. */
  readonly maxToolResultChars: number;
  /** Context window in tokens: the snapshot's, the override's, or the limit. */
  readonly windowTokens: number;
  /** Tokens reserved for the model's output; includes `maxOutputTokens`. */
  readonly outputReserve: number;
  /** Estimated tokens for the tool-schema JSON offered this step. */
  readonly toolSchemaTokens: number;
  /** Image tokens priced by the caller. Zero until T9 prices them. */
  readonly imageTokens: number;
  /**
   * Estimated input tokens: `usedTokens` plus the step's delta when a snapshot
   * was used, otherwise the prior over the body this step sends. Tool schemas
   * and images are separate fields, so a consumer must add them explicitly.
   */
  readonly estimatedInputTokens: number;
  /** Host-reported context high-water mark. Never billed input. */
  readonly usedTokens?: number;
  /** How a supplied host snapshot was treated. */
  readonly snapshotStatus: "used" | "absent" | "rejected";
  /** Why a snapshot was rejected; present only when `snapshotStatus` is `rejected`. */
  readonly snapshotReason?: SnapshotRejection;
  /**
   * Whether the step may be dispatched. A legacy plan defers to the character
   * caps; otherwise the estimate plus every reserve must fit the window.
   */
  readonly admitted: boolean;
}

export type SnapshotRejection = "stale" | "incomplete" | "non-finite" | "out-of-range";

/** The host's `session/contextUsage` shape, structurally. */
export interface BudgetSnapshot {
  readonly usedTokens: number;
  readonly windowTokens?: number;
  readonly pressure?: string;
  /**
   * True when the reading belongs to a native session that has since closed.
   * The caller is the only one who can know that; the planner cannot.
   */
  readonly stale?: boolean;
}

export interface BudgetRequest {
  /** Resolved model limits; `source` decides override/known/unknown. */
  readonly limits: ModelLimits;
  /** The latest host snapshot, or null/undefined when the host sent none. */
  readonly snapshot?: BudgetSnapshot | null;
  /** Characters this step sends: the delta turn or the full-seed render. */
  readonly deltaChars: number;
  /** Characters in the tool-schema JSON offered this step. */
  readonly toolSchemaChars?: number;
  /** Image tokens already priced by the caller. */
  readonly imageTokens?: number;
}

/**
 * The unmeasured prior for turning characters into tokens. Conservative in the
 * direction that refuses early (more tokens), not the direction that overruns
 * a window. Not an E1 fit; see the file comment.
 */
export const PRIOR_CHARS_PER_TOKEN = 2.73;

const LEGACY_MAX_TOTAL_CHARS = 120_000;
const LEGACY_MAX_TOOL_RESULT_CHARS = 8_000;

// ------------------------------------------------- cache-share calibration (T8)

/**
 * The unmeasured prior for the cache-read share. It is the plan's lower bound,
 * not a measured rate: with no prior evidence the estimator says "assume the
 * least cache reuse the clamps allow", and the row says `ratioSource: "prior"`.
 * It is never presented as a calibrated value.
 */
export const CACHE_SHARE_PRIOR = 0.05;
/** EWMA smoothing. At equal-token steps this is the steady-state update weight. */
export const CACHE_SHARE_ALPHA = 0.25;
/** The new ratio may move to this fraction of the previous ratio, no further. */
export const CACHE_SHARE_RELATIVE_MIN = 0.6;
export const CACHE_SHARE_RELATIVE_MAX = 1.15;
/** Absolute bounds on a share: it is a fraction of prompt tokens. */
export const CACHE_SHARE_MIN = 0.05;
export const CACHE_SHARE_MAX = 0.95;

/**
 * Where a row's `ratio` came from.
 *
 * - `seed`: this row was the first usable sample after a reset, so the ratio
 *   is this row's own share (clamped).
 * - `ewma`: this row updated earlier eligible evidence.
 * - `prior`: this row contributed no sample; the row carries the labelled
 *   prior instead of borrowing an estimate from another step.
 */
export type CacheShareSource = "prior" | "seed" | "ewma";

/** One step's evidence, reduced to the fields the estimator is allowed to use. */
export interface CacheShareStep {
  /** Turn identity for "one sample per eligible step". */
  readonly sessionID: string;
  readonly step: number;
  /**
   * Denominator: the counted-once prompt total (`cached` is a subset of it on
   * this host). In a multi-completion step it is a billing sum; it is a weight
   * and a share denominator here, never window occupancy.
   */
  readonly input: number;
  /** Numerator: cache-read tokens reported for the same step. */
  readonly cached: number;
  /** Only `"full"` rows describe the whole rendered body. Delta rows do not. */
  readonly seed: string | undefined;
  /** Only primary turns are usage; title/compaction/probe rows are excluded. */
  readonly kind?: string;
  /** Any attached image makes the denominator incomparable to the text prior. */
  readonly imageCount?: number;
  /** Effective model the host reported, or null when it did not report one. */
  readonly modelServed: string | null;
  /** Cache epoch: model plus the prefix-affecting hashes this row recorded. */
  readonly epoch: string | null;
}

export interface CacheShareEstimate {
  /** Calibrated cache-read share, in [0.05, 0.95]. */
  readonly ratio: number;
  readonly ratioSource: CacheShareSource;
  /** Effective token mass behind `ratio`; 0 when the labelled prior is used. */
  readonly mass: number;
  /** Eligible samples folded into `ratio`; 0 when no evidence was available. */
  readonly samples: number;
}

const CACHE_SHARE_RESET = {
  ratio: CACHE_SHARE_PRIOR,
  mass: 0,
  samples: 0,
  modelServed: null as string | null,
  epoch: null as string | null,
};

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

/**
 * Is this step a legal observation of the rendered-body cache share?
 *
 * A legal sample is a full seed, media-free, from a row that names its served
 * model and epoch, with finite positive `cached` and `input` and a cached
 * subset no larger than the prompt total. A zero read is a real miss but not a
 * share observation here: the rule says missing and zero reset, and a zero
 * would drag an unmeasured prior around on every cold seed.
 */
export function isEligibleSample(step: CacheShareStep): boolean {
  if (step.kind !== undefined && step.kind !== "primary") return false;
  if (step.sessionID.length === 0 || !Number.isFinite(step.step)) return false;
  if (step.seed !== "full") return false;
  if ((step.imageCount ?? 0) !== 0) return false;
  if (step.modelServed === null || step.epoch === null) return false;
  return hasUsableNumbers(step);
}

function sampleShare(step: CacheShareStep): number {
  return clamp(step.cached / step.input, CACHE_SHARE_MIN, CACHE_SHARE_MAX);
}

/** Missing, zero, non-finite, or cached-above-input counters are not evidence. */
function hasUsableNumbers(step: CacheShareStep): boolean {
  if (!Number.isFinite(step.input) || step.input <= 0) return false;
  if (!Number.isFinite(step.cached) || step.cached <= 0) return false;
  if (step.cached > step.input) return false;
  return true;
}

interface CacheShareState {
  readonly ratio: number;
  readonly mass: number;
  readonly samples: number;
  readonly modelServed: string | null;
  readonly epoch: string | null;
}

/**
 * Token-weighted EWMA.
 *
 * `mass` is the effective token mass of the current estimate. A step retains
 * `(1 - alpha)` of that mass and adds its own `input` tokens. The update is the
 * corresponding weighted mean:
 *
 *   retained = (1 - alpha) * mass
 *   ratio    = (retained * ratio + input * share) / (retained + input)
 *
 * At equal-token steps the weight converges to `alpha` (mass tends to
 * `input / alpha`), so alpha 0.25 is the steady-state weight; a larger step
 * correctly carries more weight on the step where it lands. The first sample
 * after a reset seeds the estimate directly, clamped absolutely.
 *
 * Order is fixed: update, clamp relative to the previous ratio, then clamp the
 * resulting share absolutely. A relative clamp can never leave [0.05, 0.95]
 * because the previous ratio is already inside it.
 */
function updateState(state: CacheShareState, step: CacheShareStep): CacheShareState {
  const share = sampleShare(step);
  if (state.mass === 0 && state.samples === 0) {
    return {
      ratio: share,
      mass: step.input,
      samples: 1,
      modelServed: state.modelServed,
      epoch: state.epoch,
    };
  }
  const retained = (1 - CACHE_SHARE_ALPHA) * state.mass;
  const raw = (retained * state.ratio + step.input * share) / (retained + step.input);
  const relative = clamp(
    raw,
    state.ratio * CACHE_SHARE_RELATIVE_MIN,
    state.ratio * CACHE_SHARE_RELATIVE_MAX,
  );
  return {
    ratio: clamp(relative, CACHE_SHARE_MIN, CACHE_SHARE_MAX),
    mass: retained + step.input,
    samples: state.samples + 1,
    modelServed: state.modelServed,
    epoch: state.epoch,
  };
}

function keyOf(step: CacheShareStep): string {
  return `${step.sessionID}\u0000${step.step}`;
}

function sameEpoch(
  left: { modelServed: string | null; epoch: string | null },
  right: { modelServed: string | null; epoch: string | null },
): boolean {
  return left.modelServed !== null && left.modelServed === right.modelServed && left.epoch === right.epoch;
}

/**
 * Fold prior rows into the estimate this row should carry.
 *
 * Rules, in order:
 *
 * - one sample per `(sessionID, step)`: a late duplicate never weights twice;
 * - an old-shaped row (no served model/epoch) resets the fold, because it
 *   cannot prove it belongs to the same cache epoch;
 * - a model or epoch change resets the fold before the row is considered;
 * - a primary full-seed row with missing, zero, non-finite, or impossible
 *   counters resets the fold; delta and media rows contribute no sample and
 *   leave the folded estimate alone;
 * - an ineligible target row reports the labelled prior, not the folded value:
 *   the row did not earn a calibration. Earlier eligible rows still inform the
 *   next eligible row, exactly as a restart would rebuild them from disk.
 *
 * Pure: the caller supplies the ordered history and the target row.
 */
export function calibrateCacheShare(
  history: readonly CacheShareStep[],
  target: CacheShareStep,
): CacheShareEstimate {
  let state: CacheShareState = { ...CACHE_SHARE_RESET };
  const seen = new Set<string>();

  for (const [index, row] of history.entries()) {
    // A row without a usable step number cannot establish "one sample per
    // step", so it is treated as its own row and contributes no sample.
    const key = Number.isFinite(row.step) && row.sessionID.length > 0
      ? keyOf(row)
      : `unkeyed:${index}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (row.modelServed === null || row.epoch === null) {
      state = { ...CACHE_SHARE_RESET };
      continue;
    }
    if (state.modelServed === null || state.epoch === null) {
      state = { ...state, modelServed: row.modelServed, epoch: row.epoch };
    } else if (!sameEpoch(state, row)) {
      state = { ...CACHE_SHARE_RESET, modelServed: row.modelServed, epoch: row.epoch };
    }
    // A full seed that reports missing, zero, non-finite, or impossible counters
    // is a reset signal, not a sample to average around: the counters did not
    // describe a share. Delta and media rows are skipped by design instead.
    if (row.kind === "primary" && row.seed === "full" && !hasUsableNumbers(row)) {
      state = {
        ...CACHE_SHARE_RESET,
        modelServed: state.modelServed,
        epoch: state.epoch,
      };
      continue;
    }
    if (!isEligibleSample(row)) continue;
    state = updateState(state, row);
  }

  if (target.modelServed === null || target.epoch === null || !isEligibleSample(target)) {
    return {
      ratio: CACHE_SHARE_PRIOR,
      ratioSource: "prior",
      mass: 0,
      samples: 0,
    };
  }
  if (state.modelServed === null || state.epoch === null) {
    state = { ...CACHE_SHARE_RESET, modelServed: target.modelServed, epoch: target.epoch };
  } else if (!sameEpoch(state, target)) {
    state = { ...CACHE_SHARE_RESET, modelServed: target.modelServed, epoch: target.epoch };
  }
  const seeded = state.samples === 0;
  const next = updateState(state, target);
  return {
    ratio: next.ratio,
    ratioSource: seeded ? "seed" : "ewma",
    mass: next.mass,
    samples: next.samples,
  };
}

/** The parts of a `prefixKey` that define a cache epoch for this estimator. */
export interface CacheEpochPrefix {
  readonly modelServed: string | null;
  readonly toolsHash: string;
  readonly systemHash: string | null;
  readonly preambleHash: string | null;
  readonly endpointShape?: string;
  readonly hostedTool?: boolean;
}

/**
 * Derive the cache epoch from the row's recorded prefix.
 *
 * The hash fields are opaque digests, not prompt text. `thinking`/effort are
 * not on the row today, so an effort-only change is not detected; that is a
 * stated limit, not an epoch the code pretends to see.
 *
 * Null when the served model is unknown: without it the epoch is not
 * comparable and the estimator must fall back to the labelled prior.
 */
export function cacheEpochOf(prefix: CacheEpochPrefix | undefined): string | null {
  if (prefix === undefined || prefix.modelServed === null) return null;
  return [
    prefix.modelServed,
    prefix.toolsHash,
    prefix.systemHash ?? "-",
    prefix.preambleHash ?? "-",
    prefix.endpointShape ?? "unknown",
    prefix.hostedTool === true ? "hosted" : "local",
  ].join("\u0000");
}

export function legacyBudgetPlan(): BudgetPlan {
  return {
    basis: "legacy",
    maxTotalChars: LEGACY_MAX_TOTAL_CHARS,
    maxToolResultChars: LEGACY_MAX_TOOL_RESULT_CHARS,
    windowTokens: FALLBACK_CONTEXT_LIMIT,
    outputReserve: FALLBACK_OUTPUT_LIMIT,
    toolSchemaTokens: 0,
    imageTokens: 0,
    estimatedInputTokens: 0,
    snapshotStatus: "absent",
    admitted: true,
  };
}

/** Estimate tokens from characters with the plan's stated prior. */
export function priorTokens(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0;
  return Math.ceil(chars / PRIOR_CHARS_PER_TOKEN);
}

type SnapshotVerdict =
  | { readonly status: "used"; readonly usedTokens: number; readonly windowTokens: number }
  | { readonly status: "absent" }
  | { readonly status: "rejected"; readonly reason: SnapshotRejection };

function readSnapshot(snapshot: BudgetSnapshot | null | undefined): SnapshotVerdict {
  if (snapshot === null || snapshot === undefined) return { status: "absent" };
  if (snapshot.stale === true) return { status: "rejected", reason: "stale" };
  const used = snapshot.usedTokens;
  const window = snapshot.windowTokens;
  if (typeof used !== "number" || typeof window !== "number") {
    return { status: "rejected", reason: "incomplete" };
  }
  if (!Number.isFinite(used) || !Number.isFinite(window)) {
    return { status: "rejected", reason: "non-finite" };
  }
  // A reading above the window cannot describe this context: the host rewrote
  // or swapped the session after the snapshot was taken, so it is stale.
  if (used < 0 || window <= 0 || used > window) {
    return { status: "rejected", reason: "out-of-range" };
  }
  return { status: "used", usedTokens: used, windowTokens: window };
}

function basisFor(limits: ModelLimits, snapshot: SnapshotVerdict): BudgetBasis {
  if (limits.context.source === "override") return "override";
  if (snapshot.status === "used") return "host";
  if (limits.context.source === "fallback") return "legacy";
  return "prior";
}

/**
 * Build the plan a step is admitted under.
 *
 * Pure: no session, clock, environment, or file reads. The caller passes the
 * snapshot and the resolved limits, which keeps the fit check reproducible.
 */
export function planBudget(request: BudgetRequest): BudgetPlan {
  const snapshot = readSnapshot(request.snapshot);
  const basis = basisFor(request.limits, snapshot);
  const deltaTokens = priorTokens(request.deltaChars);
  const toolSchemaTokens = priorTokens(request.toolSchemaChars ?? 0);
  const requestedImageTokens = request.imageTokens ?? 0;
  const imageTokens =
    Number.isFinite(requestedImageTokens) && requestedImageTokens > 0 ? requestedImageTokens : 0;

  const windowTokens =
    basis === "host" && snapshot.status === "used"
      ? snapshot.windowTokens
      : request.limits.context.value;
  const usedTokens = snapshot.status === "used" ? snapshot.usedTokens : undefined;
  const estimatedInputTokens = (usedTokens ?? 0) + deltaTokens;
  const outputReserve = request.limits.output.value;
  const inputTotal = estimatedInputTokens + toolSchemaTokens + imageTokens;
  // An unknown window keeps the legacy character caps: refusing on a fallback
  // window would invent a token gate the evidence cannot support. Every other
  // basis must fit its input plus the full output reserve.
  const admitted =
    basis === "legacy" ? true : outputReserve > 0 && windowTokens - inputTotal >= outputReserve;

  return {
    basis,
    maxTotalChars: LEGACY_MAX_TOTAL_CHARS,
    maxToolResultChars: LEGACY_MAX_TOOL_RESULT_CHARS,
    windowTokens,
    outputReserve,
    toolSchemaTokens,
    imageTokens,
    estimatedInputTokens,
    ...(usedTokens === undefined ? {} : { usedTokens }),
    snapshotStatus: snapshot.status,
    ...(snapshot.status === "rejected" ? { snapshotReason: snapshot.reason } : {}),
    admitted,
  };
}
