import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { allVideos, pendingUserTurns } from "../src/prompt.js";
import { uploadVideoAttachment } from "../src/session.js";
import {
  cachedAudioNotice,
  prewarmAudioAttachments,
  transcribeAudioAttachment,
} from "../src/audio-transcription.js";

/**
 * E2/E3 attachment paths: video parts are extracted from user turns and
 * uploaded in chunked media/upload calls; audio parts render from the
 * prewarmed transcript cache. The audio transcriber is a fake shell script
 * through the module's `command` seam, so nothing here needs a real `muse`.
 */

const UPLOAD_BYTES = 70_000; // two 64 KiB chunks plus a tail

describe("video extraction from user turns", () => {
  test("a forwardable video becomes a turn attachment, not a stub", () => {
    const prompt: LanguageModelV3Prompt = [
      {
        role: "user",
        content: [
          { type: "text", text: "watch this" },
          { type: "file", data: "AAAA", mediaType: "video/mp4", filename: "clip.mp4" },
        ],
      },
    ];
    const turn = pendingUserTurns(prompt);
    expect(turn?.videos).toHaveLength(1);
    expect(turn?.videos[0]?.mediaType).toBe("video/mp4");
    expect(turn?.text).toBe("watch this");
  });

  test("an unsupported video type keeps the omission stub instead", () => {
    const prompt: LanguageModelV3Prompt = [
      {
        role: "user",
        content: [
          { type: "text", text: "watch this" },
          { type: "file", data: "AAAA", mediaType: "video/webm", filename: "clip.webm" },
        ],
      },
    ];
    const turn = pendingUserTurns(prompt);
    expect(turn?.videos).toHaveLength(0);
    expect(turn?.text).toContain("clip.webm (video/webm)");
  });

  test("allVideos collects across the whole prompt for a full seed", () => {
    const prompt: LanguageModelV3Prompt = [
      {
        role: "user",
        content: [{ type: "file", data: "AAAA", mediaType: "video/quicktime", filename: "a.mov" }],
      },
      { role: "assistant", content: [{ type: "text", text: "seen" }] },
      {
        role: "user",
        content: [{ type: "file", data: "AQID", mediaType: "video/mp4", filename: "b.mp4" }],
      },
    ];
    expect(allVideos(prompt).map((video) => video.mediaType)).toEqual(["video/quicktime", "video/mp4"]);
  });
});

describe("media/upload chunking", () => {
  type Connection = Parameters<typeof uploadVideoAttachment>[0];

  function fakeConnection(receipt: (params: Record<string, unknown>) => unknown) {
    let minted = 0;
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const connection = {
      mintCommandId: () => `cmd-${++minted}`,
      command: async () => ({}),
      request: async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        return receipt(params) as Record<string, unknown>;
      },
    };
    return { calls, connection: connection as unknown as Connection };
  }

  test("uploads in 64 KiB chunks and returns the confirmed upload id", async () => {
    const { calls, connection } = fakeConnection((params) => ({ uploadId: params.uploadId }));
    const data = Buffer.alloc(UPLOAD_BYTES, 7).toString("base64");
    const uploadId = await uploadVideoAttachment(connection, "native-1", "video/mp4", data);
    expect(uploadId).toBe("cmd-1");
    expect(calls).toHaveLength(2);
    expect(calls[0]?.method).toBe("media/upload");
    expect(calls[0]?.params.chunkCount).toBe(2);
    expect(calls[0]?.params.chunkIndex).toBe(0);
    expect(calls[1]?.params.chunkIndex).toBe(1);
    expect(calls[0]?.params.totalBytes).toBe(UPLOAD_BYTES);
    expect(calls[0]?.params.sessionId).toBe("native-1");
    expect(calls[0]?.params.uploadId).toBe(uploadId);
    expect(calls[0]?.params.commandId).not.toBe(calls[1]?.params.commandId);
  });

  test("a receipt for another upload fails instead of attaching a stranger", async () => {
    const { connection } = fakeConnection(() => ({ uploadId: "someone-else" }));
    const data = Buffer.alloc(10, 7).toString("base64");
    await expect(uploadVideoAttachment(connection, "native-1", "video/mp4", data)).rejects.toThrow(
      "did not confirm",
    );
  });

  test("a connection without request() cannot upload", async () => {
    let minted = 0;
    const connection = {
      mintCommandId: () => `cmd-${++minted}`,
      command: async () => ({}),
    } as unknown as Connection;
    const data = Buffer.alloc(10, 7).toString("base64");
    await expect(uploadVideoAttachment(connection, "native-1", "video/mp4", data)).rejects.toThrow(
      "cannot upload",
    );
  });
});

