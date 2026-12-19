/**
 * Break-glass local login: one shared password from LMSAFE_LOCAL_PASSWORD, off by
 * default. Compared in constant time and throttled per client IP.
 */
import { createHash, timingSafeEqual } from "node:crypto";

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();

export function passwordMatches(expected: string, given: string): boolean {
  return timingSafeEqual(digest(expected), digest(given));
}

const MAX_FAILURES = 5;
const LOCK_MS = 5 * 60 * 1000;

/** In-memory per-IP lockout: fine for a single-process self-hosted app. */
export class LoginThrottle {
  readonly #failures = new Map<string, { count: number; until: number }>();

  /** Seconds until `ip` may try again, or 0. */
  lockedFor(ip: string): number {
    const f = this.#failures.get(ip);
    if (!f || f.count < MAX_FAILURES) return 0;
    const left = f.until - Date.now();
    if (left <= 0) {
      this.#failures.delete(ip);
      return 0;
    }
    return Math.ceil(left / 1000);
  }

  fail(ip: string): void {
    const f = this.#failures.get(ip) ?? { count: 0, until: 0 };
    f.count++;
    f.until = Date.now() + LOCK_MS;
    this.#failures.set(ip, f);
    if (this.#failures.size > 10_000) this.#failures.clear();
  }

  succeed(ip: string): void {
    this.#failures.delete(ip);
  }
}
