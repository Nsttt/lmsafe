/**
 * In-process change notifications, fanned out to browsers over SSE.
 * `jobs` is throttled (progress ticks are frequent); `invalidate` batches keys.
 */
import { EventEmitter } from "node:events";
import type { FastifyBaseLogger } from "fastify";

export type InvalidateKey = "archives" | "stores" | "settings" | "bandwidth";
export type Log = Pick<FastifyBaseLogger, "info" | "warn" | "error" | "debug">;

const JOBS_THROTTLE_MS = 250;
const INVALIDATE_DEBOUNCE_MS = 100;

export class Events extends EventEmitter<{ jobs: []; invalidate: [Array<InvalidateKey>] }> {
  #jobsTimer: NodeJS.Timeout | null = null;
  #jobsLast = 0;
  #pending = new Set<InvalidateKey>();
  #invalidateTimer: NodeJS.Timeout | null = null;

  constructor() {
    super();
    this.setMaxListeners(0); // one listener per connected browser tab
  }

  jobsChanged(): void {
    if (this.#jobsTimer) {
      return;
    }
    const wait = Math.max(0, JOBS_THROTTLE_MS - (Date.now() - this.#jobsLast));
    this.#jobsTimer = setTimeout(() => {
      this.#jobsTimer = null;
      this.#jobsLast = Date.now();
      this.emit("jobs");
    }, wait);
  }

  invalidate(...keys: Array<InvalidateKey>): void {
    for (const k of keys) {
      this.#pending.add(k);
    }
    if (this.#invalidateTimer) {
      return;
    }
    this.#invalidateTimer = setTimeout(() => {
      this.#invalidateTimer = null;
      const batch = [...this.#pending];
      this.#pending.clear();
      this.emit("invalidate", batch);
    }, INVALIDATE_DEBOUNCE_MS);
  }

  close(): void {
    if (this.#jobsTimer) {
      clearTimeout(this.#jobsTimer);
    }
    if (this.#invalidateTimer) {
      clearTimeout(this.#invalidateTimer);
    }
    this.removeAllListeners();
  }
}
