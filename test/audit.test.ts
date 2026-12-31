import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import type { LanguageModelV3Prompt } from "@ai-sdk/provider";
import { audit } from "../src/audit.js";
import { renderTranscriptDetailed, type TranscriptRender } from "../src/transcript.js";

/**
 * L4a: the render's own record of what it did.
 *
 * `audit()` compares fields of one render, so these tests mutate one field at a
 * time and assert the failure names that field. An audit that cannot fail on a
 * mutated counter is a decorative function, not a check.
 *
 * The `truncated` definition is checked here too. Until L4b it is still derived
 * from markers, so a render that lost bytes without emitting a marker would
 * pass; that gap is visible in `test/framing.test.ts`'s identities and is fixed
 * by the next commit, not hidden here.
 */

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
const asPrompt = (messages: unknown[]) => messages as unknown as LanguageModelV3Prompt;

/** A render that satisfies every check, so a mutation can fail exactly one. */
function clean(): TranscriptRender {
  return {
    text: "hello",
    toolBlocks: 0,
    truncated: false,
    markers: 0,
    blockMarkers: 0,
    gapMarkers: 0,
    turnsOmitted: 0,
    seamMoved: false,
    charsOmitted: 0,
    omittedBodyChars: 0,
    inputChars: 5,
    keptChars: 5,
    markerChars: 0,
    framingChars: 0,
    renderedChars: 5,
    blocksDropped: 0,
    headerRewrites: 0,
    truncationKind: "none",
    budgetUnachievable: false,
  };
}

/** A render that did lose bytes, with the marker that disclosed them. */
function lossy(): TranscriptRender {
  const marker = "[truncated: 3 chars omitted]";
  const body = "abc";
  return {
    ...clean(),
    text: `${body}\n\n${marker}`,
    truncated: true,
    markers: 1,
    blockMarkers: 1,
    charsOmitted: 3,
    omittedBodyChars: 3,
    inputChars: 6,
    keptChars: 3,
    markerChars: marker.length,
    framingChars: 2,
    renderedChars: body.length + 2 + marker.length,
    truncationKind: "block",
  };
}

