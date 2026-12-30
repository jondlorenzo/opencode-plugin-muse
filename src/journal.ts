import type {
  LanguageModelV3Message,
  LanguageModelV3Prompt,
  LanguageModelV3ToolResultPart,
} from "@ai-sdk/provider";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { sha256, stableStringify } from "./fingerprint.js";
import { stateDirectory } from "./usage-ledger.js";

/**
 * A bounded durability journal for logical tool calls.
 *
 * This is a record of intent, not a recovery engine. A row says that this
 * process was about to hand a call to OpenCode (`INTENT`), that the call had
 * been enqueued (`ARMED`), or that a result was observed (`DONE`). No row says
 * that an external effect happened exactly once: the effect is executed
 * outside this process, and a local `DONE` only proves that a result was
 * produced for that id.
 *
 * One JSONL file per OpenCode session under `stateDirectory()/journal`. Each
 * row is one small single write with `O_APPEND`, so two writers cannot
 * interleave a line. `INTENT` and `DONE` are fsynced; `ARMED` is not. The file
 * carries no raw arguments, no tool output, no prompt text, and no paths —
 * arguments are reduced to a SHA-256 of canonical JSON.
 */

/** The phase a logical call has reached. `DONE` is a result, not an effect. */
export type JournalPhase = "INTENT" | "ARMED" | "DONE";

/** The identity fields every row repeats, so any row is self-describing. */
export interface JournalCall {
  /** Minted once per logical call, independently of the provider id. */
  readonly id: string;
  readonly session: string;
  /** The provider `toolCallId`; a join key, never a call key. */
  readonly toolCallId: string;
  readonly tool: string;
  /** SHA-256 of canonical JSON arguments. The arguments themselves are absent. */
  readonly argsHash: string;
  /** Host turn id, when one was active. */
  readonly turn: string | null;
}

export interface JournalRow extends JournalCall {
  readonly v: 1;
  readonly phase: JournalPhase;
  readonly ts: string;
  /** Set only when a prompt-carried result closed the call. */
  readonly source?: "prompt";
}

export interface JournalRead {
  readonly rows: readonly JournalRow[];
  /** Calls whose last phase is `INTENT` or `ARMED`, in first-seen order. */
  readonly unresolved: readonly JournalCall[];
  /** The last line was incomplete and was dropped rather than read as a call. */
  readonly torn: boolean;
  /** Non-empty lines that were not a valid v1 row. */
  readonly invalid: number;
}

/**
 * The storage seam. The real backend is a JSONL file; tests inject an
 * in-memory backend so failure modes need no disk.
 */
export interface JournalBackend {
  /** Append one complete line. `durable` fsyncs the file before returning. */
  append(line: string, durable: boolean): void;
  /** The current file bytes; empty when the file does not exist. */
  read(): string;
}

export interface JournalOptions {
  readonly now?: () => Date;
  readonly mint?: () => string;
}

/** SHA-256 of canonical JSON. Arrays keep order; object keys are sorted. */
export function argsHash(input: unknown): string {
  return sha256(stableStringify(input));
}

/** `$XDG_STATE_HOME/opencode-muse/journal/<session>.jsonl`. */
export function journalPath(sessionID: string, env: NodeJS.ProcessEnv = process.env): string {
  const safe = sessionID.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80);
  const name = safe === sessionID ? safe : `${safe}-${sha256(sessionID).slice(0, 16)}`;
  return join(stateDirectory(env), "journal", `${name}.jsonl`);
}

/** A directory fsync is not available on Windows; the syscall is skipped there. */
const DIRECTORY_FSYNC = process.platform !== "win32";

/** The real single-file backend: `O_APPEND`, `0600`, `0700`, fsync. */
export class FileJournalBackend implements JournalBackend {
  /**
   * `sync` is the file-descriptor flush. It is injectable only so crash tests
   * can make a real `fsync` fail after the bytes are written; production keeps
   * the default. Directory fsync is never injectable.
   */
  constructor(
    readonly path: string,
    private readonly sync: (fd: number) => void = fsyncSync,
  ) {}

