/**
 * Where the replay budget goes, as a plan rather than an accumulator.
 *
 * The renderer used to fill a prefix: it kept the oldest blocks and dropped
 * from the tail, then rescued the newest user turn. That keeps stale tool
 * output and throws away the state the assistant just acted on, then bolts the
 * newest question onto a transcript whose supporting evidence was evicted.
 * Every harness surveyed in `scratch/plan/research-v2/03-eviction.md` pins the
 * first user message and the newest turn and keeps a recent verbatim tail.
 *
 * This module chooses that boundary and how much of each unit survives; the
 * renderer only serializes the result. The ladder is opencode's
 * `TRANSCRIPT_LEVELS`: degrade proportionally, oldest-first, and never let the
 * newest exchange vanish. A level is only raised when the previous one does
 * not fit, and the seam between kept and dropped turns only moves when no
 * level fits at the current seam — because moving the seam is what rewrites a
 * cached prefix.
 */

/** Degradation steps, cheapest first. Level 0 uses the normal block caps. */
export type Level = 0 | 1 | 2 | 3 | 4;

export interface UnitRender {
  readonly text: string;
  /** Characters of the unit's body this render dropped, as the marker counts them. */
  readonly omitted: number;
  /** Role headers rewritten inside the rendered body; absent means zero. */
  readonly rewrites?: number;
  /** Emitted source-body characters, after role rewriting and before markup. */
  readonly keptChars: number;
  /** Emitted loss-notice characters: `[truncated …]` markers and result stubs. */
  readonly markerChars: number;
  /** Emitted adapter characters: envelope, reminder, separators, sentences. */
  readonly framingChars: number;
  /** Source-body characters this render dropped. */
  readonly omittedBodyChars: number;
}

/**
 * One renderable block of the transcript.
 *
 * `read` is the only place a body is clipped, so the plan can re-render a unit
 * at any limit without duplicating the clipping rules. `stub` exists only for
 * units whose body can be replaced by a disclosed stub (tool results).
 */
export interface PlanUnit {
  readonly kind: "text" | "tool-call" | "tool-result" | "note";
  readonly user?: boolean;
  readonly unsuccessful?: boolean;
  /** Body characters before any clip; what the unit would cost in full. */
  readonly bodyChars: number;
  /** Renderable source characters: 0 for adapter notes and empty bodies. */
  readonly sourceChars: number;
  readonly tool: boolean;
  /**
   * Signature of the turn that owns this unit, stamped when the turn is built.
   * A loss is keyed by this, not by an index: turns are appended, so an index
   * recorded on one render points at a different turn on the next.
   */
  readonly turn: string;
  read(limit: number): UnitRender;
  stub?(): UnitRender;
}

/**
 * One turn's loss, as the ledger records it (P-25).
 *
 * `chars` is source-body characters, the same quantity `truncated` and
 * `omittedBodyChars` are defined on. A turn that lost both a clipped body and
 * a dropped unit gets one entry and the stronger action.
 */
export interface Action {
  readonly turn: string;
  readonly action: "clipped" | "dropped";
  readonly chars: number;
}

export interface PlanTurn {
  readonly units: readonly PlanUnit[];
  /** Content digest used to re-find this turn after a rewrite. */
  readonly signature: string;
}

/** What the previous render chose, so the next one can stay put. */
export interface RenderMemory {
  readonly level: Level;
  readonly anchor: number;
  readonly anchorSignature: string;
}

export interface PlanInput {
  readonly turns: readonly PlanTurn[];
  /** Characters available to the replay body, including the harness note. */
  readonly budget: number;
  /**
   * Adapter framing; dropped first because losing it loses no content. It is
   * a statement about the tool blocks below it, so it is emitted only when the
   * chosen level actually keeps one (levels 3 and 4 keep none) and the cap can
   * hold it. At level 1 it is paid for out of clipped bodies, which carry their
   * own marker (L6b).
   */
  readonly note: string;
  /** Index of the turn holding the first user message; always pinned. */
  readonly headTurn: number;
  /** The per-block cap the caller asked for, used at level 0. */
  readonly maxBodyChars: number;
  readonly memory?: RenderMemory;
  /** Fraction of the budget a seam move must free to be worth it. */
  readonly marginRatio?: number;
}

export interface PlanResult {
  readonly parts: readonly string[];
  readonly level: Level;
  readonly markers: number;
  readonly blockMarkers: number;
  readonly gapMarkers: number;
  /**
   * Characters omitted as the markers count them (wire length). Not the same
   * quantity as `omittedBodyChars` when a body was role-rewritten.
   */
  readonly charsOmitted: number;
  /** Source-body characters dropped, summed across every unit. */
  readonly omittedBodyChars: number;
  /** Source-body characters before clipping, summed across every unit. */
  readonly inputChars: number;
  /** Emitted source-body characters, after role rewriting. */
  readonly keptChars: number;
  /** Emitted loss-notice characters: `[truncated …]` markers and result stubs. */
  readonly markerChars: number;
  /** Emitted adapter characters, including all part separators. */
  readonly framingChars: number;
  /** Length of `parts.join("\n\n")`. */
  readonly renderedChars: number;
  readonly blocksDropped: number;
  readonly toolBlocks: number;
  readonly headerRewrites: number;
  readonly budgetUnachievable: boolean;
  /**
   * Sparse loss ledger, one entry per turn that lost source bytes, in turn
   * order. A turn dropped whole is described by `turnsOmitted` and the gap
   * marker, not here; a lossless render has no entries.
   */
  readonly actions: readonly Action[];
  readonly memory: RenderMemory;
}

