import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3FilePart,
  LanguageModelV3FunctionTool,
  LanguageModelV3Prompt,
  LanguageModelV3StreamPart,
  LanguageModelV3StreamResult,
} from "@ai-sdk/provider";
import { HarnessError, type HarnessToolResult } from "./contract/index.js";
import { admissionRefusal, MspError } from "./host.js";
import { AdmissionFull } from "./admission.js";
import { base64ByteLength, toolResultContentParts } from "./attachments.js";
import { audit } from "./audit.js";
import { writeContextNotice } from "./context-notice.js";
import { planBudget, type BudgetPlan } from "./context-budget.js";
import { resolveModelLimits, type ModelLimits } from "./model-limits.js";
import { resolveEffort, type ModelEffort } from "./effort.js";
import {
  fingerprintTranscript,
  findCompactionFingerprint,
  firstDivergence,
  reconcileTranscript,
  seedIdentity,
  sha256,
  stableStringify,
} from "./fingerprint.js";
import { nativeHistoryEnabled } from "./flags.js";
import { decideHistory, isToolOnlyRewrite } from "./history.js";
import { recoverOutcomes } from "./journal.js";
import { bounded, DEFAULT_ACK_DEADLINE_MS } from "./session.js";
import { ProvenUnsentSteerError } from "./msp-error-decision.js";
import type { LiveSession, MuseSessionRegistry, ToolDefinition } from "./session-registry.js";
import { toAIUsage } from "./session-registry.js";
import {
  allImages,
  allVideos,
  pendingUserTurns,
  toolResultsByCallId,
  trailingInstruction,
  trailingUserRunStart,
  type ToolResult,
} from "./prompt.js";
import {
  promptHasHistory,
  renderTranscriptDetailed,
  type RenderOptions,
  type TranscriptRender,
} from "./transcript.js";
import { appendUsage } from "./usage-ledger.js";
import { prewarmPdfAttachments, stagePdfAttachment } from "./pdf-staging.js";
import { cachedAudioNotice, prewarmAudioAttachments } from "./audio-transcription.js";

export const PROVIDER_ID = "muse";

// OpenCode 2.7 retries thrown provider errors even with isRetryable: false.
// Report a failed step with visible text so it neither retries nor continues
// an empty response. Usage is unknown if the acknowledgement was lost.
function failedSubmission(message: string): LanguageModelV3StreamResult {
  const stream = new ReadableStream<LanguageModelV3StreamPart>({
    start(controller) {
      const id = "muse-submission";
      controller.enqueue({ type: "stream-start", warnings: [] });
      controller.enqueue({ type: "text-start", id });
      controller.enqueue({ type: "text-delta", id, delta: message });
      controller.enqueue({ type: "text-end", id });
      controller.enqueue({ type: "finish", finishReason: { unified: "error", raw: "error" }, usage: toAIUsage({}) });
      controller.close();
    },
  });
  return { stream };
}

export const HEADERS = {
  kind: "x-opencode-muse-kind",
  session: "x-opencode-session-id",
  directory: "x-opencode-muse-directory",
  variant: "x-opencode-muse-variant",
} as const;

export const AGENT_OPTION = "museAgent";
export const INSTRUCTIONS_OPTION = "museInstructions";

/** How a full seed is rendered; the bench injects a legacy arm here. */
export type TranscriptRenderer = (prompt: LanguageModelV3Prompt, options?: RenderOptions) => TranscriptRender;

const EMPTY_RENDER: TranscriptRender = {
  text: "",
  toolBlocks: 0,
  truncated: false,
  markers: 0,
  blockMarkers: 0,
  gapMarkers: 0,
  turnsOmitted: 0,
  seamMoved: false,
  charsOmitted: 0,
  omittedBodyChars: 0,
  inputChars: 0,
  keptChars: 0,
  markerChars: 0,
  framingChars: 0,
  renderedChars: 0,
  blocksDropped: 0,
  headerRewrites: 0,
  truncationKind: "none",
  actions: [],
};

/** Mirrors OpenCode's `SessionRequestKind`: only `primary` drives the live turn. */
export type RequestKind = "primary" | "compaction" | "title" | "generate";

/**
 * Decide whether this step opens a native session that must be seeded whole.
 *
 * `fresh` is true only for the first step of a LiveSession, so later steps are
 * always deltas. `reseed` is a rebuilt session after a rewrite. A resumed
 * session already holds the history, so replaying the prompt there would
 * duplicate it; only a native session with no history needs the transcript.
 * A first-ever request has no history beyond the new user turn, which the
 * delta already carries.
 */
export function needsFullSeed(input: {
  readonly fresh: boolean;
  readonly nativeHasHistory: boolean;
  readonly reseed: boolean;
  readonly prompt: LanguageModelV3CallOptions["prompt"];
}): boolean {
  if (!input.fresh) return false;
  if (input.reseed) return true;
  return !input.nativeHasHistory && promptHasHistory(input.prompt);
}

/** Convert an AI SDK tool result into the harness bridge shape. */
export function toToolResult(result: ToolResult): HarnessToolResult {
  const output = result.output as Record<string, unknown> | undefined;
  const images: Array<{ type: "image"; mediaType: string; data: string }> = [];
  let text = "";
  if (output && typeof output === "object") {
    if ((output.type === "text" || output.type === "error-text") && typeof output.value === "string") {
      text = output.value;
    } else if (output.type === "execution-denied") {
      // A denied tool never ran; the reason is the whole answer.
      text = typeof output.reason === "string" ? output.reason : "Tool execution was denied by the user.";
    } else if (output.type === "content" && Array.isArray(output.value)) {
      // A tool result can carry images. The bridge accepts image blocks, so a
      // screenshot survives the delta path instead of being flattened to text.
      const parsed = toolResultContentParts(output.value);
      text = parsed?.text ?? "";
      for (const image of parsed?.images ?? []) {
        images.push({ type: "image", mediaType: image.mediaType, data: image.data });
      }
    } else if (output.type === "json" || output.type === "error-json") {
      text = JSON.stringify(output.value);
    } else {
      text = String(output);
    }
  } else {
    text = String(output);
  }
  const isError =
    output?.type === "error-text" || output?.type === "error-json" || output?.type === "execution-denied";
  const content: Array<HarnessToolResult["content"][number]> = [];
  if (text.length > 0) content.push({ type: "text", text });
  else if (images.length === 0) content.push({ type: "text", text: "(no content was returned)" });
  content.push(...images);
  return { content, isError };
}