describe("audit", () => {
  test("an empty render is ok", () => {
    const empty = renderTranscriptDetailed(asPrompt([]));
    expect(empty.text).toBe("");
    expect(audit(empty)).toEqual({ ok: true, failures: [] });
  });

  test("a lossless real render is ok", () => {
    const render = renderTranscriptDetailed(asPrompt([user("what is the plan")]));
    expect(render.omittedBodyChars).toBe(0);
    expect(render.truncated).toBe(false);
    expect(audit(render).ok).toBe(true);
  });

  test("a render with one mutated field fails exactly one check", () => {
    const cases: Array<[string, TranscriptRender]> = [
      ["renderedChars", { ...clean(), text: "hello!" }],
      ["renderedChars != parts", { ...clean(), framingChars: 1 }],
      ["inputChars", { ...lossy(), omittedBodyChars: 4 }],
      ["markers", { ...lossy(), gapMarkers: 1 }],
      ["markers but markerChars", { ...clean(), markers: 1, blockMarkers: 1 }],
      [
        "markerChars but markers",
        { ...clean(), text: "hello!!!", renderedChars: 8, markerChars: 3 },
      ],
      ["budgetUnachievable", { ...lossy(), budgetUnachievable: true }],
    ];
    for (const [name, render] of cases) {
      const result = audit(render);
      expect({ name, ok: result.ok }).toEqual({ name, ok: false });
      expect({ name, count: result.failures.length }).toEqual({ name, count: 1 });
    }
  });

  test("clearing truncated on a lossy render fails both identities it breaks", () => {
    const result = audit({ ...lossy(), truncated: false });
    expect(result.ok).toBe(false);
    expect(result.failures).toHaveLength(2);
    expect(result.failures.some((failure) => failure.startsWith("truncated false"))).toBe(true);
    expect(
      result.failures.some((failure) => failure.startsWith("charsOmitted 3 without loss")),
    ).toBe(true);
  });

  test("failures are ordered from the most structural to the least", () => {
    const render = { ...lossy(), renderedChars: 0 };
    const { failures } = audit(render);
    expect(failures.length).toBeGreaterThan(1);
    expect(failures[0]).toContain("renderedChars 0 !== text.length");
  });

  test("a marker with no loss is not truncated", () => {
    // The pre-L4b renderer derives `truncated` from markers. A render that
    // emitted a marker but lost nothing would then claim a loss it can point
    // at; the audit refuses that, which is why the field moves to loss in L4b.
    const marker = "[truncated: 3 chars omitted]";
    const render: TranscriptRender = {
      ...clean(),
      text: `abc\n\n${marker}`,
      truncated: true,
      markers: 1,
      blockMarkers: 1,
      inputChars: 3,
      keptChars: 3,
      markerChars: marker.length,
      framingChars: 2,
      renderedChars: 3 + 2 + marker.length,
    };
    const { failures } = audit(render);
    expect(failures.length).toBe(1);
    expect(failures[0]?.startsWith("truncated true !==")).toBe(true);
  });

  test("a real render at a cap that binds satisfies every check", () => {
    const prompt = asPrompt([
      user("read it"),
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "t1", toolName: "lookup", input: { q: 1 } }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "t1",
            toolName: "lookup",
            output: { type: "text", value: "x".repeat(400) },
          },
        ],
      },
      user("and then"),
    ]);
    for (const cap of [0, 5, 10, 20, 40, 80, 200]) {
      const render = renderTranscriptDetailed(prompt, { maxTotalChars: cap });
      expect({ cap, ...audit(render) }).toEqual({ cap, ok: true, failures: [] });
    }
  });

  /**
   * E9: a counter is a count. A negative, fractional, NaN or infinite value is
   * not a number the renderer can have produced, and a header that summarizes a
   * render must not be able to carry one. The check is deliberately about
   * count-ness, not magnitude: a finished render cannot recompute provenance
   * counts such as `blocksDropped` or `headerRewrites`, so no equality is
   * pretended for them (see results/E9-E10-verdict.md).
   */
  test("E9: a counter that is not a non-negative integer fails and names the field", () => {
    const fields = [
      "renderedChars",
      "inputChars",
      "keptChars",
      "markerChars",
      "framingChars",
      "omittedBodyChars",
      "charsOmitted",
      "markers",
      "blockMarkers",
      "gapMarkers",
      "turnsOmitted",
      "blocksDropped",
      "headerRewrites",
      "toolBlocks",
    ] as const;
    for (const field of fields) {
      for (const value of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
        const result = audit(Object.assign(clean(), { [field]: value }) as TranscriptRender);
        expect({ field, value, ok: result.ok }).toEqual({ field, value, ok: false });
        expect({
          field,
          value,
          named: result.failures.some((failure) => failure.startsWith(`${field} `)),
        }).toEqual({ field, value, named: true });
      }
    }
  });

  test("E9: a lossless render cannot claim omitted characters", () => {
    const result = audit({ ...clean(), charsOmitted: 3 });
    expect(result).toEqual({
      ok: false,
      failures: ["charsOmitted 3 without loss (truncated false)"],
    });
    // The lossy fixture still passes with a consistent count; the number is
    // not recomputable when a marker is compacted, so the audit does not
    // pretend to know it.
    expect(audit(lossy()).ok).toBe(true);
  });
});

/**
 * E8: the flag is the only in-band evidence that a loss had no room for a
 * marker, so the audit checks it in both directions. It does not claim the
 * model saw the loss; it claims the record names an undisclosable one.
 */