/**
 * One segmenter for the process. Constructing one costs ~49 µs on Node —
 * twice the 120k-unit clip — and grapheme rules are locale-independent, so
 * there is no reason to make a second. `null` means the runtime cannot
 * provide one and the code-unit backoff takes over.
 */
const graphemeSegmenter: Intl.Segmenter | null = (() => {
  try {
    return typeof Intl.Segmenter === "function"
      ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
      : null;
  } catch {
    return null;
  }
})();

/**
 * The fallback: back off to a boundary that does not split a surrogate pair.
 * It leaves ZWJ emoji, flags, and combining sequences splittable, so it is
 * only for runtimes without `Intl.Segmenter` (small-ICU builds can even
 * segfault on the segmenter, which no guard can catch).
 */
export function clipAtCodeUnits(text: string, limit: number): number {
  if (limit >= text.length) return text.length;
  if (limit <= 0) return 0;
  let end = limit;
  // Step back while the code unit at the boundary is a low surrogate whose
  // partner would be cut off.
  while (end > 0 && end < text.length) {
    const code = text.charCodeAt(end);
    const isLow = code >= 0xdc00 && code <= 0xdfff;
    if (!isLow) break;
    const previous = text.charCodeAt(end - 1);
    if (previous < 0xd800 || previous > 0xdbff) break;
    end -= 1;
  }
  return end;
}

/**
 * Split the slice inside a surrogate pair. The resulting lone surrogate is
 * escaped by `JSON.stringify` into invalid JSON, which Anthropic and OpenAI
 * reject (claude-code #44230, opencode #17758), so every cut is moved to the
 * next boundary the input actually has. Grapheme boundaries are finer than
 * code points, and a pair is always one cluster.
 */
function clipEnd(text: string, limit: number): number {
  if (graphemeSegmenter === null) return clipAtCodeUnits(text, limit);
  try {
    let end = 0;
    // `segment` is lazy, so this stops at the first cluster that would cross
    // the limit instead of walking the whole body.
    for (const { segment } of graphemeSegmenter.segment(text)) {
      const next = end + segment.length;
      if (next > limit) break;
      end = next;
    }
    return end;
  } catch {
    return clipAtCodeUnits(text, limit);
  }
}

/** The result of a clip: what survived and how much body it dropped. */
export interface Clip {
  readonly text: string;
  readonly omitted: number;
}

/**
 * Clip to at most `limit` UTF-16 code units at a grapheme boundary. Clipping
 * cannot create a lone surrogate, but it can split a ZWJ emoji, a flag, or a
 * combining sequence: valid text that renders wrong and tokenizes differently.
 * The marker is reserved by the caller, so `limit` is pure body budget.
 */
export function clip(text: string, limit: number): Clip {
  if (text.length <= limit) return { text, omitted: 0 };
  if (limit <= 0) return { text: "", omitted: text.length };
  const end = clipEnd(text, limit);
  return { text: text.slice(0, end), omitted: text.length - end };
}

/**
 * The marker is self-describing and sits at the position of the loss: a
 * partial block gets it before the retained text, because a trailing
 * `[partial]` is the form readers and models skip. It says how much went. It
 * does not name a forbidden behaviour: a prohibition primes the behaviour
 * (Q11, R3).
 *
 * It also does not promise a recovery the reader cannot perform. "Re-run the
 * tool" was false for a gap — re-running restores neither the dropped user
 * turns nor the dropped assistant text, and a tool call can have side effects.
 * A false recovery path turns "I cannot see this" into "I chose not to fetch
 * it", which invites loops (P-8, research-v7/26).
 *
 * It used to say the full transcript was "still in this session". After
 * compaction that is false: the session keeps a summary, not the bytes, and a
 * model told the text is available has been invited to ask for what no longer
 * exists. The marker now states the loss and stops (L6). It names no holder,
 * because naming one it cannot verify is the same claim in a softer voice.
 */
export function marker(omitted: number, where: "block" | "gap", turns?: number): string {
  if (where === "gap" && turns !== undefined && turns > 0) {
    const noun = turns === 1 ? "earlier turn" : "earlier turns";
    return `[truncated: ${omitted} chars in ${turns} ${noun} omitted; that text is not in this context.]`;
  }
  const place = where === "block" ? " omitted from the end of this block" : " of earlier turns omitted";
  return `[truncated: ${omitted} chars${place}; that text is not in this context.]`;
}

/** A marker for a whole span of tool evidence removed at level 3. */
export function rangeMarker(omitted: number): string {
  return `[truncated: ${omitted} chars of tool calls and results omitted; that text is not in this context.]`;
}

/**
 * The shortest marker the contract treats as disclosure (Q5). At or above it a
 * prefix of `[truncated` is emitted; below it the renderer emits nothing rather
 * than a bare `[`, and the loss is reported through `budgetUnachievable`.
 *
 * A floor of 10 emits the whole word `[truncated`. A floor of 9 emits
 * `[truncate`, which is not a fragment of the same word but the imperative —
 * design systems (Primer, Maersk, PatternFly) all say status text must not
 * split words (research-v5/15).
 */
