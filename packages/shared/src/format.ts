const UNITS = ["B", "KB", "MB", "GB", "TB", "PB"] as const;

/** Binary-scaled human size: 1536 -> "1.5 KB". */
export function formatBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n < 0) {
    return "—";
  }
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < UNITS.length - 1) {
    value /= 1024;
    unit++;
  }
  if (unit === 0) {
    return `${value} B`;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${UNITS[unit]}`;
}

export function formatRate(bytesPerSecond: number): string {
  if (!bytesPerSecond || bytesPerSecond <= 0) {
    return "—";
  }
  return `${formatBytes(bytesPerSecond)}/s`;
}

/** 3725 -> "1h 2m", 75 -> "1m 15s". */
export function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) {
    return "—";
  }
  const s = Math.round(seconds);
  if (s < 60) {
    return `${s}s`;
  }
  const m = Math.floor(s / 60);
  if (m < 60) {
    return `${m}m ${s % 60}s`;
  }
  const h = Math.floor(m / 60);
  if (h < 48) {
    return `${h}h ${m % 60}m`;
  }
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function formatCount(n: number): string {
  return new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 }).format(n);
}

export function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : "—";
}

/** "3 minutes ago" style relative time. */
export function formatRelative(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) {
    return "never";
  }
  const t = Date.parse(iso);
  if (Number.isNaN(t)) {
    return "—";
  }
  const diff = Math.round((t - now) / 1000);
  const abs = Math.abs(diff);
  const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  if (abs < 45) {
    return rtf.format(diff, "second");
  }
  if (abs < 2700) {
    return rtf.format(Math.round(diff / 60), "minute");
  }
  if (abs < 64_800) {
    return rtf.format(Math.round(diff / 3600), "hour");
  }
  if (abs < 2_592_000) {
    return rtf.format(Math.round(diff / 86_400), "day");
  }
  if (abs < 31_536_000) {
    return rtf.format(Math.round(diff / 2_592_000), "month");
  }
  return rtf.format(Math.round(diff / 31_536_000), "year");
}

/** A bandwidth cap for display: "Unlimited", "Paused" or "12 MB/s". */
export function formatLimit(limit: number | "unlimited" | "paused"): string {
  if (limit === "unlimited") {
    return "Unlimited";
  }
  if (limit === "paused") {
    return "Paused";
  }
  return `${formatBytes(limit)}/s`;
}
