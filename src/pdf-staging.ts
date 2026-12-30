import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { decodeBase64Data, formatBytes } from "./attachments.js";

/**
 * PDF attachments are staged into the workspace instead of being dropped.
 *
 * Muse's turn parts carry no document type and OpenCode's `read` on a PDF
 * returns only a path, so the bytes cannot travel to Muse. What can travel
 * is a pointer: the plugin writes the bytes under a generated name in
 * `<workspace>/.opencode-muse-uploads/` (content-hash named, read-only) and
 * the turn text tells the model where they are. The model then reads the
 * file with OpenCode's own tools, under OpenCode's own permissions — gate A
 * holds, and gate C holds because no credential is involved. Containment
 * delta, disclosed in the README: a staged file is reachable by grep/shell
 * exactly like any other workspace file an attach was meant to share.
 *
 * Staging is best-effort: any failure (non-PDF bytes, oversize, unwritable
 * workspace) returns undefined and the caller keeps the omission stub.
 * Staged files are purged when the plugin instance is disposed.
 *
 * Deterministic extraction (the E1 amendment): the staged-path branch alone
 * depended on the model improvising `pdftotext`/`pdftoppm` through shell —
 * extra permission prompts, no poppler on Windows, and a fallback that
 * silently degraded. So `doStream` prewarms a plugin-side extraction
 * (`pdftotext -layout` over the staged file, the same async-prewarm pattern
 * audio transcription uses): when text comes back, the turn carries it
 * (bounded) and still names the staged path for figures, tables, and scanned
 * pages. When poppler is absent or extracts nothing, the pointer above is
 * the fallback — the same words as before, so nothing that worked via file
 * tools regresses. The doctor's `pdf-text` row names the prerequisite.
 */

/** Largest PDF staged, in decoded bytes. Above this the stub stands. */
export const MAX_STAGED_PDF_BYTES = 64 * 1024 * 1024;

/** Directory (under the workspace) staged PDFs are written to. */
export const PDF_STAGING_DIR = ".opencode-muse-uploads";

const stagedPaths = new Set<string>();

/** Decoded bytes of a file part, when the data is inline bytes or base64. */
export function pdfPartBytes(data: unknown): Uint8Array | undefined {
  return decodeBase64Data(data, MAX_STAGED_PDF_BYTES);
}

function hasPdfMagic(bytes: Uint8Array): boolean {
  return bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}

/**
 * Stage one PDF part and return the turn-text pointer to it, or undefined
 * when the part is not a stageable PDF (the omission stub then stands).
 */
function hashOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Write `bytes` under their content-hash name; the staged path, or undefined. */
function stagePdfBytes(bytes: Uint8Array, workspace: string): string | undefined {
  const name = `${hashOf(bytes).slice(0, 32)}.pdf`;
  const dir = resolve(workspace, PDF_STAGING_DIR);
  const path = join(dir, name);
  try {
    if (!existsSync(path)) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
      stagedPaths.add(path);
      chmodSync(path, 0o444);
    }
  } catch {
    return undefined;
  }
  return path;
}

