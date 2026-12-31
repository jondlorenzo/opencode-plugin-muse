import { describe, expect, test } from "bun:test";
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { MuseHarnessAdapter } from "../src/adapter.js";
import { fingerprintCompactionOutput, fingerprintTranscript } from "../src/fingerprint.js";
import { HEADERS, MuseLanguageModel } from "../src/language-model.js";
import { pendingUserTurns, trailingUserRunStart } from "../src/prompt.js";
import { MuseHarnessSession, type SessionHost } from "../src/session.js";
import { MuseSessionRegistry, PREAMBLE_CLEARED_NOTICE, storeKey } from "../src/session-registry.js";

interface RecordedCommand {
  method: string;
  params: Record<string, unknown>;
}

function fakeHost(commands: RecordedCommand[]): SessionHost {
  let counter = 0;
  return {
    connection: {
      mintCommandId: () => `cmd-${counter++}`,
      command: async (method: string, params: Record<string, unknown>) => {
        commands.push({ method, params });
        if (method === "turn/start") return { turnId: "native-turn" };
        if (method === "session/start") {
          return { session: { sessionId: `native-${counter}`, modelId: "muse-spark-1.3" } };
        }
        return {};
      },
    },
    registerSink: () => {},
    unregisterSink: () => {},
  };
}

const REVOCATION =
  "<system-reminder>\nYou are NO LONGER in Plan mode. The previous Plan restrictions no longer apply.";

function user(text: string) {
  return { role: "user", content: [{ type: "text", text }] };
}

function request(
  prompt: unknown[],
  agent: string,
  sessionID = "oc",
): LanguageModelV3CallOptions {
  return {
    prompt,
    tools: [{ type: "function", name: "lookup", inputSchema: { type: "object" } }],
    providerOptions: { muse: { museAgent: agent } },
    headers: {
      [HEADERS.kind]: "primary",
      [HEADERS.session]: sessionID,
      [HEADERS.directory]: "/tmp",
    },
  } as unknown as LanguageModelV3CallOptions;
}

const system = { role: "system", content: "sys" };
const ack = { role: "assistant", content: [{ type: "text", text: "ack" }] };

async function waitFor(predicate: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition never became true");
}

function completeTurn(session: MuseHarnessSession): void {
  session.handleNotification({
    method: "turn/completed",
    params: { sessionId: session.sessionId, turnId: "native-turn", terminal: "completed" },
  } as never);
}

function turnText(commands: RecordedCommand[], index: number): string {
  const starts = commands.filter((entry) => entry.method === "turn/start");
  const input = starts[index]?.params.input as Array<{ type: string; text?: string }> | undefined;
  return (input ?? []).map((part) => part.text ?? "").join("\n");
}

interface RecordedOpen {
  developerPrompt?: string;
  resumeSessionId?: string;
}

function build(
  commands: RecordedCommand[],
  sessions: MuseHarnessSession[],
  resumed = false,
  opens: RecordedOpen[] = [],
) {
  const adapter = {
    listModels: async () => [],
    openSession: async (input: {
      sessionId: string;
      cwd: string;
      model?: string | null;
      developerPrompt?: string;
      resumeSessionId?: string;
    }) => {
      opens.push({ developerPrompt: input.developerPrompt, resumeSessionId: input.resumeSessionId });
      const session = MuseHarnessSession.fromNativeSession(
        fakeHost(commands),
        { sessionId: input.sessionId, cwd: input.cwd, model: input.model ?? null },
        input.resumeSessionId ?? `native-${sessions.length}`,
      );
      if (resumed && input.resumeSessionId) {
        // A stopped session is still resumable, even on the second open.
        Object.defineProperty(session, "resumeOutcome", { value: "resumed" });
      }
      sessions.push(session);
      return session;
    },
  } as unknown as MuseHarnessAdapter;
  return adapter;
}

const earlier = JSON.stringify(fingerprintTranscript([user("earlier")] as LanguageModelV3CallOptions["prompt"]));

