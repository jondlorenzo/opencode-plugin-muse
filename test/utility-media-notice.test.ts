import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { HEADERS, MuseLanguageModel } from "../src/language-model.js";
import { MuseSessionRegistry } from "../src/session-registry.js";
import type { LanguageAdapter } from "../src/language.js";

/**
 * U7: a utility request (compaction/title/generate) copies text only. Media in
 * the prompt must not vanish without a trace, and the trace must be bounded,
 * payload-free, and absent on text-only requests.
 */

// A real 1x1 PNG, so the "bytes must not appear" check is on actual image data.
const PNG = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);
const PDF_TEXT = "%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\ntrailer<</Size 2/Root 1 0 R>>\n%%EOF\n";
const PDF = new Uint8Array(Buffer.from(PDF_TEXT, "latin1"));

type TextContent = Array<{ type: "text"; text: string }>;

const recorded: TextContent[] = [];

const registry = {
  async runOnce(
    _cwd: string,
    content: TextContent,
  ): Promise<{ text: string; usage: Record<string, never> }> {
    recorded.push(content.map((part) => ({ type: part.type, text: part.text })));
    return { text: "summary", usage: {} };
  },
} as unknown as MuseSessionRegistry;

const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");

const savedEnv = {
  NODE_ENV: process.env.NODE_ENV,
  XDG_STATE_HOME: process.env.XDG_STATE_HOME,
};

beforeAll(() => {
  // `appendUsage` is best-effort and must not touch a real ledger in a test.
  process.env.NODE_ENV = "test";
  process.env.XDG_STATE_HOME = `${process.env.TMPDIR ?? "/tmp"}/u7-unused-state`;
});

afterAll(() => {
  if (savedEnv.NODE_ENV === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = savedEnv.NODE_ENV;
  if (savedEnv.XDG_STATE_HOME === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = savedEnv.XDG_STATE_HOME;
});

async function utility(prompt: unknown[]): Promise<TextContent> {
  recorded.length = 0;
  const options = {
    prompt,
    tools: [{ type: "function", name: "lookup", inputSchema: { type: "object" } }],
    headers: {
      [HEADERS.kind]: "compaction",
      [HEADERS.session]: "u7-test",
      [HEADERS.directory]: "/tmp",
    },
  } as unknown as LanguageModelV3CallOptions;
  const { stream } = await model.doStream(options);
  const reader = stream.getReader();
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
  }
  const call = recorded[0];
  if (call === undefined) throw new Error("runOnce was not called");
  return call;
}

describe("utility cancellation", () => {
  test.each(["reader", "caller", "both", "rejection"])("%s during open cannot start a late turn", async mode => {
    const entered = Promise.withResolvers<AbortSignal>();
    const finish = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    let starts = 0, closes = 0;
    const registry = new MuseSessionRegistry({
      openSession: async ({ signal }: { signal: AbortSignal }) => {
        entered.resolve(signal);
        await finish.promise;
        return {
          startTurn: async () => { starts++; },
          close: async () => { closes++; closed.resolve(); },
        };
      },
    } as unknown as LanguageAdapter);
    const ctrl = new AbortController();
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry);
    const { stream } = await model.doStream({
      prompt: [{ role: "user", content: [{ type: "text", text: "test" }] }],
      headers: { [HEADERS.kind]: "generate" }, abortSignal: ctrl.signal,
    });
    const signal = await entered.promise;
    if (mode === "caller" || mode === "both") ctrl.abort();
    if (mode !== "caller") await stream.cancel();
    expect(signal.aborted).toBe(true);
    if (mode === "rejection") finish.reject(new Error("late rejection"));
    else finish.resolve();
    if (mode === "caller") {
      const parts = await Array.fromAsync(stream);
      expect(parts.map(p => p.type)).toEqual(["stream-start", "text-start", "error", "finish"]);
    }
    if (mode !== "rejection") await closed.promise;
    await registry.shutdown();
    expect(starts).toBe(0);
    expect(closes).toBe(mode === "rejection" ? 0 : 1);
  });
});

describe("utility request media disclosure", () => {
  test("text-only content is copied byte for byte with no notice", async () => {
    const content = await utility([
      { role: "system", content: "sys" },
      { role: "user", content: [{ type: "text", text: "Summarize." }] },
    ]);
    expect(content).toEqual([
      { type: "text", text: "sys" },
      { type: "text", text: "Summarize." },
    ]);
  });

  test("one skipped image adds one notice and no payload reaches the request", async () => {
    const content = await utility([
      {
        role: "user",
        content: [
          { type: "text", text: "What is this?" },
          { type: "file", mediaType: "image/png", filename: "chart.png", data: PNG },
        ],
      },
    ]);
    expect(content).toEqual([
      { type: "text", text: "What is this?" },
      { type: "text", text: "[omitted: 1 attachment not included in this request.]" },
    ]);
    const body = JSON.stringify(content);
    expect(body).not.toContain(Buffer.from(PNG).toString("base64"));
    expect(body).not.toContain("chart.png");
    expect(body).not.toContain("image/png");
  });

  test("a skipped PDF is named as one attachment, not by type or filename", async () => {
    const content = await utility([
      {
        role: "user",
        content: [
          { type: "text", text: "Summarize this report." },
          { type: "file", mediaType: "application/pdf", filename: "report.pdf", data: PDF },
        ],
      },
    ]);
    expect(content).toEqual([
      { type: "text", text: "Summarize this report." },
      { type: "text", text: "[omitted: 1 attachment not included in this request.]" },
    ]);
    const body = JSON.stringify(content);
    expect(body).not.toContain(Buffer.from(PDF).toString("base64"));
    expect(body).not.toContain("report.pdf");
    expect(body).not.toContain("%PDF");
  });

  test("two images and a PDF produce one count of three", async () => {
    const content = await utility([
      {
        role: "user",
        content: [
          { type: "text", text: "Compare these." },
          { type: "file", mediaType: "image/png", filename: "one.png", data: PNG },
          { type: "file", mediaType: "image/png", filename: "two.png", data: PNG },
          { type: "file", mediaType: "application/pdf", filename: "three.pdf", data: PDF },
        ],
      },
    ]);
    expect(content).toEqual([
      { type: "text", text: "Compare these." },
      { type: "text", text: "[omitted: 3 attachments not included in this request.]" },
    ]);
  });

  test("an image-only request is distinguishable from an empty request", async () => {
    const imageOnly = await utility([
      {
        role: "user",
        content: [{ type: "file", mediaType: "image/png", filename: "only.png", data: PNG }],
      },
    ]);
    expect(imageOnly).toEqual([
      { type: "text", text: "[omitted: 1 attachment not included in this request.]" },
    ]);

    const empty = await utility([{ role: "user", content: [] }]);
    expect(empty).toEqual([]);
  });

  test("repeated attachments keep the notice at one bounded line", async () => {
    const many = (count: number) =>
      utility([
        {
          role: "user",
          content: [
            { type: "text", text: "Many frames." },
            ...Array.from({ length: count }, (_, index) => ({
              type: "file" as const,
              mediaType: "image/png",
              filename: `frame-${index}.png`,
              data: PNG,
            })),
          ],
        },
      ]);
    const twoHundred = await many(200);
    const fourHundred = await many(400);
    expect(twoHundred).toEqual([
      { type: "text", text: "Many frames." },
      { type: "text", text: "[omitted: 99+ attachments not included in this request.]" },
    ]);
    // One notice regardless of part count; the length cannot grow with `count`.
    expect(fourHundred).toEqual(twoHundred);
    expect(twoHundred[1]!.text.length).toBeLessThanOrEqual(60);
  });
});
