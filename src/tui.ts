/**
 * The TUI half of the out-of-band notices: the allowance warning and the
 * context-integrity toast.
 *
 * A package's `./tui` part loads with its server part — "One entry loads every
 * part" — so this file needs no install step beyond the plugin the user already
 * added. The server half cannot publish a toast (its `Context` is
 * subscribe-only, and v1's `client.tui.publish` has no v2 equivalent), so it
 * writes a notice beside the ledger and this part shows it.
 *
 * The notices are polled rather than pushed: the only channel between the
 * halves is the state directory, and a five-second read of one small file is
 * cheaper than a protocol the package does not have. A shown allowance notice
 * is removed, so a TUI restart does not repeat a warning the person has already
 * read; the context toast slot is removed after a successful show, while the
 * persistent context notice stays as the record.
 *
 * The part is a plain object typed by the vendor's `Definition`, not a call to
 * `Plugin.define`: that helper is the identity function, and importing the
 * package's runtime pulls in `solid-js`, which is a peer of the TUI and not a
 * dependency here. The type import is erased, so this file stays loadable in a
 * plain bun process.
 */
import type { Plugin } from "@opencode/plugin/tui";
import {
  clearAllowanceNotice,
  isExpiredNotice,
  readAllowanceNotice,
  type AllowanceNotice,
} from "./allowance.js";
import {
  clearContextToastNotice,
  readContextToastNotice,
  type ContextToastNotice,
} from "./context-notice.js";
import { claimActivation } from "./shared.js";

/** The id the TUI half registers under. */
export const TUI_PLUGIN_ID = "opencode-muse";

/** How often the notice file is read while the TUI is open. */
export const NOTICE_POLL_MS = 5_000;

/** The smallest surface this part needs, so a test can stand in for the TUI. */
export interface ToastSurface {
  readonly ui: {
    readonly toast: {
      show(options: {
        readonly title?: string;
        readonly message: string;
        readonly variant?: "info" | "success" | "warning" | "error";
        readonly duration?: number;
      }): void;
    };
  };
}

/**
 * Show the pending notice once and remove it. Returns whether a toast was
 * shown. A throwing toast leaves the notice in place for the next attempt.
 */
export function showAllowanceNotice(
  surface: ToastSurface,
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): boolean {
  const notice: AllowanceNotice | null = readAllowanceNotice(env);
  if (notice === null) return false;
  // The window may have reset while the notice waited (a failed toast leaves
  // the file for the next poll). Drop it instead of showing yesterday's wall.
  if (isExpiredNotice(notice, nowMs)) {
    clearAllowanceNotice(env);
    return false;
  }
  try {
    surface.ui.toast.show({
      title: "Muse allowance",
      message: notice.message,
      variant: "warning",
      duration: 8_000,
    });
  } catch {
    return false;
  }
  clearAllowanceNotice(env);
  return true;
}

/** The line a user reads when the cap could not hold the session. */
export function contextToastMessage(notice: ContextToastNotice): string {
  return (
    `The context cap could not be met: ${notice.charsOmitted} chars omitted across ` +
    `${notice.turnsOmitted} turns. The session ledger keeps the full record.`
  );
}

/**
 * Show the pending context toast once and remove only that slot. Returns
 * whether a toast was shown. A throwing toast leaves the slot for the next
 * poll. The persistent `context-notice.json` is never deleted here: the toast
 * is a delivery, not the record.
 */
export function showContextNotice(
  surface: ToastSurface,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const notice: ContextToastNotice | null = readContextToastNotice(env);
  if (notice === null) return false;
  try {
    surface.ui.toast.show({
      title: "Muse context",
      message: contextToastMessage(notice),
      variant: "warning",
      duration: 8_000,
    });
  } catch {
    return false;
  }
  clearContextToastNotice(env);
  return true;
}

/**
 * The last allowance notice this part saw, remembered because showing the
 * toast removes the notice file — without this the footer token below would
 * only ever render in the gap between the server writing the notice and the
 * next poll clearing it. Cleared when its window resets.
 */
let rememberedAllowance: AllowanceNotice | null = null;

