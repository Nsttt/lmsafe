/**
 * A set of half-open byte ranges [start, end), kept sorted and merged.
 * Records which parts of a partially downloaded file are on disk.
 */
export type Range = readonly [start: number, end: number];

export class RangeSet {
  #ranges: Array<[number, number]> = [];

  constructor(ranges: Iterable<Range> = []) {
    for (const [s, e] of ranges) {
      this.add(s, e);
    }
  }

  get ranges(): ReadonlyArray<Range> {
    return this.#ranges;
  }

  /** Total bytes covered. */
  get covered(): number {
    let n = 0;
    for (const [s, e] of this.#ranges) {
      n += e - s;
    }
    return n;
  }

  add(start: number, end: number): void {
    if (!(end > start)) {
      return;
    }
    const out: Array<[number, number]> = [];
    let s = start;
    let e = end;
    let placed = false;
    for (const r of this.#ranges) {
      if (r[1] < s) {
        out.push(r); // entirely before (not touching)
      } else if (r[0] > e) {
        if (!placed) {
          out.push([s, e]);
          placed = true;
        }
        out.push(r); // entirely after
      } else {
        s = Math.min(s, r[0]); // overlapping or adjacent: merge
        e = Math.max(e, r[1]);
      }
    }
    if (!placed) {
      out.push([s, e]);
    }
    this.#ranges = out;
  }

  /** True when [start, end) is fully covered. */
  contains(start: number, end: number): boolean {
    if (end <= start) {
      return true;
    }
    return this.#ranges.some(([s, e]) => s <= start && e >= end);
  }

  /** Gaps within [start, end) that are not yet covered. */
  missing(start: number, end: number): Array<Range> {
    const gaps: Array<Range> = [];
    let cursor = start;
    for (const [s, e] of this.#ranges) {
      if (e <= cursor) {
        continue;
      }
      if (s >= end) {
        break;
      }
      if (s > cursor) {
        gaps.push([cursor, Math.min(s, end)]);
      }
      cursor = Math.max(cursor, e);
      if (cursor >= end) {
        break;
      }
    }
    if (cursor < end) {
      gaps.push([cursor, end]);
    }
    return gaps;
  }

  toJSON(): Array<Range> {
    return this.#ranges.map(([s, e]) => [s, e] as const);
  }
}

/** Split [start, end) into consecutive chunks of at most `size` bytes. */
export function chunk(range: Range, size: number): Array<Range> {
  const out: Array<Range> = [];
  for (let s = range[0]; s < range[1]; s += size) {
    out.push([s, Math.min(s + size, range[1])]);
  }
  return out;
}