  append(line: string, durable: boolean): void {
    const directory = dirname(this.path);
    const directoryExisted = existsSync(directory);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!directoryExisted && DIRECTORY_FSYNC) {
      try {
        chmodSync(directory, 0o700);
      } catch {
        // The mode is advisory here; the file itself is still 0600.
      }
    }
    const existed = existsSync(this.path);
    const fd = openSync(this.path, "a+", 0o600);
    try {
      if (DIRECTORY_FSYNC) {
        try {
          fchmodSync(fd, 0o600);
        } catch {
          // Existing files keep their mode; creation already used 0600.
        }
      }
      // A process killed mid-row leaves a fragment with no trailing newline.
      // Appending after it would merge that fragment with this valid row and
      // make the next record unreadable. Write the missing separator first: the
      // fragment stays visible as one invalid line, and this row stays whole.
      const size = fstatSync(fd).size;
      if (size > 0) {
        const last = Buffer.allocUnsafe(1);
        readSync(fd, last, 0, 1, size - 1);
        if (last[0] !== 0x0a) writeSync(fd, "\n");
      }
      const buffer = Buffer.from(line, "utf8");
      let offset = 0;
      while (offset < buffer.length) {
        offset += writeSync(fd, buffer, offset, buffer.length - offset);
      }
      if (durable) this.sync(fd);
    } finally {
      closeSync(fd);
    }
    // The directory entry itself is durable once, after the file is created.
    if (!existed && DIRECTORY_FSYNC) {
      const directoryFd = openSync(directory, "r");
      try {
        fsyncSync(directoryFd);
      } finally {
        closeSync(directoryFd);
      }
    }
  }

  read(): string {
    try {
      return readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
      throw error;
    }
  }
}

/** A writer for one OpenCode session. It holds no fd and no long-lived state. */
export class Journal {
  private readonly now: () => Date;
  private readonly mint: () => string;

  constructor(
    readonly sessionID: string,
    private readonly backend: JournalBackend,
    options: JournalOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.mint = options.mint ?? (() => randomUUID());
  }

  /** Mint a logical call id and write `INTENT`, fsynced before dispatch. */
  intent(input: {
    readonly toolCallId: string;
    readonly tool: string;
    readonly input: unknown;
    readonly turn: string | null;
  }): JournalCall {
    const call: JournalCall = {
      id: this.mint(),
      session: this.sessionID,
      toolCallId: input.toolCallId,
      tool: input.tool,
      argsHash: argsHash(input.input),
      turn: input.turn,
    };
    this.write({ ...call, v: 1, phase: "INTENT", ts: this.now().toISOString() }, true);
    return call;
  }

  /** Mark the call enqueued. Not fsynced: `INTENT` is the durable boundary. */
  armed(call: JournalCall): void {
    this.write({ ...call, v: 1, phase: "ARMED", ts: this.now().toISOString() }, false);
  }

  /** Mark an observed result. `source: "prompt"` means it came back in a prompt. */
  done(call: JournalCall, source?: "prompt"): void {
    this.write(
      {
        ...call,
        v: 1,
        phase: "DONE",
        ts: this.now().toISOString(),
        ...(source === undefined ? {} : { source }),
      },
      true,
    );
  }

  read(): JournalRead {
    return parseJournalText(this.backend.read(), this.sessionID);
  }

  /** `INTENT`/`ARMED` rows with no later `DONE`, in first-seen order. */
  unresolved(): readonly JournalCall[] {
    return this.read().unresolved;
  }

  private write(row: JournalRow, durable: boolean): void {
    this.backend.append(`${JSON.stringify(row)}\n`, durable);
  }
}

/**
 * Parse a journal file.
 *
 * A file that does not end in a newline has a torn last line: that fragment is
 * dropped and reported, never interpreted as a call. Invalid lines are counted
 * and skipped for the same reason — a row that cannot be read is not evidence.
 */
export function parseJournalText(text: string, sessionID?: string): JournalRead {
  if (text.length === 0) return { rows: [], unresolved: [], torn: false, invalid: 0 };
  const torn = !text.endsWith("\n");
  const lines = text.split("\n");
  if (torn) lines.pop();
  const rows: JournalRow[] = [];
  let invalid = 0;
  for (const line of lines) {
    if (line.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      invalid += 1;
      continue;
    }
    if (!isJournalRow(parsed) || (sessionID !== undefined && parsed.session !== sessionID)) {
      invalid += 1;
      continue;
    }
    rows.push(parsed);
  }
  const latest = new Map<string, JournalRow>();
  for (const row of rows) latest.set(row.id, row);
  const unresolved: JournalCall[] = [];
  for (const row of latest.values()) {
    if (row.phase === "DONE") continue;
    unresolved.push({
      id: row.id,
      session: row.session,
      toolCallId: row.toolCallId,
      tool: row.tool,
      argsHash: row.argsHash,
      turn: row.turn,
    });
  }
  return { rows, unresolved, torn, invalid };
}

function isJournalRow(value: unknown): value is JournalRow {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Record<string, unknown>;
  return (
    row.v === 1 &&
    typeof row.id === "string" &&
    row.id.length > 0 &&
    typeof row.session === "string" &&
    typeof row.toolCallId === "string" &&
    typeof row.tool === "string" &&
    typeof row.argsHash === "string" &&
    (row.turn === null || typeof row.turn === "string") &&
    (row.phase === "INTENT" || row.phase === "ARMED" || row.phase === "DONE") &&
    typeof row.ts === "string" &&
    (row.source === undefined || row.source === "prompt")
  );
}

