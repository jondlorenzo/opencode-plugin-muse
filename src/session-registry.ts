import { randomUUID } from "node:crypto";
import type { LanguageModelV3Prompt, LanguageModelV3StreamPart, LanguageModelV3Usage } from "@ai-sdk/provider";
import type { HarnessEvent, HarnessFailure, HarnessToolBridge, HarnessToolResult } from "./contract/index.js";
import type { LanguageAdapter, LanguageSession } from "./language.js";
import type { Action, Level, RenderMemory } from "./render-plan.js";
import type { HistoryInput } from "./history.js";
import { bounded, DEFAULT_ACK_DEADLINE_MS, type HistoryCompactedEvent } from "./session.js";
import type { TruncationKind } from "./transcript.js";
import { StreamConverter } from "./convert.js";
import { firstDivergence, promptContainsCompactionFingerprint, sha256, stableStringify } from "./fingerprint.js";
import { openJournal, type Journal, type JournalCall } from "./journal.js";
import { appendLedgerRow, appendUsage, type HistoryRow } from "./usage-ledger.js";
import {
  decidePromptPolicy,
  PROBE_QUESTION,
  probeInstruction,
  probeSucceeded,
  type PromptDelivery,
} from "./prompt-policy.js";

/**
 * Split by lifetime, not by order: `MuseHarnessSession` (`session.ts`) owns one
 * Muse native session — its events, containment, compaction, and turn usage —
 * while `LiveSession` here owns OpenCode's step state: the stream controller,
 * the parked bridge calls, and per-step bookkeeping. One native session, many
 * steps.
 *
 * In file order: `ToolDefinition` (what a session may call); `SessionStore`,
 * `NativeCompactionMarker`, `STORE_VERSION` and `storeKey` (the durable
 * OpenCode → Muse session-id map); `PendingCall`, `Usage`, `StepStats` and
 * `toAIUsage` (step accounting); `LiveSession` (one OpenCode step, and the
 * parked bridge calls it owns, with `parseFingerprints` as its helper);
 * `MuseSessionRegistry` (the object the plugin holds).
 */
export interface ToolDefinition {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
}

function toolFingerprint(tools: readonly ToolDefinition[]): string {
  return sha256(stableStringify([...tools].sort((a, b) => a.name.localeCompare(b.name))));
}

/** Durable OpenCode session id -> native Muse session id mapping. */
export interface SessionStore {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<void>;
}

interface OpenHistory {
  readonly signal?: AbortSignal;
  readonly fingerprints?: readonly string[];
  readonly nativeWindow?: LanguageModelV3Prompt;
  readonly replace?: LiveSession;
  readonly refresh?: LiveSession;
}

/** The compaction hook's native window, kept until the next primary request. */
export interface NativeCompactionMarker {
  /** Fingerprint of the digest the hook installed, not just "a compaction". */
  readonly fingerprint: string;
  /** Messages in the replacement window; zero means summary-only. */
  readonly windowMessages: number;
}

/**
 * Store-key version. The transcript fingerprint format changed with this
 * version (tool identity is now part of it), so old keys are ignored: that
 * forces one clean reseed per existing session instead of matching a shape the
 * new code cannot verify.
 */
const STORE_VERSION = "v2";

/** Namespace a durable session key. */
export function storeKey(sessionID: string, suffix = ""): string {
  return `${STORE_VERSION}:${sessionID}${suffix}`;
}

export interface PendingCall {
  readonly id: string;
  readonly name: string;
  readonly input: unknown;
  resolve: (result: HarnessToolResult) => void;
  reject: (error: Error) => void;
}

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  /** 1 when any completion's cost was provisional; merged from a boolean. */
  costPartial?: number;
  billedPromptTokens?: number;
  billedCacheRead?: number;
  billedCacheWrite?: number;
  billedOutput?: number;
  [key: string]: number | undefined;
}

/** What the step actually sent, recorded beside its usage. */
export interface StepStats {
  readonly renderedChars: number;
  readonly promptMessages: number;
  readonly toolBlocks: number;
  /** True when any omission marker was emitted, at any granularity. */
  readonly truncated: boolean;
  readonly truncationKind?: TruncationKind;
  readonly markers?: number;
  readonly charsOmitted?: number;
  /** Source-body characters lost. `charsOmitted` is the wire length; this is the input. */
  readonly omittedBodyChars?: number;
  readonly blocksDropped?: number;
  /** Role headers rewritten inside tool bodies (T6b). */
  readonly headerRewrites?: number;
  readonly imageCount?: number;
  readonly imageBytes?: number;
  /**
   * Coarse legacy switch, kept for rows written before the token basis
   * existed. New code reads `basis`; this stays `plan` for every non-legacy
   * basis so an old consumer still sees "not the fixed pair".
   */
  readonly budgetBasis?: "legacy" | "plan";
  /** Which rule produced the budget: host snapshot, prior, override, legacy. */
  readonly basis?: "host" | "prior" | "legacy" | "override";
  /** Estimated input tokens (host used + delta, or the prior over the body). */
  readonly estimatedInputTokens?: number;
  /** Host-reported context high-water mark. Never billed input. */
  readonly usedTokens?: number;
  /**
   * L4c: the eviction level of the full-seed render this step delivered, and
   * the sparse loss ledger beside it. Present only on a full seed: a delta
   * sends one turn, not a render, so its zeros would read as "nothing lost".
   */
  readonly level?: Level;
  readonly actions?: readonly Action[];
  /**
   * The renderer's own accounting verdict (L4a) for the body it just built.
   * It proves the counters add up; it says nothing about whether the text is
   * accurate or whether the model read it.
   */
  readonly auditOk?: boolean;
  /** Whole turns the cap dropped. Carried by the gap marker, not by `actions`. */
  readonly turnsOmitted?: number;
  /** Whether the eviction seam moved relative to the previous render. */
  readonly seamMoved?: boolean;
  /** True when a loss was disclosed into a budget too small to hold it. */
  readonly budgetUnachievable?: boolean;
  /** sha256 of the system text; never the text itself. Starts E2. */
  readonly systemHash?: string | null;
  /** sha256 of the agent/instruction preamble; never the text itself. */
  readonly preambleHash?: string | null;
  /**
   * The render identity of the transcript this step delivered: one hash over
   * the body a fresh seed of the prompt would send, length-framed, with the
   * prefix-affecting settings and image hashes folded in. Recorded on delta
   * steps too: churn is a property of the conversation, not of the fragment.
   * Null when the step delivered no turn.
   */
  readonly seedHash?: string | null;
  /** Characters in the string `seedHash` hashed: the full-seed render. */
  readonly seedBodyChars?: number;
  /** Whether `renderedChars` counts the tool schemas (false today). */
  readonly renderedCharsIncludesSchemas?: boolean;
  /** The wire shape this step used. */
  readonly endpointShape?: "messages" | "chat" | "responses" | "msp" | "unknown";
  /** True when an offered tool was provider-hosted. */
  readonly hostedTool?: boolean;
  /** This step's seed identity differs from the session's previous one. */
  readonly seedChanged?: boolean;
  /** Which rule produced the reconciliation verdict. */
  readonly seedBasis?: "hash" | "reconciled";
  /** First fingerprint that differed when this step reseeded. */
  readonly divergedAt?: number;
  /**
   * The layered request-prefix key, for churn attribution. `modelServed` is
   * null until T8 pipes `session/tokenUsage.modelId`; it is never the requested
   * id in disguise.
   */
  readonly prefixKey?: {
    readonly modelRequested: string;
    readonly modelServed: string | null;
    readonly toolsHash: string;
    readonly systemHash: string | null;
    readonly preambleHash: string | null;
  };
  readonly hostFingerprint: string | null;
  /**
   * Wall ms from the `turn/start` send to its ack, as this step waited; a
   * replayed admission (lost ack, same command id) is included twice over.
   * Absent on a steered step, which starts no turn.
   */
  readonly admitMs?: number;
}

/**
 * Convert our flat usage counters to the AI SDK v3 usage shape.
 *
 * The SDK splits input into fresh (`noCache`) and cached (`cacheRead` +
 * `cacheWrite`) portions with `total` as their sum; `text` is the visible
 * output excluding reasoning. Reporting the total as `noCache` (or the total
 * as `text`) would double-count the cached/reasoning portions downstream.
 */
export function toAIUsage(usage: Usage): LanguageModelV3Usage {
  const total = usage.inputTokens;
  const read = usage.cachedInputTokens;
  const write = usage.cacheWriteTokens;
  const output = usage.outputTokens;
  const reasoning = usage.reasoningTokens;
  return {
    inputTokens: {
      total,
      noCache:
        total === undefined ? undefined : Math.max(0, total - (read ?? 0) - (write ?? 0)),
      cacheRead: read,
      cacheWrite: write,
    },
    outputTokens: {
      total: output,
      text:
        output === undefined
          ? undefined
          : reasoning === undefined
            ? output
            : Math.max(0, output - reasoning),
      reasoning,
    },
  };
}

