import { describe, expect, test } from "bun:test";
import type { LanguageModelV3CallOptions, LanguageModelV3StreamResult } from "@ai-sdk/provider";
import { MspError, ProtocolError } from "@muse-code/sdk";
import { MuseHarnessAdapter } from "../src/adapter.js";
import type { MuseNotification } from "../src/host.js";
import { HEADERS, MuseLanguageModel } from "../src/language-model.js";
import { MuseHarnessSession, type SessionHost } from "../src/session.js";
import { MuseSessionRegistry } from "../src/session-registry.js";

/**
 * `turn/steer` acknowledgement failures at the fake transport.
 *
 * The seam has three answers for a steer: the host applied it and acked, the
 * host applied it and the ack was lost, or the host refused it before applying
 * anything. Only the last one proves the message was not delivered, so only it
 * may fall through to `turn/start`. These tests count applied effects, not
 * calls, because the bug they cover is a second delivery.
 */

interface RecordedCommand {
  method: string;
  params: Record<string, unknown>;
}

interface Stack {
  model: MuseLanguageModel;
  session: MuseHarnessSession;
  commands: RecordedCommand[];
  /** Text this host actually applied from a steer. */
  appliedSteer: string[];
  /** Text this host actually applied from a start. */
  appliedStart: string[];
}

interface HostOptions {
  ackDeadlineMs?: number;
  steer: (
    params: Record<string, unknown>,
    ctx: Context,
    commandId: string | undefined,
  ) => Promise<Record<string, unknown>>;
  interrupt?: (params: Record<string, unknown>, ctx: Context) => Promise<Record<string, unknown>>;
}

interface Context {
  emit: (method: string, params: Record<string, unknown>) => void;
}

function textOfInput(params: Record<string, unknown>): string {
  const input = params.input;
  if (!Array.isArray(input)) return "";
  return input
    .map((part) => {
      if (part === null || typeof part !== "object") return "";
      const block = part as { type?: unknown; text?: unknown };
      return block.type === "text" && typeof block.text === "string" ? block.text : "";
    })
    .join("");
}

function buildModel(options: HostOptions): Stack {
  const commands: RecordedCommand[] = [];
  const appliedSteer: string[] = [];
  const appliedStart: string[] = [];
  let counter = 0;
  let starts = 0;
  let session: MuseHarnessSession | undefined;
  const ctx: Context = {
    emit: (method, params) => {
      session?.handleNotification({ method, params } as MuseNotification);
    },
  };
  const host: SessionHost = {
    ...(options.ackDeadlineMs === undefined ? {} : { ackDeadlineMs: options.ackDeadlineMs }),
    connection: {
      mintCommandId: () => `cmd-${counter++}`,
      command: (method, params, callOptions) => {
        commands.push({
          method,
          params,
          ...(callOptions?.commandId === undefined ? {} : { commandId: callOptions.commandId }),
        });
        if (method === "turn/start") {
          starts += 1;
          appliedStart.push(textOfInput(params));
          return Promise.resolve({ turnId: `native-${starts}` });
        }
        if (method === "turn/steer") return options.steer(params, ctx, callOptions?.commandId);
        if (method === "turn/interrupt") {
          return options.interrupt?.(params, ctx) ?? Promise.resolve({});
        }
        return Promise.resolve({});
      },
    },
    registerSink: () => {},
    unregisterSink: () => {},
  };
  session = MuseHarnessSession.fromNativeSession(
    host,
    { sessionId: "oc", cwd: "/tmp" },
    "native",
  );
  const adapter = {
    listModels: async () => [],
    openSession: async () => session as MuseHarnessSession,
  } as unknown as MuseHarnessAdapter;
  const registry = new MuseSessionRegistry(adapter);
  const model = new MuseLanguageModel("muse-spark-1.3", {}, registry, "muse");
  return { model, session, commands, appliedSteer, appliedStart };
}

function request(prompt: unknown[], extra: Record<string, unknown> = {}): LanguageModelV3CallOptions {
  return {
    prompt,
    tools: [{ type: "function", name: "lookup", inputSchema: { type: "object" } }],
    headers: {
      [HEADERS.kind]: "primary",
      [HEADERS.session]: "oc",
      [HEADERS.directory]: "/tmp",
    },
    ...extra,
  } as unknown as LanguageModelV3CallOptions;
}

