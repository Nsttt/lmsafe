/**
 * Segmented, resumable HTTP downloader for Hub files.
 *
 * The Hub's resolve endpoint redirects LFS files to a CDN and Xet-backed files
 * to the Xet bridge, and both honour `Range`. So one engine covers every file
 * type with byte-level resume and no Xet client:
 *
 * - Each file downloads into a preallocated `.part` under `.lmsafe/parts/`, with a
 *   sidecar (`.part.json`) recording the byte ranges durably written.
 * - Missing ranges are cut into chunks; a pool of N connections pulls chunks
 *   across all files of the job (in file order, so files complete early).
 * - A chunk that stalls (no bytes for `stallMs`) or fails transiently is retried
 *   with backoff, resuming from what already landed. Signed CDN URLs are cached
 *   per file and dropped when they expire.
 * - Complete files are fsynced and renamed into place atomically.
 * - Abort (pause) flushes the sidecars, so the next run fetches only the gaps.
 * - An optional shared `RateLimiter` caps the bytes read across every connection
 *   of every job. Time spent waiting on it never counts as a stall; while it is
 *   paused, connections are released and wait to reopen without spending retries
 *   (except a response that ignored Range, which is held so its prefix isn't re-read).
 */

import type { FileHandle } from "node:fs/promises";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { atomicWrite, syncDir } from "../fs/util.ts";
import { chunk, type Range, RangeSet } from "./range-set.ts";
import type { RateLimiter } from "./rate-limiter.ts";

export interface TransferFile {
  /** Repo-relative path (used for progress reporting). */
  rel: string;
  size: number;
  /** Identity of the content (expected hash); a part for different content is discarded. */
  identity: string;
  /** Hub resolve URL (pinned to a commit). */
  url: string;
  /** Final destination path. */
  dest: string;
  /** Staging path of the partial file. */
  part: string;
}

export interface EngineOptions {
  fetch: typeof fetch;
  /** Auth headers, sent only to `hubOrigin` (never to CDN redirect targets). */
  hubHeaders: () => Record<string, string>;
  hubOrigin: string;
  connections: number;
  chunkBytes: number;
  stallMs: number;
  maxRetries?: number;
  /** Bandwidth cap shared with every other transfer; omitted = unthrottled. */
  limiter?: RateLimiter;
}

export interface TransferCallbacks {
  /** Bytes already on disk for a file when the run starts. */
  onResume?: (rel: string, bytes: number) => void;
  /** New bytes written. */
  onBytes?: (rel: string, bytes: number) => void;
  onFileDone?: (rel: string) => void;
  /** A chunk is being retried after a transient error. */
  onRetry?: (rel: string, error: string) => void;
}

export class TransferError extends Error {
  readonly permanent: boolean;
  constructor(message: string, permanent = false) {
    super(message);
    this.name = "TransferError";
    this.permanent = permanent;
  }
}

const Sidecar = z.object({
  identity: z.string(),
  size: z.number(),
  ranges: z.array(z.tuple([z.number(), z.number()])),
});

/**
 * Periodic checkpoints fsync the part file before recording its ranges, so the
 * sidecar never claims bytes a power cut could lose. They run every few seconds
 * rather than continuously, since fsync on a large dirty file is expensive.
 */
const SIDECAR_FLUSH_MS = 5000;

class FileState {
  readonly file: TransferFile;
  readonly ranges: RangeSet;
  handle: FileHandle | null = null;
  pending = 0;
  #lastFlush = 0;
  #dirty = false;
  cachedUrl: string | null = null;

  constructor(file: TransferFile, ranges: RangeSet) {
    this.file = file;
    this.ranges = ranges;
  }

  get sidecarPath() {
    return `${this.file.part}.json`;
  }

  get complete() {
    return this.ranges.contains(0, this.file.size);
  }

  #opening: Promise<FileHandle> | null = null;

