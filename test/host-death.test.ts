import { describe, expect, test } from "bun:test";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MuseHarnessAdapter } from "../src/adapter.js";
import type { HarnessEvent } from "../src/contract/index.js";
import { MuseHost, type MuseNotification, type NotificationSink } from "../src/host.js";
import {
  FileJournalBackend,
  Journal,
  argsHash,
  journalPath,
  parseJournalText,
  type JournalBackend,
  type JournalRead,
} from "../src/journal.js";
import { MuseHarnessSession, type SessionHost } from "../src/session.js";
import {
  LiveSession,
  MuseSessionRegistry,
  storeKey,
  type SessionStore,
} from "../src/session-registry.js";

const STARTED = { "session/start": { session: { sessionId: "native-1", modelId: "muse-spark-1.3" } } };

describe("Location host lifetime", () => {
  test("cancelling a queued open never lets a successor overtake the first owner", async () => {
    const gate = Promise.withResolvers<void>();
    let opens = 0;
    const registry = new MuseSessionRegistry({
      openSession: async () => {
        opens++;
        await gate.promise;
        return MuseHarnessSession.create(fakeHost(STARTED).host, { sessionId: "oc", cwd: "/tmp" });
      },
    } as unknown as MuseHarnessAdapter);
    const ctrl = new AbortController();
    const first = registry.get("oc", "/tmp");
    const queued = registry.get("oc", "/tmp", undefined, [], "", { signal: ctrl.signal });
    ctrl.abort();
    await expect(queued).rejects.toThrow("queue was cancelled");
    const last = registry.get("oc", "/tmp");
    await Bun.sleep(1);
    expect(opens).toBe(1);
    gate.resolve();
    expect(await last).toBe(await first);
    await registry.shutdown();
  });

  test("one cancelled open leaves shared validation alive; disposal cancels it", async () => {
    const original = MuseHost.spawn;
    let starts = 0, closes = 0;
    const validating = Promise.withResolvers<AbortSignal>();
    const gate = Promise.withResolvers<void>();
    MuseHost.spawn = async () => {
      starts++;
      return { initializeResult: {}, close: async () => { closes++; } } as unknown as MuseHost;
    };
    const adapter = new MuseHarnessAdapter({ onStart: async (_, signal) => {
      validating.resolve(signal);
      await gate.promise;
    } });
    try {
      const ctrl = new AbortController();
      const cancelled = adapter.openSession({ sessionId: "one", cwd: "/tmp", signal: ctrl.signal });
      const other = adapter.ready().then(() => "ready", () => "cancelled");
      const owner = await validating.promise;
      ctrl.abort();
      await expect(cancelled).rejects.toThrow("cancelled");
      expect(owner.aborted).toBe(false);
      await adapter.dispose();
      expect(owner.aborted).toBe(true);
      expect(await other).toBe("cancelled");
      expect([starts, closes]).toEqual([1, 1]);
    } finally {
      gate.resolve();
      MuseHost.spawn = original;
    }
  });

  test("no-log reopen skips unsupported resume and requests a full seed", async () => {
    const { host, commands } = fakeHost(STARTED);
    const adapter = new MuseHarnessAdapter({ host: host as MuseHost, hostOptions: { sessionLog: false } });
    const session = await adapter.openSession({ sessionId: "oc", cwd: "/tmp", resumeSessionId: "old" });
    expect(commands.map(c => c.method)).toEqual(["session/start"]);
    expect(session.resumeOutcome).toBe("resume_fallback");
    await session.close();
  });

  test("an aborted model switch cannot race a second selection on the same chat", async () => {
    const started = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
    const models: string[] = [];
    const registry = new MuseSessionRegistry({
      openSession: async () => ({
        info: { model: "a" }, subscribe: async function* () {}, close: async () => {},
        setModel: async (model: string) => { models.push(model); started.resolve(); await gate.promise; },
      }),
    } as unknown as MuseHarnessAdapter);
    const ctrl = new AbortController();
    await registry.get("one", "/tmp", "a");
    const change = registry.get("one", "/tmp", "b", [], "", { signal: ctrl.signal });
    await started.promise;
    ctrl.abort();
    await expect(change).rejects.toThrow("cancelled");
    await expect(registry.get("one", "/tmp", "a")).rejects.toThrow("switch still pending");
    await registry.get("other", "/tmp", "a");
    gate.resolve();
    await Bun.sleep(1);
    await registry.get("one", "/tmp", "a");
    expect(models).toEqual(["b", "a"]);
    await registry.shutdown();
  });
  test("shutdown settles a stream that was still waiting for a turn", async () => {
    const h = fakeHost();
    const session = MuseHarnessSession.fromNativeSession(h.host, { sessionId: "oc", cwd: "/tmp" }, "n");
    const live = new LiveSession("oc", session, { current: [] });
    const { parts, controller } = captureParts();
    live.setActiveTurn(true, "running");
    live.attach(controller);
    await live.close();
    expect(parts.map(part => part.type)).toEqual(["error", "finish"]);
  });
  test("admission, a running turn and an unanswered tool each prevent idle retirement; reopen waits", async () => {
    const stored = new Map<string, string>();
    let closed = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const opened: Array<string | undefined> = [];
    const adapter = {
      openSession: async (input: { sessionId: string; cwd: string; resumeSessionId?: string }) => {
        opened.push(input.resumeSessionId);
        return MuseHarnessSession.create(fakeHost(STARTED).host, { sessionId: input.sessionId, cwd: input.cwd });
      },
      close: async () => { closed++; await gate; },
    } as unknown as MuseHarnessAdapter;
    const registry = new MuseSessionRegistry(adapter, {
      get: async key => stored.get(key),
      set: async (key, value) => { stored.set(key, value); },
    }, undefined, 15);
    const gap = () => new Promise(resolve => setTimeout(resolve, 55));
    try {
      const first = await registry.withHost(async () => {
        const live = await registry.get("oc", "/tmp");
        await gap();
        expect(closed).toBe(0);
        live.setActiveTurn(true, "long");
        return live;
      });
      await gap();
      expect(closed).toBe(0);
      first.setActiveTurn(false);
      first.pending.set("approval", { reject: () => {} } as never);
      await gap();
      expect(closed).toBe(0);
      first.pending.clear();
      await gap();
      expect(closed).toBe(1);
      const next = registry.withHost(() => registry.get("oc", "/tmp"));
      await gap();
      expect(opened).toEqual([undefined]);
      release();
      expect(await next).not.toBe(first);
      expect(opened).toEqual([undefined, "native-1"]);
    } finally {
      release();
      await registry.shutdown();
    }
    await expect(registry.get("oc", "/tmp")).rejects.toThrow("disposed");
  });

  test("a Location reload cancels a silent one-off and releases its bridge", async () => {
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    let closes = 0;
    const registry = new MuseSessionRegistry({
      openSession: async () => ({
        subscribe: async function* () { await new Promise(() => {}); },
        startTurn: async () => { started(); },
        close: async () => { closes++; },
      }),
      close: async () => {},
    } as unknown as MuseHarnessAdapter);
    const cancel = new AbortController();
    const result = registry.runOnce("/tmp", [], cancel.signal).then(() => "completed", () => "rejected");
    try {
      await ready;
      await registry.shutdown();
      expect(await Promise.race([result, Bun.sleep(100).then(() => "pending")])).toBe("rejected");
      expect(closes).toBe(1);
    } finally {
      cancel.abort();
      await result;
    }
  });

  test("a rejected utility start releases its session", async () => {
    let closes = 0;
    const registry = new MuseSessionRegistry({
      openSession: async () => ({
        subscribe: async function* () { await new Promise(() => {}); },
        startTurn: async () => { throw new Error("start refused"); },
        close: async () => { closes++; },
      }),
    } as unknown as MuseHarnessAdapter);
    await expect(registry.runOnce("/tmp", [])).rejects.toThrow("start refused");
    expect(closes).toBe(1);
  });

  test("concurrent requests share validation; refusal closes the host and a retry can spawn", async () => {
    const original = MuseHost.spawn;
    let starts = 0, closes = 0;
    MuseHost.spawn = async () => {
      starts++;
      return { initializeResult: {}, exited: new Promise(() => {}), close: async () => { closes++; } } as unknown as MuseHost;
    };
    const adapter = new MuseHarnessAdapter({ onStart: async () => {
      if (starts === 1) throw new Error("schema refused");
    } });
    try {
      const results = await Promise.allSettled([adapter.ready(), adapter.ready()]);
      expect(results.map(r => r.status)).toEqual(["rejected", "rejected"]);
      expect(closes).toBe(1);
      await adapter.ready();
      expect(starts).toBe(2);
      await adapter.dispose();
      await expect(adapter.ready()).rejects.toThrow("disposed");
      expect(closes).toBe(2);
    } finally {
      MuseHost.spawn = original;
    }
  });
});