const system = { role: "system", content: "sys" };
const first = { role: "user", content: [{ type: "text", text: "first" }] };
const working = { role: "assistant", content: [{ type: "text", text: "working" }] };
const second = { role: "user", content: [{ type: "text", text: "second" }] };
const call = {
  role: "assistant",
  content: [{ type: "tool-call", toolCallId: "tc1", toolName: "lookup", input: { q: "x" } }],
};
const result = {
  role: "tool",
  content: [
    { type: "tool-result", toolCallId: "tc1", toolName: "lookup", output: { type: "text", value: "answer" } },
  ],
};
const capInstruction = {
  role: "assistant",
  content: [{ type: "text", text: "CRITICAL - MAXIMUM STEPS REACHED. Respond with text only." }],
};

const tick = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Outcome<T> =
  | { status: "resolved"; value: T }
  | { status: "rejected"; error: unknown }
  | { status: "timeout" };

/** Race a promise so a hang is a failed assertion, not a hung test. */
async function outcome<T>(work: Promise<T>, ms = 400): Promise<Outcome<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<Outcome<T>>((resolve) => {
    timer = setTimeout(() => resolve({ status: "timeout" }), ms);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      work.then(
        (value): Outcome<T> => ({ status: "resolved", value }),
        (error): Outcome<T> => ({ status: "rejected", error }),
      ),
      expired,
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const completed = (turnId: string) => ({
  method: "turn/completed",
  params: { sessionId: "native", turnId, terminal: "completed" },
});

function steerSucceeded(text: string, applied: string[], ctx: Context): Promise<Record<string, unknown>> {
  applied.push(text);
  ctx.emit(completed("native-1").method, completed("native-1").params);
  return Promise.resolve({ status: "accepted" });
}

async function expectFailedStep(step: Outcome<LanguageModelV3StreamResult>) {
  if (step.status !== "resolved") throw new Error(`Missing step: ${step.status}`);
  const parts = await Array.fromAsync(step.value.stream);
  expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "error" } });
  expect(parts.some(p => p.type === "text-delta" && p.delta.includes("could not confirm"))).toBe(true);
  expect(parts.some(p => p.type === "error" || p.type === "tool-call")).toBe(false);
}

