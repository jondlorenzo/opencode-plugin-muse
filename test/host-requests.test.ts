import { describe, expect, test } from "bun:test";
import { Connection, MspError } from "@muse-code/sdk";
import { PassThrough } from "node:stream";
import { HostAdmission } from "../src/admission.js";
import { answerServerRequest, commandOptions, sendTurn, type MuseNotification, type NotificationSink } from "../src/host.js";

describe("per-host admission", () => {
  test("ready turns borrow slots while setup and cleanup keep FIFO order", async () => {
    const gate = new HostAdmission();
    const signal = new AbortController().signal;
    const first = Promise.withResolvers<void>();
    const order: string[] = [];
    const run = (lane: "session" | "turn", id: string, wait?: Promise<void>) =>
      gate.run(lane, signal, async () => { order.push(id); await wait; });
    const a = run("session", "open", first.promise);
    const b = run("session", "resume", first.promise);
    const c = run("session", "leave");
    await run("turn", "ready");
    expect(order).toEqual(["open", "resume", "ready"]);
    const d = run("session", "new");
    first.resolve();
    await Promise.all([a, b, c, d]);
    expect(order.slice(-2)).toEqual(["leave", "new"]);
    const held = Promise.withResolvers<void>();
    const turns = ["a", "b", "c"].map(id => run("turn", id, held.promise));
    expect(order.slice(-3)).toEqual(["a", "b", "c"]);
    held.resolve();
    await Promise.all(turns);
  });

  test("overflow rejects before dispatch; cancellation removes every waiter, including a just-granted one", async () => {
    const gate = new HostAdmission("1");
    const held = Promise.withResolvers<void>();
    const owner = gate.run("session", new AbortController().signal, () => held.promise);
    let sends = 0;
    const controllers = Array.from({ length: 64 }, () => new AbortController());
    const queued = controllers.map(ctrl => gate.run("turn", ctrl.signal, async () => ++sends));
    const results = Promise.allSettled(queued);
    await expect(gate.run("turn", controllers[0]!.signal, async () => ++sends)).rejects.toThrow("queue full");
    for (const ctrl of controllers) ctrl.abort();
    const last = new AbortController();
    const pending = gate.run("turn", last.signal, async () => ++sends);
    held.resolve();
    await Promise.resolve();
    last.abort();
    await owner;
    await expect(pending).rejects.toThrow();
    expect((await results).every(r => r.status === "rejected")).toBe(true);
    expect(sends).toBe(0);
    await gate.run("turn", new AbortController().signal, async () => ++sends);
    expect(sends).toBe(1);
  });

  test("retry delay preserves a typed refusal if the caller cancels during backoff", async () => {
    const ctrl = new AbortController();
    const gate = new HostAdmission("16");
    const error = new MspError({ code: -32031, message: "busy", data: { kind: "backpressured", capacity: 1 } });
    const delay = commandOptions("id", ctrl.signal, gate).retryDelay(1, error);
    ctrl.abort();
    await expect(delay).rejects.toBe(error);
    const held = Promise.withResolvers<void>();
    const signal = new AbortController().signal;
    const owner = gate.run("session", signal, () => held.promise);
    let sent = false;
    const other = gate.run("turn", signal, async () => { sent = true; });
    expect(sent).toBe(false);
    held.resolve();
    await Promise.all([owner, other]);
    expect(sent).toBe(true);
  });

  test.each(["turn/start", "turn/steer"] as const)("SDK drops cancelled %s behind a stalled write", async method => {
    const incoming = new PassThrough({ encoding: "utf8" });
    const release = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
    const writes: string[] = [];
    const connection = new Connection({
      incoming,
      async write(line) {
        writes.push(JSON.parse(line).method);
        entered.resolve();
        await release.promise;
      },
    });
    const ctrl = new AbortController();
    try {
      connection.notify("test/slow", {});
      await entered.promise;
      const submissions: boolean[] = [];
      const call = sendTurn(connection, method, {}, connection.mintCommandId(), ctrl.signal,
        undefined, possible => submissions.push(possible));
      ctrl.abort(new Error("cancelled before submission"));
      release.resolve();
      await expect(call).rejects.toThrow("cancelled before submission");
      expect(writes).toEqual(["test/slow"]);
      expect(submissions).toEqual([]);
    } finally {
      release.resolve();
      await connection.close();
      incoming.end();
    }
  });

  test.each([
    [-32031, "backpressured", undefined, 3],
    [-32001, "overloaded", true, 3],
    [-32031, "backpressured", false, 1],
    [-32001, "backpressured", true, 1],
    [429, "quota", true, 1],
  ] as const)("SDK owns retries for %i %s (retryable %s)", async (code, kind, retryable, count) => {
    const incoming = new PassThrough({ encoding: "utf8" });
    const attempts: unknown[] = [];
    const connection = new Connection({
      incoming,
      async write(line) {
        const { id, params } = JSON.parse(line);
        attempts.push(params);
        const error = { code, message: "backpressured", data: { kind, retryable } };
        incoming.write(JSON.stringify({ jsonrpc: "2.0", id, error }) + "\n");
      },
    });
    try {
      const id = connection.mintCommandId();
      await expect(sendTurn(connection, "turn/start", { input: "same" }, id, new AbortController().signal))
        .rejects.toMatchObject({ code, kind });
      expect(attempts).toEqual(Array(count).fill({ input: "same", commandId: id }));
    } finally {
      await connection.close();
      incoming.end();
    }
  });
});

function sinkFor(sessionId: string): { sink: NotificationSink; seen: MuseNotification[] } {
  const seen: MuseNotification[] = [];
  return {
    seen,
    sink: { sessionId, handleNotification: (notification) => seen.push(notification) },
  };
}

describe("MSP server requests", () => {
  test("an approval request is routed as approval/requested and acknowledged", () => {
    const { sink, seen } = sinkFor("native");
    const params = {
      sessionId: "native",
      approvalId: "ap1",
      turnId: "t1",
      availableChoices: [{ choiceId: "allow", label: "Allow" }],
    };
    const receipt = answerServerRequest({ method: "approval/request", params }, (id) =>
      id === "native" ? sink : undefined,
    );
    expect(receipt).toEqual({});
    expect(seen).toEqual([{ method: "approval/requested", params }]);
  });

  test("a user-input request is routed as userInput/requested", () => {
    const { sink, seen } = sinkFor("native");
    const params = { sessionId: "native", userInputId: "ui1", questions: [] };
    const receipt = answerServerRequest({ method: "userInput/request", params }, (id) =>
      id === "native" ? sink : undefined,
    );
    expect(receipt).toEqual({});
    expect(seen).toEqual([{ method: "userInput/requested", params }]);
  });

  test("an unknown method is refused with -32601 instead of acknowledged", () => {
    let thrown: unknown;
    try {
      answerServerRequest({ method: "session/fork", params: { sessionId: "native" } }, () => undefined);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(MspError);
    expect((thrown as MspError).code).toBe(-32601);
  });

  test("a request for an unregistered session is refused", () => {
    const { sink, seen } = sinkFor("native");
    expect(() =>
      answerServerRequest(
        { method: "approval/request", params: { sessionId: "other", approvalId: "ap1" } },
        (id) => (id === "native" ? sink : undefined),
      ),
    ).toThrow(/-32601|method not found/);
    expect(seen).toEqual([]);
  });
});