interface RecordedCommand {
  method: string;
  params: Record<string, unknown>;
}

/** A host that records commands and answers from a fixed method -> result map. */
function fakeHost(
  results: Record<string, Record<string, unknown>> = {},
  grants: readonly string[] = [],
): { host: SessionHost; commands: RecordedCommand[] } {
  const commands: RecordedCommand[] = [];
  let counter = 0;
  const host: SessionHost = {
    connection: {
      mintCommandId: () => `cmd-${counter++}`,
      command: async (method: string, params: Record<string, unknown>) => {
        commands.push({ method, params });
        return results[method] ?? {};
      },
    },
    registerSink: () => {},
    unregisterSink: () => {},
    grantedCapabilities: () => grants,
  };
  return { host, commands };
}

/** Collect every event the session emits until its bus closes. */
async function collect(session: MuseHarnessSession): Promise<HarnessEvent[]> {
  const events: HarnessEvent[] = [];
  for await (const event of session.subscribe()) events.push(event);
  return events;
}

/** Whether anything accepts a TCP connection at this bridge URL. */
function listening(url: string): Promise<boolean> {
  const { hostname, port } = new URL(url);
  return new Promise((resolve) => {
    const socket = connect({ host: hostname, port: Number(port) });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

/**
 * A `MuseHost` with no child process, for the exit-reporting guard.
 *
 * The constructor is private and a real spawn needs credentials, but the guard
 * under test is `startRouting`'s subscription to `exited` plus `close`'s
 * ordering, so the fields those two touch are all this needs.
 */
function bareHost(options: {
  exited: Promise<unknown>;
  closed?: Promise<void>;
  connectionClose?: () => Promise<void>;
  onExit?: (reason: string) => void;
  child?: { close?: () => Promise<unknown> };
}): MuseHost {
  const sink: NotificationSink = {
    sessionId: "native-1",
    handleNotification: () => {},
    handleHostExit: (reason) => options.onExit?.(reason ?? "exited"),
  };
  let resolveGone = (_reason: string) => {};
  const gone = new Promise<string>((resolve) => {
    resolveGone = resolve;
  });
  const bare = Object.create(MuseHost.prototype) as MuseHost;
  const stopController = new AbortController();
  Object.assign(bare as unknown as Record<string, unknown>, {
    connection: {
      onNotification: () => {},
      onServerRequest: () => {},
      close: options.connectionClose ?? (async () => {}),
      closed: options.closed ?? new Promise<void>(() => {}),
    },
    stopController,
    stopped: stopController.signal,
    exitAnnounced: false,
    initializeResult: {},
    fingerprintWarning: undefined,
    exited: options.exited,
    gone,
    resolveGone,
    // The reap arm needs a child; the default one is a no-op, so a test that
    // does not care whether `close` was called still runs the same path.
    child: options.child ?? { close: async () => undefined },
    sinks: new Map([[sink.sessionId, sink]]),
    closed: false,
  });
  (bare as unknown as { startRouting(): void }).startRouting();
  return bare;
}

describe("a host that dies mid-session", () => {
  test("a clean close is not reported as a crash", async () => {
    let resolveExit = () => {};
    const exited = new Promise((resolve) => {
      resolveExit = () => resolve({});
    });
    const reported: string[] = [];
    const host = bareHost({ exited, onExit: (reason) => reported.push(reason) });

    // `close` sets `closed` before the connection closes, and only then does
    // the child exit, so an intentional shutdown must find the guard set.
    await host.close();
    resolveExit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(reported).toEqual([]);
  });

  test("a clean close aborts `stopped` and resolves `gone` before the drain finishes", async () => {
    const gate = Promise.withResolvers<void>();
    const reported: string[] = [];
    const host = bareHost({
      exited: new Promise(() => {}),
      connectionClose: async () => {
        await gate.promise;
      },
      onExit: (reason) => reported.push(reason),
    });

    const closing = host.close();
    // Admission tied to `stopped` and the adapter's cache drop on `gone`
    // must not wait out a slow connection close.
    expect(host.stopped.aborted).toBe(true);
    expect(await Promise.race([host.gone, Bun.sleep(10).then(() => "pending")])).toBe("exited");
    expect(reported).toEqual([]);

    gate.resolve();
    await closing;
    expect(reported).toEqual([]);
  });

  test("a clean close whose connection close fails still resolves `gone`", async () => {
    const reported: string[] = [];
    const host = bareHost({
      exited: new Promise(() => {}),
      connectionClose: async () => {
        throw new Error("drain failed");
      },
      onExit: (reason) => reported.push(reason),
    });

    await expect(host.close()).rejects.toThrow("drain failed");
    expect(host.stopped.aborted).toBe(true);
    expect(await host.gone).toBe("exited");
    expect(reported).toEqual([]);
  });

  test("a forced close reports the exit exactly once, even when closing fails", async () => {
    let resolveExit = (_value: unknown) => {};
    const exited = new Promise((resolve) => {
      resolveExit = resolve;
    });
    const reported: string[] = [];
    const host = bareHost({
      exited,
      connectionClose: async () => {
        throw new Error("drain failed");
      },
      onExit: (reason) => reported.push(reason),
    });

    const forcing = host.forceClose();
    // Sinks, `gone` and `stopped` settle at the start, before the close
    // that is about to fail is even awaited.
    expect(host.stopped.aborted).toBe(true);
    expect(reported).toEqual(["exited"]);
    await expect(forcing).rejects.toThrow("drain failed");
    expect(await host.gone).toBe("exited");

    // Neither a second forced close nor the real exit reports it again.
    await host.forceClose();
    resolveExit({});
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(reported).toEqual(["exited"]);
  });

  test("a forced close during a clean close does not turn it into a crash", async () => {
    const gate = Promise.withResolvers<void>();
    const reported: string[] = [];
    const host = bareHost({
      exited: new Promise(() => {}),
      connectionClose: async () => {
        await gate.promise;
      },
      onExit: (reason) => reported.push(reason),
    });

    const closing = host.close();
    const forcing = host.forceClose();
    expect(host.stopped.aborted).toBe(true);
    gate.resolve();
    await Promise.all([closing, forcing]);

    expect(await host.gone).toBe("exited");
    expect(reported).toEqual([]);
  });

  test("a crash is reported to the registered sessions", async () => {
    let resolveExit = () => {};
    const exited = new Promise((resolve) => {
      resolveExit = () => resolve({});
    });
    const reported: string[] = [];
    bareHost({ exited, onExit: (reason) => reported.push(reason) });

    resolveExit();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(reported).toEqual(["exited"]);
  });

  test("a transport EOF is reported while the process is still alive", async () => {
    let resolveClosed = () => {};
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const reported: string[] = [];
    const host = bareHost({
      // The hung-host shape: the process never exits, only its stdout ends.
      exited: new Promise(() => {}),
      closed,
      onExit: (reason) => reported.push(reason),
    });

    resolveClosed();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(reported).toEqual(["transportEof"]);
    expect(await host.gone).toBe("transportEof");
  });

  test("a transport EOF closes the process it can no longer talk to", async () => {
    let resolveClosed = () => {};
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    let closes = 0;
    bareHost({
      exited: new Promise(() => {}),
      closed,
      child: {
        close: async () => {
          closes += 1;
          return {};
        },
      },
    });

    resolveClosed();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(closes).toBe(1);
  });

  test("a real exit does not close a process that already ended", async () => {
    let resolveExit = (_value: unknown) => {};
    const exited = new Promise((resolve) => {
      resolveExit = resolve;
    });
    let closes = 0;
    bareHost({
      exited,
      child: {
        close: async () => {
          closes += 1;
          return {};
        },
      },
    });

    resolveExit({});
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(closes).toBe(0);
  });

  test("a later real exit does not report the death twice", async () => {
    let resolveClosed = () => {};
    let resolveExit = (_value: unknown) => {};
    const closed = new Promise<void>((resolve) => {
      resolveClosed = resolve;
    });
    const exited = new Promise((resolve) => {
      resolveExit = resolve;
    });
    const reported: string[] = [];
    bareHost({ exited, closed, onExit: (reason) => reported.push(reason) });

    resolveClosed();
    await new Promise((resolve) => setTimeout(resolve, 10));
    resolveExit({});
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(reported).toEqual(["transportEof"]);
  });
  test("its running turn is retired instead of left waiting", async () => {
    const { host, commands } = fakeHost(STARTED);
    const session = await MuseHarnessSession.create(host, { sessionId: "oc", cwd: "/tmp" });
    const events = collect(session);
    session.handleNotification({
      method: "turn/started",
      params: { turnId: "t1", sessionId: "native-1" },
    } as MuseNotification);
    expect(session.hostExited).toBe(false);

    session.handleHostExit();
    const emitted = await events;

    expect(session.hostExited).toBe(true);
    const terminal = emitted.find(
      (event): event is Extract<HarnessEvent, { type: "turn.terminal" }> =>
        event.type === "turn.terminal",
    );
    expect(terminal?.turn.status).toBe("failed");
    expect(terminal?.failure?.code).toBe("event_stream_failed");
    // A dead host cannot be asked to leave the session.
    expect(commands.some((entry) => entry.method === "session/leave")).toBe(false);
  });

  test("a transport EOF fails the turn as retryable, without claiming the exit", async () => {
    const { host, commands } = fakeHost(STARTED);
    const session = await MuseHarnessSession.create(host, { sessionId: "oc", cwd: "/tmp" });
    const events = collect(session);
    session.handleNotification({
      method: "turn/started",
      params: { turnId: "t1", sessionId: "native-1" },
    } as MuseNotification);

    session.handleHostExit("transportEof");
    const emitted = await events;
    const terminal = emitted.find(
      (event): event is Extract<HarnessEvent, { type: "turn.terminal" }> =>
        event.type === "turn.terminal",
    );

    expect(terminal?.turn.status).toBe("failed");
    expect(terminal?.failure?.retryable).toBe(true);
    expect(terminal?.failure?.message).not.toContain("exited");
    expect(commands.some((entry) => entry.method === "session/leave")).toBe(false);
  });

  test("closing on the death path still tears down the bridge socket", async () => {
    const { host, commands } = fakeHost(STARTED, ["sessionMcp"]);
    const session = await MuseHarnessSession.create(host, {
      sessionId: "oc",
      cwd: "/tmp",
      toolBridge: {
        listTools: () => [],
        callTool: async () => ({ content: [{ type: "text", text: "ok" }], isError: false }),
      },
    });
    const started = commands.find((entry) => entry.method === "session/start");
    const config = started?.params.config as
      | { mcpServers?: Record<string, { url: string }> }
      | undefined;
    const url = Object.values(config?.mcpServers ?? {})[0]?.url;
    expect(url).toBeDefined();
    expect(await listening(url!)).toBe(true);

    session.handleHostExit();
    // `close()` is started, not awaited, by the death path.
    for (let attempt = 0; attempt < 50 && (await listening(url!)); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await listening(url!)).toBe(false);
  });

  test("the adapter spawns a new host after a crash", async () => {
    const original = MuseHost.spawn;
    let spawns = 0;
    let exit = (_value: unknown) => {};
    const firstExit = new Promise((resolve) => {
      exit = resolve;
    });
    const hosts: Array<{ commands: RecordedCommand[] }> = [];
    MuseHost.spawn = (async () => {
      const fake = fakeHost(STARTED);
      spawns += 1;
      hosts.push({ commands: fake.commands });
      return {
        connection: fake.host.connection,
        initializeResult: {},
        fingerprintWarning: undefined,
        exited: spawns === 1 ? firstExit : new Promise(() => {}),
        registerSink: fake.host.registerSink,
        unregisterSink: fake.host.unregisterSink,
        grantedCapabilities: () => [],
        close: async () => {},
      } as unknown as MuseHost;
    }) as typeof MuseHost.spawn;

    try {
      const adapter = new MuseHarnessAdapter({});
      try {
        const first = await adapter.openSession({ sessionId: "oc", cwd: "/tmp" });
        expect(spawns).toBe(1);
        exit({});
        await new Promise((resolve) => setTimeout(resolve, 10));

        const second = await adapter.openSession({ sessionId: "oc", cwd: "/tmp" });
        expect(spawns).toBe(2);
        expect(second).not.toBe(first);
        expect(hosts[1]?.commands.some((entry) => entry.method === "session/start")).toBe(true);
      } finally {
        await adapter.close();
      }
    } finally {
      MuseHost.spawn = original;
    }
  });

  test("the adapter drops a host whose transport died but whose process lives", async () => {
    const original = MuseHost.spawn;
    let spawns = 0;
    let gone = (_reason: string) => {};
    const firstGone = new Promise<string>((resolve) => {
      gone = resolve;
    });
    MuseHost.spawn = (async () => {
      const fake = fakeHost(STARTED);
      spawns += 1;
      return {
        connection: fake.host.connection,
        initializeResult: {},
        fingerprintWarning: undefined,
        // The process never exits: only the transport is gone.
        exited: new Promise(() => {}),
        gone: spawns === 1 ? firstGone : new Promise(() => {}),
        registerSink: fake.host.registerSink,
        unregisterSink: fake.host.unregisterSink,
        grantedCapabilities: () => [],
        close: async () => {},
      } as unknown as MuseHost;
    }) as typeof MuseHost.spawn;

    try {
      const adapter = new MuseHarnessAdapter({});
      try {
        await adapter.openSession({ sessionId: "oc", cwd: "/tmp" });
        expect(spawns).toBe(1);
        gone("transportEof");
        await new Promise((resolve) => setTimeout(resolve, 10));

        await adapter.openSession({ sessionId: "oc", cwd: "/tmp" });
        expect(spawns).toBe(2);
      } finally {
        await adapter.close();
      }
    } finally {
      MuseHost.spawn = original;
    }
  });

  test("a rejected spawn is retried, not cached forever", async () => {
    const original = MuseHost.spawn;
    let attempts = 0;
    MuseHost.spawn = (async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("spawn failed");
      const fake = fakeHost(STARTED);
      return {
        connection: fake.host.connection,
        initializeResult: {},
        fingerprintWarning: undefined,
        exited: new Promise(() => {}),
        registerSink: fake.host.registerSink,
        unregisterSink: fake.host.unregisterSink,
        grantedCapabilities: () => [],
        close: async () => {},
      } as unknown as MuseHost;
    }) as typeof MuseHost.spawn;

    try {
      const adapter = new MuseHarnessAdapter({});
      try {
        await expect(adapter.openSession({ sessionId: "oc", cwd: "/tmp" })).rejects.toThrow(
          "spawn failed",
        );
        const session = await adapter.openSession({ sessionId: "oc", cwd: "/tmp" });
        expect(session.nativeSessionId).toBe("native-1");
        expect(attempts).toBe(2);
      } finally {
        await adapter.close();
      }
    } finally {
      MuseHost.spawn = original;
    }
  });

  test("a dead session is replaced and reopened with its stored id", async () => {
    const map = new Map<string, string>();
    const store: SessionStore = {
      get: async (key) => map.get(key),
      set: async (key, value) => {
        map.set(key, value);
      },
    };
    const opened: Array<Record<string, unknown>> = [];
    let counter = 0;
    const adapter = {
      listModels: async () => [],
      openSession: async (input: Record<string, unknown>) => {
        opened.push(input);
        counter += 1;
        const fake = fakeHost({
          "session/start": {
            session: { sessionId: `native-${counter}`, modelId: "muse-spark-1.3" },
          },
        });
        return MuseHarnessSession.create(fake.host, {
          sessionId: input.sessionId as string,
          cwd: input.cwd as string,
        });
      },
    } as unknown as MuseHarnessAdapter;
    const registry = new MuseSessionRegistry(adapter, store);
    try {
      const first = await registry.get("oc", "/tmp");
      expect(map.get(storeKey("oc"))).toBe("native-1");

      // The host dies under it; the registry must not hand this back.
      const muse = first.muse as MuseHarnessSession;
      muse.handleHostExit();
      await new Promise((resolve) => setTimeout(resolve, 10));

      const second = await registry.get("oc", "/tmp");
      expect(second).not.toBe(first);
      expect(opened[1]?.resumeSessionId).toBe("native-1");
      expect(second.muse.nativeSessionId).toBe("native-2");
    } finally {
      await registry.closeAll();
    }
  });
});

/** An in-memory journal file, with injectable write/fsync failures. */
class MemoryJournalBackend implements JournalBackend {
  text = "";
  readonly appends: Array<{ line: string; durable: boolean }> = [];
  onAppend: ((line: string, durable: boolean) => void) | undefined;
  fail: ((line: string, durable: boolean) => boolean) | undefined;

  append(line: string, durable: boolean): void {
    if (this.fail?.(line, durable) === true) throw new Error("journal write failed");
    this.onAppend?.(line, durable);
    this.appends.push({ line, durable });
    this.text += line;
  }

  read(): string {
    return this.text;
  }
}

function journalFor(sessionID: string, backend: MemoryJournalBackend): Journal {
  return new Journal(sessionID, backend);
}

function liveWithJournal(sessionID: string, journal: Journal): LiveSession {
  const { host } = fakeHost();
  const session = MuseHarnessSession.fromNativeSession(
    host,
    { sessionId: sessionID, cwd: "/tmp" },
    "native-journal",
  );
  return new LiveSession(sessionID, session, { current: [] }, "", false, true, false, journal);
}

function captureParts(): {
  parts: LanguageModelV3StreamPart[];
  controller: ReadableStreamDefaultController<LanguageModelV3StreamPart>;
} {
  const parts: LanguageModelV3StreamPart[] = [];
  const controller = {
    enqueue: (part: LanguageModelV3StreamPart) => parts.push(part),
    close: () => {},
  } as unknown as ReadableStreamDefaultController<LanguageModelV3StreamPart>;
  return { parts, controller };
}

describe("the tool-call durability journal", () => {
  test("INTENT is durable before the tool-call part is enqueued", async () => {
    const backend = new MemoryJournalBackend();
    const journal = journalFor("oc-journal-order", backend);
    const live = liveWithJournal("oc-journal-order", journal);
    const { parts, controller } = captureParts();
    const order: string[] = [];
    backend.onAppend = (line) => {
      const phase = (JSON.parse(line) as { phase: string }).phase;
      order.push(phase);
      // Nothing has been enqueued when the INTENT hits the file.
      if (phase === "INTENT") {
        expect(parts.some((part) => part.type === "tool-call")).toBe(false);
      }
    };
    try {
      live.setActiveTurn(true, "native-turn");
      live.attach(controller);
      live.emitToolCall({ toolCallId: "tc-order", toolName: "lookup", input: { q: "x" } });
      expect(order).toEqual(["INTENT", "ARMED"]);
      expect(backend.appends.map((entry) => entry.durable)).toEqual([true, false]);
      expect(parts.some((part) => part.type === "tool-call")).toBe(true);
    } finally {
      await live.close();
    }
  });

  test("a failing journal write refuses the dispatch", async () => {
    const backend = new MemoryJournalBackend();
    const journal = journalFor("oc-journal-fail", backend);
    const live = liveWithJournal("oc-journal-fail", journal);
    const { parts, controller } = captureParts();
    backend.fail = (line) => (JSON.parse(line) as { phase: string }).phase === "INTENT";
    try {
      live.setActiveTurn(true, "native-turn");
      live.attach(controller);
      // The bridge parks the call before it reaches `emitToolCall`.
      live.pending.set("tc-fail", {
        id: "tc-fail",
        name: "lookup",
        input: {},
        resolve: () => {},
        reject: () => {},
      });
      expect(() =>
        live.emitToolCall({ toolCallId: "tc-fail", toolName: "lookup", input: { q: "x" } }),
      ).toThrow("journal write failed");
      expect(parts.some((part) => part.type === "tool-call")).toBe(false);
      expect(backend.appends).toHaveLength(0);
      // A refused dispatch is not left parked.
      expect(live.pendingCount()).toBe(0);
    } finally {
      await live.close();
    }
  });

  test("a crash after INTENT leaves the call unresolved", async () => {
    const backend = new MemoryJournalBackend();
    const journal = journalFor("oc-journal-crash", backend);
    const live = liveWithJournal("oc-journal-crash", journal);
    const { parts, controller } = captureParts();
    // The ARMED mark fails, which is what a process dying after the durable
    // INTENT looks like from the file's side. The dispatch still happened.
    backend.fail = (line) => (JSON.parse(line) as { phase: string }).phase === "ARMED";
    try {
      live.setActiveTurn(true, "native-turn");
      live.attach(controller);
      live.emitToolCall({ toolCallId: "tc-crash", toolName: "lookup", input: { q: "x" } });
      expect(parts.some((part) => part.type === "tool-call")).toBe(true);
      const reopened = journalFor("oc-journal-crash", backend);
      expect(reopened.read().rows.map((row) => row.phase)).toEqual(["INTENT"]);
      expect(reopened.unresolved().map((call) => call.toolCallId)).toEqual(["tc-crash"]);
    } finally {
      await live.close();
    }
  });

  test("a torn last line is skipped and flagged, not read as a call", () => {
    const backend = new MemoryJournalBackend();
    const journal = journalFor("oc-journal-torn", backend);
    const call = journal.intent({ toolCallId: "tc-torn", tool: "lookup", input: {}, turn: null });
    const torn = parseJournalText(`${backend.read()}{"v":1,"id":"half-written"`, "oc-journal-torn");
    expect(torn.torn).toBe(true);
    expect(torn.rows).toHaveLength(1);
    expect(torn.unresolved.map((entry) => entry.id)).toEqual([call.id]);
    expect(torn.invalid).toBe(0);
  });

  test("an fsync error leaves the phase not DONE and surfaces", async () => {
    const backend = new MemoryJournalBackend();
    const journal = journalFor("oc-journal-fsync", backend);
    const live = liveWithJournal("oc-journal-fsync", journal);
    try {
      live.pending.set("tc-fsync", {
        id: "tc-fsync",
        name: "lookup",
        input: {},
        resolve: () => {},
        reject: () => {},
      });
      live.emitToolCall({ toolCallId: "tc-fsync", toolName: "lookup", input: {} });
      backend.fail = (line) => (JSON.parse(line) as { phase: string }).phase === "DONE";
      expect(() =>
        live.resolvePending("tc-fsync", { content: [], isError: false }),
      ).toThrow("journal write failed");
      const read = journalFor("oc-journal-fsync", backend).read();
      expect(read.rows.at(-1)?.phase).toBe("ARMED");
      expect(read.unresolved).toHaveLength(1);
      // The parked promise was not resolved behind the failed record.
      expect(live.pendingCount()).toBe(1);
    } finally {
      await live.close();
    }
  });

  test("two calls with the same provider id get distinct minted ids", async () => {
    const backend = new MemoryJournalBackend();
    const journal = journalFor("oc-journal-dup", backend);
    const live = liveWithJournal("oc-journal-dup", journal);
    const { controller } = captureParts();
    try {
      live.setActiveTurn(true, "native-turn");
      live.attach(controller);
      live.emitToolCall({ toolCallId: "same-id", toolName: "lookup", input: { q: "one" } });
      live.emitToolCall({ toolCallId: "same-id", toolName: "lookup", input: { q: "two" } });
      const intents = journal
        .read()
        .rows.filter((row) => row.phase === "INTENT" && row.toolCallId === "same-id");
      expect(intents).toHaveLength(2);
      expect(new Set(intents.map((row) => row.id)).size).toBe(2);
      expect(journal.unresolved()).toHaveLength(2);
    } finally {
      await live.close();
    }
  });

  test("the journal bytes carry no raw arguments or tool output", async () => {
    const argumentSecret = "ARG-SECRET-7b1f";
    const outputSecret = "OUTPUT-SECRET-2a4c";
    const backend = new MemoryJournalBackend();
    const journal = journalFor("oc-journal-bytes", backend);
    const live = liveWithJournal("oc-journal-bytes", journal);
    try {
      live.pending.set("tc-bytes", {
        id: "tc-bytes",
        name: "lookup",
        input: {},
        resolve: () => {},
        reject: () => {},
      });
      live.emitToolCall({
        toolCallId: "tc-bytes",
        toolName: "lookup",
        input: { token: argumentSecret },
      });
      live.resolvePending("tc-bytes", {
        content: [{ type: "text", text: outputSecret }],
        isError: false,
      });
      const bytes = backend.read();
      expect(bytes.includes(argumentSecret)).toBe(false);
      expect(bytes.includes(outputSecret)).toBe(false);
      const first = JSON.parse(bytes.split("\n")[0] ?? "") as Record<string, unknown>;
      expect(first.argsHash).toBe(argsHash({ token: argumentSecret }));
      expect(first.argsHash).toMatch(/^[0-9a-f]{64}$/);
      expect(first).not.toHaveProperty("input");
      expect(first).not.toHaveProperty("output");
      expect(journal.read().rows.map((row) => row.phase)).toEqual(["INTENT", "ARMED", "DONE"]);
    } finally {
      await live.close();
    }
  });

  test("a buffered call dropped at delivery stays unresolved in the journal, with no DONE row", async () => {
    const backend = new MemoryJournalBackend();
    const journal = journalFor("oc-journal-dropped", backend);
    const live = liveWithJournal("oc-journal-dropped", journal);
    try {
      live.setTools([{ name: "lookup", inputSchema: { type: "object" } }]);
      live.setActiveTurn(true, "t1");
      let rejection: Error | undefined;
      live.pending.set("tc-dropped", {
        id: "tc-dropped",
        name: "lookup",
        input: { q: "x" },
        resolve: () => {},
        reject: (error) => {
          rejection = error;
        },
      });
      live.emitToolCall({ toolCallId: "tc-dropped", toolName: "lookup", input: { q: "x" } });
      // The tool is withdrawn while the part sits buffered, so delivery drops it.
      live.setTools([]);
      live.endStep("tool-calls");

      const { parts, controller } = captureParts();
      live.attach(controller);
      expect(parts.some((part) => part.type === "tool-call")).toBe(false);
      expect(rejection?.message).toContain("did not run");
      expect(live.pendingCount()).toBe(0);
      // No result was observed, so no DONE is written: INTENT/ARMED stay
      // unresolved, the honest state for a call that never ran.
      expect(journal.read().rows.map((row) => row.phase)).toEqual(["INTENT", "ARMED"]);
      expect(journal.unresolved()).toHaveLength(1);
    } finally {
      await live.close();
    }
  });
});

// ---------------------------------------------------------------------------
// T13: crash and restart across a real process boundary.
//
// The child fixture refuses to run without MUSE_FAILPOINTS_ALLOW=1, announces
// one named boundary, and is SIGKILLed by this process. A second, fresh process
// runs the real `MuseLanguageModel.doStream` recovery path on the same isolated
// journal directory. The executor is a mock row counter, never a real tool.
// ---------------------------------------------------------------------------

const T13_FIXTURE = join(import.meta.dir, "fixtures", "t13-crash-child.ts");
const T13_TIMEOUT_MS = 10_000;

interface T13Run {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  ready: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  timedOut: boolean;
}

function spawnT13(options: {
  mode: string;
  session: string;
  dir: string;
  killOnReady?: boolean;
  boundary?: string;
  prompt?: unknown;
  writer?: string;
  count?: number;
}): Promise<T13Run> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MUSE_FAILPOINTS_ALLOW: "1",
    MUSE_T13_MODE: options.mode,
    MUSE_T13_SESSION: options.session,
    XDG_STATE_HOME: options.dir,
    MUSE_T13_EFFECTS: join(options.dir, "effects.jsonl"),
    ...(options.boundary === undefined ? {} : { MUSE_T13_BOUNDARY: options.boundary }),
    ...(options.prompt === undefined ? {} : { MUSE_T13_PROMPT: JSON.stringify(options.prompt) }),
    ...(options.writer === undefined ? {} : { MUSE_T13_WRITER: options.writer }),
    ...(options.count === undefined ? {} : { MUSE_T13_COUNT: String(options.count) }),
  };
  return new Promise<T13Run>((resolve, reject) => {
    const child = spawn(process.execPath, [T13_FIXTURE], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let buffer = "";
    let ready: Record<string, unknown> | null = null;
    let result: Record<string, unknown> | null = null;
    let timedOut = false;
    const consume = (final: boolean): void => {
      const lines = buffer.split("\n");
      buffer = final ? "" : (lines.pop() ?? "");
      for (const line of lines) {
        if (line.startsWith("T13-READY ")) {
          ready = JSON.parse(line.slice("T13-READY ".length)) as Record<string, unknown>;
          if (options.killOnReady === true) child.kill("SIGKILL");
        } else if (line.startsWith("T13-RESULT ")) {
          result = JSON.parse(line.slice("T13-RESULT ".length)) as Record<string, unknown>;
        }
      }
    };
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      buffer += chunk;
      consume(false);
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, T13_TIMEOUT_MS);
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      consume(true);
      resolve({ code, signal, stdout, stderr, ready, result, timedOut });
    });
  });
}