describe("turn/steer acknowledgement ambiguity", () => {
  test("(a) a proven-unsent MspError falls through to exactly one start", async () => {
    const stack = buildModel({
      steer: async (params, ctx, commandId) => {
        // The host rejected the exact steer before applying anything: the
        // target turn had already ended (its completion arrived first). The
        // narrow allowlist needs the matching command id and no uncertainty
        // field, so neither `reason` nor `stopRefusal` is present here.
        ctx.emit(completed("native-1").method, completed("native-1").params);
        await tick();
        throw new MspError({
          code: -32030,
          message: "turn is not running",
          data: { kind: "commandRejected", commandId },
        });
      },
    });

    const running = await stack.model.doStream(request([system, first]));
    await tick();

    const secondStep = await outcome(
      stack.model.doStream(request([system, first, working, second])),
    );

    expect(secondStep.status).toBe("resolved");
    expect(stack.commands.filter((entry) => entry.method === "turn/steer")).toHaveLength(1);
    const starts = stack.commands.filter((entry) => entry.method === "turn/start");
    expect(starts).toHaveLength(2);
    // The steer applied nothing, so the fallback start is the only delivery.
    expect(stack.appliedSteer).toEqual([]);
    expect(starts.map((entry) => textOfInput(entry.params))).toEqual(["first", "second"]);
    expect(
      [...stack.appliedStart, ...stack.appliedSteer].filter((text) => text.includes("second")),
    ).toHaveLength(1);

    if (secondStep.status === "resolved") await secondStep.value.stream.cancel();
    await running.stream.cancel();
  });

  test("(b) an applied steer with a lost ack never starts a second turn", async () => {
    const stack = buildModel({
      steer: async (params, ctx) => {
        stack.appliedSteer.push(textOfInput(params));
        // The host applied the steer, then finished the turn, then the ack was
        // lost to a transport failure. The message is on the wire exactly once.
        ctx.emit(completed("native-1").method, completed("native-1").params);
        await tick();
        throw new Error("socket hang up");
      },
    });

    const running = await stack.model.doStream(request([system, first]));
    await tick();

    const secondStep = await outcome(
      stack.model.doStream(request([system, first, working, second])),
    );

    await expectFailedStep(secondStep);
    expect(stack.appliedSteer).toEqual(["second"]);
    expect(stack.commands.filter((entry) => entry.method === "turn/steer")).toHaveLength(1);
    // The whole regression: one applied effect, never a second turn.
    expect(stack.commands.filter((entry) => entry.method === "turn/start")).toHaveLength(1);
    expect([...stack.appliedStart, ...stack.appliedSteer]).toEqual(["first", "second"]);

    await running.stream.cancel();
  });

  test("(b2) a successful steer whose turn completes before the ack never starts a second turn", async () => {
    const stack = buildModel({
      steer: async (params, ctx) => {
        stack.appliedSteer.push(textOfInput(params));
        // The host applied the steer and finished the turn before the ack
        // frame was read. The delivery is complete; the cleared active flag
        // must not reopen the start gate for the same message.
        ctx.emit(completed("native-1").method, completed("native-1").params);
        await tick();
        return { status: "accepted" };
      },
    });

    const running = await stack.model.doStream(request([system, first]));
    await tick();

    const secondStep = await outcome(
      stack.model.doStream(request([system, first, working, second])),
    );

    expect(secondStep.status).toBe("resolved");
    expect(stack.appliedSteer).toEqual(["second"]);
    expect(stack.commands.filter((entry) => entry.method === "turn/steer")).toHaveLength(1);
    expect(stack.commands.filter((entry) => entry.method === "turn/start")).toHaveLength(1);
    expect([...stack.appliedStart, ...stack.appliedSteer]).toEqual(["first", "second"]);

    if (secondStep.status === "resolved") await secondStep.value.stream.cancel();
    await running.stream.cancel();
  });

  test("(c1) a hung steer ack ends at the ack deadline", async () => {
    const stack = buildModel({
      ackDeadlineMs: 20,
      steer: (params, ctx) => {
        stack.appliedSteer.push(textOfInput(params));
        ctx.emit(completed("native-1").method, completed("native-1").params);
        // An open transport that never answers: without a bound this parks the
        // step for the life of the connection.
        return new Promise<Record<string, unknown>>(() => {});
      },
    });

    const running = await stack.model.doStream(request([system, first]));
    await tick();

    const startedAt = Date.now();
    const secondStep = await outcome(
      stack.model.doStream(request([system, first, working, second])),
      300,
    );
    const elapsed = Date.now() - startedAt;

    await expectFailedStep(secondStep);
    expect(elapsed).toBeGreaterThanOrEqual(10);
    expect(elapsed).toBeLessThan(300);
    expect(stack.appliedSteer).toEqual(["second"]);
    expect(stack.commands.filter((entry) => entry.method === "turn/start")).toHaveLength(1);

    await running.stream.cancel();
  });

  test("(c2) an aborted steer ack ends at the abort, not the deadline", async () => {
    const stack = buildModel({
      ackDeadlineMs: 60_000,
      steer: () => new Promise<Record<string, unknown>>(() => {}),
    });
    await stack.session.startTurn({
      turnId: "t1",
      message: { content: [{ type: "text", text: "hi" }] },
    });

    const controller = new AbortController();
    const startedAt = Date.now();
    const pending = outcome(
      stack.session.steerTurn(
        { turnId: "t1", message: { content: [{ type: "text", text: "more" }] } },
        controller.signal,
      ),
      400,
    );
    await tick(20);
    controller.abort();
    const settled = await pending;
    const elapsed = Date.now() - startedAt;

    expect(settled.status).toBe("rejected");
    expect(elapsed).toBeLessThan(300);
    expect(stack.commands.filter((entry) => entry.method === "turn/steer")).toHaveLength(1);

    await stack.session.close();
  });

  for (const scenario of [
    { name: "a plain transport error", failure: () => new Error("socket hang up") },
    { name: "an EOF protocol error", failure: () => new ProtocolError("connection closed") },
    { name: "a timeout", failure: () => new Promise<never>(() => {}) },
  ]) {
    test(`(d) no replay after ${scenario.name}`, async () => {
      const stack = buildModel({
        ackDeadlineMs: 20,
        steer: async (params, ctx) => {
          stack.appliedSteer.push(textOfInput(params));
          ctx.emit(completed("native-1").method, completed("native-1").params);
          await tick();
          throw scenario.failure();
        },
      });

      const running = await stack.model.doStream(request([system, first]));
      await tick();
      const secondStep = await outcome(
        stack.model.doStream(request([system, first, working, second])),
        300,
      );

      await expectFailedStep(secondStep);
      // One steer attempt, one applied effect, and no second start: a replay
      // would have to prove the first attempt delivered nothing, and an
      // ambiguous failure proves nothing.
      expect(stack.commands.filter((entry) => entry.method === "turn/steer")).toHaveLength(1);
      expect(stack.commands.filter((entry) => entry.method === "turn/start")).toHaveLength(1);
      expect(stack.appliedSteer).toEqual(["second"]);
      expect([...stack.appliedStart, ...stack.appliedSteer]).toEqual(["first", "second"]);

      await running.stream.cancel();
    });
  }
});