function functionTools(options: LanguageModelV3CallOptions): LanguageModelV3FunctionTool[] {
  return (options.tools ?? []).filter((tool): tool is LanguageModelV3FunctionTool => tool.type === "function");
}

/**
 * Muse Code as an OpenCode language model.
 *
 * Muse owns the turn loop. Each `doStream` call is one step of OpenCode's
 * prompt loop: the prompt carries the conversation, Muse runs its own turn
 * against it (streaming tool calls as it goes), and tool calls
 * are surfaced as AI SDK `tool-call` parts so OpenCode executes them with its
 * own permission system and feeds the results back on the next step.
 */
export class MuseLanguageModel implements LanguageModelV3 {
  readonly specificationVersion = "v3";
  readonly provider = PROVIDER_ID;
  readonly supportedUrls = {};

  constructor(
    readonly modelId: string,
    private readonly settings: Record<string, unknown>,
    private readonly registry: MuseSessionRegistry,
    /**
     * Key OpenCode nests provider options under. It is the model's canonical
     * provider when one is set (`providerOptionKey` in OpenCode), so the
     * agent/instructions options must be read from the same key they were
     * written under.
     */
    private readonly providerOptionKey = PROVIDER_ID,
    /** Per-model catalog effort, keyed by Muse model id. */
    private readonly efforts: ReadonlyMap<string, ModelEffort> = new Map(),
    /** Production renders faithfully; only the bench substitutes this. */
    private readonly render: TranscriptRenderer = renderTranscriptDetailed,
  ) {}

  async doGenerate(_options: LanguageModelV3CallOptions): Promise<never> {
    throw new Error("Muse models only support streaming");
  }

  /**
   * The window and output limits this request resolves to: an explicit
   * `MUSE_CONTEXT_LIMIT`/`MUSE_OUTPUT_LIMIT` override, a catalog/table value,
   * or the conservative fallback. A fallback window is unknown, not observed,
   * so the planner labels it `legacy` rather than pretending to a token fit.
   */
  private modelLimits(): ModelLimits {
    // OpenCode's provider options are the documented carrier here; a `limit`
    // record is read too in case the host passes the model's resolved limits,
    // so the output reserve is the real max output when it is visible. An
    // absent record stays the conservative fallback, never a guess.
    const rawLimit = this.settings.limit;
    const limit =
      typeof rawLimit === "object" && rawLimit !== null
        ? (rawLimit as Record<string, unknown>)
        : {};
    return resolveModelLimits(
      {
        modelId: this.modelId,
        contextLimit: limit.context ?? this.settings.contextLimit,
        outputLimit: limit.output ?? this.settings.outputLimit,
      },
      process.env,
    );
  }