function t13Env(dir: string): NodeJS.ProcessEnv {
  return { XDG_STATE_HOME: dir } as NodeJS.ProcessEnv;
}

function t13Journal(dir: string, session: string): JournalRead {
  const path = journalPath(session, t13Env(dir));
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    text = "";
  }
  return parseJournalText(text, session);
}

function t13EffectCount(dir: string): number {
  try {
    return readFileSync(join(dir, "effects.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line.length > 0).length;
  } catch {
    return 0;
  }
}

function t13LastPhase(read: JournalRead): string | undefined {
  return read.rows.at(-1)?.phase;
}

type T13PromptKind =
  | "matching-call"
  | "matching-result"
  | "unrelated"
  | "stale-same-id"
  | "compacted-result";

function t13Prompt(kind: T13PromptKind): unknown {
  const call = (args: unknown) => ({
    role: "assistant",
    content: [{ type: "tool-call", toolCallId: "muse_tool_1", toolName: "lookup", input: args }],
  });
  const result = (value: string) => ({
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: "muse_tool_1",
        toolName: "lookup",
        output: { type: "text", value },
      },
    ],
  });
  const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });
  if (kind === "unrelated") {
    return [{ role: "system", content: "sys" }, user("something else entirely")];
  }
  if (kind === "stale-same-id") {
    return [
      { role: "system", content: "sys" },
      user("run it"),
      call({ q: "two" }),
      result("stale answer for a different logical call"),
      user("continue"),
    ];
  }
  if (kind === "compacted-result") {
    return [
      { role: "system", content: "sys" },
      user("run it"),
      result("a result whose call was compacted away"),
      user("continue"),
    ];
  }
  if (kind === "matching-result") {
    return [
      { role: "system", content: "sys" },
      user("run it"),
      call({ q: "one" }),
      result("the real answer"),
      user("continue"),
    ];
  }
  return [
    { role: "system", content: "sys" },
    user("run it"),
    call({ q: "one" }),
    user("continue"),
  ];
}

