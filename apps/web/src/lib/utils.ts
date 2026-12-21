import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";

export function cn(...inputs: Array<ClassValue>): string {
  return twMerge(clsx(inputs));
}

export function hubUrl(repoId: string): string {
  return `https://huggingface.co/${repoId}`;
}

/** Percentage 0–100, safe for zero totals. */
export function pct(done: number, total: number): number {
  if (!total || total <= 0) {
    return done > 0 ? 100 : 0;
  }
  return Math.max(0, Math.min(100, (done / total) * 100));
}