/**
 * Sent in the first turn after a delivered agent preamble is replaced by an
 * empty one on the flattened lane, and in a step-cap instruction turn while
 * a native-lane switch awaits its rebuild at the next user turn. The host
 * cannot mutate the native `developerPrompt`, and measured probes
 * (2026-12-22) show this notice in a user turn does not by itself displace
 * a held native prompt — on the native lane the rebuild is what clears it.
 * On the flattened lane there is no held prompt, and the latest preamble
 * travelling in a turn wins, so the notice is the clearance there.
 */
export const PREAMBLE_CLEARED_NOTICE =
  "The previous agent instructions no longer apply: the current agent provided no replacement preamble. Follow the current system instructions and the user's request.";

/**
 * One OpenCode chat session mapped to one Muse session.
 *
 * Muse owns the turn loop: each `doStream` call is one step of OpenCode's
 * prompt loop. A step ends
 * when Muse parks on a tool call (the bridge emits a `tool-call` part and the
 * step finishes with `tool-calls`); OpenCode executes the tool and calls
 * `doStream` again with the result, which resolves the parked call and lets
 * Muse continue.
 */
export class LiveSession {
  readonly openCodeSessionId: string;
  readonly muse: LanguageSession;
  readonly pending = new Map<string, PendingCall>();
  /**
   * Ids of parked calls already handed to a step: emitted while a controller
   * was attached, or flushed from the queue by `attach`. A handed-off call
   * whose step then closes owes its result to the *next* step; if that step
   * arrives without it, the call can never resolve and the native turn waits
   * forever. Calls still queued were never seen by OpenCode, so they are not
   * tracked here.
   */
  private readonly handedOffCalls = new Set<string>();

  private readonly converter = new StreamConverter();
  private controller: ReadableStreamDefaultController<LanguageModelV3StreamPart> | null = null;
  private queue: LanguageModelV3StreamPart[] = [];
  // Keep metadata off the wire. A queued call can precede its start ack, so
  // also remember whether a turn ended while we waited for a controller.
  private turnEnds = 0;
  private readonly buffered = new WeakMap<LanguageModelV3StreamPart, {
    pending?: PendingCall; definition?: string; turn: string | null; ends: number;
  }>();
  private turnActive = false;
  private currentTurnId: string | null = null;
  private lastTerminalId: string | null = null;
  private stepAborted = false;
  private stepEnded = false;
  private lastPromptLength = 0;
  private transcript: string[] = [];
  private compactions: string[] = [];
  private renderMemoryValue: RenderMemory | undefined;
  private seedHashValue: string | null = null;
  private parkTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  private stepUsage: Usage = {};
  private terminalError: Error | null = null;
  private preamble = "";
  private preambleSent = false;
  /**
   * Hash of the developer prompt this native session was created (or, on the
   * pass lane, resumed) with — what it provably still holds. Immutable for the
   * life of the live session: consuming a changed preamble in a turn does not
   * change the native prompt, so a mismatch against the current preamble is
   * exactly the agent-switch signal the language model rebuilds on. "" when
   * the native session holds none (flattened lane, or a blank prompt, which
   * is never forwarded) — non-empty is the only "holds natively" signal.
   */
  private readonly nativePreambleHash: string;
  /**
   * A resumed native session still holds a preamble from before the restart,
   * but the current agent provided none. Only the fact that a preamble was
   * delivered survives the restart, never its text or hash; it keeps the
   * clearance owed until the notice actually travels.
   */
  private restoredUndeliveredPreamble = false;
  private fresh = true;
  private model: string | null;
  private readonly openedTools: string;
  private nativeHasHistoryValue: boolean;
  private stepNumber = 0;
  private stepSeed: "delta" | "full" = "delta";
  private stepReason = "first";
  private stepStats: StepStats = {
    renderedChars: 0,
    promptMessages: 0,
    toolBlocks: 0,
    truncated: false,
    hostFingerprint: null,
  };
  private stepStartedAt = 0;
  /**
   * The served model reported by this step's own turn, resolved at its
   * terminal. Null when the turn did not report one; never a previous turn's
   * model and never the selected alias.
   */
  private stepServedModel: string | null = null;
  private turnToolCalls = 0;
  private compactionPendingValue = false;
  private nativeCheckpointValue = false;
  private lastCompactionValue: HistoryCompactedEvent | null = null;
  /** Minted journal ids per provider call id, for the DONE join. */
  private readonly journalCalls = new Map<string, JournalCall[]>();

  /** True until the first step seeds the prompt diff. */
  get isFresh(): boolean {
    return this.fresh;
  }

  markSeen(): void {
    this.fresh = false;
  }

  /**
   * True when this native session already holds context that is not in the
   * prompt: a session resumed after a host restart. A rebuilt session started
   * from no stored id has none and must be seeded from the whole prompt.
   */
  get nativeHasHistory(): boolean {
    return this.nativeHasHistoryValue;
  }

  /**
   * Mark a just-rebuilt native session as carrying no prior context. The
   * render memory goes with it: its seam and level described a different
   * transcript, and reusing them would rewrite this seed's prefix for no
   * reason (Q10).
   */
  markNativeEmpty(): void {
    this.nativeHasHistoryValue = false;
    this.renderMemoryValue = undefined;
    // The old native session is gone, so "the bytes I last sent" no longer
    // describe anything it holds. The next seed has no comparable predecessor.
    this.seedHashValue = null;
  }

  /**
   * Whether the native session must be rebuilt before this preamble can take
   * effect: it natively holds a different prompt (a turn cannot displace it,
   * measured 2026-12-22), or it resumed still holding one while the current
   * agent provided none. The language model asks only this; the held hash
   * stays private.
   */
  preambleSwitchPending(preamble: string): boolean {
    const current = preamble.trim();
    return (
      (this.nativePreambleHash !== "" &&
        this.nativePreambleHash !== (current.length > 0 ? sha256(current) : "")) ||
      (this.restoredUndeliveredPreamble && current.length === 0)
    );
  }

  /**
   * The session-state half of `HistoryInput`, snapshotted before a rebuild
   * this step may trigger replaces this session: the rebuilt session's own
   * flags would erase the cause (Muse compaction, pressure, agent switch)
   * the seed must be named after. A native checkpoint can preserve history,
   * but cannot displace a previous agent's held instructions.
   */
  historyState(
    preamble: string,
  ): Pick<
    HistoryInput,
    "nativeHasHistory" | "resumed" | "resumeFallback" | "compactionPending" | "pressure" | "agentSwitch"
  > {
    const checkpoint = this.nativeCheckpointValue;
    return {
      nativeHasHistory: this.nativeHasHistoryValue,
      resumed: this.resumed,
      resumeFallback: this.resumeFallback,
      compactionPending: checkpoint ? false : this.compactionPendingValue,
      pressure: checkpoint ? false : this.pressureReseed,
      agentSwitch: this.preambleSwitchPending(preamble),
    };
  }

  /**
   * The text to prepend to the next turn for `preamble`, without moving state:
   * the preamble itself when it changed, the clearance notice when a delivered
   * preamble is replaced by an empty one, or "" when nothing is owed. Pure, so
   * an admission check can price it exactly. An empty value counts while a
   * clearance notice is still owed in a turn — until the notice travels. That
   * is narrower than `deliveredPreambleNonEmpty` (what the native session is
   * known to hold, persisted across restarts), which stays true after the
   * notice travels under a natively-held prompt. Clearing one that never
   * arrived is a no-op.
   */
  pendingPreambleText(preamble: string): string {
    if (preamble.length === 0) {
      const clearanceOwed =
        this.restoredUndeliveredPreamble ||
        (this.preamble.length > 0 && (this.preambleSent || this.nativePreambleHash !== ""));
      return clearanceOwed ? PREAMBLE_CLEARED_NOTICE : "";
    }
    return this.preamble === preamble && (this.preambleSent || this.nativePreambleHash !== "")
      ? ""
      : preamble;
  }

  /**
   * Mark `preamble` as delivered and return its prepend text (see
   * `pendingPreambleText`). An empty preamble that clears a delivered one
   * records the clearance, so neither the notice nor the old preamble is
   * ever sent twice. The native hash does not move: a natively-held prompt
   * is displaced by a rebuild or a resume, never by a turn. Lane note
   * (measured 2026-12-22, see `evidence/measurements.md`): on the flattened
   * lane the latest value wins here; on the native lane a changed value does
   * not displace the held prompt — the language model rebuilds on the change
   * (`preambleSwitchPending`), so consuming one here is a deferred step.
   */
  consumePreamble(preamble: string): string {
    const text = this.pendingPreambleText(preamble);
    if (text.length === 0) return "";
    this.preamble = preamble;
    this.preambleSent = true;
    // Whatever travels now settles what a restart left owed.
    this.restoredUndeliveredPreamble = false;
    return text;
  }

