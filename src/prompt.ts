import type { LanguageModelV3FilePart, LanguageModelV3Prompt } from "@ai-sdk/provider";
import {
  filePartToImage,
  filePartToVideo,
  toolResultImages,
  unsupportedFileNotice,
  type ImageAttachment,
  type VideoAttachment,
} from "./attachments.js";
import { textOfContent } from "./shared.js";
import { renderTranscript } from "./transcript.js";

/**
 * Prompt extraction for the Muse language model.
 *
 * OpenCode hands the provider a full `LanguageModelV3Prompt`. Muse keeps its
 * own conversation, so only the *new* messages since the previous step are
 * forwarded: the latest user turn (text + images) and any tool results that
 * answer the calls Muse parked on.
 */

export type { ImageAttachment, VideoAttachment } from "./attachments.js";

export interface ToolResult {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly output: unknown;
}

export interface UserTurn {
  readonly text: string;
  readonly images: ReadonlyArray<ImageAttachment>;
  readonly videos: ReadonlyArray<VideoAttachment>;
}

/** How a turn treats a non-image file part it cannot forward as bytes. */
export interface PromptStaging {
  /** Replacement text for a part the stager accepts (e.g. a staged PDF), or undefined for the stub. */
  readonly stageFile?: (part: LanguageModelV3FilePart) => string | undefined;
}

/** One user message as a turn: its text, attachment notices, images, and videos. */
function userTurnOf(
  message: Extract<LanguageModelV3Prompt[number], { role: "user" }>,
  staging?: PromptStaging,
): UserTurn {
  const images: ImageAttachment[] = [];
  const videos: VideoAttachment[] = [];
  const notices: string[] = [];
  for (const part of message.content) {
    if (part.type !== "file") continue;
    const image = filePartToImage(part);
    if (image) {
      images.push(image);
      continue;
    }
    const video = filePartToVideo(part);
    if (video) {
      videos.push(video);
      continue;
    }
    const notice = staging?.stageFile?.(part) ?? unsupportedFileNotice(part);
    if (notice !== undefined) notices.push(notice);
  }
  const text = [textOfContent(message.content), ...notices].filter((part) => part.length > 0).join("\n\n");
  return { text, images, videos };
}

/** The last user message in the prompt, with its text and image attachments. */
export function latestUserTurn(prompt: LanguageModelV3Prompt, staging?: PromptStaging): UserTurn | undefined {
  for (let index = prompt.length - 1; index >= 0; index -= 1) {
    const message = prompt[index];
    if (!message || message.role !== "user") continue;
    return userTurnOf(message, staging);
  }
  return undefined;
}

/**
 * Every user message in the slice, joined in prompt order.
 *
 * OpenCode delivers agent-switch reminders — entering Plan mode, and the
 * "NO LONGER in Plan mode" revocation when leaving it — as synthetic user
 * messages immediately before the real turn. A delta that carries only the
 * last user message drops them, so a resumed native session never learns the
 * mode changed. The slice passed here is by construction undelivered (its
 * baseline only advances after a step is admitted), so all of it goes.
 */
export function pendingUserTurns(prompt: LanguageModelV3Prompt, staging?: PromptStaging): UserTurn | undefined {
  const texts: string[] = [];
  const images: ImageAttachment[] = [];
  const videos: VideoAttachment[] = [];
  let seen = false;
  for (const message of prompt) {
    if (message.role !== "user") continue;
    seen = true;
    const turn = userTurnOf(message, staging);
    if (turn.text.length > 0) texts.push(turn.text);
    images.push(...turn.images);
    videos.push(...turn.videos);
  }
  return seen ? { text: texts.join("\n\n"), images, videos } : undefined;
}

/**
 * Start index of the trailing run of user messages.
 *
 * A fresh (resumed) session has seen nothing past its stored history, so the
 * undelivered tail is every consecutive user message at the end — an
 * agent-switch synthetic sits immediately before the real turn, and slicing
 * only the last message would drop it before `pendingUserTurns` ever sees it.
 * Returns `prompt.length` when the prompt does not end in a user message.
 */
export function trailingUserRunStart(prompt: LanguageModelV3Prompt): number {
  let start = prompt.length;
  while (start > 0 && prompt[start - 1]?.role === "user") start -= 1;
  return start;
}

/**
 * The trailing message when it carries an instruction instead of a user turn.
 *
 * OpenCode's step cap keeps the tool list and appends an assistant message
 * telling the model to answer in text. Muse starts a turn from a message, so
 * that instruction is delivered as the turn body; without it the final step of
 * a capped turn would start no turn at all and return nothing.
 */
export function trailingInstruction(prompt: LanguageModelV3Prompt): UserTurn | undefined {
  const last = prompt[prompt.length - 1];
  if (last === undefined || last.role !== "assistant") return undefined;
  const text = textOfContent(last.content);
  return text.length > 0 ? { text, images: [], videos: [] } : undefined;
}

/**
 * Image attachments across the whole prompt, in order.
 *
 * Both channels count. User attachments live in `file` parts; a tool result can
 * carry images in a `content` output, and those are exactly the ones the first
 * version missed — the host counts them in its own byte bound, so they do reach
 * a provider prompt (D13).
 */
export function allImages(prompt: LanguageModelV3Prompt): ImageAttachment[] {
  const images: ImageAttachment[] = [];
  for (const message of prompt) {
    if (!Array.isArray(message.content)) continue;
    if (message.role === "user") {
      for (const part of message.content) {
        if (part.type !== "file") continue;
        const image = filePartToImage(part);
        if (image) images.push(image);
      }
      continue;
    }
    if (message.role !== "tool" && message.role !== "assistant") continue;
    for (const part of message.content) {
      if (part.type !== "tool-result") continue;
      images.push(...toolResultImages(part.output));
    }
  }
  return images;
}

/**
 * The full prompt for a freshly rebuilt native session.
 *
 * @deprecated Use `renderTranscript` from `./transcript.js`. This name is kept
 * for importers, but it now includes tool calls and tool results: the old
 * text-only body lost them on every fork, restart, and rewrite, so the model
 * was told about work whose output it never received.
 */
export function fullConversationText(prompt: LanguageModelV3Prompt): string {
  return renderTranscript(prompt);
}

/** Videos attached to user messages across the whole prompt, in order. */
export function allVideos(prompt: LanguageModelV3Prompt): VideoAttachment[] {
  const videos: VideoAttachment[] = [];
  for (const message of prompt) {
    if (message.role !== "user" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== "file") continue;
      const video = filePartToVideo(part);
      if (video) videos.push(video);
    }
  }
  return videos;
}

/** Tool results carried by `tool` messages (and assistant tool-result parts). */
function collectToolResults(messages: ReadonlyArray<LanguageModelV3Prompt[number]>): ToolResult[] {
  const results: ToolResult[] = [];
  for (const message of messages) {
    if (message.role === "tool") {
      for (const part of message.content) {
        if (part.type === "tool-result") {
          results.push({ toolCallId: part.toolCallId, toolName: part.toolName, output: part.output });
        }
      }
      continue;
    }
    if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "tool-result") {
          results.push({ toolCallId: part.toolCallId, toolName: part.toolName, output: part.output });
        }
      }
    }
  }
  return results;
}

/** Tool results keyed by call id, for resolving parked Muse tool calls. */
export function toolResultsByCallId(messages: ReadonlyArray<LanguageModelV3Prompt[number]>): Map<string, ToolResult> {
  const map = new Map<string, ToolResult>();
  for (const result of collectToolResults(messages)) map.set(result.toolCallId, result);
  return map;
}
