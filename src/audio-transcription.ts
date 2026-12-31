import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeBase64Data, formatBytes } from "./attachments.js";
import { envWithoutMetaApiKey } from "./child-env.js";
import { audioTranscriptionEnabled } from "./flags.js";
import { resolveMuseBinFromProcess } from "./host.js";

/**
 * Audio attachments are transcribed locally and the transcript travels as
 * turn text: Muse's turn parts carry no audio type, and the CLI's
 * `voice transcribe` is the only transcription surface the signed-in `muse`
 * binary offers (gate S — no API lane, no credential ever reaches this
 * plugin; the binary is resolved exactly as the host resolves it).
 *
 * Transcription streams at roughly realtime, so it runs as an async
 * subprocess — never synchronous, which would freeze OpenCode's event
 * loop — with a hard deadline. Because every render of a prompt must
 * produce the same text, the full notice (transcript or failure) is cached
 * by content hash: the step prewarms the cache once, and the synchronous
 * render path only ever reads it.
 *
 * Contributor mode is forced off for the subprocess. The spike could not
 * prove the transcriber's lane from outside; the env override is cheap
 * insurance against it spending contributor allowance.
 *
 * Transcription is opt-in on first use (`MUSE_AUDIO_TRANSCRIBE=1`, see
 * flags.ts): attaching a clip is not consent to spend a local subprocess
 * and subscription-lane inference on it. Opted out, no subprocess runs and
 * the turn names the audio with the opt-in instructions instead.
 */

/** Largest audio transcribed, in decoded bytes. Above this the stub stands. */
export const MAX_AUDIO_BYTES = 64 * 1024 * 1024;

/**
 * Deadline for one transcription. The transcriber streams at roughly
 * realtime (a 120 s clip took ~117 s in the spike), so a 2-minute clip
 * needs ~2 minutes; this admits roughly that and no more.
 */
export const AUDIO_TRANSCRIBE_TIMEOUT_MS = 120_000;

/** stdout cap: a transcript is text; anything past this is not one. */
const MAX_TRANSCRIPT_BYTES = 1024 * 1024;

const EXTENSIONS: Readonly<Record<string, string>> = {
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/ogg": "ogg",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
  "audio/aac": "aac",
  "audio/webm": "webm",
};

/** Test seam only; production callers pass nothing. */
export interface AudioTranscriptionOptions {
  readonly command?: string;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
  readonly signal?: AbortSignal;
  /**
   * Overrides the `MUSE_AUDIO_TRANSCRIBE` opt-in gate. Production callers
   * pass nothing and the env flag decides; tests pass it explicitly.
   */
  readonly enabled?: boolean;
}

type AudioPart = {
  readonly mediaType?: unknown;
  readonly filename?: unknown;
  readonly data?: unknown;
};

// One notice can approach the 1 MiB stdout cap. Limit both count and text.
export const MAX_CACHED_AUDIO_NOTICES = 32;
export const MAX_CACHED_AUDIO_CHARS = 4 * 1024 * 1024;

/** Request-local outcomes of one prewarm batch, keyed like the cache. */
type AudioNoticeSnapshot = ReadonlyMap<string, string>;

const noticesByHash = new Map<string, string>();
let cachedAudioChars = 0;

function admitAudioNotice(key: string, notice: string): void {
  const old = noticesByHash.get(key);
  if (old !== undefined) {
    noticesByHash.delete(key);
    cachedAudioChars -= old.length;
  }
  if (notice.length > MAX_CACHED_AUDIO_CHARS) return; // the snapshot still carries it
  noticesByHash.set(key, notice);
  cachedAudioChars += notice.length;
  while (
    noticesByHash.size > MAX_CACHED_AUDIO_NOTICES ||
    cachedAudioChars > MAX_CACHED_AUDIO_CHARS
  ) {
    const oldest = noticesByHash.keys().next().value;
    if (oldest === undefined) break;
    cachedAudioChars -= noticesByHash.get(oldest)!.length;
    noticesByHash.delete(oldest);
  }
}

function audioBytes(part: AudioPart, maxBytes: number): Uint8Array | undefined {
  if (typeof part.mediaType !== "string" || !(part.mediaType in EXTENSIONS)) return undefined;
  return decodeBase64Data(part.data, maxBytes);
}

