import { describe, expect, test } from "bun:test";
import {
  ACTIVATION_REFUSAL_MIRROR_MS,
  claimActivation,
  type ActivationClaim,
} from "../src/shared.js";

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