  /**
   * The resumed native session holds a preamble this process never received,
   * and the current agent provided none. A rebuild is owed at the next idle
   * user turn (see `preambleSwitchPending`).
   */
  restoreUndeliveredPreamble(): void {
    this.restoredUndeliveredPreamble = true;
  }

  /**
   * Whether a non-empty preamble has been delivered to the native session
   * (held natively, sent in a turn, or restored-undelivered): whether a
   * future empty preamble owes a clearance. This boolean is all that is
   * persisted across a restart.
   *
   * ponytail: boolean instead of the preamble hash. The hash also suppressed
   * a redundant resend on the flattened lane after a restart; without it that
   * lane resends once per restart. Add the hash back only if that token cost
   * measurably matters.
   */
  get deliveredPreambleNonEmpty(): boolean {
    return (
      this.restoredUndeliveredPreamble ||
      this.nativePreambleHash !== "" ||
      (this.preambleSent && this.preamble.length > 0)
    );
  }

  constructor(
    openCodeSessionId: string,
    muse: LanguageSession,
    private readonly toolsRef: { current: ToolDefinition[] } = { current: [] },
    developerPrompt = "",
    /** A resumed native session already holds the history this prompt repeats. */
    nativeHasHistory = false,
    /**
     * Whether the host is verified to honor `config.developerPrompt`. Unknown
     * is treated as false: sending the preamble twice is recoverable, losing
     * the agent role and instructions is not.
     */
    nativeDeveloperPrompt = developerPrompt.trim().length > 0,
    private readonly strictContainment = false,
    /**
     * The durable record of logical tool calls. Absent when journaling is not
     * configured (direct constructions, the fake harness without a store);
     * every journal write is then skipped and the in-memory park is the only
     * state, exactly as before.
     */
    private readonly journal?: Journal,
  ) {
    this.openCodeSessionId = openCodeSessionId;
    this.nativeHasHistoryValue = nativeHasHistory;
    this.muse = muse;
    this.model = muse.info.model;
    this.openedTools = toolFingerprint(toolsRef.current);
    this.preamble = developerPrompt.trim();
    this.nativePreambleHash =
      nativeDeveloperPrompt && this.preamble.length > 0 ? sha256(this.preamble) : "";
    void this.pump();
  }

  /**
   * Called when a turn finishes in a way that says something about the login:
   * `null` for a completed turn, the classified failure for a failed one.
   * Interrupted, cancelled, and unclassified failures are skipped — half a turn
   * is not evidence. The plugin listens to notice a login that expired without
   * a restart. An observer that throws must not disturb the stream, so the call
   * site guards it.
   */
  onTurnTerminal: ((failure: HarnessFailure | null) => void) | undefined;

  /**
   * Offer this step's tools to the bridge. Each OpenCode session has its own
   * agent and therefore its own tool set; a shared list would serve one
   * session's tools to another.
   */
  setTools(tools: ReadonlyArray<ToolDefinition>): void {
    this.toolsRef.current = [...tools];
  }

  // The bridge checks current permissions on every call. Muse itself caches
  // the definitions it saw on open, even if a continuation changed the list.
  needsToolRefresh(tools: readonly ToolDefinition[]): boolean {
    return !this.hasActiveTurn && !this.pendingCount() && this.openedTools !== toolFingerprint(tools);
  }

  get promptLength(): number {
    return this.lastPromptLength;
  }

  set promptLength(value: number) {
    this.lastPromptLength = value;
  }

  /** Visible user/assistant fingerprints the native session has already seen. */
  get transcriptFingerprints(): readonly string[] {
    return this.transcript;
  }

  setTranscriptFingerprints(fingerprints: readonly string[]): void {
    this.transcript = [...fingerprints];
  }

  /**
   * The seam and level the last full seed chose. Reusing it keeps the cached
   * prefix stable across reseeds; a rebuilt native session starts from none,
   * which is right because its cache is gone too.
   */
  get renderMemory(): RenderMemory | undefined {
    return this.renderMemoryValue;
  }

  set renderMemory(value: RenderMemory | undefined) {
    this.renderMemoryValue = value;
  }

  /**
   * The render identity of the last transcript this session delivered, or null
   * when it delivered none (or was rebuilt). Comparing it with the next one
   * answers "did the seed material change", which is the only question a hash
   * can answer; it is not a provider cache-hit predictor.
   */
  get seedHash(): string | null {
    return this.seedHashValue;
  }

  set seedHash(value: string | null) {
    this.seedHashValue = value;
  }

  /** Compaction summaries this session produced, for rewrite detection. */
  get compactionFingerprints(): readonly string[] {
    return this.compactions;
  }

  setCompactionFingerprints(fingerprints: readonly string[]): void {
    this.compactions = [...fingerprints];
  }

  get hasActiveTurn(): boolean {
    return this.turnActive;
  }

  /**
   * Muse rewrote its own history and opencode has not been reseeded yet. The
   * flag deliberately survives the turn that saw the compaction: that turn may
   * continue on the summary, but the next user turn must be rebuilt.
   */
  get compactionPending(): boolean {
    return this.compactionPendingValue;
  }

  /** The compaction that set `compactionPending`, for the ledger. */
  get lastCompaction(): HistoryCompactedEvent | null {
    return this.lastCompactionValue;
  }

  /** Clear the pending flag once a user turn has acted on it. */
  consumeCompaction(): void {
    this.compactionPendingValue = false;
  }

  /**
   * The current history is the native window this plugin supplied. Pressure
   * and Muse-compaction rebuilds are suppressed: rebuilding would close the
   * session that already holds the history and reseed from a prompt that no
   * longer contains it.
   */
  get nativeCheckpoint(): boolean {
    return this.nativeCheckpointValue;
  }

  /**
   * The native window is now the history. A compaction rewrote the transcript
   * the cached seam was chosen for, so the next seed picks a fresh one (Q10).
   */
  markNativeCheckpoint(): void {
    this.nativeCheckpointValue = true;
    this.renderMemoryValue = undefined;
  }

  /**
   * True when the native window is at or past the reseed threshold. Pressure
   * is a pre-emption: it catches the case where Muse compacts without an item
   * the adapter can see.
   */
  get pressureReseed(): boolean {
    const usage = this.muse.contextUsage;
    if (!usage) return false;
    if (usage.pressure !== "normal") return true;
    if (usage.windowTokens === undefined || usage.windowTokens <= 0) return false;
    return usage.usedTokens / usage.windowTokens >= 0.9;
  }

  /** A stored native id existed, but the resume was refused and started fresh. */
  get resumeFallback(): boolean {
    return this.muse.resumeOutcome === "resume_fallback";
  }

  /** The native session was successfully resumed, so it already holds history. */
  get resumed(): boolean {
    return this.muse.resumeOutcome === "resumed";
  }

  /** Host turn id of the running turn, for `turn/steer` and `turn/interrupt`. */
  get activeTurnId(): string | null {
    return this.currentTurnId;
  }

  setActiveTurn(value: boolean, turnId?: string): void {
    // A terminal can arrive before the acknowledgement of the same start.
    if (value && turnId === this.lastTerminalId) return;
    // A new turn starts a new tool-call count.
    if (value && !this.turnActive) this.turnToolCalls = 0;
    if (!value) this.turnEnds++;
    this.turnActive = value;
    this.currentTurnId = value ? (turnId ?? null) : null;
  }

  /**
   * Switch the standing model. A no-op when the session already uses it, so a
   * step never pays for a redundant host command.
   */
  async setModel(model: string, signal?: AbortSignal): Promise<void> {
    if (this.switching) throw new Error("Muse model switch still pending");
    if (this.model === model) return;
    // Cancelling the wait cannot undo a model change already sent to Muse.
    // Keep the old model unavailable until its replacement has settled.
    this.switching = true;
    const update = async () => {
      try {
        await this.muse.setModel(model);
        this.model = model;
      } finally {
        this.switching = false;
      }
    };
    await bounded(update(), this.muse.ackDeadlineMs ?? DEFAULT_ACK_DEADLINE_MS, signal, "session/setModel");
  }

  private switching = false;

  pendingCount(): number {
    return this.pending.size;
  }