function t13Recovery(result: Record<string, unknown> | null, field: string): Record<string, unknown> {
  const value = result?.[field];
  expect(value).toBeDefined();
  return value as Record<string, unknown>;
}

/** Classifies a terminal-write report. A swallowed fsync must not read clean. */
function fsyncVerdict(report: Record<string, unknown>): string {
  const failures = Number(report.fsyncFailures ?? 0);
  const error = report.error as { code?: string } | null | undefined;
  const dispatch = Number(report.dispatch ?? 0);
  if (failures === 0) return "clean";
  if (error) return "surfaced";
  return dispatch > 0 ? "false-success" : "swallowed-before-dispatch";
}

async function withT13Dir(body: (dir: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "muse-t13-"));
  try {
    await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("T13 failpoint opt-in", () => {
  test("the child refuses to run without MUSE_FAILPOINTS_ALLOW=1", async () => {
    await withT13Dir(async (dir) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        MUSE_T13_MODE: "success",
        MUSE_T13_SESSION: "oc-t13-no-opt-in",
        XDG_STATE_HOME: dir,
        MUSE_T13_EFFECTS: join(dir, "effects.jsonl"),
      };
      delete env.MUSE_FAILPOINTS_ALLOW;
      const outcome = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [T13_FIXTURE], {
          env,
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.on("error", reject);
        child.on("close", (code) => resolve({ code, stderr }));
      });
      expect(outcome.code).toBe(2);
      expect(outcome.stderr).toContain("MUSE_FAILPOINTS_ALLOW=1");
      expect(t13Journal(dir, "oc-t13-no-opt-in").rows).toHaveLength(0);
    });
  });
});

