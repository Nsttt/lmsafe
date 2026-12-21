/**
 * Which bandwidth limit applies at a given moment, from a weekly schedule read
 * in the server's local time zone (`TZ`).
 *
 * A window starts at `start` on each of its days and lasts until `end`; an end
 * at or before the start runs past midnight (Friday 22:00–06:00 ends Saturday
 * morning, Saturday 23:00–01:00 ends Sunday), and an end equal to the start
 * means 24 hours. Start is inclusive, end exclusive. Where windows overlap the
 * most restrictive limit wins (paused < any number < unlimited), so a cap is
 * never exceeded because of the order windows were listed in; on a tie the
 * earlier window is reported.
 */
import type { BandwidthLimit, BandwidthSchedule, BandwidthWindow } from "@lmsafe/shared";

const DAY_MINUTES = 1440;

export interface ResolvedLimit {
  limit: BandwidthLimit;
  /** Index of the window in force, or null when the default applies. */
  window: number | null;
  /** The next moment the limit changes, or null if it never does. */
  until: Date | null;
}

const minutes = (hhmm: string): number => {
  const [h, m] = hhmm.split(":").map(Number);
  return h! * 60 + m!;
};

/** Window length in minutes: 1–1440. */
function windowLength(w: BandwidthWindow): number {
  return (minutes(w.end) - minutes(w.start) + DAY_MINUTES) % DAY_MINUTES || DAY_MINUTES;
}

function isActive(w: BandwidthWindow, at: Date): boolean {
  const day = at.getDay();
  const minute = at.getHours() * 60 + at.getMinutes();
  const start = minutes(w.start);
  const length = windowLength(w);
  for (const startDay of w.days) {
    // Minutes since this window last opened on `startDay` (within the past week).
    const since = ((day - startDay + 7) % 7) * DAY_MINUTES + minute - start;
    if (since >= 0 && since < length) {
      return true;
    }
  }
  return false;
}

/** Lower is more restrictive. */
function rank(limit: BandwidthLimit): number {
  if (limit === "paused") {
    return 0;
  }
  if (limit === "unlimited") {
    return Number.POSITIVE_INFINITY;
  }
  return limit;
}

function limitAt(
  schedule: BandwidthSchedule,
  at: Date,
): { limit: BandwidthLimit; window: number | null } {
  let best: { limit: BandwidthLimit; window: number | null } | null = null;
  schedule.windows.forEach((w, i) => {
    if (!isActive(w, at)) {
      return;
    }
    if (!best || rank(w.limit) < rank(best.limit)) {
      best = { limit: w.limit, window: i };
    }
  });
  return best ?? { limit: schedule.defaultLimit, window: null };
}

/**
 * Every window opening and closing in the next eight days, as real instants.
 * Built with the local-time Date constructor, so they follow the wall clock
 * across DST changes (a window ending at 05:00 ends at 05:00 local time even on
 * the night the clocks move). A boundary inside a skipped hour lands just after
 * it; the service re-checks every minute, so the limit itself is never stale.
 */
function boundaries(schedule: BandwidthSchedule, now: Date): Array<Date> {
  const out: Array<number> = [];
  for (let k = -1; k <= 8; k++) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + k);
    for (const w of schedule.windows) {
      if (!w.days.includes(day.getDay())) {
        continue;
      }
      const start = minutes(w.start);
      const open = new Date(day.getFullYear(), day.getMonth(), day.getDate(), 0, start);
      const close = new Date(
        day.getFullYear(),
        day.getMonth(),
        day.getDate(),
        0,
        start + windowLength(w),
      );
      for (const t of [open.getTime(), close.getTime()]) {
        if (t > now.getTime()) {
          out.push(t);
        }
      }
    }
  }
  return [...new Set(out)].sort((a, b) => a - b).map((t) => new Date(t));
}

export function resolveSchedule(
  schedule: BandwidthSchedule,
  now: Date = new Date(),
): ResolvedLimit {
  const current = limitAt(schedule, now);
  for (const t of boundaries(schedule, now)) {
    if (limitAt(schedule, t).limit !== current.limit) {
      return { ...current, until: t };
    }
  }
  return { ...current, until: null };
}