export const MARKER_FLOOR = 10;

/**
 * A marker that fits a cap smaller than the full sentence. A cap below the
 * floor cannot carry a recognisable notice, so it carries none and the result
 * keeps the contract that the rendered text never exceeds the requested cap.
 */
export function fittedMarker(
  omitted: number,
  where: "block" | "gap",
  maxChars: number,
  turns?: number,
): string {
  const full = marker(omitted, where, turns);
  if (full.length <= maxChars) return full;
  const short =
    where === "block"
      ? `[truncated: ${omitted} chars omitted from the end of this block]`
      : `[truncated: ${omitted} chars of earlier turns omitted]`;
  if (short.length <= maxChars) return short;
  const compact = "[truncated]";
  if (compact.length <= maxChars) return compact;
  if (maxChars < MARKER_FLOOR) return "";
  return compact.slice(0, maxChars);
}

interface ActionDraft {
  turn: string;
  action: "clipped" | "dropped";
  chars: number;
}

interface Selection {
  readonly level: Level;
  readonly parts: string[];
  readonly actions: Map<string, ActionDraft>;
  blockMarkers: number;
  gapMarkers: number;
  charsOmitted: number;
  omittedBodyChars: number;
  keptChars: number;
  markerChars: number;
  framingChars: number;
  blocksDropped: number;
  toolBlocks: number;
  headerRewrites: number;
  budgetUnachievable: boolean;
}

interface Layout {
  /** The pinned head turn, when it falls before the kept tail. */
  readonly head: readonly PlanUnit[];
  readonly tail: readonly PlanUnit[];
  /** Turns strictly between the head and the tail. */
  readonly gap: readonly PlanUnit[];
  readonly gapChars: number;
  /** How many turns the gap marker stands for; 0 means "no turn count". */
  readonly gapTurns: number;
}

interface Reader {
  read(unit: PlanUnit, limit: number): UnitRender;
  stub(unit: PlanUnit): UnitRender | undefined;
}

function sizeOf(parts: readonly string[]): number {
  let total = 0;
  for (let index = 0; index < parts.length; index += 1) {
    total += parts[index]!.length + (index > 0 ? 2 : 0);
  }
  return total;
}

function isBody(unit: PlanUnit): boolean {
  return unit.kind === "tool-call" || unit.kind === "tool-result";
}

function makeReader(): Reader {
  const cache = new Map<PlanUnit, Map<number, UnitRender | null>>();
  return {
    read(unit, limit) {
      let byLimit = cache.get(unit);
      if (byLimit === undefined) {
        byLimit = new Map();
        cache.set(unit, byLimit);
      }
      const hit = byLimit.get(limit);
      if (hit !== undefined) {
        // `null` is the memo for "this unit has no stub"; never returned here.
        if (hit === null) return unit.read(limit);
        return hit;
      }
      const rendered = unit.read(limit);
      byLimit.set(limit, rendered);
      return rendered;
    },
    stub(unit) {
      if (unit.stub === undefined) return undefined;
      let byLimit = cache.get(unit);
      if (byLimit === undefined) {
        byLimit = new Map();
        cache.set(unit, byLimit);
      }
      const key = -1;
      const hit = byLimit.get(key);
      if (hit !== undefined && hit !== null) return hit;
      const rendered = unit.stub();
      byLimit.set(key, rendered);
      return rendered;
    },
  };
}

function layoutFor(
  turns: readonly PlanTurn[],
  anchor: number,
  headTurn: number,
  reader: Reader,
  maxBody: number,
): Layout {
  const tailStart = Math.max(0, Math.min(anchor, turns.length));
  const tail: PlanUnit[] = [];
  for (let index = tailStart; index < turns.length; index += 1) {
    tail.push(...turns[index]!.units);
  }
  const head: PlanUnit[] = [];
  const gap: PlanUnit[] = [];
  let gapChars = 0;
  let gapTurns = 0;
  for (let index = 0; index < tailStart; index += 1) {
    const turn = turns[index]!;
    if (index === headTurn) {
      head.push(...turn.units);
      continue;
    }
    if (turn.units.length > 0) gapTurns += 1;
    for (const unit of turn.units) {
      gap.push(unit);
      gapChars += reader.read(unit, maxBody).text.length;
    }
  }
  return { head, tail, gap, gapChars, gapTurns };
}

/**
 * Attribute source-body loss to the owning turn, merging per turn (P-25).
 *
 * A whole dropped unit is a stronger statement than a clipped prefix, so it
 * wins the merged entry; the characters still sum, because the turn lost both.
 */
function lost(
  selection: Selection,
  unit: PlanUnit,
  action: "clipped" | "dropped",
  chars: number,
): void {
  if (chars <= 0) return;
  const existing = selection.actions.get(unit.turn);
  if (existing === undefined) {
    selection.actions.set(unit.turn, { turn: unit.turn, action, chars });
    return;
  }
  existing.chars += chars;
  if (action === "dropped") existing.action = "dropped";
}

