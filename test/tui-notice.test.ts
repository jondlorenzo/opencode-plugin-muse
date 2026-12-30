/**
 * E-D17: the package's `./tui` part is the only surface that can show the
 * allowance warning, because the server half cannot publish a toast. The same
 * part delivers the context-integrity toast written beside the notice (P-49).
 *
 * These tests use a stand-in for the TUI context: `showAllowanceNotice` and
 * `showContextNotice` take the smallest surface they need, so the wiring is
 * tested without a terminal.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  ALLOWANCE_NOTICE_MAX_AGE_MS,
  allowanceNoticePath,
  clearAllowanceNotice,
  readAllowanceNotice,
  writeAllowanceNotice,
} from "../src/allowance.js";
import {
  contextNoticePath,
  contextToastNoticePath,
  readContextNotice,
  readContextToastNotice,
  writeContextNotice,
  type ContextNotice,
} from "../src/context-notice.js";
import {
  captureAllowanceNotice,
  footerStatusText,
  plugin,
  resetRememberedAllowance,
  showAllowanceNotice,
  showContextNotice,
  TUI_PLUGIN_ID,
  type ToastSurface,
} from "../src/tui.js";

const NOTICE = {
  atMs: 1_700_000_000_000,
  usedPercent: 94,
  // A reset still in the future: a live notice must be shown.
  resetsAtMs: Date.now() + 60 * 60 * 1000,
  message: "[opencode-muse] allowance window 94% used (warning threshold 90%)",
};

async function stateEnv(): Promise<NodeJS.ProcessEnv> {
  const root = await mkdtemp(join(tmpdir(), "muse-tui-"));
  return { XDG_STATE_HOME: root };
}

function surface(): {
  context: ToastSurface;
  shown: Array<{
    title?: string;
    message: string;
    variant?: "info" | "success" | "warning" | "error";
    duration?: number;
  }>;
} {
  const shown: Array<{
    title?: string;
    message: string;
    variant?: "info" | "success" | "warning" | "error";
    duration?: number;
  }> = [];
  return {
    shown,
    context: {
      ui: {
        toast: {
          show: (options) => {
            shown.push(options);
          },
        },
      },
    },
  };
}

describe("the allowance notice", () => {
  test("round-trips through the state directory and clears", async () => {
    const env = await stateEnv();
    writeAllowanceNotice(NOTICE, env);
    expect(readAllowanceNotice(env)).toEqual(NOTICE);
    clearAllowanceNotice(env);
    expect(readAllowanceNotice(env)).toBeNull();
  });

  test("a malformed notice is silent, not a crash", async () => {
    const env = await stateEnv();
    const path = allowanceNoticePath(env);
    await writeFile(path, "{ this is not json", { flag: "w" }).catch(async () => {
      const { mkdir } = await import("node:fs/promises");
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, "{ this is not json");
    });
    expect(readAllowanceNotice(env)).toBeNull();
    const { context, shown } = surface();
    expect(showAllowanceNotice(context, env)).toBe(false);
    expect(shown).toHaveLength(0);
  });

  test("a pending notice is shown once and removed", async () => {
    const env = await stateEnv();
    writeAllowanceNotice(NOTICE, env);
    const { context, shown } = surface();
    expect(showAllowanceNotice(context, env)).toBe(true);
    expect(shown).toHaveLength(1);
    expect(shown[0]?.message).toBe(NOTICE.message);
    // The second poll finds nothing: the person has already read it.
    expect(showAllowanceNotice(context, env)).toBe(false);
    expect(shown).toHaveLength(1);
  });

  test("a notice whose window already reset is dropped, not shown", async () => {
    const env = await stateEnv();
    writeAllowanceNotice({ ...NOTICE, resetsAtMs: Date.now() - 60_000 }, env);
    const { context, shown } = surface();
    // A notice can outlive its window. Showing it would name a reset in the
    // past and a number nobody can act on.
    expect(showAllowanceNotice(context, env)).toBe(false);
    expect(shown).toHaveLength(0);
    expect(readAllowanceNotice(env)).toBeNull();
  });

  test("a notice with no reset stamp shows promptly, then expires by age", async () => {
    const env = await stateEnv();
    const { context, shown } = surface();
    const missing = { ...NOTICE, resetsAtMs: null };

    // Fresh: no reset stamp to expire against, but only just written.
    writeAllowanceNotice(missing, env);
    expect(showAllowanceNotice(context, env, NOTICE.atMs + 60_000)).toBe(true);
    expect(shown).toHaveLength(1);
    expect(readAllowanceNotice(env)).toBeNull();

    // Stale: at the max age a reset-less notice is dropped, not shown.
    writeAllowanceNotice(missing, env);
    expect(
      showAllowanceNotice(context, env, NOTICE.atMs + ALLOWANCE_NOTICE_MAX_AGE_MS),
    ).toBe(false);
    expect(shown).toHaveLength(1);
    expect(readAllowanceNotice(env)).toBeNull();
  });

  test("a throwing toast leaves the notice for the next poll", async () => {
    const env = await stateEnv();
    writeAllowanceNotice(NOTICE, env);
    const failing: ToastSurface = {
      ui: {
        toast: {
          show: () => {
            throw new Error("no ui");
          },
        },
      },
    };
    expect(showAllowanceNotice(failing, env)).toBe(false);
    expect(readAllowanceNotice(env)).not.toBeNull();
  });

  test("setup shows a pending notice and returns a cleanup", async () => {
    const env = await stateEnv();
    writeAllowanceNotice(NOTICE, env);
    const { context, shown } = surface();
    const previous = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = env.XDG_STATE_HOME;
    try {
      expect(plugin.id).toBe(TUI_PLUGIN_ID);
      const cleanup = await plugin.setup(context as Parameters<typeof plugin.setup>[0]);
      expect(shown).toHaveLength(1);
      expect(typeof cleanup).toBe("function");
      cleanup?.();
    } finally {
      if (previous === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previous;
    }
  });
});

const CONTEXT_NOTICE = (overrides: Partial<ContextNotice> = {}): ContextNotice => ({
  atMs: 1_700_000_000_000,
  sessionID: "oc-session",
  level: 2,
  markers: 1,
  turnsOmitted: 3,
  omittedBodyChars: 1_200,
  charsOmitted: 450,
  blocksDropped: 0,
  budgetUnachievable: true,
  auditOk: true,
  actions: [{ turn: "12:ab12cd", action: "clipped", chars: 450 }],
  ...overrides,
});

const CAP_MESSAGE =
  "The context cap could not be met: 450 chars omitted across 3 turns. " +
  "The session ledger keeps the full record.";

describe("the context toast (P-49: unachievable loss only)", () => {
  test("an unachievable notice shows once and clears the slot", async () => {
    const env = await stateEnv();
    writeContextNotice(CONTEXT_NOTICE(), env);
    const { context, shown } = surface();

    expect(showContextNotice(context, env)).toBe(true);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toMatchObject({
      title: "Muse context",
      message: CAP_MESSAGE,
      variant: "warning",
      duration: 8_000,
    });
    expect(readContextToastNotice(env)).toBeNull();

    // The second poll finds nothing: the person has already read it.
    expect(showContextNotice(context, env)).toBe(false);
    expect(shown).toHaveLength(1);
  });

  test("an achievable notice never shows and leaves the persistent file", async () => {
    const env = await stateEnv();
    const written = CONTEXT_NOTICE({ budgetUnachievable: false });
    writeContextNotice(written, env);
    const { context, shown } = surface();

    expect(showContextNotice(context, env)).toBe(false);
    expect(shown).toHaveLength(0);
    expect(readContextToastNotice(env)).toBeNull();
    // Ordinary loss is still disclosed, just not toasted.
    expect(readContextNotice(env)).toEqual(written);
  });

  test("the persistent notice survives the toast", async () => {
    const env = await stateEnv();
    const written = CONTEXT_NOTICE();
    writeContextNotice(written, env);
    const { context } = surface();

    expect(showContextNotice(context, env)).toBe(true);
    // The toast is a delivery slot, not the record.
    expect(readContextNotice(env)).toEqual(written);
    expect((await stat(contextNoticePath(env))).isFile()).toBe(true);
    expect(readContextToastNotice(env)).toBeNull();
  });

  test("the pending slot carries only the disclosed fields and is private", async () => {
    const env = await stateEnv();
    const written = CONTEXT_NOTICE();
    writeContextNotice(written, env);
    const path = contextToastNoticePath(env);

    const parsed = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    expect(parsed).toEqual({
      version: 1,
      atMs: written.atMs,
      sessionID: written.sessionID,
      turnsOmitted: written.turnsOmitted,
      charsOmitted: written.charsOmitted,
      omittedBodyChars: written.omittedBodyChars,
      level: written.level,
    });
    // POSIX mode bits are not modelled by Windows ACLs (ledger row U23);
    // the disclosed-fields assertion above is the part Windows can check.
    if (process.platform !== "win32") {
      const info = await stat(path);
      expect(info.mode & 0o077).toBe(0);
    }
  });

  test("a throwing toast leaves the slot for the next poll", async () => {
    const env = await stateEnv();
    writeContextNotice(CONTEXT_NOTICE(), env);
    const failing: ToastSurface = {
      ui: {
        toast: {
          show: () => {
            throw new Error("no ui");
          },
        },
      },
    };

    expect(showContextNotice(failing, env)).toBe(false);
    expect(readContextToastNotice(env)).not.toBeNull();
    // The retry succeeds and only then removes the slot.
    const { context, shown } = surface();
    expect(showContextNotice(context, env)).toBe(true);
    expect(shown).toHaveLength(1);
    expect(readContextToastNotice(env)).toBeNull();
  });

  test("a malformed pending slot is ignored without a throw", async () => {
    const env = await stateEnv();
    const path = contextToastNoticePath(env);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "{ this is not json", "utf8");
    const { context, shown } = surface();

    expect(readContextToastNotice(env)).toBeNull();
    expect(showContextNotice(context, env)).toBe(false);
    expect(shown).toHaveLength(0);
  });

  test("two different notices each show", async () => {
    const env = await stateEnv();
    const { context, shown } = surface();

    writeContextNotice(CONTEXT_NOTICE({ atMs: 1, charsOmitted: 450 }), env);
    expect(showContextNotice(context, env)).toBe(true);
    writeContextNotice(
      CONTEXT_NOTICE({ atMs: 2, charsOmitted: 900, turnsOmitted: 1 }),
      env,
    );
    expect(showContextNotice(context, env)).toBe(true);

    expect(shown.map((toast) => toast.message)).toEqual([
      CAP_MESSAGE,
      "The context cap could not be met: 900 chars omitted across 1 turns. " +
        "The session ledger keeps the full record.",
    ]);
  });

  test("setup shows a pending context toast", async () => {
    const env = await stateEnv();
    writeContextNotice(CONTEXT_NOTICE(), env);
    const { context, shown } = surface();
    const previous = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = env.XDG_STATE_HOME;
    try {
      const cleanup = await plugin.setup(context as Parameters<typeof plugin.setup>[0]);
      expect(shown).toHaveLength(1);
      expect(shown[0]?.title).toBe("Muse context");
      cleanup?.();
    } finally {
      if (previous === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previous;
    }
  });
});

describe("the footer status line", () => {
  afterEach(() => {
    resetRememberedAllowance();
  });

  test("blank while everything is ordinary", async () => {
    resetRememberedAllowance();
    const env = await stateEnv();
    expect(footerStatusText(env)).toBe("");
  });

  test("the contributor lane earns a token, however it is spelled", async () => {
    resetRememberedAllowance();
    const env = await stateEnv();
    for (const value of ["1", "true", "on", " TRUE "]) {
      expect(footerStatusText({ ...env, MUSE_CONTRIBUTOR_MODE: value })).toBe(
        "lane:contributor",
      );
    }
    expect(footerStatusText({ ...env, MUSE_CONTRIBUTOR_MODE: "0" })).toBe("");
    expect(footerStatusText({ ...env, MUSE_CONTRIBUTOR_MODE: "off" })).toBe("");
  });

  test("a pending allowance notice earns a token", async () => {
    resetRememberedAllowance();
    const env = await stateEnv();
    writeAllowanceNotice(NOTICE, env);
    expect(footerStatusText(env)).toBe("allowance 94%");
  });

  test("the allowance token survives the toast clearing the notice file", async () => {
    resetRememberedAllowance();
    const env = await stateEnv();
    writeAllowanceNotice(NOTICE, env);
    // setup captures the notice before the toast removes the file...
    captureAllowanceNotice(env);
    const { context } = surface();
    expect(showAllowanceNotice(context, env)).toBe(true);
    expect(readAllowanceNotice(env)).toBeNull();
    // ...and the footer still names the wall.
    expect(footerStatusText(env)).toBe("allowance 94%");
  });

  test("an expired allowance notice earns no token", async () => {
    resetRememberedAllowance();
    const env = await stateEnv();
    writeAllowanceNotice({ ...NOTICE, resetsAtMs: Date.now() - 60_000 }, env);
    captureAllowanceNotice(env);
    expect(footerStatusText(env)).toBe("");
  });

  test("a reset-less token expires by age instead of living in the footer", async () => {
    resetRememberedAllowance();
    const env = await stateEnv();
    writeAllowanceNotice({ ...NOTICE, resetsAtMs: null }, env);
    captureAllowanceNotice(env);
    expect(footerStatusText(env, NOTICE.atMs + 60_000)).toBe("allowance 94%");
    expect(
      footerStatusText(env, NOTICE.atMs + ALLOWANCE_NOTICE_MAX_AGE_MS),
    ).toBe("");
  });

  test("lane and allowance tokens combine", async () => {
    resetRememberedAllowance();
    const env = await stateEnv();
    writeAllowanceNotice(NOTICE, env);
    captureAllowanceNotice(env);
    expect(footerStatusText({ ...env, MUSE_CONTRIBUTOR_MODE: "1" })).toBe(
      "lane:contributor · allowance 94%",
    );
  });
});

describe("double load (runtime detection)", () => {
  test("a second setup is suppressed while the first is active; cleanup frees the claim", async () => {
    const env = await stateEnv();
    writeAllowanceNotice(NOTICE, env);
    const { context, shown } = surface();
    const previous = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = env.XDG_STATE_HOME;
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    const setup = () => plugin.setup(context as Parameters<typeof plugin.setup>[0]);
    try {
      const first = await setup();
      expect(shown).toHaveLength(1);
      // A fresh notice lands. A duplicate load must neither consume nor
      // show it: suppression is total, not a second poller in disguise.
      writeAllowanceNotice({ ...NOTICE, usedPercent: 95 }, env);
      const second = await setup();
      expect(shown).toHaveLength(1);
      expect(readAllowanceNotice(env)).not.toBeNull();
      expect(warn.mock.calls.flat().join(" ")).toContain("duplicate TUI plugin load suppressed");
      // The duplicate's no-op cleanup must not release the primary claim.
      second?.();
      const third = await setup();
      expect(shown).toHaveLength(1);
      third?.();
      // Once the primary cleans up, the next setup claims again and the
      // pending notice is finally shown — exactly once.
      first?.();
      const fourth = await setup();
      expect(shown).toHaveLength(2);
      fourth?.();
    } finally {
      warn.mockRestore();
      if (previous === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = previous;
    }
  });
});