function noticeKey(part: AudioPart, bytes: Uint8Array): string {
  // The cached text includes the filename and media type. Identical bytes
  // attached under another name must not disclose the earlier label.
  return `${createHash("sha256").update(bytes).digest("hex")}:${part.mediaType}:${labelFor(part)}`;
}

function labelFor(part: AudioPart): string {
  // The filename reaches the model as turn text: quote-breakers and control
  // characters have no business there, and a long one is all cost.
  const filename =
    typeof part.filename === "string" ? part.filename.replace(/["\r\n\t]/g, " ").slice(0, 120) : "";
  return filename.length > 0 ? ` "${filename}"` : "";
}

function failureNotice(part: AudioPart, bytes: Uint8Array, reason: string): string {
  return `[Audio attached${labelFor(part)} (${String(part.mediaType)}, ${formatBytes(bytes.length)}). ${reason}]`;
}

const TRANSCRIPTION_OFF_REASON =
  "Transcription is off. Audio is transcribed locally by the signed-in muse CLI only on opt-in — set MUSE_AUDIO_TRANSCRIBE=1 to enable it. No transcript is available.";

/**
 * The opt-in-off notice. Deterministic from the part alone, so the
 * synchronous render path can produce it without the cache: every render
 * of the same audio under the same env reads the same text.
 */
export function audioTranscriptionOffNotice(part: AudioPart): string | undefined {
  const bytes = audioBytes(part, MAX_AUDIO_BYTES);
  if (bytes === undefined) return undefined;
  return failureNotice(part, bytes, TRANSCRIPTION_OFF_REASON);
}

/**
 * The cached notice for an audio part, once transcribed. Synchronous, for
 * the render path; `undefined` until `transcribeAudioAttachment` has run
 * (or when the part is not transcribable audio, so the stub stands). With
 * transcription opted out and nothing cached, the opt-in notice stands
 * instead, so the model can tell the user how to turn it on.
 */
export function cachedAudioNotice(
  part: AudioPart,
  snapshot?: AudioNoticeSnapshot,
): string | undefined {
  const bytes = audioBytes(part, MAX_AUDIO_BYTES);
  if (bytes === undefined) return undefined;
  const key = noticeKey(part, bytes);
  const snapped = snapshot?.get(key);
  if (snapped !== undefined) return snapped;
  const cached = noticesByHash.get(key);
  if (cached !== undefined) return cached;
  return audioTranscriptionEnabled() ? undefined : audioTranscriptionOffNotice(part);
}

interface TranscriptionOutcome {
  readonly notice: string;
  /** An aborted transcription is not cached: the user may retry. */
  readonly cacheable: boolean;
}

function runTranscriber(
  command: string,
  path: string,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<{ readonly code: number | null; readonly stdout: string; readonly timedOut: boolean; readonly aborted: boolean; readonly spawnFailed: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    const finish = (result: { code: number | null; spawnFailed: boolean }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ ...result, stdout: Buffer.concat(chunks).toString("utf8"), timedOut, aborted });
    };
    let child;
    try {
      child = spawn(command, ["voice", "transcribe", path], {
        env: { ...envWithoutMetaApiKey(), MUSE_CONTRIBUTOR_MODE: "off" },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      // A synchronous spawn failure is the same outcome as the async 'error'
      // event below: no transcriber, stub stands. Mirrors the PDF extractor.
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
      stdoutBytes += chunk.length;
      if (stdoutBytes <= MAX_TRANSCRIPT_BYTES) chunks.push(chunk);
    });
    child.stderr.resume();
    child.on("error", () => finish({ code: null, spawnFailed: true }));
    child.on("close", (code) => finish({ code, spawnFailed: false }));
  });
}

