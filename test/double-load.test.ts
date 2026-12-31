import { describe, expect, test } from "bun:test";
import type { Plugin } from "@opencode/plugin";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAllowanceNotice, resetAllowanceWarning } from "../src/allowance.js";
import { MuseHost } from "../src/host.js";
import { HEADERS } from "../src/language-model.js";
import { MusePlugin } from "../src/index.js";
import {
  ACTIVATION_REFUSAL_MIRROR_MS,
  claimActivation,
  claimLocation,
  type ActivationClaim,
} from "../src/shared.js";

test("server setup: two Locations, duplicate entry, fallback directories, reload, failed registration", async () => {
  const root = mkdtempSync(join(tmpdir(), "muse-locations-"));
  const original = MuseHost.spawn;
  const env = { MUSE_BIN: process.env.MUSE_BIN, MUSE_CONTAINMENT: process.env.MUSE_CONTAINMENT,
    XDG_STATE_HOME: process.env.XDG_STATE_HOME,
    MUSE_ALLOWANCE_WARN_PERCENT: process.env.MUSE_ALLOWANCE_WARN_PERCENT,
    MUSE_HOST_SESSION_LOG: process.env.MUSE_HOST_SESSION_LOG,
    MUSE_PROBE_PROMPT: process.env.MUSE_PROBE_PROMPT, MUSE_PRESET: process.env.MUSE_PRESET };
  const configs: string[] = [];
  const spawned: string[] = [];
  const disposed: string[] = [];
  const registered: string[] = [];
  const cold = join(root, "cold");
  const broken = join(root, "broken-catalog");
  const noLog = join(root, "no-log");
  const delayed = join(root, "delayed-usage"), stalled = join(root, "stalled-usage");
  const attempts: boolean[] = [];
  const cleanups: Array<() => void | Promise<void>> = [];
  const load = async (directory: string, fail = false) => {
    let request!: (event: object) => Promise<void>;
    let settings: object | undefined;
    const context = {
      location: { directory }, options: {},
      storage: { get: async () => undefined, set: async () => {} },
      event: { subscribe: async function* () {} },
      provider: { transform: async (fn: (editor: object) => void) => {
        if (fail) throw new Error("registration failed");
        fn({ add: ({ info, models }: { info: { settings: object }; models: unknown[] }) => {
          expect(models.length).toBe(directory === noLog || directory === broken ? 0 : 1);
          registered.push(directory);
          settings = info.settings;
        } });
      } },
      aisdk: { hook: async () => {} },
      session: {
        hook: async (name: string, fn: typeof request) => { if (name === "model.request") request = fn; },
        get: async () => { throw new Error("no session metadata"); },
      },
    };
    const cleanup = await (MusePlugin satisfies Plugin.Plugin).setup(context);
    if (!cleanup) throw new Error("expected a disposer");
    cleanups.push(cleanup);
    return { request, cleanup, settings };
  };
  try {
    process.env.MUSE_BIN = join(root, "no-cli");
    process.env.XDG_STATE_HOME = root;
    process.env.MUSE_ALLOWANCE_WARN_PERCENT = "90";
    process.env.MUSE_CONTAINMENT = "off";
    process.env.MUSE_PROBE_PROMPT = "0";
    delete process.env.MUSE_PRESET;
    MuseHost.spawn = async (opts = {}) => {
      const cwd = opts.cwd!;
      spawned.push(cwd);
      expect(opts.shutdownTimeoutMs).toBe(1000);
      if (cwd === cold) attempts.push(opts.sessionLog!);
      else expect(opts.sessionLog).toBe(false);
      configs.push(opts.env!.XDG_CONFIG_HOME!);
      return {
        initializeResult: { schema: { fingerprint: "test" }, grantedCapabilities: ["sessionMcp"] },
        listSelectableModels: async () => {
          if (cwd === broken) throw new Error("catalog unavailable");
          return (cwd === cold || cwd === noLog) && !opts.sessionLog ? [] : [{ modelId: "muse-ember-1.1" }];
        },
        connection: { request: async () => {
          if (cwd === stalled) return new Promise(() => {});
          if (cwd !== delayed) return {};
          await Bun.sleep(15);
          if (disposed.includes(cwd)) throw new Error("host closed during usage/read");
          return { usage: { window: { usedPercent: 99, resetsAtMs: Date.now() + 60_000 } } };
        } },
        exited: new Promise(() => {}),
        close: async () => { disposed.push(cwd); },
      } as unknown as MuseHost;
    };
    const a = join(root, "A"), b = join(root, "B");
    const [first, second] = await Promise.all([load(a), load(b)]);
    await load(a);
    expect(registered.sort()).toEqual([a, b]);
    expect(spawned.sort()).toEqual([a, b]);
    expect(disposed.sort()).toEqual([a, b]);
    for (const kind of ["primary", "generate"]) {
      const headers: Record<string, string> = {};
      await second.request({ kind, headers, model: { providerID: "muse" }, sessionID: "s" });
      expect(headers[HEADERS.directory]).toBe(b);
    }
    await first.cleanup();
    const replacement = await load(a);
    await load(b);
    expect(registered).toEqual([a, b, a]);
    // OpenCode caches both the SDK and its models by provider settings across plugin updates.
    expect(replacement.settings).not.toEqual(first.settings);
    await expect(load(join(root, "failure"), true)).rejects.toThrow("registration failed");
    await expect(load(join(root, "failure"))).rejects.toThrow("registration failed");
    expect(disposed.length).toBe(4);
    expect(existsSync(configs.at(-1)!)).toBe(false);
    process.env.MUSE_HOST_SESSION_LOG = "1";
    await load(cold);
    expect(attempts).toEqual([false, true]);
    expect(disposed.length).toBe(6);
    expect(registered.at(-1)).toBe(cold);
    process.env.MUSE_HOST_SESSION_LOG = "0";
    await load(noLog);
    expect(spawned.filter(path => path === noLog)).toHaveLength(1);
    expect(disposed.length).toBe(7);
    await load(delayed);
    expect(readAllowanceNotice()?.usedPercent).toBe(99);
    await load(stalled);
    expect(registered.at(-1)).toBe(stalled);
    expect(disposed.at(-1)).toBe(stalled);
    process.env.MUSE_HOST_SESSION_LOG = "1";
    await load(broken);
    expect(spawned.filter(path => path === broken)).toHaveLength(1);
    expect(disposed.at(-1)).toBe(broken);
  } finally {
    resetAllowanceWarning();
    for (const cleanup of cleanups.reverse()) await cleanup();
    MuseHost.spawn = original;
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
  expect(configs.some(path => existsSync(path))).toBe(false);
});

/**
 * Runtime double-load detection: the first `setup` claims the slot, a second
 * load mirrors the first copy's outcome instead of starting unguarded. These
 * tests pin the claim semantics the server and TUI wiring rely on; each uses
 * its own namespace because the slots are process-global by design.
 */

function primary(claim: ActivationClaim) {
  if (claim.kind !== "primary") throw new Error("expected a primary claim");
  return claim;
}

function duplicate(claim: ActivationClaim) {
  if (claim.kind !== "duplicate") throw new Error("expected a duplicate claim");
  return claim;
}

describe("the activation claim", () => {
  test("two Locations can register independently and still reject a duplicate in each", async () => {
    const a = primary(claimLocation("/first"));
    const b = primary(claimLocation("/second"));
    a.settle({ refused: "strict" });
    b.settle("active");
    await expect(duplicate(claimLocation("/first")).outcome).resolves.toEqual({ refused: "strict" });
    await expect(duplicate(claimLocation("/second")).outcome).resolves.toBe("active");
    a.release();
    primary(claimLocation("/first")).release();
    await expect(duplicate(claimLocation("/second")).outcome).resolves.toBe("active");
    b.release();
  });
  test("a duplicate waits for the pending primary and mirrors active", async () => {
    const name = "double-load-active";
    const first = primary(claimActivation(name));
    const second = duplicate(claimActivation(name));
    first.settle("active");
    await expect(second.outcome).resolves.toBe("active");
    first.release();
  });

  test("a duplicate mirrors a refusal instead of masking it", async () => {
    const name = "double-load-refused";
    const first = primary(claimActivation(name));
    const second = duplicate(claimActivation(name));
    first.settle({ refused: "MUSE_STRICT_HOST: the host did not grant sessionMcp" });
    await expect(second.outcome).resolves.toEqual({
      refused: "MUSE_STRICT_HOST: the host did not grant sessionMcp",
    });
    first.release();
  });

  test("settle is idempotent: the first verdict stands", async () => {
    const name = "double-load-settle-once";
    const first = primary(claimActivation(name));
    first.settle("active");
    first.settle({ refused: "too late" });
    const second = duplicate(claimActivation(name));
    await expect(second.outcome).resolves.toBe("active");
    first.release();
  });

  test("a refusal is mirrored only for the mirror window, then a retry may claim", async () => {
    const name = "double-load-mirror-window";
    let nowMs = 1_000_000;
    const now = () => nowMs;
    const first = primary(claimActivation(name, now));
    first.settle({ refused: "boom" });
    nowMs += ACTIVATION_REFUSAL_MIRROR_MS;
    const inside = duplicate(claimActivation(name, now));
    await expect(inside.outcome).resolves.toEqual({ refused: "boom" });
    nowMs += 1;
    const retry = primary(claimActivation(name, now));
    retry.settle("active");
    retry.release();
  });

  test("an active claim does not expire inside the mirror window's far future", async () => {
    const name = "double-load-active-sticky";
    let nowMs = 2_000_000;
    const now = () => nowMs;
    const first = primary(claimActivation(name, now));
    first.settle("active");
    nowMs += ACTIVATION_REFUSAL_MIRROR_MS * 60;
    const second = duplicate(claimActivation(name, now));
    await expect(second.outcome).resolves.toBe("active");
    first.release();
  });

  test("release frees the slot, and a stale release cannot clear a successor", async () => {
    const name = "double-load-release";
    const first = primary(claimActivation(name));
    first.settle("active");
    first.release();
    const second = primary(claimActivation(name));
    second.settle("active");
    // Releasing the first (already replaced) claim is a no-op for the slot.
    first.release();
    const third = duplicate(claimActivation(name));
    await expect(third.outcome).resolves.toBe("active");
    second.release();
    const fourth = primary(claimActivation(name));
    fourth.release();
  });

  test("namespaces are independent: server and tui claims do not collide", async () => {
    const server = primary(claimActivation("double-load-server"));
    const tui = primary(claimActivation("double-load-tui"));
    server.settle({ refused: "server refused" });
    tui.settle("active");
    await expect(duplicate(claimActivation("double-load-server")).outcome).resolves.toEqual({
      refused: "server refused",
    });
    await expect(duplicate(claimActivation("double-load-tui")).outcome).resolves.toBe("active");
    server.release();
    tui.release();
  });
});
