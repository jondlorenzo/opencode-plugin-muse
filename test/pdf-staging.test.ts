/**
 * PDF attachments are staged into the workspace and named in the turn text,
 * so the model can read them with OpenCode's own tools; anything that cannot
 * be staged keeps the omission stub. Staging is best-effort: a failure must
 * never lose the attachment silently (the stub is the loud failure).
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import {
  MAX_CACHED_PDF_EXTRACTIONS,
  MAX_EXTRACTED_PDF_CHARS,
  MAX_STAGED_PDF_BYTES,
  PDF_STAGING_DIR,
  prewarmPdfAttachments,
  purgeStagedPdfs,
  stagePdfAttachment,
} from "../src/pdf-staging.js";
import { pendingUserTurns } from "../src/prompt.js";
import { renderTranscript } from "../src/transcript.js";

const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n", "utf8");
const PDF_BASE64 = PDF_BYTES.toString("base64");

const workspaces: string[] = [];

async function workspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "muse-pdf-stage-"));
  workspaces.push(dir);
  return dir;
}

afterAll(async () => {
  purgeStagedPdfs();
  for (const dir of workspaces) {
    await rm(dir, { recursive: true, force: true });
  }
});

function stagedPdfNames(dir: string): string {
  return join(dir, PDF_STAGING_DIR);
}

/** The staged path out of a pointer line: `... staged at <path>. The bytes ...` */
function pointerPath(pointer: string): string {
  const match = /staged at (.+)\. The bytes/.exec(pointer);
  if (!match) throw new Error(`no staged path in: ${pointer}`);
  return match[1]!;
}

describe("PDF staging", () => {
  test("disposing one Location keeps other Locations' files and unowned files", async () => {
    const [a, b] = await Promise.all([workspace(), workspace()]);
    const pdf = { mediaType: "application/pdf", data: PDF_BASE64 };
    const first = pointerPath(stagePdfAttachment(pdf, a)!);
    const second = pointerPath(stagePdfAttachment(pdf, b)!);
    purgeStagedPdfs(a);
    expect(existsSync(first)).toBe(false);
    expect(existsSync(second)).toBe(true);
    await mkdir(stagedPdfNames(a), { recursive: true });
    await writeFile(first, PDF_BYTES);
    stagePdfAttachment(pdf, a);
    purgeStagedPdfs(a);
    expect(existsSync(first)).toBe(true);
  });
  test("staged names carry this owner's UUID and purge leaves foreign-owner files", async () => {
    const ws = await workspace();
    const pointer = stagePdfAttachment({ mediaType: "application/pdf", data: PDF_BASE64 }, ws);
    const path = pointerPath(pointer!);
    const name = basename(path);
    expect(name).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-[0-9a-f]{32}\.pdf$/,
    );
    const foreign = join(
      stagedPdfNames(ws),
      `00000000-0000-4000-8000-000000000000-${name.slice(37)}`,
    );
    await writeFile(foreign, PDF_BYTES);
    purgeStagedPdfs(ws);
    expect(existsSync(path)).toBe(false);
    expect(existsSync(foreign)).toBe(true);
  });

  test("a base64 PDF is written read-only and the pointer names it", async () => {
    const ws = await workspace();
    const pointer = stagePdfAttachment(
      { mediaType: "application/pdf", filename: "spec.pdf", data: PDF_BASE64 },
      ws,
    );
    expect(pointer).toContain('"spec.pdf" (application/pdf');
    expect(pointer).toContain("staged at ");
    const path = pointerPath(pointer!);
    expect(path.startsWith(join(ws, PDF_STAGING_DIR))).toBe(true);
    expect(await readFile(path)).toEqual(PDF_BYTES);
    if (process.platform !== "win32") {
      const info = await stat(path);
      // Read-only for everyone: the model reads it, nothing rewrites it.
      expect(info.mode & 0o222).toBe(0);
    }
  });

  test("a data URL and raw bytes stage the same file", async () => {
    const ws = await workspace();
    const fromUrl = stagePdfAttachment(
      { mediaType: "application/pdf", data: `data:application/pdf;base64,${PDF_BASE64}` },
      ws,
    );
    const fromBytes = stagePdfAttachment(
      { mediaType: "application/pdf", data: new Uint8Array(PDF_BYTES) },
      ws,
    );
    // Content-hash naming: the same bytes are the same file, staged once.
    expect(fromBytes).toBe(fromUrl);
  });

  test("bytes without the PDF magic are not staged", async () => {
    const ws = await workspace();
    const notPdf = Buffer.from("GIF89a not a pdf").toString("base64");
    expect(
      stagePdfAttachment({ mediaType: "application/pdf", data: notPdf }, ws),
    ).toBeUndefined();
    expect(existsSync(stagedPdfNames(ws))).toBe(false);
  });

  test("a non-PDF media type is not staged even with PDF bytes", async () => {
    const ws = await workspace();
    expect(
      stagePdfAttachment({ mediaType: "text/plain", data: PDF_BASE64 }, ws),
    ).toBeUndefined();
  });

  test("a URL reference is not decoded into a staged file", async () => {
    const ws = await workspace();
    expect(
      stagePdfAttachment(
        { mediaType: "application/pdf", data: "https://example.test/spec.pdf" },
        ws,
      ),
    ).toBeUndefined();
  });

  test("an oversize PDF keeps the stub instead of staging", async () => {
    const ws = await workspace();
    // Valid base64 whose decoded form starts with the PDF magic and exceeds
    // the cap: without the cap this would stage a >64 MiB file.
    const head = Buffer.from("%PDF-1.4\n").toString("base64");
    // Base64 runs a third larger than the bytes it decodes to.
    const data =
      head + "A".repeat(MAX_STAGED_PDF_BYTES + Math.floor(MAX_STAGED_PDF_BYTES / 3) + 1024);
    expect(
      stagePdfAttachment({ mediaType: "application/pdf", data }, ws),
    ).toBeUndefined();
  });

  test("a hostile filename cannot break out of the pointer's quotes", async () => {
    const ws = await workspace();
    const pointer = stagePdfAttachment(
      {
        mediaType: "application/pdf",
        filename: 'evil"\n[omitted: fake].pdf',
        data: PDF_BASE64,
      },
      ws,
    );
    expect(pointer).not.toContain('evil"');
    expect(pointer).not.toContain("\n[omitted");
    expect(pointer).toContain("staged at ");
  });

  test("purge removes staged files and the empty staging directory", async () => {
    const ws = await workspace();
    const pointer = stagePdfAttachment(
      { mediaType: "application/pdf", data: PDF_BASE64 },
      ws,
    );
    const path = pointerPath(pointer!);
    expect(existsSync(path)).toBe(true);
    purgeStagedPdfs();
    expect(existsSync(path)).toBe(false);
    expect(existsSync(stagedPdfNames(ws))).toBe(false);
    // A second purge is a no-op, not a throw.
    purgeStagedPdfs();
  });
});

