import { describe, expect, test } from "bun:test";
import type { SpawnedMspConnection } from "@muse-code/sdk";
import {
  hasSchemaDrift,
  hostFactsFrom,
  schemaDriftWarning,
  strictHostRefusal,
  strictHostRequested,
  type HostFacts,
} from "../src/host-facts.js";

type InitializeResult = SpawnedMspConnection["initializeResult"];

const PINNED = "sha256:b7fb9137267a";

function served(overrides: Record<string, unknown> = {}): InitializeResult {
  return {
    experimentalApi: true,
    grantedCapabilities: ["sessionMcp"],
    museHome: "/home/tester/.muse",
    platformFamily: "unix",
    platformOs: "linux",
    schema: { version: 1, fingerprint: PINNED },
    serverInfo: { name: "muse", version: "1.4.24" },
    sessionDurability: "durable",
    userAgent: "muse/1.4.24",
    ...overrides,
  } as unknown as InitializeResult;
}

const additive = {
  kind: "schemaFingerprintMismatch" as const,
  tier: "additive" as const,
  pinned: PINNED,
  served: "sha256:add11",
  pinnedEpoch: 1,
  servedEpoch: 1,
  message: "additive schema advance",
};

const breaking = {
  kind: "schemaFingerprintMismatch" as const,
  tier: "declaredBreaking" as const,
  pinned: PINNED,
  served: "sha256:break1",
  pinnedEpoch: 1,
  servedEpoch: 2,
  message: "breaking schema advance",
};

const same: HostFacts = hostFactsFrom(served());
const minor: HostFacts = hostFactsFrom(served(), additive);
const major: HostFacts = hostFactsFrom(served(), breaking);
const unknown: HostFacts = hostFactsFrom(served({ schema: undefined }));

describe("schema gate", () => {
  test("an exact fingerprint is the only silent case", () => {
    expect(hasSchemaDrift(same)).toBe(false);
    expect(strictHostRefusal(same)).toBeNull();
  });

  test("a served schema with no fingerprint is unknown and refuses", () => {
    expect(unknown.schemaFingerprint).toBeNull();
    expect(strictHostRefusal(unknown)).toBe("the host served no schema fingerprint to pin");
  });

  test("an additive mismatch warns and, under strict, still starts", () => {
    expect(hasSchemaDrift(minor)).toBe(true);
    expect(schemaDriftWarning(minor)).toContain("differs from the SDK pin");
    expect(strictHostRefusal(minor)).toBeNull();
  });

  test("a declared-breaking mismatch says so instead of reusing the additive line", () => {
    expect(hasSchemaDrift(major)).toBe(true);
    expect(schemaDriftWarning(major)).toContain("breaking");
    expect(schemaDriftWarning(major)).not.toBe(schemaDriftWarning(minor));
    expect(strictHostRefusal(major)).toContain("breaking");
    expect(strictHostRefusal(major)).toContain("sha256:break1");
  });

  test("no handshake or no bridge grant refuses under strict", () => {
    expect(strictHostRefusal(undefined)).toBe("the Muse host did not complete its handshake");
    const denied = hostFactsFrom(served({ grantedCapabilities: [] }));
    expect(strictHostRefusal(denied)).toBe("the host did not grant sessionMcp");
  });

  test("strict is opt-in on exactly `1`, so warn stays the default", () => {
    expect(strictHostRequested({} as NodeJS.ProcessEnv)).toBe(false);
    expect(strictHostRequested({ MUSE_STRICT_HOST: "0" } as NodeJS.ProcessEnv)).toBe(false);
    expect(strictHostRequested({ MUSE_STRICT_HOST: "true" } as NodeJS.ProcessEnv)).toBe(false);
    expect(strictHostRequested({ MUSE_STRICT_HOST: "1" } as NodeJS.ProcessEnv)).toBe(true);
  });
});

/**
 * The enumerated strict decision table: every reachable combination of
 * handshake presence × served fingerprint × SDK warning tier × bridge grant,
 * with the expected refusal written out per row rather than derived from the
 * implementation. Priority (host-facts.ts): no handshake → no fingerprint →
 * declared-breaking tier → withheld bridge → start. The 12 rows with a
 * handshake are the full present-facts cross-product (2×3×2); the first row
 * is the no-handshake state, where the other dimensions do not exist.
 */