/** The text injected for a call whose execution was never observed. */
export const OUTCOME_UNKNOWN_TEXT =
  "OUTCOME UNKNOWN: no result was recorded for this tool call. The process that issued it " +
  "stopped before an outcome was observed, so the harness cannot tell whether it ran or what " +
  "it returned. Do not assume success or failure. Re-issuing the call may duplicate an effect " +
  "that cannot be verified.";

export interface RecoveryResult {
  readonly prompt: LanguageModelV3Prompt;
  /** Unresolved calls whose provider id already has a result in the prompt. */
  readonly completed: readonly JournalCall[];
  /** Provider ids that received one explicit OUTCOME UNKNOWN result. */
  readonly injected: readonly string[];
}

/**
 * Reconcile unresolved journal calls with an incoming prompt.
 *
 * Pure: the caller writes the `DONE` rows. A result in the prompt closes the
 * matching call when the prompt's tool call carries the same provider id **and**
 * the same argument hash; a call that appears in the prompt with no result gets
 * exactly one explicit unknown result. A call absent from the prompt is left
 * alone — old calls are never injected into an unrelated step. A same-id call
 * with different arguments is a different logical call: its stale result closes
 * nothing.
 *
 * Older sessions reused `muse_tool_n` after a restart. Several unresolved
 * rows may therefore share one id. A single prompt result cannot be
 * attributed to one logical row, so no row is marked `DONE`, and at most one
 * unknown result is injected per provider id.
 */
export function recoverOutcomes(
  prompt: LanguageModelV3Prompt,
  unresolved: readonly JournalCall[],
  text: string = OUTCOME_UNKNOWN_TEXT,
): RecoveryResult {
  if (unresolved.length === 0) return { prompt, completed: [], injected: [] };

  const resultIds = new Set<string>();
  // A prompt can carry a same-id call with different arguments. A
  // prompt part is eligible only when its argument hash is the one recorded.
  const callArgs = new Map<string, Set<string>>();
  for (const message of prompt) {
    if (message.role === "assistant" || message.role === "tool") {
      for (const part of message.content) {
        if (part.type === "tool-result") resultIds.add(part.toolCallId);
        if (part.type === "tool-call" && message.role === "assistant") {
          const hashes = callArgs.get(part.toolCallId);
          const hash = argsHash(part.input);
          if (hashes === undefined) callArgs.set(part.toolCallId, new Set([hash]));
          else hashes.add(hash);
        }
      }
    }
  }

  const byProvider = new Map<string, JournalCall[]>();
  for (const call of unresolved) {
    const list = byProvider.get(call.toolCallId);
    if (list === undefined) byProvider.set(call.toolCallId, [call]);
    else list.push(call);
  }

  const completed: JournalCall[] = [];
  const inject: JournalCall[] = [];
  for (const [toolCallId, calls] of byProvider) {
    if (calls.length !== 1) continue; // ambiguous: no DONE, no claim
    const call = calls[0]!;
    const hashes = callArgs.get(toolCallId);
    // One prompt call id with one argument hash, and it is this row's hash.
    if (hashes === undefined || hashes.size !== 1 || !hashes.has(call.argsHash)) continue;
    if (resultIds.has(toolCallId)) completed.push(call);
    else inject.push(call);
  }

  if (inject.length === 0) return { prompt, completed, injected: [] };

  const merged = new Map<string, LanguageModelV3ToolResultPart[]>();
  for (const call of inject) {
    const part: LanguageModelV3ToolResultPart = {
      type: "tool-result",
      toolCallId: call.toolCallId,
      toolName: call.tool,
      output: { type: "text", value: text },
    };
    const list = merged.get(call.toolCallId);
    if (list === undefined) merged.set(call.toolCallId, [part]);
  }

  const next: LanguageModelV3Message[] = [];
  for (const message of prompt) {
    next.push(message);
    if (message.role !== "assistant") continue;
    const parts: LanguageModelV3ToolResultPart[] = [];
    for (const part of message.content) {
      if (part.type !== "tool-call") continue;
      const added = merged.get(part.toolCallId);
      if (added === undefined) continue;
      parts.push(...added);
      merged.delete(part.toolCallId);
    }
    if (parts.length > 0) next.push({ role: "tool", content: parts });
  }

  return { prompt: next, completed, injected: inject.map((call) => call.toolCallId) };
}

/** Open the real journal for one session. */
export function openJournal(sessionID: string, env: NodeJS.ProcessEnv = process.env): Journal {
  return new Journal(sessionID, new FileJournalBackend(journalPath(sessionID, env)));
}