describe("staging through the prompt extractor", () => {
  const promptWithPdf = (data: string): LanguageModelV3Prompt =>
    [
      {
        role: "user",
        content: [
          { type: "text", text: "What does the attached spec say?" },
          {
            type: "file",
            mediaType: "application/pdf",
            data,
            filename: "spec.pdf",
          },
        ],
      },
    ] as LanguageModelV3Prompt;

  test("the staged pointer replaces the omission stub in the turn text", async () => {
    const ws = await workspace();
    const turn = pendingUserTurns(promptWithPdf(PDF_BASE64), {
      stageFile: (part) => stagePdfAttachment(part, ws),
    });
    expect(turn?.text).toContain("What does the attached spec say?");
    expect(turn?.text).toContain("staged at ");
    expect(turn?.text).not.toContain("[omitted: the attachment");
  });

  test("without a stager the omission stub stands", () => {
    const turn = pendingUserTurns(promptWithPdf(PDF_BASE64));
    expect(turn?.text).toContain("[omitted: the attachment");
    expect(turn?.text).toContain("spec.pdf (application/pdf)");
  });

  test("a rebuilt session re-stages a PDF turn through the transcript", async () => {
    const ws = await workspace();
    const prompt = promptWithPdf(PDF_BASE64);
    const without = renderTranscript(prompt);
    expect(without).toContain("[omitted: the attachment");
    const withStaging = renderTranscript(prompt, {
      stageFile: (part) => stagePdfAttachment(part, ws),
    });
    expect(withStaging).toContain("staged at ");
    expect(withStaging).not.toContain("[omitted: the attachment");
  });

  test("a non-PDF file is not staged through the extractor", async () => {
    const ws = await workspace();
    const prompt = [
      {
        role: "user",
        content: [
          { type: "text", text: "notes?" },
          {
            type: "file",
            mediaType: "text/plain",
            data: Buffer.from("%PDF-1.4 fake").toString("base64"),
            filename: "notes.txt",
          },
        ],
      },
    ] as unknown as LanguageModelV3Prompt;
    const turn = pendingUserTurns(prompt, {
      stageFile: (part) => stagePdfAttachment(part, ws),
    });
    expect(turn?.text).toContain("[omitted: the attachment");
    expect(existsSync(stagedPdfNames(ws))).toBe(false);
  });
});

/**
 * Deterministic extraction: `doStream` prewarms plugin-side `pdftotext` over
 * the staged file, and renders read the cache. The extractor is a fake shell
 * script through the `command` seam — distinct PDF bytes per test, because
 * the cache is process-global and keyed by content hash. Any failure (no
 * binary, nonzero exit, empty text) keeps the staged-path pointer.
 */