function appendUnits(
  selection: Selection,
  units: readonly PlanUnit[],
  level: Level,
  limit: number,
  maxBody: number,
  reader: Reader,
): void {
  let spanChars = 0;
  let spanBody = 0;
  let spanOpen = false;
  const closeSpan = (): void => {
    if (!spanOpen) return;
    spanOpen = false;
    const text = rangeMarker(spanChars);
    selection.parts.push(text);
    selection.blockMarkers += 1;
    selection.markerChars += text.length;
    selection.charsOmitted += spanChars;
    selection.omittedBodyChars += spanBody;
    spanChars = 0;
    spanBody = 0;
  };
  for (const unit of units) {
    if (level === 3 && (unit.kind === "tool-call" || unit.kind === "tool-result" || unit.kind === "note")) {
      const whole = reader.read(unit, maxBody);
      spanChars += whole.text.length;
      spanBody += unit.sourceChars;
      lost(selection, unit, "dropped", unit.sourceChars);
      if (whole.text.length > 0) selection.blocksDropped += 1;
      spanOpen = true;
      continue;
    }
    closeSpan();
    const whole = level === 2 && unit.kind === "tool-result" ? reader.read(unit, limit) : undefined;
    const stub = level === 2 && unit.kind === "tool-result" ? reader.stub(unit) : undefined;
    // A stub carries a sentence of recovery instructions, so for a short
    // result it costs more than the body it replaces. Paying that cost would
    // make the ladder degrade the transcript and still overflow.
    const rendered = stub !== undefined && whole !== undefined && stub.text.length < whole.text.length ? stub : (whole ?? reader.read(unit, limit));
    if (rendered.text.length > 0) {
      selection.parts.push(rendered.text);
      selection.keptChars += rendered.keptChars;
      selection.markerChars += rendered.markerChars;
      selection.framingChars += rendered.framingChars;
    }
    selection.omittedBodyChars += rendered.omittedBodyChars;
    if (stub !== undefined && rendered === stub) {
      // A stub keeps a sentence and drops the body: the unit was dropped, not
      // clipped.
      lost(selection, unit, "dropped", rendered.omittedBodyChars);
    } else if (rendered.omittedBodyChars > 0) {
      lost(selection, unit, "clipped", rendered.omittedBodyChars);
    }
    if (rendered.omitted > 0) {
      // Count a notice only when the block emitted notice text. A clipped
      // whitespace-only result reports wire loss but renders the empty-result
      // sentence, so counting it would make `markers` disagree with the lines
      // in the text; the loss is still in `charsOmitted` and `truncated`.
      if (rendered.markerChars > 0) selection.blockMarkers += 1;
      selection.charsOmitted += rendered.omitted;
    }
    // A stubbed unit carries no body, so its source rewrites are not in the
    // text and are not counted. Only the render that was actually emitted counts.
    if (stub === undefined || rendered !== stub) selection.headerRewrites += rendered.rewrites ?? 0;
    // A block with no text is not evidence. Counting it would let the harness
    // note claim tool evidence the reader cannot see (L6b).
    if (unit.tool && rendered.text.length > 0) selection.toolBlocks += 1;
  }
  closeSpan();
}

function buildLevel(
  level: Level,
  layout: Layout,
  noteText: string,
  limit: number,
  maxBody: number,
  reader: Reader,
): Selection {
  const selection: Selection = {
    level,
    parts: [],
    actions: new Map(),
    blockMarkers: 0,
    gapMarkers: 0,
    charsOmitted: 0,
    omittedBodyChars: 0,
    keptChars: 0,
    markerChars: 0,
    framingChars: 0,
    blocksDropped: 0,
    toolBlocks: 0,
    headerRewrites: 0,
    budgetUnachievable: false,
  };
  if (noteText.length > 0) {
    selection.parts.push(noteText);
    selection.framingChars += noteText.length;
  }
  appendUnits(selection, layout.head, level, limit, maxBody, reader);
  if (layout.gapChars > 0) {
    const gapMarker = marker(layout.gapChars, "gap", layout.gapTurns);
    selection.parts.push(gapMarker);
    selection.gapMarkers += 1;
    selection.markerChars += gapMarker.length;
    selection.charsOmitted += layout.gapChars;
    for (const unit of layout.gap) {
      selection.omittedBodyChars += unit.sourceChars;
      if (reader.read(unit, maxBody).text.length > 0) selection.blocksDropped += 1;
    }
  }
  appendUnits(selection, layout.tail, level, limit, maxBody, reader);
  return selection;
}

/**
 * Level 1: clip long bodies harder until the whole transcript fits.
 *
 * The limit is shared by every body, so a single huge result cannot starve the
 * rest. Bodies shorter than the limit are not touched at all — clipping a
 * 10-character body to make room for an 80-character marker would cost more
 * than it saves. The descent is bounded; if it cannot reach the budget, the
 * boundary sweep below decides existence exactly. Only then does level 1 report
 * failure and the ladder move on.
 */
