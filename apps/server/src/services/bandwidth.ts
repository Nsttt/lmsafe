/**
 * The download bandwidth schedule: where it comes from (Settings, else
 * LMSAFE_BANDWIDTH_LIMIT, else unlimited), what applies now, and keeping the
 * shared rate limiter in step as windows open and close. Running downloads
 * draw from that limiter, so a change lands on them without a restart.
 */
import type { Bandwidth, BandwidthLimit, BandwidthSchedule } from "@lmsafe/shared";
import type { RateLimiter } from "../download/rate-limiter.ts";
import { type ResolvedLimit, resolveSchedule } from "../download/schedule.ts";
import type { Events, Log } from "../events.ts";
import type { SettingsService } from "./settings.ts";

/** Re-check at least this often, so clock jumps and DST never leave a stale limit for long. */
const MAX_TICK_MS = 60_000;

/** The schedule in force and where it came from. */
export interface ScheduleOrigin {
  schedule: BandwidthSchedule;
  source: Bandwidth["source"];
}

export interface BandwidthDeps {
  settings: SettingsService;
  limiter: RateLimiter;
  events: Events;
  log: Log;
  /** LMSAFE_BANDWIDTH_LIMIT, or null when unset. */
  envLimit: BandwidthLimit | null;
  now?: () => Date;
}

export class BandwidthService {
  readonly #d: BandwidthDeps;
  #timer: NodeJS.Timeout | null = null;
  #current: ResolvedLimit | null = null;

  constructor(deps: BandwidthDeps) {
    this.#d = deps;
  }

  #now(): Date {
    return this.#d.now?.() ?? new Date();
  }

  schedule(): ScheduleOrigin {
    const saved = this.#d.settings.bandwidthSchedule();
    if (saved) {
      return { schedule: saved, source: "ui" };
    }
    if (this.#d.envLimit !== null) {
      return { schedule: { defaultLimit: this.#d.envLimit, windows: [] }, source: "env" };
    }
    return { schedule: { defaultLimit: "unlimited", windows: [] }, source: "none" };
  }

  state(): Bandwidth {
    const { schedule, source } = this.schedule();
    const r = resolveSchedule(schedule, this.#now());
    return {
      schedule,
      source,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      effective: { limit: r.limit, window: r.window, until: r.until?.toISOString() ?? null },
    };
  }

  /** Save a schedule (null drops the saved one) and apply it to running downloads now. */
  set(schedule: BandwidthSchedule | null): Bandwidth {
    this.#d.settings.setBandwidthSchedule(schedule);
    this.#d.events.invalidate("bandwidth");
    this.apply();
    return this.state();
  }

  /** Resolve the schedule, update the limiter, and arm the timer for the next boundary. */
  apply(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
    }
    this.#timer = null;
    const now = this.#now();
    const next = resolveSchedule(this.schedule().schedule, now);
    const prev = this.#current;
    this.#current = next;
    if (prev?.limit !== next.limit) {
      this.#d.limiter.setRate(next.limit);
      this.#d.log.info(
        { limit: next.limit, window: next.window, until: next.until?.toISOString() ?? null },
        "download bandwidth limit applied",
      );
    }
    if (
      prev &&
      (prev.limit !== next.limit ||
        prev.window !== next.window ||
        prev.until?.getTime() !== next.until?.getTime())
    ) {
      this.#d.events.invalidate("bandwidth");
    }
    const wait = next.until
      ? Math.min(MAX_TICK_MS, Math.max(250, next.until.getTime() - now.getTime() + 50))
      : MAX_TICK_MS;
    this.#timer = setTimeout(() => this.apply(), wait);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) {
      clearTimeout(this.#timer);
    }
    this.#timer = null;
  }
}