describe("E8: starved loss and budgetUnachievable", () => {
  const starved = () =>
    renderTranscriptDetailed(asPrompt([user("hello there")]), { maxTotalChars: 0 });

  test("a starved real render is ok", () => {
    const render = starved();
    expect(render).toMatchObject({
      truncated: true,
      markers: 0,
      budgetUnachievable: true,
    });
    expect(audit(render)).toEqual({ ok: true, failures: [] });
  });

  test("clearing budgetUnachievable on a starved render fails and names the loss", () => {
    const result = audit({ ...starved(), budgetUnachievable: false });
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBe(1);
    expect(result.failures[0]).toContain("budgetUnachievable");
    expect(result.failures[0]).toContain("markers 0");
    expect(result.failures[0]).toContain("fit no marker");
  });

  test("a lossless render with the flag set is still ok", () => {
    const lossless = renderTranscriptDetailed(asPrompt([user("hi")]), {
      maxTotalChars: 1_000,
    });
    expect(lossless.truncated).toBe(false);
    expect(audit({ ...lossless, budgetUnachievable: true })).toEqual({
      ok: true,
      failures: [],
    });
  });

  test("a render with a marker and the flag set still fails", () => {
    const result = audit({ ...lossy(), budgetUnachievable: true });
    expect(result.ok).toBe(false);
    expect(result.failures.length).toBe(1);
    expect(result.failures[0]).toContain("budgetUnachievable with markers 1");
  });
});

/**
 * E10: every render the renderer can produce audits clean.
 *
 * The fixed fixtures above exercise the shapes a test author thought of. This
 * generator draws the ones they did not: system-only prompts, image and
 * non-image files, unknown and error tool outputs, duplicate ids, and string
 * bodies. It asserts the audit, not a snapshot, so a shape that fails here is
 * a real accounting disagreement rather than a changed string.
 */