describe("T13 process death at each journal boundary", () => {
  const cases: ReadonlyArray<{
    boundary: string;
    phase: "INTENT" | "ARMED";
    effect: 0 | 1;
    torn: boolean;
    prompt: T13PromptKind;
    unknown: 0 | 1;
    donePrompt: 0 | 1;
  }> = [
    { boundary: "after-intent", phase: "INTENT", effect: 0, torn: false, prompt: "matching-call", unknown: 1, donePrompt: 0 },
    { boundary: "before-handoff", phase: "INTENT", effect: 0, torn: false, prompt: "matching-call", unknown: 1, donePrompt: 0 },
    { boundary: "after-armed", phase: "ARMED", effect: 0, torn: false, prompt: "matching-call", unknown: 1, donePrompt: 0 },
    { boundary: "mid-call", phase: "ARMED", effect: 0, torn: false, prompt: "matching-call", unknown: 1, donePrompt: 0 },
    { boundary: "after-effect", phase: "ARMED", effect: 1, torn: false, prompt: "matching-result", unknown: 0, donePrompt: 1 },
    { boundary: "mid-done", phase: "ARMED", effect: 1, torn: true, prompt: "matching-result", unknown: 0, donePrompt: 1 },
  ];

  for (const entry of cases) {
    test(`${entry.boundary} is reachable, recoverable, and not re-executed`, async () => {
      await withT13Dir(async (dir) => {
        const session = `oc-t13-${entry.boundary}`;
        const crash = await spawnT13({
          mode: "crash",
          boundary: entry.boundary,
          session,
          dir,
          killOnReady: true,
        });
        expect(crash.timedOut).toBe(false);
        expect(crash.signal).toBe("SIGKILL");
        expect(crash.ready?.boundary).toBe(entry.boundary);
        expect(crash.ready?.phase).toBe(entry.phase);
        // Coincident boundaries: before-handoff is the same physical point as
        // after-intent under the current emit order.
        if (entry.boundary === "before-handoff") {
          const after = await spawnT13({
            mode: "crash",
            boundary: "after-intent",
            session: `${session}-coincidence`,
            dir,
            killOnReady: true,
          });
          expect(after.ready?.phase).toBe(crash.ready?.phase);
          expect(after.ready?.dispatch).toBe(crash.ready?.dispatch);
        }

        const before = t13Journal(dir, session);
        expect(t13LastPhase(before)).toBe(entry.phase);
        expect(before.torn).toBe(entry.torn);
        expect(before.unresolved).toHaveLength(1);
        // `ARMED` exists only after the tool-call part was enqueued.
        expect(crash.ready?.dispatch).toBe(entry.phase === "ARMED" ? 1 : 0);
        expect(t13EffectCount(dir)).toBe(entry.effect);

        const recovery = await spawnT13({
          mode: "recover",
          session,
          dir,
          prompt: t13Prompt(entry.prompt),
        });
        expect(recovery.timedOut).toBe(false);
        expect(recovery.code).toBe(0);
        const report = recovery.result ?? {};
        expect(report.unknown).toBe(entry.unknown);
        expect(report.unknownStatus).toBe(entry.unknown === 1);
        // An injected unknown is never labelled `ok`; a real prompt result is.
        expect(report.okStatus).toBe(entry.unknown === 0);
        expect(report.effectsAfter).toBe(entry.effect);
        const after = t13Recovery(recovery.result, "after");
        expect(after.donePrompt).toBe(entry.donePrompt);
        expect(after.unresolved).toBe(entry.donePrompt === 1 ? 0 : 1);
        // No new dispatch or arm: the restart never re-issues the call.
        expect(after.intents).toBe(before.rows.filter((row) => row.phase === "INTENT").length);
        expect(after.armed).toBe(before.rows.filter((row) => row.phase === "ARMED").length);

        if (entry.boundary === "mid-done") {
          // The torn fragment is dropped, and the restart's DONE is readable.
          expect(after.torn).toBe(false);
          expect(after.invalid).toBe(1);
          expect(after.phases).toContain("DONE");
          expect(report.unknown).toBe(0);
        } else {
          expect(after.invalid).toBe(0);
          expect(after.torn).toBe(false);
        }
      });
    });
  }
});