function fitTight(
  layout: Layout,
  noteText: string,
  maxBody: number,
  budget: number,
  reader: Reader,
): Selection | undefined {
  const bodies = [...layout.head, ...layout.tail].filter(isBody);
  let limit = maxBody;
  for (let step = 0; step < 24; step += 1) {
    const selection = buildLevel(1, layout, noteText, limit, maxBody, reader);
    const size = sizeOf(selection.parts);
    if (size <= budget) return selection;
    if (limit === 0) break;
    const deficit = size - budget;
    const shrinkable = bodies.filter((unit) => unit.bodyChars > limit).length;
    if (shrinkable === 0) {
      // Jump to the longest body that is not clipped yet, then clip it.
      let next = 0;
      for (const unit of bodies) {
        if (unit.bodyChars <= limit && unit.bodyChars > next) next = unit.bodyChars;
      }
      limit = next > 0 ? next - 1 : 0;
      continue;
    }
    limit = Math.max(0, limit - Math.max(1, Math.ceil(deficit / shrinkable)));
  }
  // The descent is bounded and its step is a guess, so it can expire a few
  // characters beside a feasible limit. Size is not monotone in the limit:
  // crossing below a body's length adds a whole marker to save one character.
  // It is, however, nondecreasing between two body lengths: every clipped body
  // gains one kept character while its marker can only lose a digit. So the
  // limits split into intervals keyed by the body lengths, feasibility is
  // monotone inside each, and a binary search over the intervals finds the
  // largest fitting limit exactly — instead of leaving a gap in the ladder.
  const edges = new Set<number>([0]);
  for (const unit of bodies) {
    if (unit.bodyChars <= maxBody) edges.add(unit.bodyChars);
  }
  const limits = [...edges].sort((a, b) => a - b);
  for (let index = limits.length - 1; index >= 0; index -= 1) {
    const left = limits[index]!;
    const right = index + 1 < limits.length ? limits[index + 1]! - 1 : maxBody;
    if (right < left) continue;
    if (sizeOf(buildLevel(1, layout, noteText, left, maxBody, reader).parts) > budget) continue;
    let lo = left;
    let hi = right;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (sizeOf(buildLevel(1, layout, noteText, mid, maxBody, reader).parts) <= budget) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return buildLevel(1, layout, noteText, lo, maxBody, reader);
  }
  return undefined;
}

function tryLevel(
  level: Level,
  layout: Layout,
  budget: number,
  note: string,
  maxBody: number,
  reader: Reader,
): Selection | undefined {
  // The note describes tool evidence. Levels 3 and 4 keep no tool unit at all,
  // so emitting it there would assert "the tool calls and results below already
  // ran" about a render with none. The gate is the emitted blocks, not the
  // level number: if a later level learns to keep one, it gets the note back
  // for free.
  const hasTool = [...layout.head, ...layout.tail].some((unit) => unit.tool);
  const attempts = note.length > 0 && hasTool ? [note, ""] : [""];
  for (const noteText of attempts) {
    const selection =
      level === 1
        ? fitTight(layout, noteText, maxBody, budget, reader)
        : buildLevel(level, layout, noteText, maxBody, maxBody, reader);
    if (selection === undefined || sizeOf(selection.parts) > budget) {
      if (noteText.length === 0) return undefined;
      continue;
    }
    // A tool unit whose body rendered empty is not evidence, so the note is
    // retried without it; the losing selection is discarded, not trimmed.
    if (noteText.length > 0 && selection.toolBlocks === 0) continue;
    return selection;
  }
  return undefined;
}

/**
 * Before losing whole turns, try successively smaller excerpts of old
 * observations. Keep the current request intact and give earlier user
 * messages and failed checks more room. This pass never separates a call
 * from its result. If framing alone costs too much, use the suffix ladder.
 */
function fitHistory(
  turns: readonly PlanTurn[],
  budget: number,
  maxBody: number,
  note: string,
  reader: Reader,
): Selection | undefined {
  const prior = turns.slice(0, -1).flatMap((turn) => turn.units);
  const newest = turns[turns.length - 1]!.units;
  // Below this floor a marker can cost more than the excerpt it replaces.
  const floor = 128;
  const layout: Layout = { head: prior, gap: [], gapChars: 0, gapTurns: 0, tail: newest };
  const current = new Set(newest);
  // Stable rungs: increasing a budget never removes a previously fitting cap.
  for (let limit = 2 ** Math.floor(Math.log2(budget)); limit >= floor; limit /= 2) {
    const bounded: Reader = {
      ...reader,
      read(unit, cap) {
        if (current.has(unit)) return reader.read(unit, cap);
        const share = unit.user || unit.unsuccessful ? limit : Math.max(floor, Math.floor(limit / 4));
        if (unit.tool) return reader.read(unit, Math.min(cap, share));
        const full = reader.read(unit, cap);
        if (unit.kind !== "text" || full.text.length <= share + floor) return full;
        const head = clip(full.text, Math.ceil(share / 2)).text;
        const start = full.text.length - Math.floor(share / 2);
        const boundary = graphemeSegmenter?.segment(full.text).containing(start)?.index;
        const tail = full.text.slice(boundary ?? clipAtCodeUnits(full.text, start));
        const omitted = full.text.length - head.length - tail.length;
        if (omitted <= 0) return full;
        const notice = `[truncated: ${omitted} chars omitted from the middle of this block; that text is not in this context.]`;
        return {
          text: `${head}\n${notice}\n${tail}`,
          omitted, omittedBodyChars: omitted, keptChars: head.length + tail.length,
          markerChars: notice.length, framingChars: 2,
        };
      },
    };
    const selection = tryLevel(0, layout, budget, note, maxBody, bounded);
    if (selection) return selection;
  }
  return undefined;
}

