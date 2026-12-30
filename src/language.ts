import type {
  HarnessAdapter,
  HarnessSession,
  OpenSessionInput,
  SteerTurnInput,
} from "./contract/index.js";
import type { ContextUsage } from "./session.js";

/**
 * The language-provider seam.
 *
 * `MuseLanguageModel` and the registry only need a session that can start a
 * turn, switch models, and report its native context. Declaring that here means
 * the bench can drive the real `doStream` path with a deterministic host,
 * instead of reimplementing the provider.
 */
export interface LanguageSession extends HarnessSession {
  /** Native session id, used for resume and persistence. */
  readonly nativeSessionId: string;
  readonly contextUsage: ContextUsage | null;
  /** The host's command-ack bound, when the adapter sets one. */
  readonly ackDeadlineMs?: number;
  /**
   * The effective model a native turn's own completions reported, or null when
   * unreported, ambiguous, or unknown. Measured identity, never the alias.
   */
  servedModelForTurn(nativeTurnId: string): string | null;
  /** How the native id was obtained, when the adapter distinguishes it. */
  readonly resumeOutcome?: "started" | "resumed" | "resume_fallback";
  /** True once the host died under this session; it cannot serve a turn again. */
  readonly hostExited?: boolean;
  /** The watchdog's close ladder, when a reopen must wait for it. */
  readonly hostEnding?: Promise<void>;
  setModel(model: string): Promise<void>;
  /**
   * The language path always steers; the optional contract member is required
   * here. The signal ends this adapter's ack wait, not the host's work: a
   * cancelled steer may still have been applied.
   */
  steerTurn(input: SteerTurnInput, signal?: AbortSignal): Promise<void>;
}

export interface LanguageOpenSessionInput extends OpenSessionInput {
  readonly resumeSessionId?: string;
  readonly developerPrompt?: string;
  readonly containment?: "strict" | "warn" | "off";
}

export interface LanguageAdapter extends HarnessAdapter {
  ready?(): Promise<void>;
  close?(): Promise<void>;
  dispose?(): Promise<void>;
  listModels(): Promise<Array<Record<string, unknown>>>;
  openSession(input: LanguageOpenSessionInput): Promise<LanguageSession>;
}