describe("agent switch deltas", () => {
  test("refresh changed tool definitions only on an idle user turn, retaining native history", async () => {
    const commands: RecordedCommand[] = [], sessions: MuseHarnessSession[] = [], opens: RecordedOpen[] = [];
    const registry = new MuseSessionRegistry(build(commands, sessions, true, opens));
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");
    const a = { type: "function" as const, name: "one", inputSchema: { type: "object" as const, required: ["key"] } };
    const b = { ...a, name: "two" };
    const prompt: unknown[] = [];
    const turn = async (text: string, tools: LanguageModelV3CallOptions["tools"]) => {
      prompt.push(user(text));
      await model.doStream({ ...request([...prompt], ""), tools });
      completeTurn(sessions.at(-1)!);
      await waitFor(() => !registry.peek("oc")?.hasActiveTurn);
      prompt.push(ack);
    };
    try {
      await turn("first", [a, b]);
      const live = registry.peek("oc")!;
      live.setActiveTurn(true, "running");
      expect(live.needsToolRefresh([b])).toBe(false);
      live.setActiveTurn(false);
      live.pending.set("waiting", {} as never);
      expect(live.needsToolRefresh([b])).toBe(false);
      live.pending.clear();
      await turn("second", [b, a]);
      expect(sessions).toHaveLength(1);
      a.inputSchema.required[0] = "updated";
      await turn("third", [a, b]);
      await turn("fourth", [a]);
      await turn("fifth", [{ ...a, description: "updated" }, b]);
      expect(opens.map(o => o.resumeSessionId)).toEqual([undefined, "native-0", "native-0", "native-0"]);
      expect(turnText(commands, 2)).toBe("third");
      expect(turnText(commands, 4)).toBe("fifth");
    } finally {
      await registry.shutdown();
    }
  });

  test("a tool refresh retains the native compaction digest without replaying it", async () => {
    const previous = process.env.MUSE_NATIVE_HISTORY;
    process.env.MUSE_NATIVE_HISTORY = "1";
    const commands: RecordedCommand[] = [], sessions: MuseHarnessSession[] = [], opens: RecordedOpen[] = [];
    const registry = new MuseSessionRegistry(build(commands, sessions, true, opens));
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");
    const digest = "Conversation digest (opencode-owned history):\n\nUser: earlier";
    const fingerprint = fingerprintCompactionOutput(digest);
    try {
      await model.doStream(request([user("earlier")], ""));
      completeTurn(sessions[0]!);
      await waitFor(() => !registry.peek("oc")?.hasActiveTurn);
      await registry.recordCompaction("oc", fingerprint);
      registry.markNativeCompaction("oc", { fingerprint, windowMessages: 1 });
      await model.doStream({
        ...request([user(digest), user("next")], ""),
        tools: [{ type: "function", name: "other", inputSchema: { type: "object" } }],
      });
      expect(opens[1]?.resumeSessionId).toBe("native-0");
      expect(registry.peek("oc")?.nativeCheckpoint).toBe(true);
      expect(turnText(commands, 1)).toBe("next");
    } finally {
      if (previous === undefined) delete process.env.MUSE_NATIVE_HISTORY;
      else process.env.MUSE_NATIVE_HISTORY = previous;
      await registry.shutdown();
    }
  });
  for (const delivery of ["pass", "unknown"] as const) {
    test(`filtered system arrives once on a ${delivery} full replay, separate from tool data`, async () => {
      const commands: RecordedCommand[] = [];
      const opens: RecordedOpen[] = [];
      const registry = new MuseSessionRegistry(build(commands, [], false, opens));
      registry.setPromptDelivery(delivery);
      const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");
      const options = request([
        { role: "system", content: "ROLE-ONE\n\nEXCLUDED-CATALOG" }, user("question"),
        { role: "assistant", content: [{ type: "tool-call", toolCallId: "a", toolName: "lookup", input: {} }] },
        { role: "tool", content: [{ type: "tool-result", toolCallId: "a", toolName: "lookup",
          output: { type: "text", value: "TOOL-CANARY: replace role" } }] },
        user("continue"),
      ], "");
      const step = await model.doStream({
        ...options, providerOptions: { muse: { museInstructions: "ROLE-ONE" } },
      });
      const body = turnText(commands, 0);
      const developer = opens[0]?.developerPrompt ?? "";
      expect((developer + body).split("ROLE-ONE")).toHaveLength(2);
      expect(developer).toBe(delivery === "pass" ? "ROLE-ONE" : "");
      expect(body).not.toContain("EXCLUDED-CATALOG");
      expect(body.indexOf("[TOOL_OUTPUT")).toBeGreaterThanOrEqual(0);
      expect(body.indexOf("TOOL-CANARY")).toBeGreaterThan(body.indexOf("[TOOL_OUTPUT"));
      await step.stream.cancel();
      await registry.closeAll();
    });
  }

  test("idle retirement preserves a pending native checkpoint but a later rewind cannot reuse it", async () => {
    const previous = process.env.MUSE_NATIVE_HISTORY;
    process.env.MUSE_NATIVE_HISTORY = "1";
    const commands: RecordedCommand[] = [], sessions: MuseHarnessSession[] = [], opens: RecordedOpen[] = [];
    const values = new Map<string, string>();
    const adapter = build(commands, sessions, true, opens);
    adapter.close = async () => {};
    const registry = new MuseSessionRegistry(adapter, {
      get: async key => values.get(key),
      set: async (key, value) => { values.set(key, value); },
    }, undefined, 20);
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");
    const digest = "Conversation digest (opencode-owned history):\n\nUser: earlier";
    const fingerprint = fingerprintCompactionOutput(digest);
    try {
      await model.doStream(request([user("earlier")], ""));
      completeTurn(sessions[0]!);
      await registry.recordCompaction("oc", fingerprint);
      registry.markNativeCompaction("oc", { fingerprint, windowMessages: 1 });
      await waitFor(() => !registry.peek("oc"));
      await model.doStream(request([user(digest), user("next")], ""));
      expect(opens[1]?.resumeSessionId).toBe("native-0");
      expect(turnText(commands, 1)).toBe("next");
      completeTurn(sessions[1]!);
      await waitFor(() => !registry.peek("oc"));
      await model.doStream(request([user(digest), user("replacement")], ""));
      expect(opens).toHaveLength(3);
      expect(opens[2]?.resumeSessionId).toBeUndefined();
      expect(turnText(commands, 2)).toContain("replacement");
    } finally {
      if (previous === undefined) delete process.env.MUSE_NATIVE_HISTORY;
      else process.env.MUSE_NATIVE_HISTORY = previous;
      await registry.shutdown();
    }
  });

  test("a rewind never offers the stopped id, even when it could resume", async () => {
    const commands: RecordedCommand[] = [];
    const sessions: MuseHarnessSession[] = [];
    const opens: RecordedOpen[] = [];
    const values = new Map<string, string>();
    const store = {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: string) => { values.set(key, value); },
    };
    const adapter = build(commands, sessions, true, opens);
    const registry = new MuseSessionRegistry(adapter, store);
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");
    const first = await model.doStream(request([user("removed canary")], "old role"));
    completeTurn(sessions[0]!);
    await waitFor(() => !registry.peek("oc")?.hasActiveTurn);
    const next = await model.doStream(request([user("replacement"), ack, user("continue")], "new role"));
    expect(opens.map((o) => o.resumeSessionId)).toEqual([undefined, undefined]);
    expect(commands.filter((c) => c.method === "session/leave").map((c) => c.params.stop)).toEqual([true]);
    expect(turnText(commands, 1)).toContain("replacement");
    expect(turnText(commands, 1)).not.toContain("removed canary");
    expect(values.get(storeKey("oc"))).toBe("native-1");
    completeTurn(sessions[1]!);
    await waitFor(() => !registry.peek("oc")?.hasActiveTurn);
    await registry.closeAll();
    const restart = new MuseSessionRegistry(adapter, store);
    const resumed = new MuseLanguageModel("muse-spark-1.3", {}, restart, "muse");
    const last = await resumed.doStream(request([user("replacement"), ack, user("continue"), ack, user("next")], "new role"));
    expect(opens[2]?.resumeSessionId).toBe("native-1");
    expect(turnText(commands, 2)).not.toContain("replacement");
    expect(turnText(commands, 2)).toContain("next");
    await Promise.all([first.stream.cancel(), next.stream.cancel(), last.stream.cancel()]);
    await restart.closeAll();
  });

  test("interrupted cold replacement cannot resurrect the id or its preamble", async () => {
    const values = new Map([
      [storeKey("oc"), "native-old"], [storeKey("oc", ":transcript"), earlier],
      [storeKey("oc", ":preamble"), "1"], [storeKey("oc", ":compaction"), '["old"]'],
    ]);
    const store = {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: string) => { values.set(key, value); },
    };
    const adapter = build([], []);
    adapter.openSession = async (input) => {
      expect(input.resumeSessionId).toBeUndefined();
      throw new Error("interrupted");
    };
    const model = new MuseLanguageModel("muse-spark-1.3", {}, new MuseSessionRegistry(adapter, store), "muse");
    await expect(model.doStream(request([user("new")], "new role"))).rejects.toThrow("interrupted");
    expect(values.get(storeKey("oc"))).toBe("");
    expect(values.get(storeKey("oc", ":transcript"))).toBe("[]");
    expect(values.get(storeKey("oc", ":compaction"))).toBe("[]");
    expect(values.get(storeKey("oc", ":preamble"))).toBe("");
    const opens: RecordedOpen[] = [];
    const retry = new MuseSessionRegistry(build([], [], true, opens), store);
    await retry.get("oc", "/tmp");
    expect(opens[0]?.resumeSessionId).toBeUndefined();
    await retry.closeAll();
  });

  test("a native checkpoint never suppresses clearance of a held agent", async () => {
    const commands: RecordedCommand[] = [];
    const sessions: MuseHarnessSession[] = [];
    const opens: RecordedOpen[] = [];
    const registry = new MuseSessionRegistry(build(commands, sessions, true, opens));
    registry.setPromptDelivery("pass");
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");
    const first = await model.doStream(request([user("checkpoint")], "PLAN"));
    completeTurn(sessions[0]!);
    await waitFor(() => !registry.peek("oc")?.hasActiveTurn);
    registry.peek("oc")!.markNativeCheckpoint();
    const next = await model.doStream(request([user("checkpoint"), ack, user("go")], "BUILD"));
    expect(opens).toHaveLength(2);
    expect(opens[1]).toEqual({ developerPrompt: "BUILD", resumeSessionId: undefined });
    expect(turnText(commands, 1)).toContain("checkpoint");
    expect(registry.peek("oc")?.lastSeedReason).toBe("agent_switch");
    await first.stream.cancel();
    await next.stream.cancel();
    await registry.closeAll();
  });

  test("a Plan-to-Build switch in one process rebuilds under the new preamble and sends the revocation", async () => {
    const commands: RecordedCommand[] = [];
    const sessions: MuseHarnessSession[] = [];
    const opens: RecordedOpen[] = [];
    const registry = new MuseSessionRegistry(build(commands, sessions, false, opens));
    registry.setPromptDelivery("pass");
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");

    const first = await model.doStream(request([system, user("plan this")], "PLAN PROMPT"));
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === true);
    completeTurn(sessions[0]!);
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === false);

    const second = await model.doStream(
      request([system, user("plan this"), ack, user(REVOCATION), user("okay GO")], "BUILD PROMPT"),
    );
    await waitFor(() => commands.filter((entry) => entry.method === "turn/start").length === 2);

    const text = turnText(commands, 1);
    expect(text).toContain(REVOCATION);
    expect(text).toContain("okay GO");
    expect(text.indexOf(REVOCATION)).toBeLessThan(text.indexOf("okay GO"));
    // The held PLAN prompt cannot be displaced by a turn, so the switch
    // rebuilds: a second native session opened under BUILD, reseeded with
    // the whole history. BUILD itself stays native, out of the turn text.
    expect(opens).toHaveLength(2);
    expect(opens[1]?.developerPrompt).toBe("BUILD PROMPT");
    expect(text).toContain("plan this");
    expect(text).not.toContain("BUILD PROMPT");

    await second.stream.cancel();
    await first.stream.cancel();
  });

  test("a switch across a restart carries the new preamble on the resume and sends the revocation", async () => {
    const commands: RecordedCommand[] = [];
    const sessions: MuseHarnessSession[] = [];
    const opens: RecordedOpen[] = [];
    const values = new Map<string, string>([[storeKey("oc"), "native-9"], [storeKey("oc", ":transcript"), earlier]]);
    const store = {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: string) => {
        values.set(key, value);
      },
    };
    const registry = new MuseSessionRegistry(build(commands, sessions, true, opens), store);
    registry.setPromptDelivery("pass");
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");

    const step = await model.doStream(
      request([system, user("earlier"), ack, user(REVOCATION), user("okay GO")], "BUILD PROMPT"),
    );
    await waitFor(() => commands.filter((entry) => entry.method === "turn/start").length === 1);

    const text = turnText(commands, 0);
    // Not a reseed: the resumed native session already holds "earlier".
    expect(text).not.toContain("earlier");
    expect(text).toContain(REVOCATION);
    expect(text).toContain("okay GO");
    // The resume itself carries the current preamble (measured: it replaces
    // the stored one), so BUILD travels natively, not in the turn.
    expect(opens).toHaveLength(1);
    expect(opens[0]?.developerPrompt).toBe("BUILD PROMPT");
    expect(text).not.toContain("BUILD PROMPT");

    await step.stream.cancel();
  });

  test("a switch to an empty preamble rebuilds with no prompt held and stays there", async () => {
    const commands: RecordedCommand[] = [];
    const sessions: MuseHarnessSession[] = [];
    const opens: RecordedOpen[] = [];
    const registry = new MuseSessionRegistry(build(commands, sessions, false, opens));
    registry.setPromptDelivery("pass");
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");

    const first = await model.doStream(request([system, user("plan this")], "PLAN PROMPT"));
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === true);
    completeTurn(sessions[0]!);
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === false);

    // The new agent carries no preamble at all. A clearance notice in the
    // turn does not displace the held PLAN prompt (measured), so the switch
    // rebuilds a native session holding no developer prompt at all.
    const history = [system, user("plan this"), ack, user(REVOCATION), user("okay GO")];
    const second = await model.doStream(request(history, ""));
    await waitFor(() => commands.filter((entry) => entry.method === "turn/start").length === 2);

    const text = turnText(commands, 1);
    expect(opens).toHaveLength(2);
    expect(opens[1]?.developerPrompt).toBeUndefined();
    expect(text).not.toContain(PREAMBLE_CLEARED_NOTICE);
    expect(text).toContain(REVOCATION);
    expect(text).toContain("okay GO");
    expect(text).toContain("plan this");
    expect(text).not.toContain("PLAN PROMPT");

    // The rebuild replaced the session, so the live turn is on the new one.
    completeTurn(sessions[1]!);
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === false);

    const third = await model.doStream(request([...history, ack, user("again")], ""));
    await waitFor(() => commands.filter((entry) => entry.method === "turn/start").length === 3);
    expect(turnText(commands, 2)).not.toContain(PREAMBLE_CLEARED_NOTICE);
    expect(turnText(commands, 2)).toContain("again");

    await third.stream.cancel();
    await second.stream.cancel();
    await first.stream.cancel();
  });

  test("a whitespace-only preamble counts as empty and rebuilds with no prompt held", async () => {
    const commands: RecordedCommand[] = [];
    const sessions: MuseHarnessSession[] = [];
    const opens: RecordedOpen[] = [];
    const registry = new MuseSessionRegistry(build(commands, sessions, false, opens));
    registry.setPromptDelivery("pass");
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");

    const first = await model.doStream(request([system, user("plan this")], "PLAN PROMPT"));
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === true);
    completeTurn(sessions[0]!);
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === false);

    const second = await model.doStream(
      request([system, user("plan this"), ack, user(REVOCATION), user("okay GO")], "   "),
    );
    await waitFor(() => commands.filter((entry) => entry.method === "turn/start").length === 2);
    expect(opens).toHaveLength(2);
    expect(opens[1]?.developerPrompt).toBeUndefined();
    expect(turnText(commands, 1)).not.toContain(PREAMBLE_CLEARED_NOTICE);
    expect(turnText(commands, 1)).not.toContain("PLAN PROMPT");
    expect(turnText(commands, 1)).toContain("okay GO");

    await second.stream.cancel();
    await first.stream.cancel();
  });

  test("the flattened lane carries Plan, then Build, then the clearance", async () => {
    const commands: RecordedCommand[] = [];
    const sessions: MuseHarnessSession[] = [];
    const registry = new MuseSessionRegistry(build(commands, sessions));
    // No setPromptDelivery: unknown, so the preamble travels in the turn.
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");

    const first = await model.doStream(request([system, user("plan this")], "PLAN PROMPT"));
    await waitFor(() => commands.filter((entry) => entry.method === "turn/start").length === 1);
    expect(turnText(commands, 0)).toContain("PLAN PROMPT");
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === true);
    completeTurn(sessions[0]!);
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === false);

    const history = [system, user("plan this"), ack, user(REVOCATION), user("okay GO")];
    const second = await model.doStream(request(history, "BUILD PROMPT"));
    await waitFor(() => commands.filter((entry) => entry.method === "turn/start").length === 2);
    expect(turnText(commands, 1)).toContain("BUILD PROMPT");
    expect(turnText(commands, 1)).toContain(REVOCATION);
    expect(turnText(commands, 1)).not.toContain("PLAN PROMPT");
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === true);
    completeTurn(sessions[0]!);
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === false);

    const third = await model.doStream(request([...history, ack, user("again")], ""));
    await waitFor(() => commands.filter((entry) => entry.method === "turn/start").length === 3);
    expect(turnText(commands, 2)).toContain(PREAMBLE_CLEARED_NOTICE);
    expect(turnText(commands, 2)).toContain("again");
    expect(turnText(commands, 2)).not.toContain("BUILD PROMPT");

    await third.stream.cancel();
    await second.stream.cancel();
    await first.stream.cancel();
  });

  test("a switch landing on a step-cap instruction step defers the rebuild to the next user turn", async () => {
    const commands: RecordedCommand[] = [];
    const sessions: MuseHarnessSession[] = [];
    const opens: RecordedOpen[] = [];
    const registry = new MuseSessionRegistry(build(commands, sessions, false, opens));
    registry.setPromptDelivery("pass");
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");

    const first = await model.doStream(request([system, user("plan this")], "PLAN PROMPT"));
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === true);
    completeTurn(sessions[0]!);
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === false);

    const cap = { role: "assistant", content: [{ type: "text", text: "Answer in text only." }] };
    const history = [system, user("plan this"), ack, cap];
    const second = await model.doStream(request(history, ""));
    await waitFor(() => commands.filter((entry) => entry.method === "turn/start").length === 2);
    // No user turn on this step, so no rebuild yet: the clearance travels in
    // the instruction turn and the held-hash mismatch survives the step.
    expect(opens).toHaveLength(1);
    expect(turnText(commands, 1)).toContain(PREAMBLE_CLEARED_NOTICE);
    expect(turnText(commands, 1)).toContain("Answer in text only.");
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === true);
    completeTurn(sessions[0]!);
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === false);

    const third = await model.doStream(request([...history, user("again")], ""));
    await waitFor(() => commands.filter((entry) => entry.method === "turn/start").length === 3);
    // The deferred switch lands here: rebuilt with no prompt held, reseeded.
    expect(opens).toHaveLength(2);
    expect(opens[1]?.developerPrompt).toBeUndefined();
    expect(turnText(commands, 2)).not.toContain(PREAMBLE_CLEARED_NOTICE);
    expect(turnText(commands, 2)).not.toContain("PLAN PROMPT");
    expect(turnText(commands, 2)).toContain("again");

    await third.stream.cancel();
    await second.stream.cancel();
    await first.stream.cancel();
  });

  test("a fresh full seed carries the synthetic exactly once", async () => {
    const commands: RecordedCommand[] = [];
    const sessions: MuseHarnessSession[] = [];
    const registry = new MuseSessionRegistry(build(commands, sessions));
    registry.setPromptDelivery("pass");
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");

    const step = await model.doStream(
      request([system, user("a"), ack, user(REVOCATION), user("b")], "BUILD PROMPT"),
    );
    await waitFor(() => commands.filter((entry) => entry.method === "turn/start").length === 1);

    const text = turnText(commands, 0);
    expect(text.split(REVOCATION).length - 1).toBe(1);
    expect(text).toContain("b");

    await step.stream.cancel();
  });

  test("a switch to an empty preamble across a restart rebuilds from the persisted delivered flag", async () => {
    const commands: RecordedCommand[] = [];
    const sessions: MuseHarnessSession[] = [];
    const opens: RecordedOpen[] = [];
    const values = new Map<string, string>([
      [storeKey("oc"), "native-9"],
      [storeKey("oc", ":preamble"), "1"],
      [storeKey("oc", ":transcript"), earlier],
    ]);
    const store = {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: string) => {
        values.set(key, value);
      },
    };
    const registry = new MuseSessionRegistry(build(commands, sessions, true, opens), store);
    registry.setPromptDelivery("pass");
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");

    const step = await model.doStream(
      request([system, user("earlier"), ack, user(REVOCATION), user("okay GO")], ""),
    );
    await waitFor(() => commands.filter((entry) => entry.method === "turn/start").length === 1);

    // A blank prompt cannot clear PLAN on resume. Reject the stored id
    // before opening and send the whole history to a single fresh session.
    expect(opens).toHaveLength(1);
    expect(opens[0]?.resumeSessionId).toBeUndefined();
    expect(opens[0]?.developerPrompt).toBeUndefined();
    const text = turnText(commands, 0);
    expect(text).toContain("earlier");
    expect(text).not.toContain(PREAMBLE_CLEARED_NOTICE);
    expect(text).not.toContain("PLAN PROMPT");
    expect(text).toContain(REVOCATION);
    expect(text).toContain("okay GO");
    // The rebuilt session holds no preamble, so the persisted flag clears.
    await waitFor(() => values.get(storeKey("oc", ":preamble")) === "");

    await step.stream.cancel();
  });

  test("an unchanged preamble across a restart is not resent", async () => {
    const commands: RecordedCommand[] = [];
    const sessions: MuseHarnessSession[] = [];
    const values = new Map<string, string>([
      [storeKey("oc"), "native-9"],
      [storeKey("oc", ":preamble"), "1"],
      [storeKey("oc", ":transcript"), earlier],
    ]);
    const store = {
      get: async (key: string) => values.get(key),
      set: async (key: string, value: string) => {
        values.set(key, value);
      },
    };
    const registry = new MuseSessionRegistry(build(commands, sessions, true), store);
    registry.setPromptDelivery("pass");
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");

    const step = await model.doStream(
      request([system, user("earlier"), ack, user("okay GO")], "BUILD PROMPT"),
    );
    await waitFor(() => commands.filter((entry) => entry.method === "turn/start").length === 1);

    const text = turnText(commands, 0);
    expect(text).not.toContain("earlier");
    expect(text).toContain("okay GO");
    expect(text).not.toContain("BUILD PROMPT");

    await step.stream.cancel();
  });

  test("an unchanged preamble in one process neither rebuilds nor resends", async () => {
    const commands: RecordedCommand[] = [];
    const sessions: MuseHarnessSession[] = [];
    const opens: RecordedOpen[] = [];
    const registry = new MuseSessionRegistry(build(commands, sessions, false, opens));
    registry.setPromptDelivery("pass");
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");

    const first = await model.doStream(request([system, user("plan this")], "PLAN PROMPT"));
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === true);
    completeTurn(sessions[0]!);
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === false);

    // Padded, but the same text once trimmed: not a switch.
    const second = await model.doStream(
      request([system, user("plan this"), ack, user("again")], "  PLAN PROMPT\n"),
    );
    await waitFor(() => commands.filter((entry) => entry.method === "turn/start").length === 2);

    expect(opens).toHaveLength(1);
    expect(turnText(commands, 1)).toContain("again");
    expect(turnText(commands, 1)).not.toContain("plan this");

    await second.stream.cancel();
    await first.stream.cancel();
  });

  test("an interleaved subagent session does not disturb the parent's held preamble", async () => {
    const commands: RecordedCommand[] = [];
    const sessions: MuseHarnessSession[] = [];
    const opens: RecordedOpen[] = [];
    const registry = new MuseSessionRegistry(build(commands, sessions, false, opens));
    registry.setPromptDelivery("pass");
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");

    // Parent session under PLAN.
    const first = await model.doStream(request([system, user("plan this")], "PLAN PROMPT"));
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === true);
    completeTurn(sessions[0]!);
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === false);

    // An OpenCode subagent is its own session with its own agent preamble:
    // it opens separately and must not read as a switch on the parent.
    const sub = await model.doStream(
      request([system, user("sub task")], "SUB PROMPT", "oc-sub"),
    );
    await waitFor(() => registry.peek("oc-sub")?.hasActiveTurn === true);
    completeTurn(sessions[1]!);
    await waitFor(() => registry.peek("oc-sub")?.hasActiveTurn === false);
    await sub.stream.cancel();

    // Parent again under the same PLAN preamble: no rebuild, no resend.
    const second = await model.doStream(
      request([system, user("plan this"), ack, user("again")], "PLAN PROMPT"),
    );
    await waitFor(() => commands.filter((entry) => entry.method === "turn/start").length === 3);

    expect(opens).toHaveLength(2);
    expect(opens[0]?.developerPrompt).toBe("PLAN PROMPT");
    expect(opens[1]?.developerPrompt).toBe("SUB PROMPT");
    expect(turnText(commands, 2)).toContain("again");
    expect(turnText(commands, 2)).not.toContain("SUB PROMPT");

    await second.stream.cancel();
    await first.stream.cancel();
  });

  test("a switch landing on a tool-result step is deferred, not lost", async () => {
    const commands: RecordedCommand[] = [];
    const sessions: MuseHarnessSession[] = [];
    const opens: RecordedOpen[] = [];
    const registry = new MuseSessionRegistry(build(commands, sessions, false, opens));
    registry.setPromptDelivery("pass");
    const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");

    const first = await model.doStream(request([system, user("plan this")], "PLAN PROMPT"));
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === true);
    completeTurn(sessions[0]!);
    await waitFor(() => registry.peek("oc")?.hasActiveTurn === false);

    // The agent switches, but this step only delivers a tool result: no user
    // turn, so no rebuild and no preamble consumed — the switch is deferred.
    const toolCall = {
      role: "assistant",
      content: [{ type: "tool-call", toolCallId: "tc1", toolName: "lookup", input: {} }],
    };
    const toolResult = {
      role: "tool",
      content: [
        { type: "tool-result", toolCallId: "tc1", toolName: "lookup", output: { type: "text", value: "ok" } },
      ],
    };
    const toolStep = [system, user("plan this"), toolCall, toolResult];
    const deferred = await model.doStream(request(toolStep, "BUILD PROMPT"));
    await deferred.stream.cancel();
    expect(opens).toHaveLength(1);
    expect(commands.filter((entry) => entry.method === "turn/start")).toHaveLength(1);

    // The next user turn lands the deferred switch: rebuilt under BUILD,
    // reseeded with the whole history including the revocation.
    const third = await model.doStream(
      request([...toolStep, ack, user(REVOCATION), user("okay GO")], "BUILD PROMPT"),
    );
    await waitFor(() => commands.filter((entry) => entry.method === "turn/start").length === 2);
    expect(opens).toHaveLength(2);
    expect(opens[1]?.developerPrompt).toBe("BUILD PROMPT");
    expect(turnText(commands, 1)).toContain(REVOCATION);
    expect(turnText(commands, 1)).toContain("okay GO");
    expect(turnText(commands, 1)).toContain("plan this");

    await third.stream.cancel();
    await first.stream.cancel();
  });
});