describe("T13 terminal write failures", () => {
  test("ENOSPC at INTENT refuses the dispatch and never records the call", async () => {
    await withT13Dir(async (dir) => {
      const session = "oc-t13-enospc";
      const terminal = await spawnT13({ mode: "terminal", boundary: "enospc-intent", session, dir });
      expect(terminal.code).toBe(0);
      expect(terminal.ready?.boundary).toBe("enospc-intent");
      const report = terminal.result ?? {};
      expect((report.error as { code?: string } | null)?.code).toBe("ENOSPC");
      expect(report.dispatch).toBe(0);
      expect(report.pending).toBe(0);
      expect(report.effect).toBe(0);
      expect(t13Journal(dir, session).rows).toHaveLength(0);

      const recovery = await spawnT13({
        mode: "recover",
        session,
        dir,
        prompt: t13Prompt("matching-call"),
      });
      expect(recovery.result?.unknown).toBe(0);
      expect(t13Recovery(recovery.result, "after").donePrompt).toBe(0);
      expect(recovery.result?.effectsAfter).toBe(0);
    });
  });

  test("fsync EIO surfaces even when the INTENT bytes are visible", async () => {
    await withT13Dir(async (dir) => {
      const session = "oc-t13-eio";
      const terminal = await spawnT13({ mode: "terminal", boundary: "fsync-eio", session, dir });
      expect(terminal.code).toBe(0);
      expect(terminal.ready?.boundary).toBe("fsync-eio");
      const report = terminal.result ?? {};
      expect((report.error as { code?: string } | null)?.code).toBe("EIO");
      expect(report.dispatch).toBe(0);
      expect(report.effect).toBe(0);
      expect(fsyncVerdict(report)).toBe("surfaced");
      // The bytes are there; the write still failed. Both are reported.
      const before = t13Journal(dir, session);
      expect(before.rows.map((row) => row.phase)).toEqual(["INTENT"]);
      expect(before.unresolved).toHaveLength(1);

      const recovery = await spawnT13({
        mode: "recover",
        session,
        dir,
        prompt: t13Prompt("matching-call"),
      });
      expect(recovery.result?.unknown).toBe(1);
      expect(recovery.result?.unknownStatus).toBe(true);
      expect(recovery.result?.effectsAfter).toBe(0);
      expect(t13Recovery(recovery.result, "after").intents).toBe(1);
    });
  });

  test("negative control: a swallowed fsync error is caught by the oracle", async () => {
    await withT13Dir(async (dir) => {
      const terminal = await spawnT13({
        mode: "terminal",
        boundary: "swallow-fsync",
        session: "oc-t13-swallow",
        dir,
      });
      expect(terminal.code).toBe(0);
      expect(terminal.ready?.boundary).toBe("swallow-fsync");
      const report = terminal.result ?? {};
      expect(report.fsyncFailures).toBe(1);
      expect(report.error).toBeNull();
      // The broken variant enqueued a part after a failed flush.
      expect(report.dispatch).toBe(1);
      expect(fsyncVerdict(report)).toBe("false-success");
    });
  });
});

