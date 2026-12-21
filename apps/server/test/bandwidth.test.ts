// Schedules are read in local time: pin the zone (forks pool: this process only).
process.env.TZ = "Europe/Madrid";

import type { BandwidthSchedule, BandwidthWindow } from "@lmsafe/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseBandwidth } from "../src/config.ts";
import { RateLimiter } from "../src/download/rate-limiter.ts";
import { resolveSchedule } from "../src/download/schedule.ts";

const never = new AbortController().signal;
const clock = () => Date.now();

describe("RateLimiter", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("paces takes to the rate after the initial burst", async () => {
    const limiter = new RateLimiter(1000, clock); // burst: 500 bytes
    const start = Date.now();
    let granted = 0;
    let finished = 0;
    const run = (async () => {
      for (let i = 0; i < 20; i++) {
        await limiter.take(100, never);
        granted += 100;
      }
      finished = Date.now();
    })();
    await vi.advanceTimersByTimeAsync(0);
    expect(granted).toBe(600); // the burst, plus one grant into debt
    await vi.advanceTimersByTimeAsync(5000);
    await run;
    // 2000 bytes at 1000 B/s with a 500-byte burst and one 100-byte overdraft.
    expect(finished - start).toBeGreaterThanOrEqual(1300);
    expect(finished - start).toBeLessThanOrEqual(1500);
  });

  it("serves waiters in arrival order", async () => {
    const limiter = new RateLimiter(1000, clock);
    await limiter.take(500, never); // drain the burst
    await limiter.take(0, never); // tokens exactly 0: still granted
    const order: Array<string> = [];
    void limiter.take(1000, never).then(() => order.push("a"));
    void limiter.take(10, never).then(() => order.push("b"));
    void limiter.take(10, never).then(() => order.push("c"));
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(["a"]); // tokens were 0: a goes into debt at once
    await vi.advanceTimersByTimeAsync(999);
    expect(order).toEqual(["a"]);
    await vi.advanceTimersByTimeAsync(2);
    expect(order).toEqual(["a", "b"]);
    await vi.advanceTimersByTimeAsync(20);
    expect(order).toEqual(["a", "b", "c"]);
  });

  it("re-times waiters when the rate changes", async () => {
    const limiter = new RateLimiter(100, clock); // burst: 50
    await limiter.take(10_000, never); // 100 s of debt
    let done = false;
    void limiter.take(1, never).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(1000);
    expect(done).toBe(false);
    limiter.setRate(1_000_000); // the remaining debt now clears in ~10 ms
    await vi.advanceTimersByTimeAsync(20);
    expect(done).toBe(true);

    await limiter.take(1_000_000, never);
    let freed: boolean | null = null;
    void limiter.take(1, never).then((g) => {
      freed = g;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(freed).toBe(null);
    limiter.setRate("unlimited");
    await vi.advanceTimersByTimeAsync(0);
    expect(freed).toBe(true);
  });

  it("releases waiters when paused and reopens on resume", async () => {
    const limiter = new RateLimiter(100, clock);
    await limiter.take(1000, never);
    const waiting = limiter.take(1, never);
    limiter.setRate("paused");
    await expect(waiting).resolves.toBe(false);
    await expect(limiter.take(1, never)).resolves.toBe(false);

    let open = false;
    void limiter.whenOpen(never).then(() => {
      open = true;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(open).toBe(false);
    limiter.setRate(5000);
    await vi.advanceTimersByTimeAsync(0);
    expect(open).toBe(true);
    // Resuming starts from a fresh burst, not a debt from before the pause.
    await expect(limiter.take(1, never)).resolves.toBe(true);
  });

  it("rejects on abort without spending the waiter's tokens", async () => {
    const limiter = new RateLimiter(1000, clock);
    await limiter.take(1500, never); // 1 s of debt
    const ctrl = new AbortController();
    const aborted = limiter.take(1_000_000, ctrl.signal);
    let next = false;
    void limiter.take(10, never).then(() => {
      next = true;
    });
    ctrl.abort(new DOMException("paused", "AbortError"));
    await expect(aborted).rejects.toThrow("paused");
    await vi.advanceTimersByTimeAsync(1001);
    expect(next).toBe(true);

    const paused = new RateLimiter("paused", clock);
    const ctrl2 = new AbortController();
    const open = paused.whenOpen(ctrl2.signal);
    ctrl2.abort(new Error("cancelled"));
    await expect(open).rejects.toThrow("cancelled");
  });
});

// Monday 21 December 2026 is a Monday (getDay() === 1).
const at = (day: number, hh: number, mm = 0, ss = 0) =>
  new Date(2026, 11, 21 + day - 1, hh, mm, ss);
const MB = 1024 * 1024;
const win = (w: Partial<BandwidthWindow> & Pick<BandwidthWindow, "limit">): BandwidthWindow => ({
  days: [1, 2, 3, 4, 5],
  start: "09:00",
  end: "17:00",
  ...w,
});

describe("resolveSchedule", () => {
  it("uses the default when there are no windows", () => {
    const r = resolveSchedule({ defaultLimit: 5 * MB, windows: [] }, at(1, 12));
    expect(r).toEqual({ limit: 5 * MB, window: null, until: null });
  });

  it("opens on the start minute and closes on the end minute", () => {
    const s: BandwidthSchedule = { defaultLimit: "unlimited", windows: [win({ limit: MB })] };
    expect(resolveSchedule(s, at(1, 8, 59, 59))).toEqual({
      limit: "unlimited",
      window: null,
      until: at(1, 9),
    });
    expect(resolveSchedule(s, at(1, 9))).toEqual({ limit: MB, window: 0, until: at(1, 17) });
    expect(resolveSchedule(s, at(1, 16, 59, 59)).limit).toBe(MB);
    // Closed at 17:00 sharp; next opening is Tuesday morning.
    expect(resolveSchedule(s, at(1, 17))).toEqual({
      limit: "unlimited",
      window: null,
      until: at(2, 9),
    });
    // Friday evening: the next window is Monday.
    expect(resolveSchedule(s, at(5, 18)).until).toEqual(at(8, 9));
    // Weekend days aren't in the window.
    expect(resolveSchedule(s, at(6, 12)).limit).toBe("unlimited");
  });

  it("runs past midnight into the next day, including Saturday into Sunday", () => {
    const night: BandwidthSchedule = {
      defaultLimit: MB,
      windows: [win({ days: [5], start: "22:00", end: "06:00", limit: "unlimited" })],
    };
    expect(resolveSchedule(night, at(5, 21, 59)).limit).toBe(MB);
    expect(resolveSchedule(night, at(5, 22))).toEqual({
      limit: "unlimited",
      window: 0,
      until: at(6, 6),
    });
    expect(resolveSchedule(night, at(6, 5, 59)).limit).toBe("unlimited");
    expect(resolveSchedule(night, at(6, 6)).limit).toBe(MB);
    expect(resolveSchedule(night, at(6, 22)).limit).toBe(MB); // Saturday isn't listed

    const weekWrap: BandwidthSchedule = {
      defaultLimit: "unlimited",
      windows: [win({ days: [6], start: "23:00", end: "01:00", limit: "paused" })],
    };
    expect(resolveSchedule(weekWrap, at(7, 0, 30))).toEqual({
      limit: "paused",
      window: 0,
      until: at(7, 1),
    }); // Sunday 00:30
    expect(resolveSchedule(weekWrap, at(1, 0, 30)).limit).toBe("unlimited"); // Monday
  });

  it("treats an end equal to the start as 24 hours", () => {
    const s: BandwidthSchedule = {
      defaultLimit: "unlimited",
      windows: [win({ days: [6], start: "00:00", end: "00:00", limit: 2 * MB })],
    };
    expect(resolveSchedule(s, at(5, 23, 59)).limit).toBe("unlimited");
    expect(resolveSchedule(s, at(6, 0))).toEqual({ limit: 2 * MB, window: 0, until: at(7, 0) });
    expect(resolveSchedule(s, at(6, 23, 59)).limit).toBe(2 * MB);
    expect(resolveSchedule(s, at(7, 0)).limit).toBe("unlimited");
  });

  it("applies the most restrictive of overlapping windows, whatever their order", () => {
    const workday = win({ days: [1, 2, 3, 4, 5], start: "08:00", end: "23:00", limit: 2 * MB });
    const meetings = win({ days: [1], start: "10:00", end: "11:00", limit: "paused" });
    const lunch = win({ days: [1], start: "13:00", end: "14:00", limit: "unlimited" });
    const evening = win({ days: [1], start: "20:00", end: "23:30", limit: MB });
    for (const windows of [
      [workday, meetings, lunch, evening],
      [evening, lunch, meetings, workday],
    ]) {
      const s: BandwidthSchedule = { defaultLimit: "unlimited", windows };
      const idx = (w: BandwidthWindow) => windows.indexOf(w);
      expect(resolveSchedule(s, at(1, 9))).toEqual({
        limit: 2 * MB,
        window: idx(workday),
        until: at(1, 10),
      });
      expect(resolveSchedule(s, at(1, 10, 30))).toEqual({
        limit: "paused",
        window: idx(meetings),
        until: at(1, 11),
      });
      // "unlimited" can't lift the workday cap.
      expect(resolveSchedule(s, at(1, 13, 30))).toEqual({
        limit: 2 * MB,
        window: idx(workday),
        until: at(1, 20),
      });
      // The tighter evening cap wins; when the workday ends the evening one continues.
      expect(resolveSchedule(s, at(1, 22))).toEqual({
        limit: MB,
        window: idx(evening),
        until: at(1, 23, 30),
      });
    }
  });

  it("reports when the limit changes, skipping boundaries that keep it", () => {
    const s: BandwidthSchedule = {
      defaultLimit: "unlimited",
      windows: [
        win({ days: [1], start: "09:00", end: "12:00", limit: MB }),
        win({ days: [1], start: "12:00", end: "15:00", limit: MB }),
      ],
    };
    expect(resolveSchedule(s, at(1, 10)).until).toEqual(at(1, 15));
  });

  it("follows the wall clock across a DST change", () => {
    // Europe/Madrid springs forward on Sunday 29 March 2026 at 02:00 → 03:00.
    const s: BandwidthSchedule = {
      defaultLimit: "unlimited",
      windows: [win({ days: [0], start: "01:00", end: "05:00", limit: MB })],
    };
    const r = resolveSchedule(s, new Date(2026, 2, 29, 1, 30));
    expect(r.limit).toBe(MB);
    expect(r.until).toEqual(new Date(2026, 2, 29, 5, 0));
    expect(r.until!.getTime() - new Date(2026, 2, 29, 1, 30).getTime()).toBe(2.5 * 3_600_000);
    expect(resolveSchedule(s, new Date(2026, 2, 29, 4, 59)).limit).toBe(MB);
  });
});

describe("parseBandwidth", () => {
  it("reads binary units per second", () => {
    expect(parseBandwidth("20MB")).toBe(20 * MB);
    expect(parseBandwidth("500K")).toBe(500 * 1024);
    expect(parseBandwidth("1.5 GB/s")).toBe(1.5 * 1024 * MB);
    expect(parseBandwidth("2MiB")).toBe(2 * MB);
    expect(parseBandwidth("4096")).toBe(4096);
    expect(parseBandwidth("unlimited")).toBe("unlimited");
    expect(parseBandwidth("0")).toBe("unlimited");
    expect(parseBandwidth("100")).toBe(null); // below 1 KB/s
    expect(parseBandwidth("fast")).toBe(null);
    expect(parseBandwidth("20Mbps")).toBe(null); // ambiguous: bits or bytes?
  });
});
