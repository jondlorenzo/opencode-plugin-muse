/**
 * Process-wide plugin activation claim, for runtime double-load detection.
 *
 * OpenCode loads every `plugins` entry that names this package — a package
 * entry and a local directory, or the same entry twice — and each load runs
 * `setup`. The second registration used to mask the first's verdicts: a
 * strict-host or containment refusal in one copy left the other copy's
 * provider live, so the session started anyway. The claim lives on
 * `globalThis` because two copies of the
 * plugin (npm build, checkout source) are separate modules in one process,
 * and only the process-global survives that split. The first `setup` claims
 * the name (one server claim per Location, one for the TUI); a later
 * claim in that scope is a duplicate that waits for the first
 * copy's outcome and mirrors it: `active` suppresses the second
 * registration entirely, a refusal re-throws instead of starting unguarded.
 *
 * The claim only binds copies using the same key. An older copy
 * cannot be suppressed from outside; the doctor's duplicate-entry warning
 * is the config-level half of the same defence.
 *
 * A refusal is mirrored only briefly: a duplicate load is part of the same
 * host startup burst, while a genuine reload after the operator fixes the
 * cause (env, config, rebuild) must be allowed to try again. Cleanup of an
 * active claim releases it immediately, so hot reloads re-claim cleanly.
 */
export const PLUGIN_ID = "opencode-muse";
export type ActivationOutcome = "active" | { readonly refused: string };

// Public notice helpers also work in a TypeScript project without @types/node.
export type Environment = Readonly<Record<string, string | undefined>>;

export type ActivationClaim =
  | {
      readonly kind: "primary";
      readonly settle: (outcome: ActivationOutcome) => void;
      readonly release: () => void;
    }
  | { readonly kind: "duplicate"; readonly outcome: Promise<ActivationOutcome> };

/** How long a refusal is mirrored to a duplicate load before a retry may claim. */
export const ACTIVATION_REFUSAL_MIRROR_MS = 2_000;

export function claimLocation(directory: string): ActivationClaim {
  return claimActivation(`server:${directory}`);
}

interface ActivationSlot {
  readonly token: symbol;
  state: "pending" | "active" | "refused";
  settledAtMs: number;
  readonly promise: Promise<ActivationOutcome>;
  readonly resolve: (outcome: ActivationOutcome) => void;
}

const ACTIVATION_KEY = "__opencodeMuseActivations__";

function activationSlots(): Map<string, ActivationSlot> {
  const record = globalThis as Record<string, unknown>;
  const existing = record[ACTIVATION_KEY];
  if (existing instanceof Map) return existing as Map<string, ActivationSlot>;
  const created = new Map<string, ActivationSlot>();
  record[ACTIVATION_KEY] = created;
  return created;
}

export function claimActivation(
  name: string,
  now: () => number = Date.now,
): ActivationClaim {
  const slots = activationSlots();
  const existing = slots.get(name);
  if (existing !== undefined) {
    const expired =
      existing.state === "refused" && now() - existing.settledAtMs > ACTIVATION_REFUSAL_MIRROR_MS;
    if (!expired) return { kind: "duplicate", outcome: existing.promise };
    slots.delete(name);
  }
  const token = Symbol(name);
  let resolveSlot!: (outcome: ActivationOutcome) => void;
  const promise = new Promise<ActivationOutcome>((resolve) => {
    resolveSlot = resolve;
  });
  const slot: ActivationSlot = {
    token,
    state: "pending",
    settledAtMs: 0,
    promise,
    resolve: resolveSlot,
  };
  slots.set(name, slot);
  return {
    kind: "primary",
    settle: (outcome) => {
      if (slot.state !== "pending") return;
      slot.state = outcome === "active" ? "active" : "refused";
      slot.settledAtMs = now();
      resolveSlot(outcome);
      if (outcome !== "active") {
        // Failed Locations may never load again. Bound the lifetime of their entries.
        const timer = setTimeout(() => {
          if (slots.get(name) === slot) slots.delete(name);
        }, ACTIVATION_REFUSAL_MIRROR_MS);
        timer.unref?.();
      }
    },
    release: () => {
      if (slots.get(name)?.token === token) slots.delete(name);
    },
  };
}

/**
 * The text of an opencode content array: plain string parts and `type: "text"`
 * parts, concatenated in order. Non-text parts (files, images) contribute
 * nothing; callers that need them read them separately.
 */
export function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    if (typeof part !== "object" || part === null) continue;
    if ((part as { type?: unknown }).type === "text") {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("");
}
