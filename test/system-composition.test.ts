import { describe, expect, test } from "bun:test";
import { instructionsText } from "../src/plugin.js";

// The stock part OpenCode puts first, carrying the per-model insert.
const STOCK = {
  text: "You are OpenCode, an interactive CLI.\n\nFor Muse Ember (muse-ember-1.1), stay in scope.",
};

const DATE = "Today is Tuesday, 2026-12-30.";
const AGENTS = "Follow the workspace rules in AGENTS.md.";
const ENVIRONMENT = "cwd /tmp/project, shell zsh";
const CODEMODE = "Call the execute tool to run JavaScript loops over other tools.";

// The instructions part, with each source's text kept in its metadata.
function instructionsPart(text: string) {
  return {
    text,
    metadata: {
      experimental: {
        instructions: [
          { key: "core/date", text: DATE },
          { key: "core/instructions", text: AGENTS },
          { key: "core/environment", text: ENVIRONMENT },
          { key: "core/codemode", text: CODEMODE },
        ],
      },
    },
  };
}

const FRESH_TEXT = [DATE, AGENTS, ENVIRONMENT, CODEMODE].join("\n\n");

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe("system composition", () => {
  test("restores the first part, including the Ember insert, ahead of the instruction files", () => {
    const text = instructionsText([STOCK, instructionsPart(FRESH_TEXT)]);
    expect(text).toContain("You are OpenCode");
    expect(text).toContain("muse-ember-1.1");
    expect(text.indexOf("You are OpenCode")).toBeLessThan(text.indexOf(AGENTS));
  });

  test("matched metadata still drops the date, environment, and codemode sources", () => {
    const text = instructionsText([STOCK, instructionsPart(FRESH_TEXT)]);
    expect(text).toContain(AGENTS);
    expect(text).not.toContain(DATE);
    expect(text).not.toContain(ENVIRONMENT);
    expect(text).not.toContain(CODEMODE);
  });

  test("an edited part wins over stale metadata, and the edit is not lost", () => {
    // A hook rewrote the text after OpenCode recorded the sources; the
    // metadata still lists the old blocks verbatim.
    const edited = `A plugin rule.\n\n${CODEMODE}\n\n${AGENTS}`;
    const text = instructionsText([instructionsPart(edited)]);
    expect(text).toContain("A plugin rule.");
    expect(text).toContain(AGENTS);
    // The excluded block still carried in the edited text stays out.
    expect(text).not.toContain(CODEMODE);
  });

  test("a source a hook removed is not resurrected from stale metadata", () => {
    const edited = `A plugin rule.\n\n${DATE}`;
    const text = instructionsText([instructionsPart(edited)]);
    expect(text).toContain("A plugin rule.");
    expect(text).not.toContain(AGENTS);
    expect(text).not.toContain(DATE);
  });

  test("the agent text travels once in place even inside a larger prompt", () => {
    const agent = "You are the Plan agent. Stay read-only.";
    const stock = { text: `You are OpenCode.\n\n${agent}\n\nEmber note.` };
    const instructions = instructionsText([stock]);
    expect(instructions).toContain("You are OpenCode.");
    expect(instructions).toContain("Ember note.");
    expect(occurrences(instructions, agent)).toBe(1);
  });

  test("an agent defined with a system: prompt reaches the preamble through the parts", () => {
    // Such agents report no data.system, so only the part carries the text.
    const stock = { text: "You are OpenCode.\n\nCUSTOMER-SUPPORT voice: always apologise first." };
    expect(instructionsText([stock])).toContain("CUSTOMER-SUPPORT voice");
  });

  test("an exact duplicate chunk is emitted once", () => {
    const text = instructionsText([STOCK, STOCK, instructionsPart(FRESH_TEXT)]);
    expect(occurrences(text, "You are OpenCode")).toBe(1);
  });

  test("an empty or fully excluded system composes to an empty preamble", () => {
    expect(instructionsText([])).toBe("");
    expect(instructionsText([{ text: "  \n" }])).toBe("");
    expect(instructionsText([instructionsPart([DATE, CODEMODE].join("\n\n"))])).toBe("");
  });

  test("stale metadata never removes a substring of another instruction", () => {
    const edited = `Quote this line: ${DATE} End quote.`;
    expect(instructionsText([instructionsPart(edited)])).toBe(edited);
  });

  test("a part without instruction metadata is forwarded as-is", () => {
    expect(instructionsText([{ text: "Extra system rule." }])).toBe("Extra system rule.");
  });
});
