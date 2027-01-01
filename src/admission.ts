/** One queue per stdio host. Stop, replies and recovery reads never enter it. */
type Lane = "session" | "turn";
type Waiter = { lane: Lane; start: () => void };

export class AdmissionFull extends Error {
  constructor() {
    super("Muse admission queue full; command was not sent");
  }
}

export class HostAdmission {
  private readonly waiting = new Set<Waiter>();
  private active = 0;
  private sessions = 0;
  private limit = 3;

  constructor(capacity?: string) {
    // An operator may already have tuned Muse. Never change the child's settings.
    if (capacity && /^[1-9]\d*$/.test(capacity)) this.observe(Number(capacity));
  }

  observe(capacity: unknown): void {
    if (typeof capacity !== "number" || !Number.isSafeInteger(capacity) || capacity < 1) return;
    // Leave room for native controls where possible. Bound local concurrency
    // even if the operator's hint is much larger than our tested range.
    this.limit = Math.max(1, Math.min(16, capacity) - 1);
    this.drain();
  }

  /** The signal includes the host lifetime and the caller's admission deadline.
   * Once sent, the underlying receipt owns the slot even if the caller leaves. */
  async run<T>(lane: Lane, signal: AbortSignal, send: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (!this.available(lane)) {
      // One full 64-way burst can wait. Excess work fails before bridge setup.
      if (this.waiting.size >= 64) throw new AdmissionFull();
      await new Promise<void>((resolve, reject) => {
        const waiter = { lane, start: () => {
          signal.removeEventListener("abort", cancel);
          resolve();
        } };
        const cancel = () => {
          this.waiting.delete(waiter);
          reject(signal.reason);
        };
        this.waiting.add(waiter);
        signal.addEventListener("abort", cancel, { once: true });
      });
    } else {
      this.reserve(lane);
    }
    try {
      signal.throwIfAborted();
      return await send();
    } finally {
      this.active--;
      if (lane === "session") this.sessions--;
      this.drain();
    }
  }

  private available(lane: Lane): boolean {
    return this.active < this.limit && (lane === "turn" || this.sessions < Math.max(1, this.limit - 1));
  }

  private reserve(lane: Lane): void {
    this.active++;
    if (lane === "session") this.sessions++;
  }

  private drain(): void {
    // Set iteration is insertion ordered. Only skip work that cannot run yet.
    for (const waiter of this.waiting) {
      if (!this.available(waiter.lane)) continue;
      this.waiting.delete(waiter);
      this.reserve(waiter.lane);
      waiter.start();
    }
  }
}
