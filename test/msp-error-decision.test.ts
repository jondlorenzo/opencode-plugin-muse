import { describe, expect, test } from "bun:test";
import type { LanguageModelV3CallOptions } from "@ai-sdk/provider";
import { MspError } from "@muse-code/sdk";
import { MuseHarnessAdapter } from "../src/adapter.js";
import type { MuseNotification } from "../src/host.js";
import { HEADERS, MuseLanguageModel } from "../src/language-model.js";
import { isProvenUnsentSteerError } from "../src/msp-error-decision.js";
import { MuseHarnessSession, type SessionHost } from "../src/session.js";
import { MuseSessionRegistry } from "../src/session-registry.js";

/**
 * Exhaustive OFFLINE matrix for the MspError fall-through rule.
 *
 * Everything here is a constructed error object and a fake in-process
 * connection: no provider, no network, no host process, no credentials.
 * The matrix asserts the pure decision independently of the SDK, then the
 * integration section drives the real session/language seam with the same
 * shapes and counts applied effects, not just calls.
 */

const TRACKED_ID = "cmd-steer-under-test";

const codes = [-32030, -32001, -32031, -32603, -32011] as const;
const kinds: Record<number, string> = {
  "-32030": "commandRejected",
  "-32001": "overloaded",
  "-32031": "backpressured",
  "-32603": "internal",
  "-32011": "notFound",
};
const reasons = [undefined, "turn_not_running"] as const;
const stopRefusals = [undefined, "control_outcome_uncertain"] as const;
const ids = [
  { label: "match", value: TRACKED_ID },
  { label: "missing", value: undefined },
  { label: "different", value: "cmd-other" },
] as const;

function shape(
  code: number,
  kind: string,
  data: Record<string, unknown> | undefined,
): unknown {
  return { code, kind, data, message: "refused" };
}

describe("pure allowlist decision (offline matrix)", () => {
  test("60-case cross product: only -32030 + commandRejected + matching id + no uncertainty field", () => {
    let checked = 0;
    for (const code of codes) {
      for (const reason of reasons) {
        for (const stopRefusal of stopRefusals) {
          for (const id of ids) {
            const data: Record<string, unknown> = { kind: kinds[code] };
            if (reason !== undefined) data.reason = reason;
            if (stopRefusal !== undefined) data.stopRefusal = stopRefusal;
            if (id.value !== undefined) data.commandId = id.value;

            const expected =
              code === -32030 &&
              reason === undefined &&
              stopRefusal === undefined &&
              id.label === "match";

            expect(
              isProvenUnsentSteerError(
                shape(code, kinds[code] ?? "unknown", data),
                TRACKED_ID,
              ),
            ).toBe(expected);
            checked += 1;
          }
        }
      }
    }
    expect(checked).toBe(60);
  });

  test("shape guards fail closed: wrong kind, no data, non-object, empty tracked id", () => {
    expect(
      isProvenUnsentSteerError(
        shape(-32030, "internal", { kind: "internal", commandId: TRACKED_ID }),
        TRACKED_ID,
      ),
    ).toBe(false);
    expect(isProvenUnsentSteerError(shape(-32030, "commandRejected", undefined), TRACKED_ID)).toBe(
      false,
    );
    expect(isProvenUnsentSteerError("commandRejected", TRACKED_ID)).toBe(false);
    expect(isProvenUnsentSteerError(null, TRACKED_ID)).toBe(false);
    expect(
      isProvenUnsentSteerError(
        shape(-32030, "commandRejected", { commandId: TRACKED_ID }),
        "",
      ),
    ).toBe(false);
  });

  test("a real SDK MspError with the allowlisted shape is accepted", () => {
    const error = new MspError({
      code: -32030,
      message: "turn is not running",
      data: { kind: "commandRejected", commandId: TRACKED_ID },
    });
    expect(isProvenUnsentSteerError(error, TRACKED_ID)).toBe(true);
  });
});

// --------------------------------------------------------------- integration

interface RecordedCommand {
  method: string;
  params: Record<string, unknown>;
  commandId?: string;
}

interface Ctx {
  emit: (method: string, params: Record<string, unknown>) => void;
}

interface HostOptions {
  steer: (
    params: Record<string, unknown>,
    ctx: Ctx,
    commandId: string | undefined,
  ) => Promise<Record<string, unknown>>;
  start?: (params: Record<string, unknown>, ordinal: number) => Record<string, unknown>;
}

