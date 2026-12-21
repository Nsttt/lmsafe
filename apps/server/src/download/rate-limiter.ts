/**
 * One token bucket shared by every transfer connection of every running job,
 * so a bandwidth cap is global rather than per connection or per job.
 *
 * Callers take tokens for bytes they have received before writing them. The
 * bucket may go into debt: a grant is made whenever the balance is not
 * negative, and the next caller waits until the debt is repaid. That keeps the
 * long-run rate exact whatever the buffer sizes, and waiters are served in
 * arrival order, so connections share the cap evenly.
 *
 * The rate can change at any time (a schedule window opening, a setting
 * saved); waiters are re-timed at once. "paused" releases every waiter with
 * `false`, telling its connection to hand the socket back rather than hold it
 * open for hours; `whenOpen` then parks the connection until bytes may flow.
 */

/** Bytes per second, "unlimited", or "paused". */
export type Rate = number | "unlimited" | "paused";

/** Burst allowance after idling, as seconds of the current rate. */
const BURST_SECS = 0.5;

interface Waiter {
  bytes: number;
  resolve: (granted: boolean) => void;
  reject: (err: unknown) => void;
  signal: AbortSignal;
  onAbort: () => void;
}

interface OpenWaiter {
  resolve: () => void;
  reject: (err: unknown) => void;
  signal: AbortSignal;
  onAbort: () => void;
}

export class RateLimiter {
  #rate: Rate = "unlimited";
  #tokens = 0;
  #last = 0;
  #queue: Array<Waiter> = [];
  #open = new Set<OpenWaiter>();
  #timer: NodeJS.Timeout | null = null;
  readonly #now: () => number;

  constructor(rate: Rate = "unlimited", now: () => number = () => performance.now()) {
    this.#now = now;
    this.#last = now();
    this.setRate(rate);
  }

  get rate(): Rate {
    return this.#rate;
  }

  get unlimited(): boolean {
    return this.#rate === "unlimited";
  }

  get paused(): boolean {
    return this.#rate === "paused";
  }

  /** Change the rate; takes effect for current waiters immediately. */
  setRate(rate: Rate): void {
    if (typeof rate === "number" && !(rate > 0 && Number.isFinite(rate))) {
      throw new RangeError(`invalid rate: ${rate}`);
    }
    this.#refill(); // settle the balance at the old rate first
    const was = this.#rate;
    this.#rate = rate;
    if (typeof rate === "number") {
      // Coming from unlimited/paused, or slowing down: start with at most one burst.
      const burst = rate * BURST_SECS;
      this.#tokens = typeof was === "number" ? Math.min(this.#tokens, burst) : burst;
    }
    if (rate !== "paused") {
      for (const w of this.#open) {
        this.#settleOpen(w);
      }
    }
    this.#pump();
  }

  /**
   * Wait for `bytes` worth of tokens. Resolves `true` when granted, or `false`
   * when the limiter is (or becomes) paused: the caller should stop reading and
   * release its connection. Rejects with the signal's reason on abort.
   */
  take(bytes: number, signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) {
      return Promise.reject(signal.reason);
    }
    if (this.#rate === "unlimited") {
      return Promise.resolve(true);
    }
    if (this.#rate === "paused") {
      return Promise.resolve(false);
    }
    this.#refill();
    if (this.#queue.length === 0 && this.#tokens >= 0) {
      this.#tokens -= bytes;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve, reject) => {
      const w: Waiter = {
        bytes,
        resolve,
        reject,
        signal,
        onAbort: () => {
          const i = this.#queue.indexOf(w);
          if (i >= 0) {
            this.#queue.splice(i, 1);
          }
          reject(signal.reason);
          this.#pump();
        },
      };
      signal.addEventListener("abort", w.onAbort, { once: true });
      this.#queue.push(w);
      this.#pump();
    });
  }

  /** Resolve once the limiter is not paused. Rejects with the signal's reason on abort. */
  whenOpen(signal: AbortSignal): Promise<void> {
    if (signal.aborted) {
      return Promise.reject(signal.reason);
    }
    if (this.#rate !== "paused") {
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const w: OpenWaiter = {
        resolve,
        reject,
        signal,
        onAbort: () => {
          this.#open.delete(w);
          reject(signal.reason);
        },
      };
      signal.addEventListener("abort", w.onAbort, { once: true });
      this.#open.add(w);
    });
  }

  #settleOpen(w: OpenWaiter): void {
    this.#open.delete(w);
    w.signal.removeEventListener("abort", w.onAbort);
    w.resolve();
  }

  #refill(): void {
    const now = this.#now();
    const dt = Math.max(0, now - this.#last) / 1000;
    this.#last = now;
    if (typeof this.#rate === "number") {
      this.#tokens = Math.min(this.#rate * BURST_SECS, this.#tokens + dt * this.#rate);
    }
  }

  #grant(w: Waiter, granted: boolean): void {
    w.signal.removeEventListener("abort", w.onAbort);
    w.resolve(granted);
  }

  #pump(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (this.#rate === "unlimited" || this.#rate === "paused") {
      const granted = this.#rate === "unlimited";
      for (const w of this.#queue.splice(0)) {
        this.#grant(w, granted);
      }
      return;
    }
    this.#refill();
    while (this.#queue.length > 0 && this.#tokens >= 0) {
      const w = this.#queue.shift()!;
      this.#tokens -= w.bytes;
      this.#grant(w, true);
    }
    if (this.#queue.length > 0) {
      const wait = Math.max(1, Math.ceil((-this.#tokens / this.#rate) * 1000));
      this.#timer = setTimeout(() => {
        this.#timer = null;
        this.#pump();
      }, wait);
      this.#timer.unref();
    }
  }
}