describe("T13 recovery controls", () => {
  test("uninterrupted success closes the call once and is not replayed", async () => {
    await withT13Dir(async (dir) => {
      const session = "oc-t13-success";
      const success = await spawnT13({ mode: "success", session, dir });
      expect(success.code).toBe(0);
      expect(success.result?.dispatch).toBe(1);
      expect(success.result?.effect).toBe(1);
      const before = t13Journal(dir, session);
      expect(before.rows.map((row) => row.phase)).toEqual(["INTENT", "ARMED", "DONE"]);
      expect(before.unresolved).toHaveLength(0);

      const recovery = await spawnT13({
        mode: "recover",
        session,
        dir,
        prompt: t13Prompt("matching-result"),
      });
      expect(recovery.result?.unknown).toBe(0);
      expect(recovery.result?.effectsAfter).toBe(1);
      expect(t13Recovery(recovery.result, "after").donePrompt).toBe(0);
      expect(t13Journal(dir, session).rows).toHaveLength(3);
    });
  });

  test("an unrelated prompt leaves the unresolved call alone", async () => {
    await withT13Dir(async (dir) => {
      const session = "oc-t13-unrelated";
      await spawnT13({ mode: "crash", boundary: "after-intent", session, dir, killOnReady: true });
      const recovery = await spawnT13({
        mode: "recover",
        session,
        dir,
        prompt: t13Prompt("unrelated"),
      });
      expect(recovery.result?.unknown).toBe(0);
      expect(recovery.result?.effectsAfter).toBe(0);
      expect(t13Recovery(recovery.result, "after").unresolved).toBe(1);
      expect(t13Journal(dir, session).rows).toHaveLength(1);
    });
  });

  test("an existing matching result closes the call DONE with no new effect", async () => {
    await withT13Dir(async (dir) => {
      const session = "oc-t13-matched";
      await spawnT13({ mode: "crash", boundary: "after-armed", session, dir, killOnReady: true });
      const recovery = await spawnT13({
        mode: "recover",
        session,
        dir,
        prompt: t13Prompt("matching-result"),
      });
      expect(recovery.result?.unknown).toBe(0);
      expect(recovery.result?.effectsAfter).toBe(0);
      const after = t13Recovery(recovery.result, "after");
      expect(after.donePrompt).toBe(1);
      expect(after.unresolved).toBe(0);
      const read = t13Journal(dir, session);
      expect(read.rows.at(-1)?.phase).toBe("DONE");
      expect(read.rows.at(-1)?.source).toBe("prompt");
    });
  });

  test("a stale same-id result with different args cannot close the call", async () => {
    await withT13Dir(async (dir) => {
      const session = "oc-t13-stale";
      await spawnT13({ mode: "crash", boundary: "after-intent", session, dir, killOnReady: true });
      const recovery = await spawnT13({
        mode: "recover",
        session,
        dir,
        // Same provider id, different arguments, real result bytes.
        prompt: t13Prompt("stale-same-id"),
      });
      expect(recovery.result?.unknown).toBe(0);
      expect(recovery.result?.unknownStatus).toBe(false);
      expect(recovery.result?.effectsAfter).toBe(0);
      const after = t13Recovery(recovery.result, "after");
      expect(after.donePrompt).toBe(0);
      expect(after.unresolved).toBe(1);
      const read = t13Journal(dir, session);
      expect(read.rows.some((row) => row.phase === "DONE")).toBe(false);
      expect(read.unresolved).toHaveLength(1);
    });
  });

  test("two unresolved calls on one provider id stay ambiguous", async () => {
    await withT13Dir(async (dir) => {
      const session = "oc-t13-ambiguous";
      const path = journalPath(session, t13Env(dir));
      let minted = 0;
      const seeded = new Journal(session, new FileJournalBackend(path), {
        mint: () => `seed-${++minted}`,
      });
      for (const input of [{ q: "one" }, { q: "two" }]) {
        const call = seeded.intent({ toolCallId: "muse_tool_1", tool: "lookup", input, turn: null });
        seeded.armed(call);
      }
      const recovery = await spawnT13({
        mode: "recover",
        session,
        dir,
        prompt: t13Prompt("matching-result"),
      });
      expect(recovery.result?.unknown).toBe(0);
      const after = t13Recovery(recovery.result, "after");
      expect(after.donePrompt).toBe(0);
      expect(after.unresolved).toBe(2);
      expect(t13Journal(dir, session).rows.some((row) => row.phase === "DONE")).toBe(false);
    });
  });

  test("concurrent writers append whole rows without merging", async () => {
    await withT13Dir(async (dir) => {
      const session = "oc-t13-concurrent";
      const [left, right] = await Promise.all([
        spawnT13({ mode: "concurrent", session, dir, writer: "a", count: 8 }),
        spawnT13({ mode: "concurrent", session, dir, writer: "b", count: 8 }),
      ]);
      expect(left.code).toBe(0);
      expect(right.code).toBe(0);
      const read = t13Journal(dir, session);
      expect(read.invalid).toBe(0);
      expect(read.torn).toBe(false);
      expect(read.rows).toHaveLength(16);
      expect(new Set(read.rows.map((row) => row.id)).size).toBe(16);
      expect(read.rows.every((row) => row.phase === "INTENT")).toBe(true);
    });
  });

  test("a fork uses a separate journal and cannot close the parent's call", async () => {
    await withT13Dir(async (dir) => {
      const parent = "oc-t13-parent";
      const fork = "oc-t13-fork";
      expect(journalPath(parent, t13Env(dir))).not.toBe(journalPath(fork, t13Env(dir)));
      await spawnT13({ mode: "crash", boundary: "after-intent", session: parent, dir, killOnReady: true });

      const recovery = await spawnT13({
        mode: "recover",
        session: fork,
        dir,
        prompt: t13Prompt("matching-result"),
      });
      expect(recovery.result?.unknown).toBe(0);
      const after = t13Recovery(recovery.result, "after");
      expect(after.rows).toBe(0);
      expect(after.donePrompt).toBe(0);
      expect(t13Journal(dir, fork).rows).toHaveLength(0);
      const parentRead = t13Journal(dir, parent);
      expect(parentRead.unresolved).toHaveLength(1);
      expect(parentRead.rows.some((row) => row.phase === "DONE")).toBe(false);
    });
  });

  test("a compaction-shaped prompt does not turn absence into a retry", async () => {
    await withT13Dir(async (dir) => {
      const session = "oc-t13-compacted";
      await spawnT13({ mode: "crash", boundary: "after-armed", session, dir, killOnReady: true });
      const recovery = await spawnT13({
        mode: "recover",
        session,
        dir,
        // The call was compacted out; only its result remains.
        prompt: t13Prompt("compacted-result"),
      });
      expect(recovery.result?.unknown).toBe(0);
      const after = t13Recovery(recovery.result, "after");
      expect(after.donePrompt).toBe(0);
      expect(after.unresolved).toBe(1);
      expect(after.intents).toBe(1);
      expect(t13EffectCount(dir)).toBe(0);
    });
  });
});