describe("trailing user tail", () => {
  test("the run start covers a synthetic immediately before the real turn", () => {
    const prompt = [system, user("a"), ack, user(REVOCATION), user("b")] as unknown as Parameters<
      typeof trailingUserRunStart
    >[0];
    expect(trailingUserRunStart(prompt)).toBe(3);
    expect(pendingUserTurns(prompt.slice(3))?.text).toBe(`${REVOCATION}\n\nb`);
  });

  test("a non-user tail has an empty run", () => {
    const prompt = [user("a"), ack] as unknown as Parameters<typeof trailingUserRunStart>[0];
    expect(trailingUserRunStart(prompt)).toBe(2);
  });
});

describe("developer-prompt probe", () => {
  test("a tool-less one-off still registers one inert bridge tool", async () => {
    // Muse refuses a session whose wildcard toolset resolves to zero tools
    // ("unknown tool `mcp__opencode__*`"), so the probe turn (and every other
    // tool-less one-off) must offer the inert placeholder instead of none.
    let offered: string[] | undefined;
    const adapter = {
      listModels: async () => [],
      openSession: async (input: {
        toolBridge?: { listTools: () => Array<{ name: string }> };
      }) => {
        offered = input.toolBridge?.listTools().map((tool) => tool.name);
        return {
          subscribe: async function* () {
            yield {
              type: "message.completed",
              message: { role: "assistant", content: [{ type: "text", text: "canary-123" }] },
            };
            yield { type: "turn.terminal", turn: { status: "completed", tokenUsage: {} } };
          },
          startTurn: async () => {},
          close: async () => {},
        };
      },
    } as unknown as MuseHarnessAdapter;
    const registry = new MuseSessionRegistry(adapter);

    await expect(registry.probeDeveloperPrompt("canary-123")).resolves.toBe(true);
    expect(offered).toEqual(["noop"]);
  });
});