  /** Subscribe the session's event stream once and pump it into the current step. */
  private async pump(): Promise<void> {
    try {
      for await (const event of this.muse.subscribe()) {
        if (this.closed) return;
        for (const part of this.converter.convert(event)) this.enqueue(part);
        if (event.type === "session.error" && event.error.code === "containment_breach") {
          // Warn mode records the breach and lets the turn continue; strict
          // mode turns it into the step's failure.
          if (this.strictContainment) {
            this.terminalError = new Error(event.error.message);
            if (this.currentTurnId !== null) {
              void this.muse.interruptTurn({ turnId: this.currentTurnId });
            }
          }
        }
        if (event.type === "history.compacted") {
          this.compactionPendingValue = true;
          this.lastCompactionValue = event;
          this.recordHistory("compaction", "muse_compaction", {
            ...(event.tokensBefore === undefined ? {} : { tokensBefore: event.tokensBefore }),
            ...(event.tokensAfter === undefined ? {} : { tokensAfter: event.tokensAfter }),
            ...(event.trigger === undefined ? {} : { trigger: event.trigger }),
            ...(event.strategy === undefined ? {} : { strategy: event.strategy }),
            ...(event.outcome === undefined ? {} : { outcome: event.outcome }),
          });
        }
        if (event.type === "turn.terminal") {
          // Resolve identity before the step settles: the row is written by
          // `endStep`, and the model must belong to the turn that just ended.
          this.stepServedModel = this.muse.servedModelForTurn(
            event.turn.nativeRef.id ?? event.turn.id,
          );
          this.lastTerminalId = event.turn.id;
          this.setActiveTurn(false);
          if (event.turn.status === "failed") {
            this.terminalError = new Error(event.failure?.message ?? "Muse turn failed");
          }
          this.mergeUsage(event.turn.tokenUsage as Usage | undefined);
          // Only a finished or refused turn says something about the login. An
          // interrupted or cancelled turn is not evidence either way, and a
          // failed turn without a classified failure proves nothing.
          if (event.turn.status === "completed" || (event.turn.status === "failed" && event.failure !== null)) {
            try {
              this.onTurnTerminal?.(event.failure ?? null);
            } catch {
              // Observation is advisory: a listener must never cost the turn.
            }
          }
          if (this.pending.size > 0) {
            // The turn ended before its tool calls were answered; they can
            // never be. Reject them so the bridge does not wait forever.
            this.clearPending(new Error("Turn ended before the tool result arrived"));
          }
          // The step always settles here. Skipping the finish when calls are
          // pending leaves the stream open, and the next step hangs.
          this.endStep("stop");
        }
      }
    } catch {
      // The session stream ended; nothing to pump.
    }
  }

  private mergeUsage(usage: Usage | undefined): void {
    if (!usage) return;
    for (const [key, value] of Object.entries(usage)) {
      // The turn's cost flag arrives as a boolean, which the numeric merge
      // below would drop. Preserve it as a 1, never unset by a later false.
      if (key === "costPartial") {
        if ((value as unknown) === true) this.stepUsage.costPartial = 1;
        continue;
      }
      if (typeof value === "number" && Number.isFinite(value)) {
        this.stepUsage[key] = (this.stepUsage[key] ?? 0) + value;
      }
    }
  }

  private enqueue(part: LanguageModelV3StreamPart): boolean {
    if (this.controller) {
      try {
        this.controller.enqueue(part);
        if (part.type === "tool-call") this.handedOffCalls.add(part.toolCallId);
        return true;
      } catch {
        // The controller closed between the check and the enqueue.
      }
    }
    if (this.queue.length >= 10_000) return false;
    if (part.type === "tool-call") {
      const tool = this.toolsRef.current.find(t => t.name === part.toolName);
      this.buffered.set(part, {
        pending: this.pending.get(part.toolCallId), definition: tool && toolFingerprint([tool]),
        turn: this.currentTurnId, ends: this.turnEnds,
      });
    }
    this.queue.push(part);
    return true;
  }

  private unavailable(): string | undefined {
    if (this.closed) return "the session was closed";
    if (this.muse.hostExited) return "the host exited";
    if (this.muse.hostEnding) return "the host is closing";
  }

  private withdraw(id: string, reason: string): void {
    this.rejectPending(id, new Error(`Tool request withdrawn: ${reason}. It did not run.`));
  }

  rejectPending(id: string, error: Error): void {
    const pending = this.pending.get(id);
    this.pending.delete(id);
    this.handedOffCalls.delete(id);
    this.journalCalls.delete(id); // No tool result to record as DONE.
    pending?.reject(error);
  }

  private staleReason(part: Extract<LanguageModelV3StreamPart, { type: "tool-call" }>): string | undefined {
    const unavailable = this.unavailable();
    if (unavailable) return unavailable;
    const saved = this.buffered.get(part);
    if (!saved?.pending || saved.pending !== this.pending.get(part.toolCallId) || saved.pending.name !== part.toolName) {
      return "cancelled before delivery";
    }
    if (saved.ends !== this.turnEnds || (saved.turn !== null && saved.turn !== this.currentTurnId)) {
      return "turn ended before delivery";
    }
    const tool = this.toolsRef.current.find(t => t.name === part.toolName);
    if (!tool) return "tool no longer offered";
    if (saved.definition !== toolFingerprint([tool])) return "tool definition changed";
  }

  /**
   * Attach a new step's stream, flushing anything buffered while detached.
   *
   * A buffered finish means the step it belonged to already ended, so the new
   * stream closes right after it. With no turn running there is nothing to
   * wait for either: the step settles at once instead of hanging.
   */
  attach(controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>): void {
    this.controller = controller;
    this.stepEnded = false;
    const queue = this.queue;
    this.queue = [];
    let finished = false, delivered = false, withdrawn = false;
    for (let part of queue) {
      try {
        if (part.type === "tool-call") {
          const reason = this.staleReason(part);
          if (reason) {
            if (this.buffered.get(part)?.pending === this.pending.get(part.toolCallId)) {
              this.withdraw(part.toolCallId, reason);
            }
            // An empty step makes OpenCode ask for another continuation.
            const id = `withdrawn-${part.toolCallId}`;
            controller.enqueue({ type: "text-start", id });
            controller.enqueue({ type: "text-delta", id, delta: `${part.toolName} was not delivered and not run: ${reason}.\n` });
            controller.enqueue({ type: "text-end", id });
            withdrawn = true;
            continue;
          }
          delivered = true;
        }
        if (part.type === "finish" && part.finishReason.unified === "tool-calls" && withdrawn && !delivered) {
          part = { ...part, finishReason: { unified: "stop", raw: "stop" } };
        }
        controller.enqueue(part);
      } catch {
        this.controller = null;
        return;
      }
      if (part.type === "finish") finished = true;
      if (part.type === "tool-call") this.handedOffCalls.add(part.toolCallId);
    }
    if (withdrawn && !delivered && this.parkTimer) {
      clearTimeout(this.parkTimer);
      this.parkTimer = null;
    }
    if (!finished && this.turnActive && !this.unavailable()) return;
    this.controller = null;
    if (!finished) {
      // A terminal that landed between steps merged usage but skipped its
      // finish; report it here instead of dropping it.
      const usage = this.stepUsage;
      this.stepUsage = {};
      const error = this.terminalError;
      this.terminalError = null;
      try {
        if (error) controller.enqueue({ type: "error", error });
        controller.enqueue({
          type: "finish",
          finishReason: error
            ? { unified: "error", raw: "error" }
            : { unified: "stop", raw: "stop" },
          usage: toAIUsage(usage),
        });
      } catch {
        // Already closed.
      }
    }
    try {
      controller.close();
    } catch {
      // Already closed.
    }
  }

  detach(): void {
    this.controller = null;
  }

  /**
   * Stop the active turn because OpenCode cancelled the step.
   *
   * A turn still generating is interrupted natively, and the buffered parts
   * are dropped so a stale finish cannot reach the next step. A turn parked on
   * a tool call would otherwise wait forever, because OpenCode discards the
   * step that owed the result; its call is rejected and the turn is stopped.
   */
  async interrupt(): Promise<void> {
    if (!this.turnActive) return;
    const turnId = this.currentTurnId;
    this.setActiveTurn(false);
    this.stepAborted = true;
    this.queue = [];
    // A parked turn has a `tools/call` waiting on the bridge. If the step is
    // cancelled, OpenCode will never send that result, so reject it here and
    // interrupt the native turn; otherwise the session stays parked with a
    // turn OpenCode no longer knows about.
    if (this.pending.size > 0) {
      this.clearPending(new Error("Step cancelled before the tool result arrived"));
    }
    if (turnId !== null) {
      try {
        await this.muse.interruptTurn({ turnId });
      } catch {
        // The turn may already be over.
      }
    }
  }

  /** Why the most recent step seeded the native session. */
  get lastSeedReason(): string {
    return this.stepReason;
  }

  /** What the most recent step sent, for tests and diagnostics. */
  get lastStepStats(): StepStats {
    return this.stepStats;
  }

  /** Begin this step's ledger accounting; called once per `doStream`. */
  beginStep(seed: "delta" | "full", reason = "same", stats: StepStats = {
    renderedChars: 0,
    promptMessages: 0,
    toolBlocks: 0,
    truncated: false,
    hostFingerprint: null,
  }): void {
    this.stepNumber += 1;
    this.stepSeed = seed;
    this.stepReason = reason;
    this.stepStats = stats;
    this.stepStartedAt = Date.now();
    this.stepServedModel = null;
  }

  /** Record a compaction or reseed explanation beside the turn rows. */
  recordHistory(
    event: HistoryRow["event"],
    reason: string,
    extra: Omit<HistoryRow, "type" | "ts" | "sessionID" | "event" | "reason"> = {},
  ): void {
    void appendLedgerRow({
      type: "history",
      ts: new Date().toISOString(),
      sessionID: this.openCodeSessionId,
      event,
      reason,
      ...extra,
    });
  }