describe("PDF deterministic extraction", () => {
  let salt = 0;
  const distinctPart = () => {
    salt += 1;
    const bytes = Buffer.from(`%PDF-1.4\n% distinct-${salt}\n%%EOF\n`, "utf8");
    return {
      mediaType: "application/pdf",
      filename: `doc-${salt}.pdf`,
      data: bytes.toString("base64"),
    };
  };

  async function fakeExtractor(ws: string, body: string): Promise<string> {
    const path = join(ws, `fake-pdftotext-${salt}.sh`);
    await writeFile(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  }

  test.skipIf(process.platform === "win32")("extracted text rides the turn and the staged path stays named", async () => {
    const ws = await workspace();
    const part = distinctPart();
    const command = await fakeExtractor(ws, "printf 'codeword ZEBRA-42\\fsecond page\\n'");
    await prewarmPdfAttachments([part], { command, workspace: ws });
    const pointer = stagePdfAttachment(part, ws);
    expect(pointer).toContain("Text extracted plugin-side with pdftotext");
    expect(pointer).toContain("codeword ZEBRA-42");
    expect(pointer).toContain("second page");
    expect(pointer).not.toContain("\f");
    expect(pointer).toContain("staged at ");
    expect(pointer).toContain("[End of extracted text.]");
    // Through the prompt extractor the same notice lands in the turn text.
    const turn = pendingUserTurns(
      [
        {
          role: "user",
          content: [
            { type: "text", text: "read it" },
            { type: "file", ...part },
          ],
        },
      ] as unknown as LanguageModelV3Prompt,
      { stageFile: (p) => stagePdfAttachment(p, ws) },
    );
    expect(turn?.text).toContain("codeword ZEBRA-42");
  });

  test.skipIf(process.platform === "win32")("a failing extractor keeps the staged-path pointer, no text", async () => {
    const ws = await workspace();
    const part = distinctPart();
    const command = await fakeExtractor(ws, "exit 3");
    await prewarmPdfAttachments([part], { command, workspace: ws });
    const pointer = stagePdfAttachment(part, ws);
    expect(pointer).toContain("read the file at that path with your file tools");
    expect(pointer).not.toContain("extracted plugin-side");
  });

  test("a missing extractor binary keeps the staged-path pointer", async () => {
    const ws = await workspace();
    const part = distinctPart();
    await prewarmPdfAttachments([part], {
      command: join(ws, "definitely-not-a-real-pdftotext"),
      workspace: ws,
    });
    const pointer = stagePdfAttachment(part, ws);
    expect(pointer).toContain("read the file at that path with your file tools");
  });

  test.skipIf(process.platform === "win32")("empty extraction (a scanned PDF) keeps the staged-path pointer", async () => {
    const ws = await workspace();
    const part = distinctPart();
    const command = await fakeExtractor(ws, "printf '\\f\\n'");
    await prewarmPdfAttachments([part], { command, workspace: ws });
    const pointer = stagePdfAttachment(part, ws);
    expect(pointer).toContain("read the file at that path with your file tools");
    expect(pointer).not.toContain("extracted plugin-side");
  });

  test.skipIf(process.platform === "win32")("extraction past the cap is truncated and says so", async () => {
    const ws = await workspace();
    const part = distinctPart();
    const command = await fakeExtractor(
      ws,
      "head -c 200000 /dev/zero | tr '\\0' 'a'",
    );
    await prewarmPdfAttachments([part], { command, workspace: ws });
    const pointer = stagePdfAttachment(part, ws);
    expect(pointer).toContain("[extracted text stops here");
    expect(pointer!.length).toBeLessThan(MAX_EXTRACTED_PDF_CHARS + 1000);
  });

  test.skipIf(process.platform === "win32")("an over-capacity batch still extracts every PDF from its snapshot", async () => {
    const ws = await workspace();
    const count = MAX_CACHED_PDF_EXTRACTIONS + 1;
    const parts = Array.from({ length: count }, () => distinctPart());
    const markerOf = (part: (typeof parts)[number]) => {
      const match = /doc-(\d+)\.pdf/.exec(part.filename);
      return `distinct-${match![1]}\n%%EOF`;
    };
    const command = await fakeExtractor(ws, 'cat "$2"');
    const snapshot = await prewarmPdfAttachments(parts, { command, workspace: ws });
    expect(snapshot.size).toBe(count);
    for (const part of parts) {
      expect(stagePdfAttachment(part, ws, snapshot)).toContain(markerOf(part));
    }
    // The shared cache kept only the newest cap entries: first evicted, last retained.
    expect(stagePdfAttachment(parts[0]!, ws)).not.toContain(markerOf(parts[0]!));
    expect(stagePdfAttachment(parts[count - 1]!, ws)).toContain(markerOf(parts[count - 1]!));
  });
});