  /** Open (once) the part file, preallocated to the full size. Safe to call concurrently. */
  open(): Promise<FileHandle> {
    if (this.handle) {
      return Promise.resolve(this.handle);
    }
    this.#opening ??= (async () => {
      await mkdir(dirname(this.file.part), { recursive: true });
      // "a" creates without truncating; then reopen "r+" for positional writes.
      await (await open(this.file.part, "a")).close();
      const handle = await open(this.file.part, "r+");
      const { size } = await handle.stat();
      if (size !== this.file.size) {
        await handle.truncate(this.file.size);
      }
      this.handle = handle;
      this.#opening = null;
      return handle;
    })();
    return this.#opening;
  }

  mark(start: number, end: number) {
    this.ranges.add(start, end);
    this.#dirty = true;
  }

  #flushing: Promise<void> = Promise.resolve();

  /**
   * Persist the covered ranges (throttled unless forced). Flushes are serialized.
   * `durable: false` skips the fsync: used when pausing, where the process stays
   * alive (the page cache still holds the data) and pause must feel instant. The
   * post-download verify catches the power-cut-right-after-pause corner case.
   */
  flush(force = false, durable = true): Promise<void> {
    if (!this.#dirty) {
      return this.#flushing;
    }
    const now = Date.now();
    if (!force && now - this.#lastFlush < SIDECAR_FLUSH_MS) {
      return Promise.resolve();
    }
    this.#lastFlush = now;
    this.#flushing = this.#flushing.then(async () => {
      if (!this.#dirty) {
        return;
      }
      this.#dirty = false;
      const ranges = this.ranges.toJSON().map(([s, e]): [number, number] => [s, e]);
      // Data before metadata: the sidecar must never claim bytes that aren't durable.
      if (durable) {
        await this.handle?.datasync();
      }
      const body: z.infer<typeof Sidecar> = {
        identity: this.file.identity,
        size: this.file.size,
        ranges,
      };
      // Losing the sidecar only means re-fetching; skip its own fsyncs (checkpoints are frequent).
      await atomicWrite(this.sidecarPath, JSON.stringify(body), { durable: false });
    });
    return this.#flushing;
  }

  async close(): Promise<void> {
    await this.#flushing.catch(() => {});
    const h = this.handle;
    this.handle = null;
    await h?.close();
  }
}

async function loadRanges(file: TransferFile): Promise<RangeSet> {
  try {
    const data = Sidecar.parse(JSON.parse(await readFile(`${file.part}.json`, "utf8")));
    if (data.identity === file.identity && data.size === file.size) {
      return new RangeSet(data.ranges.filter(([s, e]) => s >= 0 && e <= file.size));
    }
  } catch {
    // no sidecar or unreadable: start fresh
  }
  // Stale or orphaned part: discard so we never mix contents.
  await rm(file.part, { force: true });
  await rm(`${file.part}.json`, { force: true });
  return new RangeSet();
}

interface WorkItem {
  state: FileState;
  range: Range;
}

const isAbort = (err: unknown) =>
  err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");

function backoff(attempt: number): number {
  const base = Math.min(30_000, 1000 * 2 ** attempt);
  return base / 2 + Math.random() * (base / 2);
}

/**
 * Download `files` (skipping nothing: callers pass only files that need work).
 * Resolves when all are complete; rejects with AbortError if `signal` aborts,
 * or TransferError when a chunk keeps failing.
 */