  /**
   * Emit a tool call to OpenCode and park the step.
   *
   * The journal `INTENT` is written and fsynced before the part is enqueued:
   * that is the last moment this process controls, and a failed write must
   * refuse the dispatch rather than leave an unrecorded call in flight. The
   * `ARMED` mark follows the enqueue; its failure cannot undo the dispatch and
   * leaves the call `INTENT`, which is still unresolved and therefore unknown.
   */
  emitToolCall(call: { toolCallId: string; toolName: string; input: unknown }): void {
    const unavailable = this.unavailable();
    if (unavailable) return this.withdraw(call.toolCallId, unavailable);
    let record: JournalCall | undefined;
    if (this.journal) {
      try {
        record = this.journal.intent({
          toolCallId: call.toolCallId,
          tool: call.toolName,
          input: call.input,
          turn: this.currentTurnId,
        });
      } catch (error) {
        // The bridge parks the call before it reaches this seam. A refused
        // dispatch must not leave that promise parked with no part to answer.
        this.pending.delete(call.toolCallId);
        throw error;
      }
    }
    this.turnToolCalls += 1;
    const queued = this.enqueue({
      type: "tool-call",
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      input: typeof call.input === "string" ? call.input : JSON.stringify(call.input),
    });
    if (!queued) return this.withdraw(call.toolCallId, "the stream buffer was full");
    if (record) {
      const list = this.journalCalls.get(call.toolCallId);
      if (list === undefined) this.journalCalls.set(call.toolCallId, [record]);
      else list.push(record);
      try {
        this.journal?.armed(record);
      } catch {
        // The part is already handed off. The INTENT row remains, so the call
        // is unresolved — the honest state — instead of a failed dispatch.
      }
    }
    this.schedulePark();
  }

  private schedulePark(): void {
    if (this.parkTimer) clearTimeout(this.parkTimer);
    // A short debounce collects tool calls Muse issued in parallel.
    this.parkTimer = setTimeout(() => {
      this.parkTimer = null;
      this.endStep("tool-calls");
    }, 50);
    this.parkTimer.unref?.();
  }

  /** End the current step. */
  endStep(finishReason: "stop" | "tool-calls"): void {
    // A step ends once. A park and a terminal can both land on the same step
    // when a turn stops right after issuing a tool call.
    if (this.stepEnded) return;
    this.stepEnded = true;
    if (this.parkTimer) {
      clearTimeout(this.parkTimer);
      this.parkTimer = null;
    }
    const controller = this.controller;
    if (this.stepAborted) {
      // The step was cancelled: a finish for it would be a stray part in the
      // next step's stream. Close the controller we already detached instead.
      this.stepAborted = false;
      this.controller = null;
      if (controller) {
        try {
          controller.close();
        } catch {
          // Already closed.
        }
      }
      return;
    }
    // The terminal parts belong to this step's controller. Detaching first
    // would park the finish in the queue, and the next step would open with a
    // foreign finish and settle immediately, ending OpenCode's agent loop.
    for (const part of this.converter.closeBlocks()) this.enqueue(part);
    const usage = this.stepUsage;
    this.stepUsage = {};
    this.recordUsage(usage);
    const error = this.terminalError;
    this.terminalError = null;
    if (error) this.enqueue({ type: "error", error });
    this.enqueue({
      type: "finish",
      finishReason: error
        ? { unified: "error", raw: "error" }
        : finishReason === "tool-calls"
        ? { unified: "tool-calls", raw: "tool_use" }
        : { unified: "stop", raw: "stop" },
      usage: toAIUsage(usage),
    });
    this.controller = null;
    if (controller) {
      try {
        controller.close();
      } catch {
        // Already closed.
      }
    }
  }

  /** Append this step's token counts to the local ledger, best effort. */
  private recordUsage(usage: Usage): void {
    // Muse reports token usage at the turn terminal. A step that parked on a
    // tool call ends before that, so it has no numbers; logging it as a zero
    // row would drag the input percentiles down and inflate the turn count.
    if (Object.keys(usage).length === 0) return;
    const at = new Date();
    void appendUsage({
      ts: at.toISOString(),
      sessionID: this.openCodeSessionId,
      step: this.stepNumber,
      kind: "primary",
      model: this.model ?? this.muse.info.model ?? "unknown",
      // Billed sums, not context high-water marks: a tool loop sends several
      // prompts in one turn and each one is billed. The ledger's percentiles
      // are about cost, so they must see the sum.
      input: usage.billedPromptTokens ?? usage.inputTokens ?? 0,
      cached: usage.billedCacheRead ?? usage.cachedInputTokens ?? 0,
      cacheWrite: usage.billedCacheWrite ?? usage.cacheWriteTokens ?? 0,
      output: usage.billedOutput ?? usage.outputTokens ?? 0,
      toolCalls: this.turnToolCalls,
      wallMs: this.stepStartedAt === 0 ? 0 : Math.max(0, at.getTime() - this.stepStartedAt),
      ...(this.stepStats.admitMs === undefined ? {} : { admitMs: this.stepStats.admitMs }),
      seed: this.stepSeed,
      seedReason: this.stepReason,
      renderedChars: this.stepStats.renderedChars,
      promptMessages: this.stepStats.promptMessages,
      toolBlocks: this.stepStats.toolBlocks,
      truncated: this.stepStats.truncated,
      ...(this.stepStats.truncationKind === undefined
        ? {}
        : { truncationKind: this.stepStats.truncationKind }),
      ...(this.stepStats.markers === undefined ? {} : { markers: this.stepStats.markers }),
      ...(this.stepStats.charsOmitted === undefined ? {} : { charsOmitted: this.stepStats.charsOmitted }),
      ...(this.stepStats.omittedBodyChars === undefined
        ? {}
        : { omittedBodyChars: this.stepStats.omittedBodyChars }),
      ...(this.stepStats.blocksDropped === undefined ? {} : { blocksDropped: this.stepStats.blocksDropped }),
      ...(this.stepStats.headerRewrites === undefined
        ? {}
        : { headerRewrites: this.stepStats.headerRewrites }),
      ...(this.stepStats.imageCount === undefined ? {} : { imageCount: this.stepStats.imageCount }),
      ...(this.stepStats.imageBytes === undefined ? {} : { imageBytes: this.stepStats.imageBytes }),
      ...(this.stepStats.budgetBasis === undefined ? {} : { budgetBasis: this.stepStats.budgetBasis }),
      ...(this.stepStats.basis === undefined ? {} : { basis: this.stepStats.basis }),
      ...(this.stepStats.estimatedInputTokens === undefined
        ? {}
        : { estimatedInputTokens: this.stepStats.estimatedInputTokens }),
      ...(this.stepStats.usedTokens === undefined ? {} : { usedTokens: this.stepStats.usedTokens }),
      ...(this.stepStats.level === undefined ? {} : { level: this.stepStats.level }),
      ...(this.stepStats.actions === undefined ? {} : { actions: this.stepStats.actions }),
      ...(this.stepStats.auditOk === undefined ? {} : { auditOk: this.stepStats.auditOk }),
      ...(this.stepStats.turnsOmitted === undefined
        ? {}
        : { turnsOmitted: this.stepStats.turnsOmitted }),
      ...(this.stepStats.seamMoved === undefined ? {} : { seamMoved: this.stepStats.seamMoved }),
      ...(this.stepStats.budgetUnachievable === undefined
        ? {}
        : { budgetUnachievable: this.stepStats.budgetUnachievable }),
      ...(this.stepStats.systemHash === undefined ? {} : { systemHash: this.stepStats.systemHash }),
      ...(this.stepStats.preambleHash === undefined ? {} : { preambleHash: this.stepStats.preambleHash }),
      ...(this.stepStats.seedHash === undefined ? {} : { seedHash: this.stepStats.seedHash }),
      ...(this.stepStats.seedBodyChars === undefined
        ? {}
        : { seedBodyChars: this.stepStats.seedBodyChars }),
      ...(this.stepStats.renderedCharsIncludesSchemas === undefined
        ? {}
        : { renderedCharsIncludesSchemas: this.stepStats.renderedCharsIncludesSchemas }),
      ...(this.stepStats.endpointShape === undefined
        ? {}
        : { endpointShape: this.stepStats.endpointShape }),
      ...(this.stepStats.hostedTool === undefined ? {} : { hostedTool: this.stepStats.hostedTool }),
      ...(this.stepStats.seedChanged === undefined ? {} : { seedChanged: this.stepStats.seedChanged }),
      ...(this.stepStats.seedBasis === undefined ? {} : { seedBasis: this.stepStats.seedBasis }),
      ...(this.stepStats.divergedAt === undefined ? {} : { divergedAt: this.stepStats.divergedAt }),
      ...(this.stepStats.prefixKey === undefined
        ? {}
        : {
            prefixKey: {
              ...this.stepStats.prefixKey,
              // The prefix is built before the turn runs, so the served
              // identity is only knowable once this step's own completion has
              // reported it. Unknown stays null; the alias is never a fallback.
              modelServed: this.stepServedModel,
            },
          }),
      hostFingerprint: this.stepStats.hostFingerprint,
      // Read-and-reset here, not at `beginStep`: a parked step writes no row, so
      // its fills belong to the next row that is. A row can therefore cover
      // more than one step, and each fill is still counted exactly once.
      ...this.converter.takeTextStats(),
      nativeSessionId: this.muse.nativeSessionId,
      ...(usage.costUsd === undefined ? {} : { costUsd: usage.costUsd }),
      ...(usage.costPartial === undefined ? {} : { costPartial: usage.costPartial > 0 }),
    });
  }