async function transcribe(
  part: AudioPart, bytes: Uint8Array, hash: string, opts: AudioTranscriptionOptions,
): Promise<TranscriptionOutcome> {
  const cached = noticesByHash.get(hash);
  if (cached !== undefined) return { notice: cached, cacheable: true };
  // First-use consent gate: without the opt-in no subprocess runs at all.
  // The notice is not cached — the render path synthesises the same text
  // from the env flag, so a later transcript (opt-in set, new process)
  // never has to evict it.
  if (!(opts.enabled ?? audioTranscriptionEnabled())) {
    return { notice: failureNotice(part, bytes, TRANSCRIPTION_OFF_REASON), cacheable: false };
  }

  // Two concurrent transcripts of the same bytes must not unlink each other's input.
  let dir: string | undefined;
  let path: string;
  try {
    dir = await mkdtemp(join(tmpdir(), "opencode-muse-audio-"));
    path = join(dir, `input.${EXTENSIONS[part.mediaType as string]}`);
    await writeFile(path, bytes, { mode: 0o600 });
  } catch {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    return {
      notice: failureNotice(part, bytes, "The audio could not be written to a temporary file, so no transcript is available."),
      cacheable: false,
    };
  }

  try {
    const command = opts.command ?? resolveMuseBinFromProcess().command;
    const result = await runTranscriber(command, path, opts.timeoutMs ?? AUDIO_TRANSCRIBE_TIMEOUT_MS, opts.signal);
    if (result.aborted) {
      return {
        notice: failureNotice(part, bytes, "Transcription was stopped before it finished; no transcript is available."),
        cacheable: false,
      };
    }
    if (result.timedOut) {
      return {
        notice: failureNotice(
          part,
          bytes,
          `Transcription did not finish within ${Math.round((opts.timeoutMs ?? AUDIO_TRANSCRIBE_TIMEOUT_MS) / 1000)}s and was stopped; no transcript is available.`,
        ),
        cacheable: true,
      };
    }
    if (result.spawnFailed) {
      return {
        notice: failureNotice(part, bytes, "The muse voice transcriber could not be started; no transcript is available."),
        cacheable: true,
      };
    }
    const transcript = result.stdout.trim();
    // Exit 7 is the transcriber's "no words heard" (silence, noise, tones);
    // an empty transcript on exit 0 says the same thing.
    if (result.code === 0 && transcript.length > 0) {
      const text = transcript.replace(/\s*\r?\n\s*/g, " ");
      return {
        notice: `[Audio attached${labelFor(part)} (${String(part.mediaType)}, ${formatBytes(bytes.length)}). Transcript: ${text}]`,
        cacheable: true,
      };
    }
    if (result.code === 7 || result.code === 0) {
      return {
        notice: failureNotice(part, bytes, "Transcription heard no words in it (silence or noise); there is no transcript to work from."),
        cacheable: true,
      };
    }
    return {
      notice: failureNotice(
        part,
        bytes,
        `muse voice transcribe failed (exit ${result.code ?? "unknown"}); no transcript is available.`,
      ),
      cacheable: true,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

export async function transcribeAudioAttachment(
  part: AudioPart,
  opts: AudioTranscriptionOptions = {},
): Promise<string | undefined> {
  const snapshot = await prewarmAudioAttachments([part], opts);
  return snapshot.values().next().value;
}

/**
 * Transcribe every audio part in `parts` (deduplicated by the cache) and
 * return the request-local snapshot of outcomes. Cache admissions are
 * deferred until the batch finishes, then applied in part order, so
 * concurrent completion order cannot decide which near-cap entries survive;
 * the snapshot holds every outcome regardless of admission.
 */
export async function prewarmAudioAttachments(
  parts: ReadonlyArray<AudioPart>,
  opts: AudioTranscriptionOptions = {},
): Promise<AudioNoticeSnapshot> {
  const pending = new Map<string, Promise<TranscriptionOutcome>>();
  for (const part of parts) {
    const bytes = audioBytes(part, opts.maxBytes ?? MAX_AUDIO_BYTES);
    if (bytes === undefined) continue;
    const key = noticeKey(part, bytes);
    if (!pending.has(key)) pending.set(key, transcribe(part, bytes, key, opts));
  }
  const snapshot = new Map<string, string>();
  const outcomes = await Promise.all(pending.values());
  let i = 0;
  for (const key of pending.keys()) {
    const { notice, cacheable } = outcomes[i++];
    snapshot.set(key, notice);
    if (cacheable) admitAudioNotice(key, notice);
  }
  return snapshot;
}