export async function transferFiles(
  files: Array<TransferFile>,
  opts: EngineOptions,
  signal: AbortSignal,
  cb: TransferCallbacks = {},
): Promise<void> {
  const states: Array<FileState> = [];
  const queue: Array<WorkItem> = [];
  const maxRetries = opts.maxRetries ?? 8;
  const limiter = opts.limiter;

  const finish = async (state: FileState) => {
    const h = await state.open();
    await h.datasync();
    await state.close();
    await mkdir(dirname(state.file.dest), { recursive: true });
    await rename(state.file.part, state.file.dest);
    await syncDir(dirname(state.file.dest));
    await rm(state.sidecarPath, { force: true });
    cb.onFileDone?.(state.file.rel);
  };

  for (const file of files) {
    signal.throwIfAborted();
    if (file.size === 0) {
      await mkdir(dirname(file.dest), { recursive: true });
      await writeFile(file.dest, "");
      await rm(file.part, { force: true });
      cb.onFileDone?.(file.rel);
      continue;
    }
    const ranges = await loadRanges(file);
    const state = new FileState(file, ranges);
    states.push(state);
    if (ranges.covered > 0) {
      cb.onResume?.(file.rel, ranges.covered);
    }
    if (state.complete) {
      await finish(state);
      continue;
    }
    for (const gap of ranges.missing(0, file.size)) {
      for (const r of chunk(gap, opts.chunkBytes)) {
        queue.push({ state, range: r });
        state.pending++;
      }
    }
  }

  let failure: Error | null = null;
  // Stop sibling workers when one fails for good.
  const stop = new AbortController();
  const combined = AbortSignal.any([signal, stop.signal]);

  const runItem = async (item: WorkItem) => {
    const { state } = item;
    let attempt = 0;
    for (;;) {
      combined.throwIfAborted();
      // Bandwidth paused by the schedule: hold here (no connection, no retries spent).
      if (limiter?.paused) {
        await limiter.whenOpen(combined);
      }
      const gaps = state.ranges.missing(item.range[0], item.range[1]);
      if (gaps.length === 0) {
        return;
      }
      const [start, end] = [gaps[0]![0], gaps.at(-1)![1]];
      try {
        await fetchRange(state, start, end);
        attempt = 0; // progress resets the retry budget
      } catch (error) {
        if (combined.aborted) {
          throw combined.reason ?? error;
        }
        const message = error instanceof Error ? error.message : String(error);
        if (error instanceof TransferError && error.permanent) {
          throw error;
        }
        if (++attempt > maxRetries) {
          throw new TransferError(
            `${state.file.rel}: ${message} (gave up after ${maxRetries} retries)`,
          );
        }
        cb.onRetry?.(state.file.rel, message);
        await sleep(backoff(attempt - 1), undefined, { signal: combined });
      }
    }
  };

  const fetchRange = async (state: FileState, start: number, end: number) => {
    const ctrl = new AbortController();
    const requestSignal = AbortSignal.any([combined, ctrl.signal]);
    let stalled = false;
    let timer = setTimeout(() => {
      stalled = true;
      ctrl.abort();
    }, opts.stallMs);
    const resetTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        stalled = true;
        ctrl.abort();
      }, opts.stallMs);
    };

    const url = state.cachedUrl ?? state.file.url;
    const toHub = new URL(url).origin === opts.hubOrigin;
    try {
      let res: Response;
      try {
        res = await opts.fetch(url, {
          headers: {
            ...(toHub ? opts.hubHeaders() : null),
            Range: `bytes=${start}-${end - 1}`,
            "Accept-Encoding": "identity",
          },
          redirect: "follow",
          signal: requestSignal,
        });
      } catch (error) {
        if (stalled) {
          throw new TransferError("connection stalled");
        }
        throw error;
      }

      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        if (state.cachedUrl && [400, 401, 403, 404, 410].includes(res.status)) {
          state.cachedUrl = null; // signed CDN URL expired: re-resolve through the Hub
          throw new TransferError(`signed URL rejected (${res.status})`);
        }
        if (res.status === 401 || res.status === 403) {
          throw new TransferError(
            `access denied (${res.status}): the repo is gated or private; set an HF token with access`,
            true,
          );
        }
        if (res.status === 404) {
          throw new TransferError("file not found on the Hub (404)", true);
        }
        if (res.status === 416) {
          throw new TransferError("range not satisfiable (416): remote file changed", true);
        }
        throw new TransferError(`HTTP ${res.status}`);
      }
      if (!state.cachedUrl && res.redirected && new URL(res.url).origin !== opts.hubOrigin) {
        state.cachedUrl = res.url;
      }

      // 206: body starts at `start`. 200: the server ignored Range and sends the
      // whole file, so skip ahead to `start` (wasteful, but correct).
      let skip = 0;
      if (res.status === 206) {
        const cr = res.headers.get("content-range");
        const m = cr ? /bytes (\d+)-(\d+)\/(\d+|\*)/.exec(cr) : null;
        if (!m || Number(m[1]) !== start) {
          await res.body?.cancel().catch(() => {});
          throw new TransferError(`unexpected Content-Range: ${cr ?? "missing"}`);
        }
        if (m[3] !== "*" && Number(m[3]) !== state.file.size) {
          await res.body?.cancel().catch(() => {});
          throw new TransferError(
            `remote size ${m[3]} differs from expected ${state.file.size}`,
            true,
          );
        }
      } else {
        skip = start;
      }
      if (!res.body) {
        throw new TransferError("empty response body");
      }

      const handle = await state.open();
      let pos = start;
      /** Write what arrived; true once the range is complete. */
      const consume = async (value: Uint8Array): Promise<boolean> => {
        let buf = value;
        if (skip > 0) {
          if (buf.length <= skip) {
            skip -= buf.length;
            return false;
          }
          buf = buf.subarray(skip);
          skip = 0;
        }
        const take = Math.min(buf.length, end - pos);
        if (take <= 0) {
          return true;
        }
        let written = 0;
        while (written < take) {
          const { bytesWritten } = await handle.write(buf, written, take - written, pos + written);
          written += bytesWritten;
        }
        state.mark(pos, pos + take);
        pos += take;
        cb.onBytes?.(state.file.rel, take);
        await state.flush();
        return pos >= end;
      };
      // A server that ignored Range sends from byte 0, so reconnecting would re-read the prefix.
      const resumable = res.status === 206;
      let released = false;
      for await (const value of res.body) {
        resetTimer();
        let granted = true;
        if (limiter && !limiter.unlimited) {
          // Waiting for bandwidth is not a stall: stop the clock until the bytes are granted.
          clearTimeout(timer);
          granted = await limiter.take(value.length, requestSignal);
          // Without Range, hold the connection through a pause instead of losing its progress.
          while (!granted && !resumable) {
            await limiter.whenOpen(requestSignal);
            granted = await limiter.take(value.length, requestSignal);
          }
          resetTimer();
        }
        // Bytes already received are kept even when the limiter just paused.
        if (await consume(value)) {
          break;
        }
        if (!granted) {
          released = true;
          break; // leaving the loop cancels the body and frees the connection
        }
      }
      if (released) {
        return;
      } // runItem waits for the limiter to reopen, then resumes the gap
      if (pos < end) {
        if (stalled) {
          throw new TransferError("connection stalled");
        }
        throw new TransferError("connection closed early");
      }
    } catch (error) {
      if (stalled && isAbort(error)) {
        throw new TransferError("connection stalled");
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };

  let next = 0;
  const worker = async () => {
    while (!failure && next < queue.length) {
      const item = queue[next++]!;
      try {
        await runItem(item);
      } catch (error) {
        if (!failure) {
          failure = error instanceof Error ? error : new Error(String(error));
        }
        stop.abort(failure);
        return;
      }
      item.state.pending--;
      if (item.state.pending === 0 && item.state.complete) {
        try {
          await finish(item.state);
        } catch (error) {
          if (!failure) {
            failure = error instanceof Error ? error : new Error(String(error));
          }
          stop.abort(failure);
          return;
        }
      }
    }
  };

  try {
    const n = Math.max(1, Math.min(opts.connections, queue.length));
    await Promise.all(Array.from({ length: n }, worker));
  } finally {
    // Persist progress for everything still open (pause, failure, or success).
    await Promise.all(
      states.map(async (s) => {
        if (s.handle) {
          await s.flush(true, false).catch(() => {});
          await s.close().catch(() => {});
        }
      }),
    );
  }

  if (signal.aborted) {
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  }
  if (failure) {
    throw failure;
  }
}