  async doStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    if ((options.headers?.[HEADERS.kind] ?? "primary") !== "primary") return this.prepareStream(options);
    // Admission includes attachment processing and the wait for the turn ack.
    // After admission the registry can see active turns and parked tool calls.
    try {
      return await this.registry.withHost(() => this.prepareStream(options));
    } catch (error) {
      if (options.abortSignal?.aborted) throw error;
      if (error instanceof AdmissionFull) return failedSubmission(error.message);
      if (admissionRefusal(error)) {
        return failedSubmission(`Muse is busy (${error.code}). It did not accept this command. Let other requests finish before retrying.`);
      }
      if (error instanceof MspError && error.retryable === false) {
        return failedSubmission(`Muse refused this request (${error.code}).`);
      }
      throw error;
    }
  }

  private async prepareStream(options: LanguageModelV3CallOptions): Promise<LanguageModelV3StreamResult> {
    // Sections, in order: 1 headers (kind, session, directory, effort); 2 tools
    // to bridge definitions, with non-primary kinds leaving for `runUtility`;
    // 3 provider options to the agent and instruction preamble; 4 session lookup,
    // transcript reconciliation, checkpoint trust; 5 rebuild and reseed decisions
    // (the seed mode itself is `decideHistory` in `history.ts`); 6 parked tool
    // results; 7 deliver, by steering the running turn or starting one; 8 step
    // stats, abort wiring, and the stream that translates Muse events.

    const headers = options.headers ?? {};
    const kind = (headers[HEADERS.kind] as RequestKind | undefined) ?? "primary";
    const sessionID = headers[HEADERS.session];
    const directory = headers[HEADERS.directory] ?? process.cwd();
    const effort = resolveEffort(this.efforts.get(this.modelId), headers[HEADERS.variant]);

    const tools = functionTools(options);
    const toolDefs: ToolDefinition[] = tools.map((tool) => ({
      name: tool.name,
      ...(tool.description === undefined ? {} : { description: tool.description }),
      inputSchema: tool.inputSchema as Record<string, unknown>,
    }));
    if (kind !== "primary") {
      // Compaction and generate branch the chat: they keep the chat's tools
      // so the request matches the cached shape. Titles stand alone.
      const branch = kind === "compaction" || kind === "generate";
      return this.runUtility(kind, options, directory, branch ? toolDefs : []);
    }
    if (typeof sessionID !== "string" || sessionID.length === 0) {
      throw new Error("Muse model request is missing the session header");
    }
    if (toolDefs.length === 0) {
      // Muse validates `run.toolset` before the turn starts, and the private
      // host config pins it to the bridge namespace. With no bridge tools that
      // wildcard cannot resolve, so the turn would fail with an opaque
      // `unknown tool` error. Fail here with something actionable instead of
      // inventing a no-op tool to satisfy the wildcard.
      throw new Error(
        "The Muse bridge has no tools; enable at least one tool or run without the bridge.",
      );
    }

    const providerOptions = options.providerOptions?.[this.providerOptionKey] as
      | Record<string, unknown>
      | undefined;
    const agent = typeof providerOptions?.[AGENT_OPTION] === "string" ? providerOptions[AGENT_OPTION] : "";
    const instructions =
      typeof providerOptions?.[INSTRUCTIONS_OPTION] === "string" ? providerOptions[INSTRUCTIONS_OPTION] : "";
    // Trimmed here, once, so every later comparison (delivery state, the
    // persisted hash) sees the same text the session stores: padding cannot
    // masquerade as a changed preamble, and whitespace-only is truly empty.
    const preamble = [agent, instructions]
      .map((text) => text.trim())
      .filter((text) => text.length > 0)
      .join("\n\n");

    // Titles and other utility requests carry no tools; they must not clear
    // the list a primary step is using on the same session.
    const sessionTools = kind === "primary" ? toolDefs : undefined;
    const fingerprints = fingerprintTranscript(options.prompt);
    let live = await this.registry.get(
      sessionID,
      directory,
      this.modelId,
      sessionTools,
      preamble,
      { fingerprints, signal: options.abortSignal, ...(nativeHistoryEnabled() ? { nativeWindow: options.prompt } : {}) },
    );
    // A call the journal left unresolved is either answered by a result the
    // incoming prompt already carries (mark it done, keep no content) or
    // announced as an explicit unknown. Only calls that appear as tool calls
    // in *this* prompt are eligible; old calls are never injected.
    //
    // The augmented prompt is used for rendering only. Slicing, prompt length,
    // tool-result resolution and transcript fingerprints stay on the prompt
    // OpenCode actually sent, so a synthetic message can never shift an index
    // or become part of the stored reconciliation chain.
    let renderPrompt: LanguageModelV3Prompt = options.prompt;
    // Result ids whose body this process synthesized; the renderer labels them
    // `unknown` rather than `ok`, so the header cannot contradict the text.
    const unknownResultIds = new Set<string>();
    const journal = this.registry.journalFor(sessionID);
    if (journal !== undefined) {
      const unresolved = journal
        .unresolved()
        .filter((call) => !live.isPending(call.toolCallId));
      if (unresolved.length > 0) {
        const recovery = recoverOutcomes(options.prompt, unresolved);
        for (const call of recovery.completed) journal.done(call, "prompt");
        for (const id of recovery.injected) unknownResultIds.add(id);
        renderPrompt = recovery.prompt;
      }
    }
    // The context hook already delivered the filtered system parts in the
    // preamble. Replaying the raw ones would duplicate the role and restore
    // excluded sources. Direct provider calls without that hook keep theirs.
    if (typeof providerOptions?.[INSTRUCTIONS_OPTION] === "string") {
      renderPrompt = renderPrompt.filter((message) => message.role !== "system");
    }
    let reseed = false;
    // The identity of the last body this session sent. Captured before any
    // rebuild: a rebuilt native session holds nothing, so it has no comparable
    // predecessor.
    const previousSeedHash = live.seedHash;
    const previous = [...live.transcriptFingerprints];
    const toolOnly = isToolOnlyRewrite(previous, fingerprints);
    const compactionFingerprints = this.registry.compactionFingerprintsFor(sessionID);
    const verdict = reconcileTranscript(
      previous,
      fingerprints,
      compactionFingerprints,
      options.prompt,
    );
    // The checkpoint is the digest the compaction hook supplied. It is only
    // trusted when this request follows that hook, or when a fresh process
    // successfully resumed the native session. A rewind can still contain the
    // digest, so "compacted" alone is not enough.
    const marker =
      kind === "primary" ? this.registry.consumeNativeCompaction(sessionID) : undefined;
    const checkpointIndex =
      nativeHistoryEnabled() && kind === "primary"
        ? findCompactionFingerprint(
            options.prompt,
            marker === undefined ? compactionFingerprints : [marker.fingerprint],
          )
        : -1;
    const justCompacted = marker !== undefined;
    const resumedCheckpoint = live.isFresh && live.resumed;
    // A marker whose digest never appears is not a checkpoint. The prompt was
    // rewritten or the hook's window was dropped; in either case the native
    // session must be rebuilt rather than silently treated as current.
    const nativeMissing = justCompacted && checkpointIndex < 0 && verdict !== "same";
    const trustedCheckpoint =
      checkpointIndex >= 0 &&
      !live.resumeFallback &&
      (justCompacted || resumedCheckpoint);
    // A prefix (`same`) is also a checkpoint: a resumed session whose stored
    // transcript was lost has nothing to reconcile, but its native window is
    // still the digest. Only a real divergence must rebuild.
    const nativeCheckpoint = trustedCheckpoint && verdict !== "diverged";
    if (nativeCheckpoint) {
      live.markNativeCheckpoint();
      live.recordHistory("compaction", "opencode_compaction", {
        direction: "native",
        source: "opencode",
        native: true,
        windowMessages: marker?.windowMessages ?? 1,
      });
    }
    // Replace under the registry's per-id lock. Leaving a native session
    // cancels unfinished work but does not revoke its resume id.
    const rebuild = async (): Promise<void> => {
      live = await this.registry.get(
        sessionID,
        directory,
        this.modelId,
        sessionTools,
        preamble,
        { replace: live, signal: options.abortSignal },
      );
    };
    if (verdict !== "same" && previous.length > 0 && !nativeCheckpoint) {
      // OpenCode rewrote the history (compaction, rewind, or a restored
      // session). The native session still holds the old context. A native
      // checkpoint is the exception: the native session *is* the history.
      await rebuild();
      reseed = true;
    }
    // Pressure and a pending Muse compaction are pre-emptions: Muse may have
    // rewritten its native history without opencode knowing. A full seed into
    // the same session would only add tokens, so the session is rebuilt at the
    // next user turn below.
    let wasFresh = live.isFresh;
    // The slice baseline is local until the turn is admitted. Committing
    // `promptLength`/`markSeen` first would make a refused first step look
    // already delivered, and the retry would send a delta where a full seed
    // was needed.
    let baseline = live.promptLength;
    if (wasFresh) {
      // A resumed session already holds the conversation Muse has seen, so
      // seed the diff just before the new user message.
      const last = options.prompt[options.prompt.length - 1];
      // The newest message is what this step delivers: a user turn, or the
      // instruction OpenCode appends at the step cap. Seeding past either one
      // would leave the step with nothing to send. A user tail may carry more
      // than the real turn: an agent switch lands its synthetic reminder
      // immediately before it, and a resumed native session has seen neither,
      // so the whole trailing user run is undelivered.
      if (last?.role === "user") {
        baseline = trailingUserRunStart(options.prompt);
      } else if (trailingInstruction(options.prompt) !== undefined) {
        baseline = Math.max(0, options.prompt.length - 1);
      } else {
        baseline = options.prompt.length;
      }
    }
    // The digest is the first message of the native window, so it must not be
    // sliced back in as a user turn. This also survives a restart, where the
    // resumed session already holds the digest. An untrusted checkpoint (a
    // rewind, or a legacy digest reseed) is different: the digest is history
    // that the full seed must carry, so the baseline stays at the last user.
    if (nativeCheckpoint && checkpointIndex >= 0) {
      baseline = justCompacted ? checkpointIndex + 1 : Math.max(baseline, checkpointIndex + 1);
    }
    let fresh = options.prompt.slice(baseline);

    // Audio transcription is async and renders are synchronous, so prewarm
    // the content-hash cache once, before any render below reads it. Every
    // audio part in the prompt, not just the fresh slice: a reseed renders
    // the whole history and must read the same transcript text.
    const audioParts: LanguageModelV3FilePart[] = [];
    const pdfParts: LanguageModelV3FilePart[] = [];
    for (const message of options.prompt) {
      if (message.role !== "user" || !Array.isArray(message.content)) continue;
      for (const part of message.content) {
        if (part.type !== "file") continue;
        if (part.mediaType.startsWith("audio/")) audioParts.push(part);
        else if (part.mediaType === "application/pdf") pdfParts.push(part);
      }
    }
    // Both prewarms return a request-local snapshot of this request's
    // outcomes; renders below read the snapshot first, so a bounded-cache
    // eviction mid-request can never change this request's turn text.
    const audioSnapshot =
      audioParts.length > 0
        ? await prewarmAudioAttachments(audioParts, { signal: options.abortSignal })
        : undefined;
    // PDF extraction is the same shape: async spawn, synchronous renders read
    // the snapshot; a miss keeps the staged-path pointer.
    const pdfSnapshot =
      pdfParts.length > 0
        ? await prewarmPdfAttachments(pdfParts, { signal: options.abortSignal, workspace: directory })
        : undefined;
    // One staging hook for every render: PDFs stage to disk, audio reads its
    // prewarmed transcript, anything else falls through to the omission stub.
    const stageFile = (part: LanguageModelV3FilePart): string | undefined =>
      stagePdfAttachment(part, directory, pdfSnapshot) ?? cachedAudioNotice(part, audioSnapshot);

    // A mid-session native rewrite is only safe to heal at a new user turn: a
    // tool-loop continuation may finish on Muse's summary, but the next user
    // message must start from opencode's whole transcript.
    const systemText = options.prompt
      .filter((message) => message.role === "system")
      .map((message) => (typeof message.content === "string" ? message.content : ""))
      .join("\n\n");
    // Everything that reaches the provider prefix without appearing in the
    // rendered body: the model, the effort, the tool choice, and the tool
    // schemas. Hashing them separately is what makes a schema rename or a
    // tool_choice flip count as a changed identity.
    const seedSettings = {
      effort: effort ?? "",
      toolChoice: options.toolChoice?.type ?? "auto",
      tools: sha256(stableStringify(toolDefs)),
      system: sha256(systemText),
      preamble: preamble.length > 0 ? sha256(preamble) : "",
    };
    // The identity of the body a fresh seed of this prompt would send. It is
    // computed on delta steps too, because "did the seed material change" is a
    // property of the whole prompt, not of the fragment this step happens to
    // ship. Rendering is pure; the plan is ignored so this cannot move the
    // remembered seam on a step that does not seed.
    const seedIdentityFor = (text: string): string =>
      seedIdentity({
        rendered: text,
        model: this.modelId,
        settings: seedSettings,
        images: allImages(options.prompt),
      });
    const probeSeedIdentity = (): { identity: string; chars: number } => {
      const probe = this.render(renderPrompt, {
        previous: live.renderMemory,
        unknownToolResultIds: unknownResultIds,
        stageFile,
      });
      return { identity: seedIdentityFor(probe.text), chars: probe.text.length };
    };
    // Snapshot the session-state half of the history decision before the
    // rebuild below replaces `live` (see LiveSession.historyState for the
    // checkpoint suppression and the agent-switch signal: a preamble
    // travelling in the turn does not displace a held prompt, measured
    // 2026-12-22, and steps that deliver no user turn defer the switch).
    let historyState = live.historyState(preamble);
    const deliveringUser = pendingUserTurns(fresh) !== undefined;
    if (
      !live.hasActiveTurn &&
      deliveringUser &&
      (historyState.compactionPending || historyState.pressure || historyState.agentSwitch)
    ) {
      await rebuild();
      reseed = true;
      wasFresh = true;
      baseline = 0;
      fresh = options.prompt;
    } else if (deliveringUser && live.needsToolRefresh(toolDefs)) {
      // Keep the already reconciled slice: resuming must not replay a previous
      // adjacent user message or the digest of a native compaction.
      live = await this.registry.get(sessionID, directory, this.modelId, toolDefs, preamble, {
        refresh: live, signal: options.abortSignal,
      });
      wasFresh = true;
      historyState = live.historyState(preamble);
    }

    // Resolve tool calls Muse parked on.
    for (const [id, result] of toolResultsByCallId(fresh)) {
      live.resolvePending(id, toToolResult(result));
    }

    // A cancelled step must stop the turn it is starting, not only one it has
    // already handed to a stream, so the start is told about the cancel. This
    // sits above the start because that call needs the signal.
    const abort = new AbortController();
    const signal = options.abortSignal ? AbortSignal.any([abort.signal, options.abortSignal]) : abort.signal;

    // Deliver a new user message: start a turn, or steer the running one.
    let seedFull = false;
    let seedReason = "first";
    let rendered: TranscriptRender = EMPTY_RENDER;
    /** The plan this step is admitted under, once its body is known. */
    let budget: BudgetPlan | undefined;
    // Identity of the transcript this step delivers. It is the body a fresh
    // seed of this prompt would send, even on a step that sends only a delta:
    // the prefix Muse holds is the whole conversation, so a delta's wire body
    // is not the thing that can bust a cache or repeat a seed. This is a
    // *render* identity, not a provider cache-hit predictor.
    let seedIdentityHash: string | null = null;
    // Length of the exact string `seedIdentityHash` hashed. `renderedChars`
    // counts the body actually sent, which for a delta is the new turn; this
    // counts the full-seed render, so the two cannot silently be conflated.
    let seedBodyChars: number | undefined;
    // Send-to-ack for a fresh turn, left unset by a steer. This is the wait the
    // ack deadline competes with, so it includes a replayed admission.
    let admitMs: number | undefined;
    let imageCount = 0;
    let imageBytes = 0;
    // Every undelivered user message in the slice, not only the last: an
    // agent switch lands its Plan-mode reminder (or revocation) as a
    // synthetic user message right before the real turn, and a delta that
    // sends only the last message drops it — the native session then stays
    // in the old mode no matter what the prompt says.
    const turn =
      pendingUserTurns(fresh, { stageFile }) ??
      trailingInstruction(fresh);
    if (turn) {
      imageCount = turn.images.length;
      imageBytes = turn.images.reduce((sum, image) => sum + base64ByteLength(image.data), 0);
      // OpenCode marks the final allowed step with `toolChoice: none` and
      // appends `MAX_STEPS_PROMPT`. Muse obeys that only when no turn is in
      // flight: after tool results it keeps calling tools, and OpenCode refuses
      // each call ("Tools are disabled after the maximum agent steps"), so the
      // capped turn ends on an error card with no summary. Steering the
      // instruction into the running turn does not help (measured 28/28
      // ignored, and 20/20 with a blunter wording), and starting a second turn
      // without closing the first fails ("Turn ... is still running"). Closing
      // it first makes Muse answer in text 20/20, and leaves the session's
      // tools working on the next turn 12/12.
      // A call handed to an earlier step whose result this step does not
      // carry will never resolve: the step that owed it already closed, so
      // the native turn is parked forever and steering would swallow this
      // message into it. Close the turn first; if that fails the steer below
      // is still the fallback. Calls queued before this step attached are
      // not abandoned here — this step is the one that hands them off.
      if (live.unresolvedHandedOff().length > 0) await this.closeCappedTurn(live);
      if (options.toolChoice?.type === "none") await this.closeCappedTurn(live);
      const running = live.hasActiveTurn ? live.activeTurnId : null;
      // A steer that was delivered — acked, or ambiguous with a host that may
      // have applied it — must not also start a turn. The running turn can end
      // before the ack is read, and `hasActiveTurn` is then false for a message
      // the host already holds. Only a proven-unsent refusal reopens this gate.
      let startAllowed = true;
      let steerProvenUnsent = false;
      if (running !== null) {
        startAllowed = false;
        // OpenCode promotes input that arrives mid-turn as a steer. Dropping
        // it would lose the message, so inject it into the running turn.
        try {
          await live.muse.steerTurn(
            {
              turnId: running,
              ...(effort === undefined ? {} : { reasoningEffort: effort }),
              message: {
                content: [
                  ...(turn.text.length > 0 ? [{ type: "text" as const, text: turn.text }] : []),
                  ...turn.images.map((image) => ({
                    type: "image" as const,
                    mediaType: image.mediaType,
                    data: image.data,
                  })),
                  // Raw base64 rides the file block; the adapter uploads it
                  // (media/upload) and swaps in the video part before sending.
                  ...turn.videos.map((video) => ({
                    type: "file" as const,
                    mediaType: video.mediaType,
                    data: video.data,
                  })),
                ],
              },
            },
            signal,
          );
          const probe = probeSeedIdentity();
          seedIdentityHash = probe.identity;
          seedBodyChars = probe.chars;
        } catch (error) {
          // Only the narrow allowlist proves this steer was rejected before
          // application; the adapter marks exactly that case. A deadline, EOF,
          // transport failure, or any other MSP error leaves the input
          // ambiguous: it may already be in the running turn. Starting a turn
          // now would deliver it twice, so that step fails instead and keeps
          // the active turn it cannot disprove.
          if (error instanceof ProvenUnsentSteerError) {
            // Proven unsent: the targeted turn is gone, so the message still
            // needs a turn of its own below — with `ifBusy: "steer"` so a
            // stale host cannot queue it as a silent second turn.
            steerProvenUnsent = true;
            startAllowed = true;
            live.setActiveTurn(false);
          } else if (!signal.aborted) {
            if (admissionRefusal(error)) throw error;
            return failedSubmission("Muse could not confirm the follow-up. Check the running turn before sending it again.");
          }
          // On abort the cancel path owns the turn; this step must not start
          // one either.
        }
      }
      if (startAllowed && !live.hasActiveTurn) {
        // After a rewrite, a Muse compaction, or on a forked session the native
        // session cannot be trusted to match the prompt, so seed it with the
        // whole conversation, tool calls and results included.
        const decision = decideHistory({
          fresh: wasFresh,
          ...historyState,
          reseed,
          nativeMissing,
          reconciliation: verdict,
          toolOnly,
          promptHasHistory: promptHasHistory(options.prompt),
        });
        seedFull = decision.mode === "full";
        seedReason = decision.reason;
        rendered = seedFull
          ? this.render(renderPrompt, {
              previous: live.renderMemory,
              unknownToolResultIds: unknownResultIds,
              stageFile,
            })
          : EMPTY_RENDER;
        // Hash equality decides `same` here, where the body exists. If this
        // step would replay a transcript the native session already holds byte
        // for byte, the seed would duplicate it in Muse's history; send only
        // the new turn instead. `live.seedHash` is re-read rather than reused:
        // a rebuild above made it null, and a fresh native session holds
        // nothing even when the body is identical. The chain still localizes
        // every other case.
        const fullSeedHash = seedFull ? seedIdentityFor(rendered.text) : null;
        if (seedFull && live.seedHash !== null && fullSeedHash === live.seedHash) {
          seedFull = false;
          seedReason = "same";
          rendered = EMPTY_RENDER;
        }
        // Admission comes before any state moves: a refused step must not
        // consume the compaction, replace render memory, or mark the prompt
        // seen. The estimate is unmeasured (see `planBudget`); an unknown
        // window falls back to the legacy character caps instead of gating.
        const bodyChars = seedFull ? rendered.text.length : turn.text.length;
        const pendingPreamble = live.pendingPreambleText(preamble);
        const prependChars = pendingPreamble.length > 0 ? pendingPreamble.length + 2 : 0;
        budget = planBudget({
          limits: this.modelLimits(),
          snapshot: live.muse.contextUsage,
          deltaChars: bodyChars + prependChars,
          toolSchemaChars: stableStringify(toolDefs).length,
        });
        if (!budget.admitted) {
          throw new Error(
            `Muse context budget has no room for output: ~${budget.estimatedInputTokens} input + ${budget.toolSchemaTokens} schema + ${budget.outputReserve} reserved output tokens do not fit the ${budget.windowTokens}-token window (basis: ${budget.basis})`,
          );
        }
        if (seedFull) {
          // The compaction is explained by this seed; do not reseed the next
          // user turn for the same event.
          if (decision.reason === "muse_compaction" || decision.reason === "pressure") {
            live.consumeCompaction();
          }
          live.recordHistory(decision.reason === "pressure" ? "pressure" : "reseed", decision.reason, {
            direction: "full",
          });
        }
        if (seedFull && rendered.plan !== undefined) live.renderMemory = rendered.plan;
        const body = seedFull ? rendered.text : turn.text;
        const attachments = seedFull ? allImages(options.prompt) : turn.images;
        if (seedFull) {
          imageCount = attachments.length;
          imageBytes = attachments.reduce((sum, image) => sum + base64ByteLength(image.data), 0);
          seedIdentityHash = fullSeedHash;
          seedBodyChars = rendered.text.length;
        } else {
          const probe = probeSeedIdentity();
          seedIdentityHash = probe.identity;
          seedBodyChars = probe.chars;
        }
        // The preamble is hashed in `seedSettings`, so the identity covers it
        // once. Hashing the prepended string as well would make one field
        // describe a different string than `renderedChars` (L4).
        const prepend = pendingPreamble;
        const text = prepend.length > 0 ? `${prepend}\n\n${body}` : body;
        const turnId = `muse_turn_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        const startAt = Date.now();
        try {
          await live.muse.startTurn({
            turnId,
            signal,
            ...(steerProvenUnsent ? { afterProvenUnsentSteer: true } : {}),
            ...(effort === undefined ? {} : { reasoningEffort: effort }),
            message: {
              content: [
                ...(text.length > 0 ? [{ type: "text" as const, text }] : []),
                ...attachments.map((image) => ({
                  type: "image" as const,
                  mediaType: image.mediaType,
                  data: image.data,
                })),
                // Same file-block ride as the steer path; a full seed sends
                // every video in the prompt, a delta only the fresh ones.
                ...(seedFull ? allVideos(options.prompt) : turn.videos).map((video) => ({
                  type: "file" as const,
                  mediaType: video.mediaType,
                  data: video.data,
                })),
              ],
            },
          });
          admitMs = Date.now() - startAt;
          live.consumePreamble(preamble);
          live.setActiveTurn(true, turnId);
          // A cancel that landed between the ack and this line found no active
          // turn to interrupt; the turn is active now, so stop it here.
          if (signal.aborted) void live.interrupt();
        } catch (error) {
          if (error instanceof HarnessError && !error.retryable &&
              (error.code === "protocol_error" || error.code === "unsupported")) {
            // A tool can arrive before the start receipt. Retire this bridge
            // before another step can inherit it, even on caller cancellation.
            this.registry.discard(sessionID, live);
            if (!signal.aborted) return failedSubmission(error.message);
            throw error;
          }
          // Cancelled before the ack: the adapter retired the turn it had
          // admitted, so this step has nothing left to fail.
          if (!signal.aborted || live.isFresh) throw error;
        }
      }
    } else if (live.unresolvedHandedOff().length > 0) {
      // A continuation step that does not carry the result for a call an
      // earlier step handed off: attaching would wait on a turn parked
      // forever. Close it so the step settles instead of hanging.
      await this.closeCappedTurn(live);
    }

    // What the delivered body cost, or `undefined` on a delta: a delta sends
    // one turn, not a render, so its zeros must not read as "rendered, lost
    // nothing".
    const auditOk = seedFull ? audit(rendered).ok : undefined;
    // Disclose out of band as well as in band. A starved cap can lose content
    // with no room for a marker; the row and the notice carry the same counts
    // so neither channel is the only evidence. The notice is never read back
    // into a prompt (P-22).
    if (seedFull && rendered.truncated) {
      writeContextNotice({
        atMs: Date.now(),
        sessionID,
        level: rendered.level ?? 0,
        markers: rendered.markers,
        turnsOmitted: rendered.turnsOmitted,
        omittedBodyChars: rendered.omittedBodyChars,
        charsOmitted: rendered.charsOmitted,
        blocksDropped: rendered.blocksDropped,
        budgetUnachievable: rendered.budgetUnachievable === true,
        auditOk: auditOk === true,
        actions: rendered.actions ?? [],
      });
    }
    live.promptLength = options.prompt.length;
    live.markSeen();
    // Persist what this step delivered (transcript fingerprints and whether
    // a non-empty preamble reached the native session) for a restart.
    await this.registry.recordStep(sessionID, live, fingerprints);
    // A steered step never reached the admission block, so it still needs a
    // plan for the row. It is not gated: the turn was already running.
    const budgetForRow =
      budget ??
      planBudget({
        limits: this.modelLimits(),
        snapshot: live.muse.contextUsage,
        deltaChars: seedFull ? rendered.text.length : (turn?.text.length ?? 0),
        toolSchemaChars: stableStringify(toolDefs).length,
      });
    // Which layers form the request prefix. Recorded beside the byte hash so a
    // cache bust can be attributed to a layer instead of a Merkle chain.
    const systemHash = systemText.length > 0 ? sha256(systemText) : null;
    const preambleHash = preamble.length > 0 ? sha256(preamble) : null;
    const prefixKey = {
      modelRequested: this.modelId,
      // The host reports the effective model per completion on
      // `session/tokenUsage` (`msp.d.ts:3007`), which arrives after this step
      // is prepared. The registry fills `modelServed` from that same step's
      // turn when it writes the row; this placeholder is never the requested
      // id in disguise, because a requested id standing in for a served one is
      // a false claim.
      modelServed: null,
      toolsHash: seedSettings.tools,
      systemHash,
      preambleHash,
    };
    // Whether this step delivered a turn. Only a delivered turn has a seed
    // identity; `basis` says whether a previous identity existed to compare.
    const sentBody = seedIdentityHash !== null;
    const seedChanged = sentBody && previousSeedHash !== null
      ? previousSeedHash !== seedIdentityHash
      : undefined;
    const seedBasis: "hash" | "reconciled" | undefined = sentBody
      ? previousSeedHash !== null
        ? "hash"
        : "reconciled"
      : undefined;
    if (seedIdentityHash !== null) live.seedHash = seedIdentityHash;
    const stepStats = {
      renderedChars: (seedFull ? rendered.text : turn?.text ?? "").length,
      promptMessages: options.prompt.length,
      toolBlocks: rendered.toolBlocks,
      truncated: rendered.truncated,
      truncationKind: rendered.truncationKind,
      markers: rendered.markers,
      charsOmitted: rendered.charsOmitted,
      omittedBodyChars: rendered.omittedBodyChars,
      blocksDropped: rendered.blocksDropped,
      // A delta sends one turn, not a transcript, so no tool body was rewritten.
      // `rendered` is already the empty render on that path; state it anyway so
      // a future refactor cannot leak a full-seed count onto a delta step.
      headerRewrites: seedFull ? rendered.headerRewrites : 0,
      imageCount,
      imageBytes,
      // `budgetBasis` stays the coarse legacy/plan switch old rows used;
      // `basis` names the rule and the two token fields carry the numbers.
      budgetBasis: budgetForRow.basis === "legacy" ? ("legacy" as const) : ("plan" as const),
      basis: budgetForRow.basis,
      estimatedInputTokens: budgetForRow.estimatedInputTokens,
      ...(budgetForRow.usedTokens === undefined ? {} : { usedTokens: budgetForRow.usedTokens }),
      systemHash,
      preambleHash,
      seedHash: seedIdentityHash,
      ...(seedBodyChars === undefined ? {} : { seedBodyChars }),
      ...(seedFull
        ? {
            level: rendered.level,
            actions: rendered.actions,
            auditOk,
            turnsOmitted: rendered.turnsOmitted,
            seamMoved: rendered.seamMoved,
            budgetUnachievable: rendered.budgetUnachievable,
          }
        : {}),
      renderedCharsIncludesSchemas: false,
      endpointShape: "msp" as const,
      hostedTool: (options.tools ?? []).some((tool) => tool.type !== "function"),
      ...(seedChanged === undefined ? {} : { seedChanged }),
      ...(seedBasis === undefined ? {} : { seedBasis }),
      ...(seedFull && verdict === "diverged"
        ? { divergedAt: firstDivergence(previous, fingerprints) }
        : {}),
      prefixKey,
      hostFingerprint: this.registry.hostFingerprint,
      ...(admitMs === undefined ? {} : { admitMs }),
    };

    // Cancelling the step must stop Muse: a native turn left running would keep
    // producing events, and its finish would leak into the next step.
    let interrupted = false;
    const interrupt = () => {
      if (interrupted) return;
      interrupted = true;
      abort.abort();
      void live.interrupt();
    };
    if (signal.aborted) interrupt();
    else signal.addEventListener("abort", interrupt, { once: true });

    let controller: ReadableStreamDefaultController<LanguageModelV3StreamPart> | undefined;
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (value) => {
        controller = value;
        try {
          value.enqueue({ type: "stream-start", warnings: [] });
        } catch {
          // Closed.
        }
        live.beginStep(seedFull ? "full" : "delta", seedReason, stepStats);
        live.attach(value);
      },
      cancel: () => {
        interrupt();
        live.detach();
      },
    });
    void controller;
    return { stream };
  }

  /**
   * End the turn Muse is still running so the step-cap instruction can be
   * delivered as a turn of its own.
   *
   * The host would accept a second `turn/start` and queue it (`ifBusy` defaults
   * to `queue`), but this adapter is one native turn per host turn, so a queued
   * submit would share the running turn's native id. Interrupting first is what
   * makes the instruction a turn of its own; a failure here leaves the turn
   * active, and the caller falls back to steering, which is today's behaviour
   * rather than a new failure mode.
   *
   * The ack is a wait, not a fact. A host that accepted the interrupt and lost
   * the ack still ends the turn, which the loop below observes; a host that
   * answers nothing must not park the step. The same ack deadline as every
   * other command bounds this wait, and a timeout leaves the turn active so
   * the caller steers rather than starting a second turn.
   */
  private async closeCappedTurn(live: LiveSession): Promise<void> {
    const turnId = live.activeTurnId;
    if (!live.hasActiveTurn || turnId === null) return;
    const deadline = live.muse.ackDeadlineMs ?? DEFAULT_ACK_DEADLINE_MS;
    try {
      await bounded(
        live.muse.interruptTurn({ turnId }),
        deadline,
        undefined,
        "turn/interrupt",
      );
    } catch {
      return;
    }
    // The interrupt was accepted: no result for a handed-off call can arrive
    // now, and the finish event may lag or never come. Reject those here
    // rather than leaving the bridge parked on a dead turn; calls still
    // queued for the next step are untouched.
    live.rejectHandedOff(new Error("Turn closed before the tool result arrived"));
    // The turn is over as far as Muse is concerned; wait for its finish event
    // so the next start is not refused, and force the flag if it never comes.
    for (let waited = 0; waited < 20 && live.hasActiveTurn; waited += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (live.hasActiveTurn) live.setActiveTurn(false);
  }

  /** Title, compaction summary, and generate run as one-off Muse turns. */
  private async runUtility(
    kind: RequestKind,
    options: LanguageModelV3CallOptions,
    directory: string,
    tools: ToolDefinition[],
  ): Promise<LanguageModelV3StreamResult> {
    const started = Date.now();
    const content: Array<{ type: "text"; text: string }> = [];
    let skipped = 0;
    for (const message of options.prompt) {
      if (message.role !== "system" && message.role !== "user") continue;
      if (typeof message.content === "string") {
        content.push({ type: "text", text: message.content });
        continue;
      }
      for (const part of message.content) {
        if (part.type === "text") content.push({ type: "text", text: part.text });
        else skipped += 1;
      }
    }
    // A utility request carries text only, so an image or file in the prompt is
    // lost before the model sees it. Name the loss once, in bounds: no bytes,
    // no filename, no claim that the media was read or can be recovered from
    // this request. The count is capped so repeated parts cannot grow the text.
    if (skipped > 0) {
      const shown = skipped > 99 ? "99+" : String(skipped);
      content.push({
        type: "text",
        text: `[omitted: ${shown} attachment${skipped === 1 ? "" : "s"} not included in this request.]`,
      });
    }
    // Both signals stop work. Only reader cancellation closes the stream
    // itself, so caller aborts still receive the terminal error.
    const reader = new AbortController();
    const signal = options.abortSignal ? AbortSignal.any([reader.signal, options.abortSignal]) : reader.signal;
    let controller!: ReadableStreamDefaultController<LanguageModelV3StreamPart>;
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (value) => {
        controller = value;
        value.enqueue({ type: "stream-start", warnings: [] });
        value.enqueue({ type: "text-start", id: "utility-0" });
      },
      cancel: reason => reader.abort(reason),
    });

    void (async () => {
      try {
        const result = await this.registry.runOnce(directory, content, signal, tools, this.modelId);
        if (reader.signal.aborted) return;
        void appendUsage({
          ts: new Date().toISOString(),
          sessionID: (options.headers?.[HEADERS.session] as string | undefined) ?? "utility",
          step: 0,
          kind,
          model: this.modelId,
          input: result.usage.inputTokens ?? 0,
          cached: result.usage.cachedInputTokens ?? 0,
          cacheWrite: result.usage.cacheWriteTokens ?? 0,
          output: result.usage.outputTokens ?? 0,
          toolCalls: 0,
          wallMs: Math.max(0, Date.now() - started),
          seed: "delta",
        });
        controller.enqueue({ type: "text-delta", id: "utility-0", delta: result.text });
        controller.enqueue({ type: "text-end", id: "utility-0" });
        controller.enqueue({
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: toAIUsage(result.usage),
        });
      } catch (error) {
        if (!reader.signal.aborted) {
          controller.enqueue({ type: "error", error });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: "error", raw: "error" },
            usage: toAIUsage({}),
          });
        }
      } finally {
        if (!reader.signal.aborted) controller.close();
      }
    })();

    return { stream };
  }
}