  /** Is this provider call id parked in this process right now? */
  isPending(toolCallId: string): boolean {
    return this.pending.has(toolCallId);
  }

  /**
   * Resolve a parked tool call from an OpenCode tool result.
   *
   * `DONE` is written before the promise resolves, keyed by the minted journal
   * id rather than the provider id. A journal failure therefore surfaces and
   * leaves the call unresolved instead of pretending the result was recorded.
   * Two logins of the same provider id are ambiguous: no row is closed.
   */
  resolvePending(toolCallId: string, result: HarnessToolResult): void {
    const pending = this.pending.get(toolCallId);
    if (!pending) return;
    const records = this.journalCalls.get(toolCallId) ?? [];
    const record = records.length === 1 ? records[0] : undefined;
    if (record !== undefined && this.journal) this.journal.done(record);
    this.journalCalls.delete(toolCallId);
    this.pending.delete(toolCallId);
    this.handedOffCalls.delete(toolCallId);
    pending.resolve(result);
  }

  /** Reject every parked call; used when the session ends or errors. */
  clearPending(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.handedOffCalls.clear();
    // A rejected call has no result, so its journal row stays unresolved.
    this.journalCalls.clear();
  }

  /**
   * Parked calls already handed to a step (see `handedOffCalls`). Checked by
   * `doStream` after the step's results are resolved: anything left here was
   * handed off by an earlier step whose result this step does not carry, so
   * the native turn is parked on a result that will never arrive.
   */
  unresolvedHandedOff(): string[] {
    return [...this.pending.keys()].filter((id) => this.handedOffCalls.has(id));
  }

  /**
   * Reject only parked calls already handed to a step (see
   * `handedOffCalls`). Calls still queued keep their place for the next
   * step: closing a turn must not rewrite what no step has seen yet.
   */
  rejectHandedOff(error: Error): void {
    for (const id of this.unresolvedHandedOff()) this.rejectPending(id, error);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.parkTimer) clearTimeout(this.parkTimer);
    this.clearPending(new Error("Session closed"));
    if (this.controller) {
      this.terminalError = new Error("Muse session closed during the step");
      this.endStep("stop");
    }
    await this.muse.close();
  }
}

/**
 * The registry owns every live session and the adapter that serves them.
 */
function parseFingerprints(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((value) => typeof value === "string")
      ? parsed
      : [];
  } catch {
    return [];
  }
}

/**
 * The registry owns every live session and the adapter that serves them.
 */
export class MuseSessionRegistry {
  private readonly sessions = new Map<string, LiveSession>();
  private readonly compactionBySession = new Map<string, string[]>();
  /** Sessions whose next primary request is the checkpoint the hook supplied. */
  private readonly nativeCompactions = new Map<string, NativeCompactionMarker>();
  /** Tail of the in-flight `get` per opencode id, so one key opens once. */
  private readonly getChains = new Map<string, Promise<unknown>>();
  private readonly journals = new Map<string, Journal>();
  private readonly adapter: LanguageAdapter;
  private readonly store: SessionStore | undefined;
  private readonly journalFactory: ((sessionID: string) => Journal | undefined) | undefined;
  private hostFingerprintValue: string | null = null;
  private promptDeliveryValue: PromptDelivery = "unknown";
  private containmentModeValue: "strict" | "warn" | "off" = "warn";
  private turnObserverValue: ((failure: HarnessFailure | null) => void) | undefined;
  private uses = 0;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  private retiring: Promise<void> | undefined;
  private readonly lifetime = new AbortController();
  private readonly rebuild = new Set<string>();

  constructor(
    adapter: LanguageAdapter,
    store?: SessionStore,
    /**
     * Overrides the journal backend (tests inject an in-memory one). The
     * default is on only when the durable session store exists — the plugin's
     * production wiring — and off under `NODE_ENV=test`, matching the ledger's
     * rule that an offline test must not write durable state.
     */
    journalFactory?: (sessionID: string) => Journal | undefined,
    private readonly idleMs = 10 * 60_000,
  ) {
    this.adapter = adapter;
    this.store = store;
    this.journalFactory =
      journalFactory ??
      (store === undefined || process.env.NODE_ENV === "test"
        ? undefined
        : (sessionID: string) => openJournal(sessionID));
  }

  /** Hold the host through admission and through a utility turn's entire lifetime. */
  async withHost<T>(work: () => Promise<T>): Promise<T> {
    this.uses++;
    clearTimeout(this.idleTimer);
    try {
      await this.retiring;
      this.lifetime.signal.throwIfAborted();
      return await work();
    } finally {
      this.uses--;
      this.armIdle();
    }
  }

  private armIdle(): void {
    if (this.lifetime.signal.aborted || this.retiring || this.uses || !this.adapter.close) return;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.lifetime.signal.aborted || this.uses) return;
      if (this.getChains.size || [...this.sessions.values()].some(s => s.hasActiveTurn || s.pendingCount())) {
        this.armIdle();
        return;
      }
      this.retiring = this.retire().catch(error => {
        console.warn("[opencode-muse] idle close failed:", error);
      }).finally(() => { this.retiring = undefined; });
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  private async retire(): Promise<void> {
    const sessions = [...this.sessions.values()];
    for (const [id, live] of this.sessions) {
      if (!live.nativeCheckpoint && (live.compactionPending || live.pressureReseed)) this.rebuild.add(id);
    }
    this.sessions.clear();
    this.journals.clear();
    this.compactionBySession.clear();
    // A wedged host cannot acknowledge session/leave. Close the transport
    // first, using the SDK's bounded shutdown, then release local bridges.
    try {
      await this.adapter.close?.();
    } finally {
      await Promise.allSettled(sessions.map(session => session.close()));
    }
  }

  async shutdown(): Promise<void> {
    this.lifetime.abort(new Error("Muse Location disposed"));
    clearTimeout(this.idleTimer);
    await this.retiring;
    try {
      await (this.adapter.dispose?.() ?? this.adapter.close?.());
    } finally {
      await this.closeAll();
    }
  }

  /** The journal for one OpenCode session, created on first use. */
  journalFor(sessionID: string): Journal | undefined {
    if (this.journalFactory === undefined) return undefined;
    const cached = this.journals.get(sessionID);
    if (cached !== undefined) return cached;
    const journal = this.journalFactory(sessionID);
    if (journal !== undefined) this.journals.set(sessionID, journal);
    return journal;
  }

  /** Record the served schema fingerprint for ledger rows and containment. */
  setHostFingerprint(fingerprint: string | null): void {
    this.hostFingerprintValue = fingerprint;
  }

  get hostFingerprint(): string | null {
    return this.hostFingerprintValue;
  }

  /** The cached probe result for this host; unknown means preamble fallback. */
  setPromptDelivery(delivery: PromptDelivery): void {
    this.promptDeliveryValue = delivery;
  }

  get promptDelivery(): PromptDelivery {
    return this.promptDeliveryValue;
  }

  /** Set once at startup; a containment breach in strict mode fails the turn. */
  setContainmentMode(mode: "strict" | "warn" | "off"): void {
    this.containmentModeValue = mode;
  }

  /**
   * Observe every finished turn, for the login status on the `/connect` row.
   *
   * A turn that fails with `class: "auth"` is the strongest evidence available:
   * it is the login itself refusing, not a probe inferring. Existing sessions
   * are updated too, because a turn may already be running.
   */
  setTurnObserver(observer: (failure: HarnessFailure | null) => void): void {
    this.turnObserverValue = observer;
  }

  /**
   * One tiny throwaway turn that proves `developerPrompt` reached the model.
   * It never touches a user's live session. Callers decide when to spend it.
   */
  async probeDeveloperPrompt(canary: string, model?: string, cwd = process.cwd()): Promise<boolean> {
    const response = await this.runOnce(
      cwd,
      [{ type: "text", text: PROBE_QUESTION }],
      undefined,
      [],
      model,
      probeInstruction(canary),
    );
    return probeSucceeded(response.text, canary);
  }

