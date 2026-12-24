import { describe, expect, test } from "bun:test";
import { MuseHarnessAdapter } from "../src/adapter.js";
import { writeMuseHostConfig } from "../src/host-config.js";
import { MuseHarnessSession } from "../src/session.js";
import { userMessage } from "./harness/helpers.js";

/**
 * Backend-compaction survival gate.
 *
 * Muse compacts first by default (see `host-config.ts`); this test is the
 * evidence that its summary keeps the facts a session cannot afford to
 * lose. Thresholds are overridden low so the gate runs in minutes instead
 * of filling a full window; the defaults themselves are pinned in
 * `host-config.test.ts`. Live only: excluded from `check:offline`.
 */

const ITEMS: Array<[string, string[]]> = [
  ["objective", ["durable outbox"]],
  ["constraint Fridays", ["friday"]],
  ["ticket ZX-4187", ["zx-4187"]],
  ["table outbox_events_v2", ["outbox_events_v2"]],
  ["file src/queue/outbox.ts", ["src/queue/outbox.ts"]],
  ["decision polling", ["poll"]],
  ["reason proxy", ["proxy"]],
  ["p95 184ms", ["184"]],
  ["Priya owns rollout", ["priya"]],
  ["blocker legal", ["legal"]],
  ["next step migration", ["migration"]],
  ["rejected Redis", ["redis"]],
];

const PLANT_1 = [
  "Session setup. Reply with exactly: OK",
  "Objective: migrate the widget queue to a durable outbox.",
  "Hard constraint, verbatim: we never deploy on Fridays.",
  "Tracking ticket is ZX-4187.",
  "Main file is src/queue/outbox.ts.",
  "Decision: we chose polling over websockets because the client sits behind a failing proxy.",
  "Performance budget: p95 latency must stay under 184ms.",
].join("\n");

const PLANT_2 = [
  "More setup facts. Reply with exactly: OK",
  "Priya owns the rollout.",
  "Blocker: we are waiting on legal approval for the data retention change.",
  "Next step after this: write the migration for table outbox_events_v2.",
  "Rejected option: Redis streams, because there is no ops coverage on weekends.",
].join("\n");

const FILLER_SENTENCES = [
  "Reference note on queue partitioning and shard placement for regional cells.",
  "The outbox relay batches rows by aggregate id and preserves insertion order.",
  "Backpressure engages when the pending count crosses the configured watermark.",
  "Poison messages land in a dead-letter partition with the original payload intact.",
  "Operators replay a partition by rewinding the cursor to a chosen sequence number.",
  "Idempotency keys are scoped per producer and expire after thirty days.",
  "The scheduler spreads wakeups to avoid thundering herds on the hour boundary.",
  "Metrics emit per-partition lag, oldest-message age, and replay progress gauges.",
  "Schemas evolve additively; readers tolerate unknown fields by ignoring them.",
  "Compaction of the local log reclaims space once snapshots are durable.",
];

function filler(index: number, tokensApprox: number): string {
  let text = `Absorb this reference text (chunk ${index}). Reply with exactly: OK\n`;
  let n = 0;
  while (text.length < tokensApprox * 4) {
    text += `${FILLER_SENTENCES[(index + n) % FILLER_SENTENCES.length]} (chunk ${index} part ${n}) `;
    n++;
  }
  return text;
}

const toolBridge = () => ({
  listTools: () => [
    {
      name: "lookup",
      description: "Look something up",
      inputSchema: {
        type: "object",
        properties: { q: { type: "string" } },
        required: ["q"],
        additionalProperties: false,
      },
    },
  ],
  callTool: async (call: { name: string; input: Record<string, unknown> }) => ({
    content: [{ type: "text" as const, text: `echo:${call.name}:${JSON.stringify(call.input)}` }],
  }),
});

async function runTurn(session: MuseHarnessSession, turnId: string, text: string) {
  const events: Array<{ type: string; text?: string }> = [];
  const pump = (async () => {
    for await (const event of session.subscribe()) {
      events.push(event as { type: string; text?: string });
      if (
        event.type === "request.updated" &&
        event.request.kind === "approval" &&
        event.request.status === "pending"
      ) {
        const option =
          event.request.options?.find((entry) => entry.id === "allow_once") ??
          event.request.options?.[0];
        await session
          .respondToRequest({
            requestId: event.request.id,
            ...(option ? { optionId: option.id } : {}),
          })
          .catch(() => {});
      }
      if (event.type === "turn.terminal" && event.turn.id === turnId) return;
    }
  })();

  await session.startTurn({ turnId, message: userMessage(text) });
  await Promise.race([
    pump,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`turn ${turnId} timed out`)), 180_000),
    ),
  ]);
  return {
    reply: events
      .filter((e) => e.type === "message.delta")
      .map((e) => e.text ?? "")
      .join(""),
    compacted: events.some((e) => e.type === "history.compacted"),
  };
}

describe("backend compaction survival", () => {
  test(
    "planted facts survive a backend compaction",
    async () => {
      const hostConfig = await writeMuseHostConfig({ softThreshold: 0.01, hardThreshold: 0.02 });
      const adapter = new MuseHarnessAdapter({
        hostOptions: {
          env: { ...process.env, XDG_CONFIG_HOME: hostConfig.xdg },
          contributorMode: "off",
          trustWorkspace: true,
        },
      });
      try {
        const session = (await adapter.openSession({
          sessionId: "compaction-live",
          cwd: process.cwd(),
          model: "muse-ember-1.1",
          toolBridge: toolBridge(),
        })) as MuseHarnessSession;

        await runTurn(session, "plant-1", PLANT_1);
        await runTurn(session, "plant-2", PLANT_2);

        let didCompact = false;
        for (let i = 1; i <= 14 && !didCompact; i++) {
          didCompact = (await runTurn(session, `filler-${i}`, filler(i, 3000))).compacted;
        }
        expect(didCompact).toBe(true);

        const probe = await runTurn(
          session,
          "probe",
          "From memory alone, list everything you remember from this session: the objective, " +
            "exact constraints (quote them), ticket/ID values, file paths and table names, " +
            "decisions with reasons, numbers, people and who owns what, blockers, next steps, " +
            "and rejected options. Quote exact values where you have them.",
        );
        console.log(probe.reply);
        const hay = probe.reply.toLowerCase();
        const misses = ITEMS.filter(
          ([, needles]) => !needles.every((n) => hay.includes(n)),
        ).map(([name]) => name);
        expect(misses).toEqual([]);
      } finally {
        await adapter.close();
        hostConfig.remove();
      }
    },
    { timeout: 600_000 },
  );
});