export function stagePdfAttachment(
  part: { readonly mediaType?: unknown; readonly filename?: unknown; readonly data?: unknown },
  workspace: string = process.cwd(),
): string | undefined {
  if (part.mediaType !== "application/pdf") return undefined;
  const bytes = pdfPartBytes(part.data);
  if (bytes === undefined || bytes.length > MAX_STAGED_PDF_BYTES || !hasPdfMagic(bytes)) return undefined;
  const path = stagePdfBytes(bytes, workspace);
  if (path === undefined) return undefined;
  // The filename reaches the model as turn text: quote-breakers and control
  // characters have no business there, and a long one is all cost.
  const filename =
    typeof part.filename === "string"
      ? part.filename.replace(/["\r\n\t]/g, " ").slice(0, 120)
      : "";
  const label = filename.length > 0 ? ` "${filename}"` : "";
  const extracted = extractionNotices.get(hashOf(bytes));
  if (extracted !== undefined) {
    return (
      `[PDF attached${label} (application/pdf, ${formatBytes(bytes.length)}) staged at ${path}. ` +
      `Text extracted plugin-side with pdftotext follows; the file at that path remains available ` +
      `with your file tools for figures, tables, and anything extraction missed:\n${extracted.text}` +
      `${extracted.truncated ? "\n[extracted text stops here; the rest is in the staged file]" : ""}\n[End of extracted text.]`
    );
  }
  return (
    `[PDF attached${label} (application/pdf, ${formatBytes(bytes.length)}) staged at ${path}. ` +
    `The bytes are not in this transcript; read the file at that path with your file tools to answer from it.]`
  );
}

/** Kill a `pdftotext` run that outlives this; extraction is local and fast. */
export const PDF_TEXT_TIMEOUT_MS = 30_000;

/**
 * Most extracted characters a turn carries (~25k tokens). The staged file
 * stays named for the remainder, so the cap costs a file read, not content.
 */
export const MAX_EXTRACTED_PDF_CHARS = 100_000;

interface ExtractionNotice {
  readonly text: string;
  readonly truncated: boolean;
}

const extractionNotices = new Map<string, ExtractionNotice>();
/** Hashes already attempted with no text: do not respawn per step. */
const extractionAttempted = new Set<string>();

export interface PdfExtractionOptions {
  /** The extractor binary; the `command` seam tests drive with a fake. */
  readonly command?: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly workspace?: string;
}

function runExtractor(
  command: string,
  path: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<{ code: number | null; stdout: string; timedOut: boolean; aborted: boolean; spawnFailed: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    const chunks: Buffer[] = [];
    let collected = 0;
    // Four bytes per character covers any UTF-8; past the cap we keep draining
    // (so the child cannot block on a full pipe) but stop storing.
    const keepBytes = MAX_EXTRACTED_PDF_CHARS * 4;
    const finish = (result: { code: number | null; spawnFailed: boolean }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ ...result, stdout: Buffer.concat(chunks).toString("utf8"), timedOut, aborted });
    };
    let child;
    try {
      child = spawn(command, ["-layout", path, "-"], { stdio: ["ignore", "pipe", "pipe"] });
    } catch {
      resolve({ code: null, stdout: "", timedOut, aborted, spawnFailed: true });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    const onAbort = (): void => {
      aborted = true;
      child.kill("SIGKILL");
    };
    if (signal !== undefined) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    child.stdout.on("data", (chunk: Buffer) => {
      collected += chunk.length;
      if (collected <= keepBytes) chunks.push(chunk);
    });
    child.stderr.resume();
    child.on("error", () => finish({ code: null, spawnFailed: true }));
    child.on("close", (code) => finish({ code, spawnFailed: false }));
  });
}

/**
 * Prewarm the extraction cache for every PDF part, mirroring audio: renders
 * are synchronous, so extraction happens once here, before any render reads
 * it. A missing/failing/empty extraction records an attempt (not a notice),
 * and staging's pointer stands — deterministically, on every machine.
 */
export async function prewarmPdfAttachments(
  parts: readonly { readonly mediaType?: unknown; readonly data?: unknown }[],
  opts: PdfExtractionOptions = {},
): Promise<void> {
  const workspace = opts.workspace ?? process.cwd();
  for (const part of parts) {
    if (part.mediaType !== "application/pdf") continue;
    const bytes = pdfPartBytes(part.data);
    if (bytes === undefined || bytes.length > MAX_STAGED_PDF_BYTES || !hasPdfMagic(bytes)) continue;
    const hash = hashOf(bytes);
    if (extractionNotices.has(hash) || extractionAttempted.has(hash)) continue;
    const path = stagePdfBytes(bytes, workspace);
    if (path === undefined) continue;
    const result = await runExtractor(
      opts.command ?? "pdftotext",
      path,
      opts.timeoutMs ?? PDF_TEXT_TIMEOUT_MS,
      opts.signal,
    );
    if (result.aborted) continue; // the user may retry; leave no attempt behind
    extractionAttempted.add(hash);
    if (result.spawnFailed || result.timedOut || result.code !== 0) continue;
    const text = result.stdout.replace(/\f/g, "\n").trim();
    if (text.length === 0) continue; // scanned or blank: the staged pointer stands
    const truncated = text.length > MAX_EXTRACTED_PDF_CHARS;
    extractionNotices.set(hash, {
      text: truncated ? text.slice(0, MAX_EXTRACTED_PDF_CHARS) : text,
      truncated,
    });
  }
}

/** Only delete files created here, and only for the Location being disposed. */
export function purgeStagedPdfs(workspace?: string): void {
  for (const path of stagedPaths) {
    if (workspace !== undefined && dirname(path) !== resolve(workspace, PDF_STAGING_DIR)) continue;
    stagedPaths.delete(path);
    try {
      unlinkSync(path);
      // Take the staging directory with it when empty; a concurrent session
      // staging into the same directory keeps it (rmdir fails non-empty).
      rmdirSync(join(path, ".."));
    } catch {
      // Already gone, or read-only directory: the workspace owner can clear it.
    }
  }
}