interface Stack {
  model: MuseLanguageModel;
  session: MuseHarnessSession;
  commands: RecordedCommand[];
  /** Text the host actually applied from a steer. */
  appliedSteer: string[];
  /** Text submitted through turn/start (whether or not the host ran it). */
  startTexts: string[];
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

function buildStack(cfg: HostOptions): Stack {
  const commands: RecordedCommand[] = [];
  const appliedSteer: string[] = [];
  const startTexts: string[] = [];
  let counter = 0;
  let starts = 0;
  let session: MuseHarnessSession | undefined;
  const ctx: Ctx = {
    emit: (method, params) => {
      session?.handleNotification({ method, params } as MuseNotification);
    },
  };
  const host: SessionHost = {
    connection: {
      mintCommandId: () => `cmd-${counter++}`,
      command: (method, params, callOptions) => {
        commands.push({
          method,
          params,
          ...(callOptions?.commandId === undefined ? {} : { commandId: callOptions.commandId }),
        });
        if (method === "turn/start") {
          const ordinal = (starts += 1);
          startTexts.push(textOfInput(params));
          return Promise.resolve(
            cfg.start?.(params, ordinal) ?? { turnId: `native-${ordinal}` },
          );
        }
        if (method === "turn/steer") return cfg.steer(params, ctx, callOptions?.commandId);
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
  return { model, session, commands, appliedSteer, startTexts };
}

function request(prompt: unknown[]): LanguageModelV3CallOptions {
  return {
    prompt,
    tools: [{ type: "function", name: "lookup", inputSchema: { type: "object" } }],
    headers: {
      [HEADERS.kind]: "primary",
      [HEADERS.session]: "oc",
      [HEADERS.directory]: "/tmp",
    },
  } as unknown as LanguageModelV3CallOptions;
}

const system = { role: "system", content: "sys" };
const first = { role: "user", content: [{ type: "text", text: "first" }] };
const working = { role: "assistant", content: [{ type: "text", text: "working" }] };
const second = { role: "user", content: [{ type: "text", text: "second" }] };
const tick = (ms = 5): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Outcome<T> =
  | { status: "resolved"; value: T }
  | { status: "rejected"; error: unknown }
  | { status: "timeout" };

async function outcome<T>(work: Promise<T>, ms = 500): Promise<Outcome<T>> {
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

async function runTwoSteps(stack: Stack) {
  const running = await stack.model.doStream(request([system, first]));
  await tick();
  const next = await outcome(stack.model.doStream(request([system, first, working, second])));
  await running.stream.cancel();
  return next;
}

async function failureText(next: Awaited<ReturnType<typeof runTwoSteps>>) {
  if (next.status !== "resolved") throw new Error(`No terminal notice: ${next.status}`);
  const parts = await Array.fromAsync(next.value.stream);
  expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: { unified: "error" } });
  expect(parts.some(part => part.type === "tool-call")).toBe(false);
  return parts.map(part => part.type === "text-delta" ? part.delta : "").join("");
}

function completed(): Record<string, unknown> {
  return { sessionId: "native", turnId: "native-1", terminal: "completed" };
}

/** The only shape the allowlist admits, thrown with the real steer command id. */
function allowlistedRefusal(commandId: string | undefined): MspError {
  return new MspError({
    code: -32030,
    message: "turn is not running",
    data: { kind: "commandRejected", commandId },
  });
}

describe("provider submission failures", () => {
  test("a refusal on replay cannot prove the original start was unsent", async () => {
    const stack = buildStack({
      steer: async () => ({}),
      start: (_, ordinal) => {
        if (ordinal === 1) throw new Error("lost reply");
        throw new MspError({ code: -32031, message: "busy", data: { kind: "backpressured" } });
      },
    });
    const result = await outcome(stack.model.doStream(request([system, first])));
    expect(await failureText(result)).toInclude("may have run");
    expect(stack.commands.filter(c => c.method === "turn/start").map(c => c.commandId)).toEqual(["cmd-0", "cmd-0"]);
    expect(stack.commands.filter(c => c.method === "session/leave")).toHaveLength(1);
  });

  test("a definitive refusal ends the step without exposing the command payload", async () => {
    const stack = buildStack({
      steer: async () => ({}),
      start: () => {
        throw new MspError({ code: -32031, message: "secret-canary", data: { kind: "backpressured", retryable: false } });
      },
    });
    const result = await outcome(stack.model.doStream(request([system, first])));
    const text = await failureText(result);
    expect(text).toContain("-32031");
    expect(text).not.toContain("secret-canary");
    expect(stack.startTexts).toHaveLength(1);
    await stack.session.close();
  });
});

describe("steer failure at the real seam (offline fake transport)", () => {
  test("allowlisted refusal falls through once, with ifBusy: steer on the fallback start", async () => {
    const stack = buildStack({
      steer: async (_params, ctx, commandId) => {
        ctx.emit("turn/completed", completed());
        await tick();
        throw allowlistedRefusal(commandId);
      },
    });

    const next = await runTwoSteps(stack);

    expect(next.status).toBe("resolved");
    if (next.status === "resolved") await next.value.stream.cancel();
    expect(stack.commands.filter((entry) => entry.method === "turn/steer")).toHaveLength(1);
    const starts = stack.commands.filter((entry) => entry.method === "turn/start");
    expect(starts).toHaveLength(2);
    expect(starts[1]?.params.ifBusy).toBe("steer");
    expect(stack.startTexts.filter((text) => text === "second")).toHaveLength(1);
    expect(stack.appliedSteer).toEqual([]);
  });

  const failingCases: Array<{ name: string; notice?: string; make: (commandId: string | undefined) => unknown }> = [
    {
      name: "reason present",
      make: (commandId) =>
        new MspError({
          code: -32030,
          message: "refused",
          data: { kind: "commandRejected", commandId, reason: "turn_not_running" },
        }),
    },
    {
      name: "stopRefusal present",
      make: (commandId) =>
        new MspError({
          code: -32030,
          message: "refused",
          data: { kind: "commandRejected", commandId, stopRefusal: "control_outcome_uncertain" },
        }),
    },
    {
      name: "commandId missing",
      make: () =>
        new MspError({ code: -32030, message: "refused", data: { kind: "commandRejected" } }),
    },
    {
      name: "commandId different",
      make: () =>
        new MspError({
          code: -32030,
          message: "refused",
          data: { kind: "commandRejected", commandId: "cmd-not-ours" },
        }),
    },
    {
      name: "code -32001",
      notice: "busy (-32001)",
      make: () =>
        new MspError({ code: -32001, message: "refused", data: { kind: "overloaded" } }),
    },
    {
      name: "code -32031",
      notice: "busy (-32031)",
      make: () =>
        new MspError({ code: -32031, message: "refused", data: { kind: "backpressured" } }),
    },
    {
      name: "code -32603",
      make: () =>
        new MspError({ code: -32603, message: "refused", data: { kind: "internal" } }),
    },
    {
      name: "code -32011",
      make: () =>
        new MspError({ code: -32011, message: "refused", data: { kind: "notFound" } }),
    },
  ];

  for (const failing of failingCases) {
    test(`${failing.name} fails closed: no second turn and no replay`, async () => {
      const stack = buildStack({
        steer: async (_params, ctx, commandId) => {
          ctx.emit("turn/completed", completed());
          await tick();
          throw failing.make(commandId);
        },
      });

      const next = await runTwoSteps(stack);

      expect(await failureText(next)).toContain(failing.notice ?? "could not confirm");
      expect(stack.commands.filter((entry) => entry.method === "turn/steer")).toHaveLength(1);
      expect(stack.commands.filter((entry) => entry.method === "turn/start")).toHaveLength(1);
      expect(stack.startTexts.filter((text) => text === "second")).toHaveLength(0);
      expect(stack.appliedSteer).toEqual([]);
    });
  }

  test("stale host: applied steer plus uncertain -32030 never delivers a second turn", async () => {
    const stack = buildStack({
      steer: async (params, ctx, commandId) => {
        stack.appliedSteer.push(textOfInput(params));
        // The host applied the text and finished the turn, then answered with
        // the settled code but an uncertainty field. That shape is a veto.
        ctx.emit("turn/completed", completed());
        await tick();
        throw new MspError({
          code: -32030,
          message: "refused",
          data: {
            kind: "commandRejected",
            commandId,
            stopRefusal: "control_outcome_uncertain",
          },
        });
      },
    });

    const next = await runTwoSteps(stack);

    expect(await failureText(next)).toContain("could not confirm");
    expect(stack.appliedSteer).toEqual(["second"]);
    expect(stack.commands.filter((entry) => entry.method === "turn/start")).toHaveLength(1);
    expect(stack.startTexts.filter((text) => text === "second")).toHaveLength(0);
  });

  test("a queued fall-through ack is a failure, never a silent second turn or a retry", async () => {
    const stack = buildStack({
      steer: async (_params, ctx, commandId) => {
        ctx.emit("turn/completed", completed());
        await tick();
        throw allowlistedRefusal(commandId);
      },
      start: (_params, ordinal) =>
        ordinal === 2
          ? { disposition: "queued", startedNewTurn: false, turnId: "native-later" }
          : { turnId: `native-${ordinal}` },
    });

    const next = await runTwoSteps(stack);

    expect(await failureText(next)).toMatch(/queued this input after a proven-unsent steer/);
    // Two start submits: the first turn and the single fall-through. No retry.
    expect(stack.commands.filter((entry) => entry.method === "turn/start")).toHaveLength(2);
    expect(stack.startTexts.filter((text) => text === "second")).toHaveLength(1);
  });
});