describe("E10: audit(render).ok over generated prompts", () => {
  const ALPHABET = "abc XYZ .,;:!?\n[]\"<>/_=-".split("");
  const genText = fc
    .array(fc.constantFrom(...ALPHABET), { maxLength: 120 })
    .map((chars) => chars.join(""));

  const genMessage = fc.oneof(
    fc.record({
      role: fc.constant("system"),
      content: genText.map((text) => [{ type: "text", text }]),
    }),
    fc.record({
      role: fc.constant("user"),
      content: fc.tuple(genText, fc.integer({ min: 0, max: 3 })).map(([text, kind]) => {
        if (kind === 0) return [{ type: "text", text }];
        if (kind === 1) {
          return [
            { type: "text", text },
            { type: "file", mediaType: "image/png", data: "aGVsbG8=" },
          ];
        }
        if (kind === 2) {
          return [
            { type: "file", mediaType: "application/pdf", data: "JVBERi0xLjQK", filename: "spec.pdf" },
          ];
        }
        return [{ type: "text", text }];
      }),
    }),
    fc.record({
      role: fc.constant("user"),
      content: genText,
    }),
    fc.record({
      role: fc.constant("assistant"),
      content: fc.tuple(genText, fc.integer({ min: -1, max: 2 })).map(([text, kind]) =>
        kind < 0
          ? [{ type: "text", text }]
          : [{ type: "tool-call", toolCallId: `t${kind}`, toolName: "lookup", input: { q: text } }],
      ),
    }),
    fc.record({
      role: fc.constant("tool"),
      content: fc
        .tuple(fc.integer({ min: 0, max: 3 }), genText, fc.integer({ min: 0, max: 4 }))
        .map(([id, text, kind]) => [
          {
            type: "tool-result",
            toolCallId: `t${id}`,
            toolName: "lookup",
            output:
              kind === 0
                ? { type: "text", value: text }
                : kind === 1
                ? { type: "error-text", value: text }
                : kind === 2
                ? { type: "json", value: { text } }
                : kind === 3
                ? { type: "error-json", value: { text } }
                : { type: "execution-denied", reason: text },
          },
        ]),
    }),
  );

  test("a dropped text-bearing block is loss even when its source body is empty", () => {
    // Fast-check counterexample from 2026-11-28: an empty tool result has a
    // 136-char envelope and sourceChars 0. Dropping it raised charsOmitted and
    // blocksDropped but left truncated false, so audit failed.
    const emptyResult = [
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "t0",
            toolName: "lookup",
            output: { type: "text", value: "" },
          },
        ],
      },
    ];
    const starved = renderTranscriptDetailed(asPrompt(emptyResult), { maxTotalChars: 0 });
    expect(starved.text).toBe("");
    expect(starved.blocksDropped).toBe(1);
    expect(starved.charsOmitted).toBeGreaterThan(0);
    expect(starved.truncated).toBe(true);
    expect(starved.markers).toBe(0);
    expect(starved.budgetUnachievable).toBe(true);
    expect(audit(starved)).toEqual({ ok: true, failures: [] });

    const threeMessages = renderTranscriptDetailed(
      asPrompt([
        {
          role: "user",
          content: [
            {
              type: "file",
              mediaType: "application/pdf",
              data: "JVBERi0xLjQK",
              filename: "spec.pdf",
            },
          ],
        },
        ...emptyResult,
        { role: "user", content: [{ type: "text", text: "a" }] },
      ]),
      { maxTotalChars: 177, maxToolResultChars: 0 },
    );
    expect(threeMessages.truncated).toBe(true);
    expect(threeMessages.markers).toBeGreaterThan(0);
    expect(audit(threeMessages)).toEqual({ ok: true, failures: [] });
  });

  test("a render with two losses carries marker characters, so the audit passes", () => {
    // Lease 8 counterexample, 2026-11-28: when the only losses are result
    // stubs, `blockMarkers` rose but the stub sentence was counted as framing,
    // so `markerChars` stayed 0 and a valid render failed `audit()`. The stub
    // is the in-band disclosure and must count as marker text.
    //
    // Lease L2, 2026-11-28: with level-1 feasibility exact (fitTight's boundary
    // sweep), the ladder no longer reaches level 2 for this shape. A level-1
    // clip marker is ~58 chars per clipped body, well under a result stub
    // (151-349 chars), and in 14,997 sampled anchor layouts level 1 was never
    // larger than level 2 at the same seam, so level 1 is tried first and
    // wins. The prompt and cap are kept: they still produce two simultaneous
    // losses, now at level 1.
    const call = (id: string) => ({
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: id, toolName: "lookup", input: { q: id } }],
    });
    const result = (id: string, value: string) => ({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: id,
          toolName: "lookup",
          output: { type: "text", value },
        },
      ],
    });
    const render = renderTranscriptDetailed(
      asPrompt([
        user("Q"),
        call("s"),
        result("s", " ".repeat(8000)),
        call("l"),
        result("l", "x".repeat(6000)),
        user("U"),
        call("e"),
        result("e", ""),
        call("m"),
        result("m", "y".repeat(4000)),
      ]),
      { maxTotalChars: 1210 },
    );
    expect(render.level).toBe(1);
    expect(render.markers).toBe(2);
    expect(render.markerChars).toBeGreaterThan(0);
    expect(render.text).toContain("[truncated: ");
    expect(audit(render)).toEqual({ ok: true, failures: [] });
  });

  test("a zero body cap loses no text from a whitespace-only result", () => {
    const render = renderTranscriptDetailed(asPrompt([{
      role: "tool",
      content: [{ type: "tool-result", toolCallId: "t0", toolName: "lookup", output: { type: "text", value: " " } }],
    }]), { maxTotalChars: 136, maxToolResultChars: 0 });
    expect(render.text).toContain("(no content was returned)");
    expect(render.charsOmitted).toBe(0);
    expect(audit(render).failures).toEqual([]);
  });

  test("the generated render always audits clean", () => {
    fc.assert(
      fc.property(
        fc.array(genMessage, { maxLength: 6 }),
        fc.integer({ min: 0, max: 4_000 }),
        fc.integer({ min: 0, max: 1_500 }),
        (messages, cap, bodyCap) => {
          const render = renderTranscriptDetailed(asPrompt(messages), {
            maxTotalChars: cap,
            maxToolResultChars: bodyCap,
          });
          expect(audit(render).failures).toEqual([]);
        },
      ),
      { numRuns: 300 },
    );
  });
});