  /**
   * Persist whether a non-empty preamble was delivered to this session.
   * Best-effort like the transcript map: losing it costs one redundant
   * preamble after the next restart (or, for an agent switched to empty
   * while closed, an owed rebuild missed until the next in-process switch).
   */
  async rememberDeliveredPreamble(sessionID: string, delivered: boolean): Promise<void> {
    await this.store?.set(storeKey(sessionID, ":preamble"), delivered ? "1" : "").catch(() => undefined);
  }

  /**
   * Persist what one admitted step delivered: the transcript fingerprints
   * and whether a non-empty preamble reached the native session, so a
   * restart can tell an agent switched to none while closed (clearance
   * still owed). A restored-undelivered flag reports itself until the
   * clearance travels or the owed rebuild lands, so this cannot erase what
   * is still owed.
   */
  async recordStep(
    sessionID: string,
    live: LiveSession,
    fingerprints: readonly string[],
  ): Promise<void> {
    await this.serial(sessionID, async () => {
      if (this.sessions.get(sessionID) !== live) return;
      live.setTranscriptFingerprints(fingerprints);
      if (!this.store) return;
      // Publish the id last. A replacement interrupted before admission must
      // never leave a resumable empty session paired with the old transcript.
      try {
        await this.store.set(storeKey(sessionID, ":transcript"), JSON.stringify(fingerprints));
        const lane = this.promptDeliveryValue === "pass" ? "native" : "1";
        await this.store.set(storeKey(sessionID, ":preamble"), live.deliveredPreambleNonEmpty ? lane : "");
        await this.store.set(storeKey(sessionID), live.muse.nativeSessionId);
      } catch {
        await this.store.set(storeKey(sessionID), "").catch(() => undefined);
      }
    });
  }

  async rememberTranscript(sessionID: string, fingerprints: readonly string[]): Promise<void> {
    const copy = [...fingerprints];
    this.sessions.get(sessionID)?.setTranscriptFingerprints(copy);
    await this.store?.set(storeKey(sessionID, ":transcript"), JSON.stringify(copy)).catch(() => undefined);
  }

  /** Record a locally produced compaction summary so a rewrite can be named. */
  async recordCompaction(sessionID: string, fingerprint: string): Promise<void> {
    const next = [...(this.compactionBySession.get(sessionID) ?? []), fingerprint].slice(-8);
    this.compactionBySession.set(sessionID, next);
    this.sessions.get(sessionID)?.setCompactionFingerprints(next);
    await this.store?.set(storeKey(sessionID, ":compaction"), JSON.stringify(next)).catch(() => undefined);
  }

  compactionFingerprintsFor(sessionID: string): readonly string[] {
    return this.compactionBySession.get(sessionID) ?? [];
  }

  /** The compaction hook supplied this session's current native window. */
  markNativeCompaction(sessionID: string, marker: NativeCompactionMarker): void {
    this.nativeCompactions.set(sessionID, marker);
  }

  /** Consume the marker once, so a later rewind is not mistaken for it. */
  consumeNativeCompaction(sessionID: string): NativeCompactionMarker | undefined {
    const marker = this.nativeCompactions.get(sessionID);
    this.nativeCompactions.delete(sessionID);
    return marker;
  }

  /**
   * Get or create the live session for an OpenCode session id.
   *
   * A forked OpenCode session has a new id and therefore no stored native id,
   * so it starts a *new* native session: resuming the source's native id would
   * overwrite the source's notification sink, and a server-side fork inherits
   * the source's MCP bridge instead of this session's. Having no stored id is
   * also what tells the caller to seed the whole prompt rather than a delta.
   */
  async get(
    openCodeSessionId: string,
    cwd: string,
    model?: string,
    tools?: ReadonlyArray<ToolDefinition>,
    developerPrompt?: string,
    history?: OpenHistory,
  ): Promise<LiveSession> {
    const signal = history?.signal ? AbortSignal.any([history.signal, this.lifetime.signal]) : this.lifetime.signal;
    return this.serial(openCodeSessionId, () =>
      this.getInner(openCodeSessionId, cwd, signal, model, tools, developerPrompt, history), signal);
  }

  // Keep a late step write from republishing an id during its replacement.
  private async serial<T>(openCodeSessionId: string, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const prev = this.getChains.get(openCodeSessionId);
    const wait = prev && signal ? bounded(prev, DEFAULT_ACK_DEADLINE_MS, signal, "session queue") : prev;
    const run = (wait ?? Promise.resolve()).then(work);
    // A cancelled waiter returns immediately. Its successor must still
    // wait for the original owner before touching the same native session.
    const tail = run.then(
      () => undefined,
      () => prev,
    );
    this.getChains.set(openCodeSessionId, tail);
    void tail.then(() => {
      if (this.getChains.get(openCodeSessionId) === tail) this.getChains.delete(openCodeSessionId);
    });
    return run;
  }