describe("audio transcript cache", () => {
  test("simultaneous transcriptions have private input files", async () => {
    if (process.platform === "win32") return; // fake transcriber uses sh
    const dir = await mkdtemp(join(tmpdir(), "muse-audio-race-"));
    try {
      const command = join(dir, "fake-muse");
      await writeFile(command, '#!/bin/sh\ntest -f "$3" && echo "$3"\n', { mode: 0o755 });
      const part = { mediaType: "audio/wav", data: Buffer.from("simultaneous test") };
      const run = () => transcribeAudioAttachment(part, { command, enabled: true });
      const [a, b] = await Promise.all([run(), run()]);
      expect(a).toContain("Transcript:");
      expect(b).toContain("Transcript:");
      expect(a).not.toEqual(b);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  test("prewarmed audio renders its transcript from the cache", async () => {
    if (process.platform === "win32") return; // the fake transcriber is a shell script
    const dir = await mkdtemp(join(tmpdir(), "opencode-muse-audio-test-"));
    const script = join(dir, "fake-muse");
    await writeFile(script, "#!/bin/sh\nprintf 'hello from the audio\\n'\n");
    await chmod(script, 0o755);
    const part = {
      mediaType: "audio/wav",
      filename: "note.wav",
      data: Buffer.from("fake wav bytes for the cache test").toString("base64"),
    };
    await prewarmAudioAttachments([part], { command: script, enabled: true });
    expect(cachedAudioNotice(part)).toContain("Transcript: hello from the audio");
    expect(cachedAudioNotice({ ...part, filename: "other.wav" }) ?? "").not.toContain("note.wav");
    // The direct entry point reads the same cache the render path reads.
    const notice = await transcribeAudioAttachment(part, { command: script, enabled: true });
    expect(notice).toContain("Transcript: hello from the audio");
  });

  test("non-audio parts never enter the cache", () => {
    const part = { mediaType: "video/mp4", data: "AAAA" };
    expect(cachedAudioNotice(part)).toBeUndefined();
  });
});

describe("audio transcription opt-in (first-use consent)", () => {
  async function fakeTranscriber(label: string) {
    const dir = await mkdtemp(join(tmpdir(), "opencode-muse-audio-optin-"));
    const script = join(dir, "fake-muse");
    const marker = join(dir, "ran");
    await writeFile(
      script,
      `#!/bin/sh\ntouch ${marker}\nprintf 'transcript for ${label}\\n'\n`,
    );
    await chmod(script, 0o755);
    return { script, marker };
  }

  function withAudioEnv(value: string | undefined, run: () => Promise<void>) {
    const previous = process.env.MUSE_AUDIO_TRANSCRIBE;
    if (value === undefined) delete process.env.MUSE_AUDIO_TRANSCRIBE;
    else process.env.MUSE_AUDIO_TRANSCRIBE = value;
    return run().finally(() => {
      if (previous === undefined) delete process.env.MUSE_AUDIO_TRANSCRIBE;
      else process.env.MUSE_AUDIO_TRANSCRIBE = previous;
    });
  }

  const partFor = (label: string) => ({
    mediaType: "audio/wav",
    filename: `${label}.wav`,
    data: Buffer.from(`opt-in test bytes for ${label}`).toString("base64"),
  });

  test("opted out by default: no subprocess runs and the turn names the opt-in", async () => {
    await withAudioEnv(undefined, async () => {
      const { script, marker } = await fakeTranscriber("default-off");
      const part = partFor("default-off");
      const notice = await transcribeAudioAttachment(part, { command: script });
      expect(notice).toContain("Transcription is off");
      expect(notice).toContain("MUSE_AUDIO_TRANSCRIBE=1");
      expect(notice).not.toContain("transcript for default-off");
      await expect(Bun.file(marker).exists()).resolves.toBe(false);
      // The synchronous render path synthesises the same off notice.
      expect(cachedAudioNotice(part)).toContain("MUSE_AUDIO_TRANSCRIBE=1");
    });
  });

  test("MUSE_AUDIO_TRANSCRIBE=1 runs the transcriber and caches the transcript", async () => {
    if (process.platform === "win32") return; // the fake transcriber is a shell script
    await withAudioEnv("1", async () => {
      const { script, marker } = await fakeTranscriber("opted-in");
      const part = partFor("opted-in");
      const notice = await transcribeAudioAttachment(part, { command: script });
      expect(notice).toContain("Transcript: transcript for opted-in");
      await expect(Bun.file(marker).exists()).resolves.toBe(true);
      expect(cachedAudioNotice(part)).toContain("Transcript: transcript for opted-in");
    });
  });

  test("an explicit enabled:false prewarm leaves the off notice, not a transcript", async () => {
    await withAudioEnv(undefined, async () => {
      const { script, marker } = await fakeTranscriber("seam-off");
      const part = partFor("seam-off");
      await prewarmAudioAttachments([part], { command: script, enabled: false });
      expect(cachedAudioNotice(part)).toContain("Transcription is off");
      await expect(Bun.file(marker).exists()).resolves.toBe(false);
    });
  });
});
