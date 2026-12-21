import { type Bandwidth, type BandwidthWindow, formatLimit } from "@lmsafe/shared";

/** 0 = Sunday, as the API counts; shown Monday first. */
export const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0] as const;
export const DAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
export const DAY_LONG = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
] as const;

/** [1,2,3,4,5] → "Mon–Fri"; [6,0] → "Sat, Sun"; all seven → "Every day". */
export function describeDays(days: ReadonlyArray<number>): string {
  if (days.length === 7) {
    return "Every day";
  }
  const order: ReadonlyArray<number> = DAY_ORDER;
  const picked = order.filter((d) => days.includes(d));
  const runs: Array<Array<number>> = [];
  for (const d of picked) {
    const run = runs.at(-1);
    const prev = run?.at(-1);
    if (run && prev !== undefined && order.indexOf(prev) + 1 === order.indexOf(d)) {
      run.push(d);
    } else {
      runs.push([d]);
    }
  }
  return runs
    .map((r) =>
      r.length >= 3
        ? `${DAY_SHORT[r[0]!]}–${DAY_SHORT[r.at(-1)!]}`
        : r.map((d) => DAY_SHORT[d]).join(", "),
    )
    .join(", ");
}

export function describeWindow(w: BandwidthWindow): string {
  return `${describeDays(w.days)} ${w.start}–${w.end}`;
}

const dayKey = (d: Date, timeZone: string) =>
  new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" }).format(d);

/** A time in the server's zone, as the schedule is written: "17:00", "tomorrow 09:00", "Mon 09:00". */
export function formatServerTime(iso: string, timeZone: string, now = new Date()): string {
  const t = new Date(iso);
  const time = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(t);
  if (dayKey(t, timeZone) === dayKey(now, timeZone)) {
    return time;
  }
  if (dayKey(t, timeZone) === dayKey(new Date(now.getTime() + 86_400_000), timeZone)) {
    return `tomorrow ${time}`;
  }
  const weekday = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short" }).format(t);
  if (t.getTime() - now.getTime() < 6 * 86_400_000) {
    return `${weekday} ${time}`;
  }
  const date = new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "short" });
  return `${date.format(t)} ${time}`;
}

/** Any cap configured at all (the default or a window). */
export function hasLimits(b: Bandwidth): boolean {
  return b.schedule.defaultLimit !== "unlimited" || b.schedule.windows.length > 0;
}

/** One line on what applies now: "Capped at 5 MB/s until 17:00". */
export function describeEffective(b: Bandwidth, now = new Date()): string {
  const { limit, until } = b.effective;
  const head =
    limit === "unlimited"
      ? hasLimits(b)
        ? "No limit right now"
        : "No limit"
      : limit === "paused"
        ? "Downloads paused"
        : `Capped at ${formatLimit(limit)}`;
  return until ? `${head} until ${formatServerTime(until, b.timeZone, now)}` : head;
}
