import type { LanguageModelV3FilePart } from "@ai-sdk/provider";

/**
 * Attachment plumbing shared by the prompt extractor and the transcript
 * renderer.
 *
 * A prompt carries more than text, and Muse accepts only `text | image | skill |
 * video`. Anything else has to be named in the text rather than silently
 * dropped: a PDF that vanishes is a claim the model never saw it, and the
 * answer that follows is confidently wrong. This module is the one place that
 * decides what is forwardable and what gets a stub.
 */

export interface ImageAttachment {
  readonly mediaType: string;
  readonly data: string;
}

export interface VideoAttachment {
  readonly mediaType: string;
  readonly data: string;
}

/** Largest video forwarded to Muse, in decoded bytes. Above this the stub stands. */
export const MAX_VIDEO_BYTES = 64 * 1024 * 1024;

/**
 * Decoded bytes of inline file data (raw base64 or a base64 data URL), or
 * undefined when the data is not inline base64 or exceeds `maxBytes`. A URL
 * or an id is not base64; refuse anything outside the alphabet rather than
 * decoding garbage into a file.
 */
export function decodeBase64Data(data: unknown, maxBytes: number): Uint8Array | undefined {
  if (data instanceof Uint8Array) return data.length <= maxBytes ? data : undefined;
  if (typeof data !== "string") return undefined;
  const match = /^data:[^;,]+(?:;[^,]*)?;base64,(.+)$/is.exec(data.trim());
  const base64 = match ? match[1] : data.trim();
  if (!/^[A-Za-z0-9+/=\s]+$/.test(base64)) return undefined;
  if (base64ByteLength(base64) > maxBytes) return undefined;
  return Buffer.from(base64, "base64");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function base64ByteLength(data: string): number {
  const clean = data.replace(/\s+/g, "");
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Convert a `file` part to a Muse image part; non-images and URLs are not forwardable. */
export function filePartToImage(part: LanguageModelV3FilePart): ImageAttachment | undefined {
  if (!part.mediaType.startsWith("image/")) return undefined;
  if (part.data instanceof Uint8Array) {
    return { mediaType: part.mediaType, data: Buffer.from(part.data).toString("base64") };
  }
  if (typeof part.data === "string") {
    // AI SDK file data is base64; a data URL is also accepted.
    const match = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.+)$/is.exec(part.data.trim());
    if (match) return { mediaType: match[1] || part.mediaType, data: match[2] };
    return { mediaType: part.mediaType, data: part.data };
  }
  return undefined;
}

/**
 * Convert a `file` part to a Muse video; only the two media types the
 * upload protocol accepts are forwardable, and only up to the size cap.
 * Anything else returns undefined and the caller keeps the omission stub.
 */
export function filePartToVideo(part: LanguageModelV3FilePart): VideoAttachment | undefined {
  if (part.mediaType !== "video/mp4" && part.mediaType !== "video/quicktime") return undefined;
  if (part.data instanceof Uint8Array) {
    if (part.data.length > MAX_VIDEO_BYTES) return undefined;
    return { mediaType: part.mediaType, data: Buffer.from(part.data).toString("base64") };
  }
  if (typeof part.data === "string") {
    const match = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.+)$/is.exec(part.data.trim());
    const data = match ? match[2] : part.data;
    const mediaType = match?.[1] || part.mediaType;
    if (mediaType !== "video/mp4" && mediaType !== "video/quicktime") return undefined;
    if (base64ByteLength(data) > MAX_VIDEO_BYTES) return undefined;
    return { mediaType, data };
  }
  return undefined;
}

export interface OmissionStub {
  readonly kind: "attachment" | "image" | "tool result";
  readonly name?: string;
  /** How much went, in chars or bytes, as a noun phrase: "1,200 chars". */
  readonly quantity: string;
  /** The concrete step that gets it back. Never a bare "...". */
  readonly recovery: string;
}

/**
 * One sentence for every loss that cannot be recovered from the text itself.
 * It names the artefact, how much went, and the step that recovers it. It does
 * not name a forbidden behaviour: a prohibition primes the behaviour (Q11).
 */
export function omissionStub(parts: OmissionStub): string {
  const name =
    parts.name !== undefined && parts.name.length > 0 ? ` "${parts.name}"` : "";
  return `[omitted: the ${parts.kind}${name} is not in this transcript. ${parts.quantity} were removed at this point. To recover it, ${parts.recovery}.]`;
}

/**
 * The stub for a part Muse cannot carry. Returns `undefined` for an image,
 * which is forwarded as an attachment instead.
 */
export function unsupportedFileNotice(part: {
  readonly mediaType?: unknown;
  readonly filename?: unknown;
  readonly data?: unknown;
}): string | undefined {
  const mediaType =
    typeof part.mediaType === "string" && part.mediaType.length > 0 ? part.mediaType : "unknown";
  if (mediaType.startsWith("image/")) return undefined;
  const name =
    typeof part.filename === "string" && part.filename.length > 0
      ? `${part.filename} (${mediaType})`
      : mediaType;
  let bytes: number | undefined;
  if (typeof part.data === "string") bytes = base64ByteLength(part.data);
  else if (part.data instanceof Uint8Array) bytes = part.data.length;
  return omissionStub({
    kind: "attachment",
    name,
    quantity: bytes === undefined ? "an unmeasured amount of data" : formatBytes(bytes),
    recovery: "ask the user to attach it again",
  });
}

/**
 * Split a `tool-result` `content` output into text and forwardable images.
 *
 * Text stays text. An image is returned as an attachment and named in the body,
 * so the model can tie the attachment to the tool call. Everything else
 * (`file-url`, `file-id`, a non-image `file-data`) cannot be fetched or sent and
 * becomes an explicit stub.
 */
export function toolResultContentParts(value: unknown): {
  readonly text: string;
  readonly images: ReadonlyArray<ImageAttachment>;
} | undefined {
  if (!Array.isArray(value)) return undefined;
  const texts: string[] = [];
  const images: ImageAttachment[] = [];
  for (const part of value) {
    if (!isRecord(part)) continue;
    if (part.type === "text" && typeof part.text === "string") {
      texts.push(part.text);
      continue;
    }
    if (part.type === "file-data" && typeof part.data === "string" && typeof part.mediaType === "string") {
      if (part.mediaType.startsWith("image/")) {
        images.push({ mediaType: part.mediaType, data: part.data });
        texts.push(`[image attached: ${part.mediaType}, ${formatBytes(base64ByteLength(part.data))}]`);
      } else {
        const notice = unsupportedFileNotice(part);
        if (notice !== undefined) texts.push(notice);
      }
      continue;
    }
    if (part.type === "file-url" || part.type === "file-id") {
      const what = part.type === "file-url" ? "URL reference" : "file id";
      texts.push(
        omissionStub({
          kind: "attachment",
          name: what,
          quantity: "an unmeasured amount of data",
          recovery: "ask the user to attach the file again",
        }),
      );
    }
  }
  return { text: texts.join("\n"), images };
}

/** Images carried by a tool result output, in order. */
export function toolResultImages(output: unknown): ImageAttachment[] {
  if (!isRecord(output) || output.type !== "content") return [];
  return [...(toolResultContentParts(output.value)?.images ?? [])];
}