describe("closeCappedTurn ambiguity audit", () => {
  test("an interrupt whose ack is lost steers, never duplicates", async () => {
    const stack = buildModel({
      steer: (params, ctx) => steerSucceeded(textOfInput(params), stack.appliedSteer, ctx),
      interrupt: async () => {
        // The host may have applied the interrupt; the ack is gone. The capped
        // step must fall back to steering, not to a second turn.
        throw new Error("socket hang up");
      },
    });

    const running = await stack.model.doStream(request([system, first]));
    await tick();

    const capped = await outcome(
      stack.model.doStream(
        request([system, first, working, call, result, capInstruction], {
          toolChoice: { type: "none" },
        }),
      ),
    );

    expect(capped.status).toBe("resolved");
    expect(stack.commands.filter((entry) => entry.method === "turn/interrupt")).toHaveLength(1);
    expect(stack.commands.filter((entry) => entry.method === "turn/steer")).toHaveLength(1);
    expect(stack.commands.filter((entry) => entry.method === "turn/start")).toHaveLength(1);
    expect(
      [...stack.appliedStart, ...stack.appliedSteer].filter((text) => text.includes("MAXIMUM STEPS")),
    ).toHaveLength(1);

    if (capped.status === "resolved") await capped.value.stream.cancel();
    await running.stream.cancel();
  });

  test("a hung interrupt ack ends at the ack deadline and steers once", async () => {
    const stack = buildModel({
      ackDeadlineMs: 20,
      steer: (params, ctx) => steerSucceeded(textOfInput(params), stack.appliedSteer, ctx),
      interrupt: () => new Promise<Record<string, unknown>>(() => {}),
    });

    const running = await stack.model.doStream(request([system, first]));
    await tick();

    const startedAt = Date.now();
    const capped = await outcome(
      stack.model.doStream(
        request([system, first, working, call, result, capInstruction], {
          toolChoice: { type: "none" },
        }),
      ),
      400,
    );
    const elapsed = Date.now() - startedAt;

    // Before the bound this parked the capped step for the life of the
    // transport, because `turn/interrupt` has no wire deadline.
    expect(capped.status).toBe("resolved");
    expect(elapsed).toBeLessThan(300);
    expect(stack.commands.filter((entry) => entry.method === "turn/interrupt")).toHaveLength(1);
    expect(stack.commands.filter((entry) => entry.method === "turn/steer")).toHaveLength(1);
    expect(stack.commands.filter((entry) => entry.method === "turn/start")).toHaveLength(1);
    expect(
      [...stack.appliedStart, ...stack.appliedSteer].filter((text) => text.includes("MAXIMUM STEPS")),
    ).toHaveLength(1);

    if (capped.status === "resolved") await capped.value.stream.cancel();
    await running.stream.cancel();
  });
});