describe("the strict decision table (12 present-facts states + no handshake)", () => {
  const FINGERPRINT = served();
  const NO_FINGERPRINT = served({ schema: undefined });
  const DENIED = served({ grantedCapabilities: [] });
  const DENIED_NO_FINGERPRINT = served({ schema: undefined, grantedCapabilities: [] });

  const HANDSHAKE_REFUSAL = "the Muse host did not complete its handshake";
  const NO_FINGERPRINT_REFUSAL = "the host served no schema fingerprint to pin";
  const BREAKING_REFUSAL = "the host declares a breaking schema change (sha256:break1)";
  const DENIED_REFUSAL = "the host did not grant sessionMcp";

  const rows: Array<{
    label: string;
    facts: HostFacts | undefined;
    refusal: string | null;
    drift: boolean | null;
  }> = [
    { label: "no handshake", facts: undefined, refusal: HANDSHAKE_REFUSAL, drift: null },
    { label: "pin, no warning, granted", facts: hostFactsFrom(FINGERPRINT), refusal: null, drift: false },
    { label: "pin, additive, granted", facts: hostFactsFrom(FINGERPRINT, additive), refusal: null, drift: true },
    { label: "pin, breaking, granted", facts: hostFactsFrom(FINGERPRINT, breaking), refusal: BREAKING_REFUSAL, drift: true },
    { label: "pin, no warning, denied", facts: hostFactsFrom(DENIED), refusal: DENIED_REFUSAL, drift: false },
    { label: "pin, additive, denied", facts: hostFactsFrom(DENIED, additive), refusal: DENIED_REFUSAL, drift: true },
    { label: "pin, breaking, denied", facts: hostFactsFrom(DENIED, breaking), refusal: BREAKING_REFUSAL, drift: true },
    { label: "no fingerprint, no warning, granted", facts: hostFactsFrom(NO_FINGERPRINT), refusal: NO_FINGERPRINT_REFUSAL, drift: false },
    { label: "no fingerprint, additive, granted", facts: hostFactsFrom(NO_FINGERPRINT, additive), refusal: NO_FINGERPRINT_REFUSAL, drift: true },
    { label: "no fingerprint, breaking, granted", facts: hostFactsFrom(NO_FINGERPRINT, breaking), refusal: NO_FINGERPRINT_REFUSAL, drift: true },
    { label: "no fingerprint, no warning, denied", facts: hostFactsFrom(DENIED_NO_FINGERPRINT), refusal: NO_FINGERPRINT_REFUSAL, drift: false },
    { label: "no fingerprint, additive, denied", facts: hostFactsFrom(DENIED_NO_FINGERPRINT, additive), refusal: NO_FINGERPRINT_REFUSAL, drift: true },
    { label: "no fingerprint, breaking, denied", facts: hostFactsFrom(DENIED_NO_FINGERPRINT, breaking), refusal: NO_FINGERPRINT_REFUSAL, drift: true },
  ];

  test("every row refuses or starts exactly as tabled", () => {
    expect(rows).toHaveLength(13);
    for (const row of rows) {
      expect(strictHostRefusal(row.facts), row.label).toBe(row.refusal);
      if (row.facts !== undefined && row.drift !== null) {
        expect(hasSchemaDrift(row.facts), row.label).toBe(row.drift);
      }
    }
  });

  test("the table covers the full cross-product exactly once", () => {
    const present = rows.filter((row) => row.facts !== undefined);
    expect(present).toHaveLength(12);
    const keys = present.map((row) => {
      const facts = row.facts as HostFacts;
      const fingerprint = facts.schemaFingerprint === null ? "none" : "pinned";
      const tier = facts.fingerprintWarning?.tier ?? "none";
      const grant = facts.grantedCapabilities.includes("sessionMcp") ? "granted" : "denied";
      return `${fingerprint}/${tier}/${grant}`;
    });
    expect(new Set(keys).size).toBe(12);
    for (const fingerprint of ["pinned", "none"]) {
      for (const tier of ["none", "additive", "declaredBreaking"]) {
        for (const grant of ["granted", "denied"]) {
          expect(keys).toContain(`${fingerprint}/${tier}/${grant}`);
        }
      }
    }
  });
});