  private async getInner(
    openCodeSessionId: string,
    cwd: string,
    signal: AbortSignal,
    model?: string,
    /**
     * The tools this session's next step offers; the bridge serves them.
     * Omitted for utility requests, which must leave the live list alone.
     */
    tools?: ReadonlyArray<ToolDefinition>,
    /**
     * Agent role and instructions for a session this call creates. An existing
     * session keeps its native prompt; the language model rebuilds it when the
     * current preamble no longer matches (see `evidence/measurements.md`).
     */
    developerPrompt?: string,
    history?: OpenHistory,
  ): Promise<LiveSession> {
    if (this.retiring) await this.retiring;
    signal.throwIfAborted();
    const existing = this.sessions.get(openCodeSessionId);
    const refresh = history?.refresh;
    if ((history?.replace || refresh) && existing !== (history?.replace ?? refresh)) {
      throw new Error("Muse session changed during history replacement");
    }
    if (refresh) {
      if (refresh.hasActiveTurn || refresh.pendingCount()) throw new Error("Muse session became busy during tool refresh");
      this.sessions.delete(openCodeSessionId);
      await refresh.close();
      signal.throwIfAborted();
    } else if (existing && !history?.replace) {
      if (existing.muse.hostExited === true) {
        // Its native session is durable and idle on the host; the stored id is
        // what the reopen resumes. Closing here only releases local state.
        this.sessions.delete(openCodeSessionId);
        void existing.close();
      } else if (existing.muse.hostEnding !== undefined) {
        // The watchdog has failed the turn but is still closing the host. Wait
        // for that ladder before reopening; replacing it early can resume on the
        // old, already-closed connection and fail instead of starting a host.
        this.sessions.delete(openCodeSessionId);
        await existing.muse.hostEnding.catch(() => undefined);
        void existing.close();
      } else {
        if (model !== undefined) await existing.setModel(model, signal);
        signal.throwIfAborted();
        if (tools !== undefined) existing.setTools(tools);
        return existing;
      }
    }

    // Refresh the prompt policy before deciding whether a stored session can resume.
    if (this.adapter.ready) await bounded(this.adapter.ready(), DEFAULT_ACK_DEADLINE_MS, signal, "host startup");
    const key = storeKey(openCodeSessionId);
    let own = refresh?.muse.nativeSessionId ?? ((await this.store?.get(key)) || undefined);
    let transcript = refresh ? [...refresh.transcriptFingerprints] : own ? parseFingerprints(await this.store?.get(`${key}:transcript`)) : [];
    let compactions = refresh ? [...refresh.compactionFingerprints] : own ? parseFingerprints(await this.store?.get(`${key}:compaction`)) : [];
    const stored = own ? await this.store?.get(`${key}:preamble`) : undefined;
    // Check cold rewinds before session/resume. A digest appearing somewhere
    // in a divergent prompt does not prove that the rest of it is unchanged.
    // An idle close between the hook and the next user message must preserve
    // the hook's one-use checkpoint. An older digest alone never qualifies.
    const marker = this.nativeCompactions.get(openCodeSessionId);
    const checkpoint = marker && history?.nativeWindow && compactions.includes(marker.fingerprint) &&
      promptContainsCompactionFingerprint(history.nativeWindow, marker.fingerprint);
    const coldRewrite = own && history?.fingerprints && (
      transcript.length === 0 || (!checkpoint && firstDivergence(transcript, history.fingerprints) !== -1) ||
      (stored && !developerPrompt?.trim()) ||
      (stored === "native" && this.promptDeliveryValue !== "pass")
    );
    const retired = history?.replace?.muse.nativeSessionId ??
      (coldRewrite || (!checkpoint && this.rebuild.has(openCodeSessionId)) ? own : undefined);
    if (retired !== undefined) {
      // stop:true cancels work; the host can still resume a stopped session.
      // Invalidate durably before leave, inside the same per-id open chain.
      await this.store?.set(key, "");
      this.nativeCompactions.delete(openCodeSessionId);
      this.sessions.delete(openCodeSessionId);
      await history?.replace?.close();
      await this.store?.set(`${key}:transcript`, "[]");
      await this.store?.set(`${key}:compaction`, "[]");
      await this.store?.set(`${key}:preamble`, "");
      own = undefined;
      transcript = [];
      compactions = [];
    }

    // The bridge is asked for its tool list during `session/start`, before the
    // LiveSession exists, so the list lives in a box the session later updates
    // instead of on the session itself.
    const toolsRef = { current: tools === undefined ? [] : [...tools] };
    let live: LiveSession | undefined;
    const bridge: HarnessToolBridge = {
      listTools: () => toolsRef.current,
      callTool: async (call) => {
        const current = live;
        if (!current) throw new Error("Session is not ready");
        // The bridge mints a UUID for each call. A per-session counter
        // repeats after restart or replacement while prior results survive.
        const id = `muse_tool_${call.id}`;
        return new Promise<HarnessToolResult>((resolve, reject) => {
          // The opencode-side tool cannot be aborted from here, but the wait
          // can: release the parked call so it does not leak. The caller sees
          // the rejection and sends no result for the cancelled request.
          const onAbort = () => current.rejectPending(id, new Error("Tool call cancelled"));
          const cleanup = () => call.signal?.removeEventListener("abort", onAbort);
          current.pending.set(id, {
            id,
            name: call.name,
            input: call.input,
            resolve: (value) => {
              cleanup();
              resolve(value);
            },
            reject: (error) => {
              cleanup();
              reject(error);
            },
          });
          if (call.signal?.aborted) {
            onAbort();
            return;
          }
          call.signal?.addEventListener("abort", onAbort, { once: true });
          current.emitToolCall({ toolCallId: id, toolName: call.name, input: call.input });
        });
      },
    };

    // Exactly once: a verified host gets the developer prompt natively and no
    // preamble; an unverified host gets the preamble and no duplicate native
    // copy. Unknown is treated as unverified.
    const nativePrompt = decidePromptPolicy(this.promptDeliveryValue).nativeDeveloperPrompt;
    signal.throwIfAborted();
    const muse = await this.adapter.openSession({
      signal,
      sessionId: openCodeSessionId,
      cwd,
      ...(model === undefined ? {} : { model }),
      ...(own !== undefined ? { resumeSessionId: own } : {}),
      ...(!nativePrompt || developerPrompt === undefined || developerPrompt.trim().length === 0
        ? {}
        : { developerPrompt }),
      containment: this.containmentModeValue,
      toolBridge: bridge,
    });
    if (signal.aborted) {
      await muse.close();
      signal.throwIfAborted();
    }
    if (retired !== undefined && (muse.nativeSessionId === retired || muse.resumeOutcome === "resumed")) {
      await muse.close();
      throw new Error("Muse did not start a fresh session for replacement history");
    }
    // A resume carrying a developer prompt replaces the stored one (measured
    // 2026-12-22, three reps: start canary A, resume canary B, answer B), so
    // on the native lane a resumed session holds the current preamble exactly
    // as a fresh one does — no resend in the next turn. The exception is a
    // resume to an empty preamble: blank prompts are never forwarded (see
    // `session.ts`), so the stored prompt survives the restart; the restored flag
    // below marks the clearance owed and the language model rebuilds
    // on it at the next user turn.
    live = new LiveSession(
      openCodeSessionId,
      muse,
      toolsRef,
      developerPrompt,
      own !== undefined,
      nativePrompt,
      this.containmentModeValue === "strict",
      this.journalFor(openCodeSessionId),
    );
    live.onTurnTerminal = failure => {
      this.armIdle();
      this.turnObserverValue?.(failure);
    };
    this.rebuild.delete(openCodeSessionId);
    this.compactionBySession.set(openCodeSessionId, compactions);
    live.setTranscriptFingerprints(transcript);
    live.setCompactionFingerprints(compactions);
    if (refresh?.nativeCheckpoint && live.resumed) live.markNativeCheckpoint();
    // Restore the one bit that matters across a restart: a preamble was
    // delivered, but the current agent provided none, so the clearance is
    // still owed. A fresh native session instead overwrites the flag with
    // what this creation delivered (possibly nothing). An unchanged
    // preamble needs no restore: on the pass lane the resume installs it,
    // on the flattened lane it is resent once (see deliveredPreambleNonEmpty).
    if (muse.resumeOutcome === "resumed") {
      const current = developerPrompt?.trim() ?? "";
      // Older builds stored a hash or "1". Every non-empty value counts.
      if (stored && current.length === 0) {
        live.restoreUndeliveredPreamble();
      }
    } else if (this.store) {
      await this.rememberDeliveredPreamble(openCodeSessionId, live.deliveredPreambleNonEmpty);
    }
    this.sessions.set(openCodeSessionId, live);
    if (this.store && !history) {
      await this.store.set(storeKey(openCodeSessionId), live.muse.nativeSessionId).catch(() => undefined);
    }
    return live;
  }

  peek(openCodeSessionId: string): LiveSession | undefined {
    return this.sessions.get(openCodeSessionId);
  }

  /** Withdraw a failed start without closing a newer session or losing its journal. */
  discard(id: string, live: LiveSession): void {
    if (this.sessions.get(id) === live) this.sessions.delete(id);
    void live.close().catch(() => undefined);
  }

  async close(openCodeSessionId: string): Promise<void> {
    // An open in flight must land before the close looks: a close that ran
    // between the `get`'s check and its set left a live session nobody closes.
    await this.getChains.get(openCodeSessionId);
    const live = this.sessions.get(openCodeSessionId);
    this.nativeCompactions.delete(openCodeSessionId);
    this.compactionBySession.delete(openCodeSessionId);
    this.journals.delete(openCodeSessionId);
    if (!live) return;
    this.sessions.delete(openCodeSessionId);
    await live.close();
  }

  async closeAll(): Promise<void> {
    clearTimeout(this.idleTimer);
    await this.retiring;
    await Promise.all([...this.getChains.values()]);
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    this.compactionBySession.clear();
    this.journals.clear();
    this.rebuild.clear();
    this.nativeCompactions.clear();
    await Promise.all(sessions.map(session => session.close()));
  }

  /**
   * Run a one-off Muse turn that does not touch a live session.
   *
   * Utility prompts (compaction, generate) are offered the chat's tools so the
   * request matches the cached shape; calls are still refused, since the
   * summary prompt must not perform work.
   */
  async runOnce(...args: Parameters<MuseSessionRegistry["runUtility"]>): Promise<{ text: string; usage: Usage }> {
    return this.withHost(() => this.runUtility(...args));
  }

  private async runUtility(
    cwd: string,
    content: Array<{ type: "text"; text: string }>,
    signal?: AbortSignal,
    tools: ToolDefinition[] = [],
    model?: string,
    developerPrompt?: string,
  ): Promise<{ text: string; usage: Usage }> {
    // One-offs aren't in sessions, so closeAll cannot settle their streams.
    signal = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    signal.throwIfAborted();
    // Muse's wildcard toolset cannot resolve an empty bridge (measured live:
    // "invalid run configuration: unknown tool `mcp__opencode__*`"), which
    // broke every tool-less one-off, probe included. Register one inert tool
    // instead; the call handler below refuses every call, so it stays unusable.
    const effectiveTools =
      tools.length > 0
        ? tools
        : [
            {
              name: "noop",
              description: "Placeholder so the bridge toolset is non-empty. Not usable.",
              inputSchema: { type: "object", properties: {} },
            },
          ];
    const session = await this.adapter.openSession({
      sessionId: `oneoff_${randomUUID()}`,
      cwd,
      signal,
      ...(model === undefined ? {} : { model }),
      ...(developerPrompt === undefined ? {} : { developerPrompt }),
      toolBridge: {
        listTools: () => effectiveTools,
        callTool: async (call) => ({
          content: [{ type: "text", text: `Tool ${call.name} is not available for this request.` }],
          isError: true,
        }),
      },
    });
    const events: HarnessEvent[] = [];
    try {
      signal.throwIfAborted();
      await bounded(Promise.all([
        (async () => {
          for await (const event of session.subscribe()) {
            events.push(event);
            if (event.type === "turn.terminal") return;
          }
          throw new Error("Muse utility stream closed without a terminal event");
        })(),
        session.startTurn({
          turnId: `oneoff_turn_${Date.now()}`,
          signal,
          message: { content },
        }),
      ]), 120_000, signal, "one-off turn");
    } finally {
      await session.close();
    }
    let text = "";
    for (const event of events) {
      if (event.type === "message.delta" && event.text) text += event.text;
      if (event.type === "message.completed" && event.message.role === "assistant") {
        text = event.message.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("");
      }
    }
    const terminalEvent = events.find((event) => event.type === "turn.terminal");
    if (terminalEvent?.type === "turn.terminal" && terminalEvent.turn.status === "failed") {
      throw new Error(terminalEvent.failure?.message ?? "Muse turn failed");
    }
    const usage: Usage =
      terminalEvent?.type === "turn.terminal" ? (terminalEvent.turn.tokenUsage as Usage | undefined) ?? {} : {};
    return { text, usage };
  }
}