function droppedChars(
  turns: readonly PlanTurn[],
  kept: ReadonlySet<PlanUnit>,
  maxBody: number,
  reader: Reader,
): { chars: number; body: number; blocks: number } {
  let chars = 0;
  let body = 0;
  let blocks = 0;
  for (const turn of turns) {
    for (const unit of turn.units) {
      if (kept.has(unit)) continue;
      const whole = reader.read(unit, maxBody);
      chars += whole.text.length;
      body += unit.sourceChars;
      if (whole.text.length > 0) blocks += 1;
    }
  }
  return { chars, body, blocks };
}

function levelFourSelection(
  turns: readonly PlanTurn[],
  headTurn: number,
  budget: number,
  maxBody: number,
  reader: Reader,
): Selection {
  const last = turns.length - 1;
  const newest = turns[last]!;
  const textUnits = newest.units.filter((unit) => unit.kind === "text");
  // Level 4 keeps the newest turn and, when it fits, the head turn. Every turn
  // in [0, last) that is not the head is therefore part of the gap, and the
  // marker counts them the same way `layoutFor` does.
  let gapTurns = 0;
  for (let index = 0; index < last; index += 1) {
    if (index === headTurn) continue;
    if (turns[index]!.units.length > 0) gapTurns += 1;
  }
  // Never a lone tool unit: a result without its call teaches the model that
  // results arrive unexplained. If the newest turn has no text, it gets the
  // marker and nothing else.
  const source = new Set(textUnits);
  const textOf = (units: readonly PlanUnit[]): Array<{ unit: PlanUnit; text: string }> =>
    units
      .map((unit) => ({ unit, text: reader.read(unit, maxBody).text }))
      .filter((pair) => pair.text.length > 0);
  // H3: clip each unit, then join. Clipping the join would hide which unit
  // paid for the loss and would split a grapheme at a separator boundary.
  const newestPairs = textOf([...source]);
  const newestTexts = newestPairs.map((pair) => pair.text);
  const newestText = newestTexts.join("\n\n");
  const headUnits =
    headTurn !== last && turns[headTurn] !== undefined
      ? turns[headTurn]!.units.filter((unit) => unit.kind === "text")
      : [];
  const headPairs = textOf(headUnits);
  const headTexts = headPairs.map((pair) => pair.text);
  const headText = headTexts.join("\n\n");

  const clipTexts = (
    pairs: readonly { unit: PlanUnit; text: string }[],
    room: number,
  ): {
    text: string;
    keptChars: number;
    framingChars: number;
    omitted: number;
    losses: Array<{ unit: PlanUnit; action: "clipped" | "dropped"; chars: number }>;
  } => {
    const texts = pairs.map((pair) => pair.text);
    const total = texts.reduce((count, text) => count + text.length, 0);
    const separators = 2 * Math.max(0, texts.length - 1);
    const kept: string[] = [];
    const losses: Array<{ unit: PlanUnit; action: "clipped" | "dropped"; chars: number }> = [];
    let omitted = 0;
    if (total + separators <= room) {
      kept.push(...texts);
    } else if (total > 0) {
      // Proportional shares, so one huge unit cannot take every other unit's
      // room. Each unit is clipped on its own grapheme boundaries.
      const denominator = total + separators;
      for (const pair of pairs) {
        const share = Math.max(0, Math.floor((room * pair.text.length) / denominator));
        const clipped = clip(pair.text, share);
        omitted += clipped.omitted;
        if (clipped.omitted > 0) {
          losses.push({
            unit: pair.unit,
            action: clipped.text.length > 0 ? "clipped" : "dropped",
            chars: clipped.omitted,
          });
        }
        if (clipped.text.length > 0) kept.push(clipped.text);
      }
    } else {
      kept.push(...texts);
    }
    return {
      text: kept.join("\n\n"),
      keptChars: kept.reduce((count, text) => count + text.length, 0),
      framingChars: 2 * Math.max(0, kept.length - 1),
      omitted,
      losses,
    };
  };

  const attempt = (includeHead: boolean): Selection | undefined => {
    const headPart = includeHead ? headText : "";
    const headKept = headTexts.reduce((count, text) => count + text.length, 0);
    const headFraming = 2 * Math.max(0, headTexts.length - 1);
    const reserved = headPart.length > 0 ? headPart.length + 2 : 0;
    const available = Math.max(0, budget - reserved);
    const keptSet = new Set([...source, ...(includeHead ? headUnits : [])]);
    const dropped = droppedChars(turns, keptSet, maxBody, reader);

    // The notice's fitted length depends on what is kept, and what is kept
    // depends on the room the notice leaves. Reserve a notice first when loss
    // is certain, then iterate to the fixed point.
    const fit = (
      roomForText: number,
    ): {
      kept: string;
      notice: string;
      omitted: number;
      omittedBody: number;
      keptChars: number;
      framingChars: number;
      losses: Array<{ unit: PlanUnit; action: "clipped" | "dropped"; chars: number }>;
    } => {
      const clipped = clipTexts(newestPairs, Math.max(0, roomForText));
      // The marker claims wire characters — what the render would have shown —
      // so it agrees with `charsOmitted`. Source-body loss is tracked
      // separately as `omittedBody`, which is what `truncated` is defined on.
      const omittedBody = dropped.body + clipped.omitted;
      const omitted = dropped.chars + clipped.omitted;
      // The two separator characters are only spent when there is retained text
      // to separate the notice from; a lone marker may use the whole budget.
      const room = available - clipped.keptChars - (clipped.keptChars > 0 ? 2 : 0);
      const notice = omitted > 0 ? fittedMarker(omitted, "gap", Math.max(0, room), gapTurns) : "";
      return {
        kept: clipped.text,
        notice,
        omitted,
        omittedBody,
        keptChars: clipped.keptChars,
        framingChars: clipped.framingChars,
        losses: clipped.losses,
      };
    };
    const certain = dropped.chars > 0 || newestText.length + 2 > available;
    if (
      includeHead &&
      certain &&
      fittedMarker(dropped.chars + newestText.length, "gap", budget, gapTurns).length > 0 &&
      fittedMarker(dropped.chars + newestText.length, "gap", available, gapTurns).length === 0
    ) {
      // The head fits only by spending the room a recognisable marker needs.
      // A marker outranks a few characters of the newest question: silence is
      // the one outcome the contract forbids (Q5).
      return undefined;
    }
    const seed = certain ? fittedMarker(dropped.chars + newestText.length, "gap", available, gapTurns) : "";
    let state = fit(Math.max(0, available - (seed.length > 0 ? seed.length + 2 : 0)));
    for (let pass = 0; pass < 3; pass += 1) {
      const room = Math.max(0, available - (state.notice.length > 0 ? state.notice.length + 2 : 0));
      const next = fit(room);
      if (next.kept === state.kept && next.notice === state.notice) break;
      state = next;
    }

    let parts = [headPart, state.notice, state.kept].filter((part) => part.length > 0);
    if (sizeOf(parts) > budget) {
      state = fit(0);
      parts = [headPart, state.notice, state.kept].filter((part) => part.length > 0);
    }

    const overflow = newestText.length - state.kept.length;
    // The head is dropped only when the newest exchange itself is what does
    // not fit. If the newest message alone exceeds the budget, clipping it is
    // forced and the pinned first message still fits beside it.
    const forced = newestText.length + 2 > available;
    if (includeHead && overflow > 0 && !forced) return undefined;
    if (sizeOf(parts) > budget) return undefined;
    const selection: Selection = {
      level: 4,
      parts,
      actions: new Map(),
      blockMarkers: 0,
      // Consecutive losses are one gap; `truncated` must mean a marker is in
      // the text, so an empty notice (a cap too small to hold it) is not one.
      gapMarkers: state.notice.length > 0 ? 1 : 0,
      charsOmitted: state.omitted,
      omittedBodyChars: state.omittedBody,
      keptChars: (includeHead ? headKept : 0) + state.keptChars,
      markerChars: state.notice.length,
      // Inter-part separators are added once, by `planRender`, for every level.
      framingChars: (includeHead ? headFraming : 0) + state.framingChars,
      blocksDropped: dropped.blocks,
      toolBlocks: 0,
      // Level 4 keeps only text units, so it can never emit a rewritten body.
      headerRewrites: 0,
      // Loss with no room to disclose it. Keyed on wire loss, because adapter
      // text dropped is still an undisclosed omission even though no source
      // body was lost.
      budgetUnachievable: state.omitted > 0 && state.notice.length === 0,
    };
    for (const loss of state.losses) {
      lost(selection, loss.unit, loss.action, loss.chars);
    }
    return selection;
  };

  const withHead = headText.length > 0 ? attempt(true) : undefined;
  return withHead ?? attempt(false)!;
}

