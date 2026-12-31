import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Action, Level } from "./render-plan.js";
import { stateDirectory } from "./usage-ledger.js";
import type { Environment } from "./shared.js";

/**
 * The out-of-band record of what the last full-seed render lost.
 *
 * The in-band marker is the model's channel; this file is the human's. It
 * exists because a starved cap can lose content with no room for a marker, and
 * because the turn row is append-only: there is no single row a later reader
 * can look at to see the *current* state of the session's context. The newest
 * loss overwrites the file, and `atMs` says when.
 *
 * It is **not** a model-facing handle (P-22): nothing reads this file back
 * into a prompt, and it is not a recovery path. It records counts and turn
 * signatures, never prompt text, tool output, or a file path.
 */
export interface ContextNotice {
  readonly atMs: number;
  readonly sessionID: string;
  readonly level: Level;
  readonly markers: number;
  readonly turnsOmitted: number;
  readonly omittedBodyChars: number;
  readonly charsOmitted: number;
  readonly blocksDropped: number;
  readonly budgetUnachievable: boolean;
  /** The renderer's own accounting verdict, not a claim that the text is true. */
  readonly auditOk: boolean;
  readonly actions: readonly Action[];
}

/** `$XDG_STATE_HOME/opencode-muse/context-notice.json`, beside the ledger. */
export function contextNoticePath(env: Environment = process.env): string {
  return join(stateDirectory(env), "context-notice.json");
}

/** `$XDG_STATE_HOME/opencode-muse/context-notice.toast.json`, beside the notice. */
export function contextToastNoticePath(env: Environment = process.env): string {
  return join(stateDirectory(env), "context-notice.toast.json");
}

/**
 * The pending toast, a narrower copy of the notice the TUI part shows once.
 *
 * It carries only what the toast says, never actions or the audit verdict: the
 * persistent notice is the record, this file is only a delivery slot.
 */
export interface ContextToastNotice {
  readonly atMs: number;
  readonly sessionID: string;
  readonly turnsOmitted: number;
  readonly charsOmitted: number;
  readonly omittedBodyChars: number;
  readonly level: Level;
}

/**
 * Write the pending toast. Best-effort: a failed toast must never fail the turn
 * it describes. Reuses the notice channel's shape — `mkdir 0700`, a temp file
 * written `0600`, then `rename`.
 */
export function writeContextToastNotice(
  notice: ContextToastNotice,
  env: Environment = process.env,
): void {
  const path = contextToastNoticePath(env);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ version: 1, ...notice }, null, 2)}\n`, {
      mode: 0o600,
    });
    renameSync(temporary, path);
  } catch {
    // The persistent notice and the turn row still carry the same counts.
  }
}

/**
 * Write the notice. Best-effort: a read-only state directory is not an error,
 * and a failed notice must never fail the turn it describes.
 *
 * Reuses the allowance channel's shape — `mkdir 0700`, a temp file written
 * `0600`, then `rename` — so a reader never sees a half-written file.
 *
 * Only a loss the cap could not avoid also leaves a pending toast (P-49). The
 * toast is overwritten by the next unachievable loss: it is a delivery slot for
 * the newest loss, not a queue, because two toasts for one starvation would be
 * noise, not evidence.
 */
export function writeContextNotice(
  notice: ContextNotice,
  env: Environment = process.env,
): void {
  const path = contextNoticePath(env);
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({ version: 1, ...notice }, null, 2)}\n`, {
      mode: 0o600,
    });
    renameSync(temporary, path);
  } catch {
    // The turn row still carries the same fields; this channel is the extra.
  }
  // An achievable loss is still disclosed in the persistent notice, but it is
  // not a surprise: the cap did its job. P-49 says toast only the unachievable.
  if (notice.budgetUnachievable) {
    writeContextToastNotice(
      {
        atMs: notice.atMs,
        sessionID: notice.sessionID,
        turnsOmitted: notice.turnsOmitted,
        charsOmitted: notice.charsOmitted,
        omittedBodyChars: notice.omittedBodyChars,
        level: notice.level,
      },
      env,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readActions(value: unknown): Action[] | null {
  if (!Array.isArray(value)) return null;
  const actions: Action[] = [];
  for (const entry of value) {
    if (!isRecord(entry)) return null;
    const { turn, action, chars } = entry;
    if (typeof turn !== "string") return null;
    if (action !== "clipped" && action !== "dropped") return null;
    if (typeof chars !== "number" || !Number.isFinite(chars)) return null;
    actions.push({ turn, action, chars });
  }
  return actions;
}

/** The notice, or `null` when there is none or it cannot be read. */
export function readContextNotice(
  env: Environment = process.env,
): ContextNotice | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(contextNoticePath(env), "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const level = parsed.level;
  const actions = readActions(parsed.actions);
  if (
    typeof parsed.atMs !== "number" ||
    typeof parsed.sessionID !== "string" ||
    (level !== 0 && level !== 1 && level !== 2 && level !== 3 && level !== 4) ||
    typeof parsed.markers !== "number" ||
    typeof parsed.turnsOmitted !== "number" ||
    typeof parsed.omittedBodyChars !== "number" ||
    typeof parsed.charsOmitted !== "number" ||
    typeof parsed.blocksDropped !== "number" ||
    typeof parsed.budgetUnachievable !== "boolean" ||
    typeof parsed.auditOk !== "boolean" ||
    actions === null
  ) {
    return null;
  }
  return {
    atMs: parsed.atMs,
    sessionID: parsed.sessionID,
    level,
    markers: parsed.markers,
    turnsOmitted: parsed.turnsOmitted,
    omittedBodyChars: parsed.omittedBodyChars,
    charsOmitted: parsed.charsOmitted,
    blocksDropped: parsed.blocksDropped,
    budgetUnachievable: parsed.budgetUnachievable,
    auditOk: parsed.auditOk,
    actions,
  };
}

/**
 * The pending toast, or `null` when there is none or it cannot be read.
 *
 * A malformed slot is ignored: it is a delivery hint, and a corrupt hint must
 * never stop the TUI from polling or the next turn from running.
 */
export function readContextToastNotice(
  env: Environment = process.env,
): ContextToastNotice | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(contextToastNoticePath(env), "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const { atMs, sessionID, turnsOmitted, charsOmitted, omittedBodyChars, level } = parsed;
  if (
    typeof atMs !== "number" ||
    typeof sessionID !== "string" ||
    typeof turnsOmitted !== "number" ||
    typeof charsOmitted !== "number" ||
    typeof omittedBodyChars !== "number" ||
    (level !== 0 && level !== 1 && level !== 2 && level !== 3 && level !== 4)
  ) {
    return null;
  }
  return { atMs, sessionID, turnsOmitted, charsOmitted, omittedBodyChars, level };
}

/**
 * Remove only the pending toast. The persistent `context-notice.json` is the
 * record and must outlive the toast; this function never touches it.
 */
export function clearContextToastNotice(env: Environment = process.env): void {
  try {
    unlinkSync(contextToastNoticePath(env));
  } catch {
    // Already gone, or never written.
  }
}