/** Read the pending notice into memory (before any toast clears the file). */
export function captureAllowanceNotice(
  env: NodeJS.ProcessEnv = process.env,
): AllowanceNotice | null {
  const notice = readAllowanceNotice(env);
  if (notice !== null) rememberedAllowance = notice;
  return notice;
}

/** Test hook: forget the remembered notice. */
export function resetRememberedAllowance(): void {
  rememberedAllowance = null;
}

/**
 * The footer status line: blank while everything is ordinary, a short token
 * when it is not. Two states earn a token — the contributor lane (models
 * route to their `-contributor` variants, which surprises people who set the
 * flag once and forgot) and a pending allowance warning (so the wall is
 * visible before the toast, and stays visible if the toast was missed).
 * The toasts remain the delivery for detail; this is only persistence.
 */
export function footerStatusText(
  env: NodeJS.ProcessEnv = process.env,
  nowMs: number = Date.now(),
): string {
  const tokens: string[] = [];
  const lane = env.MUSE_CONTRIBUTOR_MODE?.trim().toLowerCase();
  if (lane === "1" || lane === "true" || lane === "on") tokens.push("lane:contributor");
  if (rememberedAllowance !== null && isExpiredNotice(rememberedAllowance, nowMs)) {
    rememberedAllowance = null;
  }
  const notice = rememberedAllowance ?? readAllowanceNotice(env);
  if (notice !== null && !isExpiredNotice(notice, nowMs)) {
    tokens.push(`allowance ${notice.usedPercent}%`);
  }
  return tokens.join(" · ");
}

/** The slice of the slot surface this part claims, kept structural for tests. */
interface FooterSlotSurface {
  readonly ui: {
    readonly slot?: (claim: {
      readonly append: string;
      readonly render: () => unknown;
    }) => () => void;
  };
}

export const plugin: Plugin.Definition = {
  id: TUI_PLUGIN_ID,
  async setup(context) {
    // Double-load guard, the TUI instance (see `claimActivation` in
    // shared.ts): a second load of this part must not poll twice, show
    // every notice twice, or claim the footer slot twice. The outcome is
    // the server half's to decide — this part shares only the mechanism.
    const claim = claimActivation("tui");
    if (claim.kind === "duplicate") {
      const outcome = await claim.outcome;
      if (outcome !== "active") throw new Error(outcome.refused);
      console.warn(
        "[opencode-muse] duplicate TUI plugin load suppressed (a second plugins entry loaded this package again); remove the extra entry — `bun run doctor` names it",
      );
      return () => {};
    }
    claim.settle("active");
    // Capture before the toast clears the file, so the footer token can
    // outlive the toast it accompanies.
    captureAllowanceNotice();
    showAllowanceNotice(context);
    showContextNotice(context);
    const timer = setInterval(() => {
      captureAllowanceNotice();
      showAllowanceNotice(context);
      showContextNotice(context);
    }, NOTICE_POLL_MS);
    // A notice poll must never be the reason a process stays alive.
    timer.unref?.();
    // Append-only footer claim: blank while healthy, so it adds nothing to a
    // normal session. `@opentui/solid` is the TUI host's peer renderer,
    // present in the TUI process and absent in a plain bun load, so it is
    // imported dynamically and any failure degrades to toast-only instead of
    // breaking the part. Measured live (2026-12-28): `solid-js`'s own
    // createElement produces elements this host silently does not render;
    // the JSX-compiled `@opentui/solid` form is the one that paints.
    let unslot: (() => void) | undefined;
    try {
      const slot = (context as unknown as FooterSlotSurface).ui.slot;
      if (typeof slot === "function") {
        const solid = (await import("@opentui/solid" as string)) as {
          readonly createElement?: (type: string, props: unknown, ...children: unknown[]) => unknown;
        };
        if (typeof solid.createElement === "function") {
          const createElement = solid.createElement;
          unslot = slot({
            append: "prompt.footer.status",
            render: () => createElement("text", {}, footerStatusText()),
          });
        }
      }
    } catch {
      unslot = undefined;
    }
    return () => {
      clearInterval(timer);
      unslot?.();
      claim.release();
    };
  },
};

export default plugin;