function recall(memory: RenderMemory | undefined, turns: readonly PlanTurn[]): number | undefined {
  if (memory === undefined || memory.anchorSignature.length === 0) return undefined;
  // Identity, not index: turns are only appended, so the stored index drifts.
  // Look up the signature and take the newest match, which is the turn that
  // was last when the seam was chosen.
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    if (turns[index]!.signature === memory.anchorSignature) return index;
  }
  return undefined;
}

function seamDropped(
  turns: readonly PlanTurn[],
  anchor: number,
  headTurn: number,
  maxBody: number,
  reader: Reader,
): number {
  let total = 0;
  for (let index = 0; index < anchor && index < turns.length; index += 1) {
    if (index === headTurn) continue;
    for (const unit of turns[index]!.units) total += reader.read(unit, maxBody).text.length;
  }
  return total;
}

/**
 * Choose the render plan.
 *
 * Order of preference: the remembered seam (so a cache prefix does not move
 * without reason), the most turns that fit at the lowest level, and only then
 * level 4. A seam move must free at least `marginRatio` of the budget, the
 * `clear_at_least` rule from Anthropic's cache; a small overflow is absorbed by
 * the ladder first, because a level change rewrites less of the prefix than
 * dropping a turn does not — see the note in the STATE ledger for T1.
 */
/**
 * The ledger in turn order. Selection builds head, gap and tail separately, so
 * insertion order is not prompt order; sorting by the turn's index restores it
 * without trusting an index stored on the row.
 */
function orderedActions(
  actions: ReadonlyMap<string, ActionDraft>,
  turns: readonly PlanTurn[],
): Action[] {
  if (actions.size === 0) return [];
  const order = new Map<string, number>();
  for (let index = 0; index < turns.length; index += 1) {
    const signature = turns[index]!.signature;
    if (!order.has(signature)) order.set(signature, index);
  }
  return [...actions.values()]
    .sort(
      (a, b) =>
        (order.get(a.turn) ?? Number.MAX_SAFE_INTEGER) -
        (order.get(b.turn) ?? Number.MAX_SAFE_INTEGER),
    )
    .map((draft) => ({ turn: draft.turn, action: draft.action, chars: draft.chars }));
}

export function planRender(input: PlanInput): PlanResult {
  const turns = input.turns;
  const budget = Math.max(0, input.budget);
  const maxBody = Math.max(0, input.maxBodyChars);
  const reader = makeReader();
  if (turns.length === 0) {
    return {
      parts: [],
      level: 0,
      markers: 0,
      blockMarkers: 0,
      gapMarkers: 0,
      charsOmitted: 0,
      omittedBodyChars: 0,
      inputChars: 0,
      keptChars: 0,
      markerChars: 0,
      framingChars: 0,
      renderedChars: 0,
      blocksDropped: 0,
      toolBlocks: 0,
      headerRewrites: 0,
      budgetUnachievable: false,
      actions: [],
      memory: { level: 0, anchor: 0, anchorSignature: "" },
    };
  }
  const last = turns.length - 1;
  const headTurn = Math.max(0, Math.min(input.headTurn, last));
  const margin = input.marginRatio ?? 0.3;

  const attempted = new Map<string, Selection | undefined>();
  const fitAt = (level: Level, anchor: number): Selection | undefined => {
    const key = `${level}:${anchor}`;
    if (attempted.has(key)) return attempted.get(key);
    const layout = layoutFor(turns, anchor, headTurn, reader, maxBody);
    const selection = tryLevel(level, layout, budget, input.note, maxBody, reader);
    attempted.set(key, selection);
    return selection;
  };
  /** Smallest seam in [lo, hi] that fits at this level. */
  const firstFitting = (level: Level, lo: number, hi: number): number | undefined => {
    // Linear, not binary: pinning the head turn means fittability is not
    // monotone in the seam, and there is one seam per user turn.
    for (let anchor = lo; anchor <= hi; anchor += 1) {
      if (fitAt(level, anchor) !== undefined) return anchor;
    }
    return undefined;
  };
  const lowestLevelAt = (anchor: number): Selection | undefined => {
    for (const level of [0, 1, 2, 3] as const) {
      const selection = fitAt(level, anchor);
      if (selection !== undefined) return selection;
    }
    return undefined;
  };

  let chosen: { selection: Selection; anchor: number } | undefined;
  if (turns.length > 2 && Number.isFinite(budget) && !fitAt(0, 0)) {
    const retained = fitHistory(turns, budget, maxBody, input.note, reader);
    if (retained) chosen = { selection: retained, anchor: 0 };
  }
  const remembered = recall(input.memory, turns);
  if (chosen === undefined && remembered !== undefined) {
    const selection = lowestLevelAt(remembered);
    if (selection !== undefined) {
      chosen = { selection, anchor: remembered };
    } else {
      // No level fits at the remembered seam, so it must move. Move it far
      // enough that the freed content pays for the cache rewrite.
      const base = seamDropped(turns, remembered, headTurn, maxBody, reader);
      const target = margin * budget;
      for (let anchor = remembered + 1; anchor <= last; anchor += 1) {
        const candidate = lowestLevelAt(anchor);
        if (candidate === undefined) continue;
        const freed = seamDropped(turns, anchor, headTurn, maxBody, reader) - base;
        if (freed >= target || anchor === last) {
          chosen = { selection: candidate, anchor };
          break;
        }
      }
    }
  }
  if (chosen === undefined) {
    // Level-major, like opencode's ladder: at the lowest level, keep the
    // longest suffix that fits; only when no suffix fits at that level does
    // the ladder degrade further. A level change rewrites less of the prefix
    // than dropping a turn does not — it degrades bodies inside turns that
    // stay, so it is tried per seam first.
    for (const level of [0, 1, 2, 3] as const) {
      const seam = firstFitting(level, 0, last);
      if (seam === undefined) continue;
      chosen = { selection: fitAt(level, seam)!, anchor: seam };
      break;
    }
  }
  if (chosen === undefined) {
    chosen = { selection: levelFourSelection(turns, headTurn, budget, maxBody, reader), anchor: last };
  }

  const { selection, anchor } = chosen;
  // Every part is either a unit render (already decomposed) or a marker (the
  // gap or a level-3 span). The `\n\n` between parts is adapter framing.
  const framingChars = selection.framingChars + 2 * Math.max(0, selection.parts.length - 1);
  const renderedChars = sizeOf(selection.parts);
  let inputChars = 0;
  for (const turn of turns) {
    for (const unit of turn.units) inputChars += unit.sourceChars;
  }
  return {
    parts: selection.parts,
    level: selection.level,
    markers: selection.blockMarkers + selection.gapMarkers,
    blockMarkers: selection.blockMarkers,
    gapMarkers: selection.gapMarkers,
    charsOmitted: selection.charsOmitted,
    omittedBodyChars: selection.omittedBodyChars,
    inputChars,
    keptChars: selection.keptChars,
    markerChars: selection.markerChars,
    framingChars,
    renderedChars,
    blocksDropped: selection.blocksDropped,
    toolBlocks: selection.toolBlocks,
    headerRewrites: selection.headerRewrites,
    budgetUnachievable: selection.budgetUnachievable,
    actions: orderedActions(selection.actions, turns),
    memory: {
      level: selection.level,
      anchor,
      anchorSignature: turns[anchor]?.signature ?? "",
    },
  };
}
