/**
 * The work behind each job type. Each runner honours its AbortSignal and leaves
 * resumable state on disk, so pause/preempt/restart continue where they left off.
 */
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import getFileHash from "../db/queries/get_file_hash.sql";
import setFileHash from "../db/queries/set_file_hash.sql";
import setVerification from "../db/queries/set_verification.sql";
import { type EngineOptions, type TransferFile, transferFiles } from "../download/engine.ts";
import type { RateLimiter } from "../download/rate-limiter.ts";
import type { Events, Log } from "../events.ts";
import {
  type ArchiveMeta,
  buildMeta,
  filePath,
  isFileDone,
  isFilePresent,
  modelDir,
  partPath,
  readMeta,
  totalSize,
  verifyStatePath,
  writeMeta,
} from "../fs/archive-dir.ts";
import {
  fetchFiles,
  readPlan,
  removeEmptyStaging,
  stagedFiles,
  stagedPath,
  syncStaged,
  type UpdatePlan,
  withPlanLock,
  writePlan,
} from "../fs/update-plan.ts";
import { atomicWrite, exists, hashFile, pruneEmptyDirs, syncDir, walkFiles } from "../fs/util.ts";
import type { HubClient } from "../hub/client.ts";
import {
  commitUpdate,
  findArchive,
  finishInterruptedCommit,
  syncArchiveRow,
} from "../services/archive-rows.ts";
import type { StoreService } from "../services/stores.ts";
import { type Job, VerificationFailedError } from "./job.ts";
import type { JobManager, Runners } from "./manager.ts";

export interface RunnerDeps {
  db: Db;
  hub: HubClient;
  stores: StoreService;
  events: Events;
  log: Log;
  engine: { connections: number; chunkBytes: number; stallMs: number };
  /** Shared by every download's connections, so the bandwidth cap is global. */
  limiter?: RateLimiter;
  manager: () => JobManager;
  /** Queue a re-download of `paths` (used by verify's auto-repair). */
  repair: (repoId: string, paths: Array<string>, opts: { auto: boolean }) => Promise<Job>;
}

const VerifyState = z.object({
  sha: z.string(),
  ok: z.array(z.string()),
  bad: z.array(z.string()),
});

class StagedFileMismatch extends Error {
  constructor(paths: Array<string>) {
    const list = paths.slice(0, 3).join(", ") + (paths.length > 3 ? ", …" : "");
    super(
      `${paths.length} downloaded file(s) don't match the Hub's hash (${list}); the archive ` +
        "stays at its current commit. Retry to download them again.",
    );
    this.name = "StagedFileMismatch";
  }
}

/** Copy a directory file by file; already-copied files are skipped on resume. */
async function copyTree(src: string, dst: string, job: Job, signal: AbortSignal) {
  const files = await walkFiles(src);
  job.totalBytes = files.reduce((n, f) => n + f.size, 0);
  job.doneBytes = 0;
  for (const f of files) {
    signal.throwIfAborted();
    const out = join(dst, ...f.rel.split("/"));
    // LMSafe's own files (staged updates with recorded digests, journals) are
    // always copied: a same-size leftover from an earlier move isn't proof.
    const internal = f.rel.split("/")[0] === ".lmsafe";
    try {
      if (!internal && (await stat(out)).size === f.size) {
        job.doneBytes += f.size;
        continue;
      }
    } catch {
      // not copied yet
    }
    await mkdir(dirname(out), { recursive: true });
    const tmp = `${out}.lmsafe-copy`;
    job.activeFiles.set(f.rel, { done: 0, total: f.size });
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        job.doneBytes += chunk.length;
        const a = job.activeFiles.get(f.rel);
        if (a) {
          a.done += chunk.length;
        }
        cb(null, chunk);
      },
    });
    await pipeline(
      createReadStream(join(src, ...f.rel.split("/"))),
      counter,
      // flush: fsync before close, so the copy is on the destination's disk
      // before the source is deleted (a move must never lose the only copy).
      createWriteStream(tmp, { flush: true }),
      { signal },
    );
    await rename(tmp, out);
    await syncDir(dirname(out));
    job.activeFiles.delete(f.rel);
  }
}

export function createRunners(deps: RunnerDeps): Runners {
  const { db, hub, stores, events } = deps;

  const engineOptions = (): EngineOptions => ({
    fetch: hub.fetch,
    hubHeaders: () => hub.authHeaders(),
    hubOrigin: new URL(hub.endpoint).origin,
    connections: deps.engine.connections,
    chunkBytes: deps.engine.chunkBytes,
    stallMs: deps.engine.stallMs,
    limiter: deps.limiter,
  });

  // ----------------------------------------------------------------- download
  async function download(job: Job, signal: AbortSignal): Promise<void> {
    const store = stores.require(job.storeId ?? "");
    const dir = modelDir(store.path, job.repoId);
    if (job.reason === "update") {
      await finishInterruptedCommit(db, store.id, dir);
      const plan = await readPlan(dir);
      if (plan) {
        return applyUpdate(job, signal, store.id, dir, plan);
      }
      // No plan: it was committed or discarded; just top up the live archive.
    }
    let meta = await readMeta(dir);
    if (!meta) {
      const info = await hub.repoInfo(job.repoId, job.sha ?? job.revision);
      meta = buildMeta(info, job.revision, null);
      await writeMeta(dir, meta);
    }
    const m: ArchiveMeta = meta;
    job.sha = m.sha;
    job.totalBytes = totalSize(m);

    const todo: ArchiveMeta["files"] = [];
    let done = 0;
    for (const f of m.files) {
      if (await isFileDone(dir, m, f)) {
        done += f.size;
      } else {
        todo.push(f);
      }
    }
    job.doneBytes = done;
    await syncArchiveRow(db, store.id, dir, m);
    events.invalidate("archives");

    const sizes = new Map(todo.map((f) => [f.path, f.size]));
    const transfers: Array<TransferFile> = todo.map((f) => ({
      rel: f.path,
      size: f.size,
      identity: f.rhash ?? `${m.sha}:${f.path}:${f.size}`,
      url: hub.resolveUrl(m.repoId, m.sha, f.path),
      dest: filePath(dir, f.path),
      part: partPath(dir, f.path),
    }));

    const touch = (rel: string, n: number) => {
      const a = job.activeFiles.get(rel) ?? { done: 0, total: sizes.get(rel) ?? 0 };
      a.done += n;
      job.activeFiles.set(rel, a);
      job.doneBytes += n;
    };

    // Completed refetches leave the refetch list; persist meta serially.
    let metaWrites: Promise<void> = Promise.resolve();
    const persistMeta = () => {
      metaWrites = metaWrites.then(() => writeMeta(dir, m)).catch(() => {});
    };

    try {
      await transferFiles(transfers, engineOptions(), signal, {
        onResume: touch,
        onBytes: touch,
        onRetry: () => {
          job.retries++;
        },
        onFileDone: (rel) => {
          job.activeFiles.delete(rel);
          if (m.refetch.includes(rel)) {
            m.refetch = m.refetch.filter((p) => p !== rel);
            persistMeta();
          }
          events.jobsChanged();
        },
      });
    } finally {
      await metaWrites;
      await removeEmptyStaging(dir);
      await syncArchiveRow(db, store.id, dir, m).catch(() => {});
      events.invalidate("archives", "stores");
    }
  }

  /**
   * Fetch an update's files into staging, check them against the Hub's hashes
   * and commit. The live archive doesn't change until the commit.
   */
  async function applyUpdate(
    job: Job,
    signal: AbortSignal,
    storeId: string,
    dir: string,
    initial: UpdatePlan,
  ): Promise<void> {
    let plan = initial;
    const files = fetchFiles(plan);
    const staged = await stagedFiles(dir, plan);
    const todo = files.filter((f) => !staged.has(f.path));
    // A file downloaded again must be hashed again.
    if (todo.some((f) => plan.verified[f.path])) {
      const verified = { ...plan.verified };
      for (const f of todo) {
        delete verified[f.path];
      }
      plan = { ...plan, verified };
      const next = plan;
      await withPlanLock(dir, () => writePlan(dir, next));
    }
    job.sha = plan.meta.sha;
    job.totalBytes = totalSize(plan.meta);
    job.doneBytes = job.totalBytes - todo.reduce((n, f) => n + f.size, 0);
    const live = await readMeta(dir);
    if (live) {
      await syncArchiveRow(db, storeId, dir, live);
    }
    events.invalidate("archives");

    const sizes = new Map(todo.map((f) => [f.path, f.size]));
    const touch = (rel: string, n: number) => {
      const a = job.activeFiles.get(rel) ?? { done: 0, total: sizes.get(rel) ?? 0 };
      a.done += n;
      job.activeFiles.set(rel, a);
      job.doneBytes += n;
    };
    try {
      await transferFiles(
        todo.map((f) => ({
          rel: f.path,
          size: f.size,
          identity: f.rhash ?? `${plan.meta.sha}:${f.path}:${f.size}`,
          url: hub.resolveUrl(plan.meta.repoId, plan.meta.sha, f.path),
          dest: stagedPath(dir, f.path),
          part: partPath(dir, f.path),
        })),
        engineOptions(),
        signal,
        {
          onResume: touch,
          onBytes: touch,
          onRetry: () => {
            job.retries++;
          },
          onFileDone: (rel) => {
            job.activeFiles.delete(rel);
            events.jobsChanged();
          },
        },
      );
    } finally {
      if (live) {
        await syncArchiveRow(db, storeId, dir, live).catch(() => {});
      }
      events.invalidate("archives", "stores");
    }

    // Nothing goes live unless it matches the hash the Hub published.
    const bad: Array<string> = [];
    for (const f of files) {
      if (!f.rhash || plan.verified[f.path] === f.rhash) {
        continue;
      }
      signal.throwIfAborted();
      const abs = stagedPath(dir, f.path);
      job.activeFiles.set(f.path, { done: 0, total: f.size });
      const digest = await hashFile(abs, f.lfs ? "sha256" : "gitblob", {
        signal,
        onBytes: (n) => {
          const a = job.activeFiles.get(f.path);
          if (a) {
            a.done += n;
          }
        },
      });
      job.activeFiles.delete(f.path);
      if (digest === f.rhash) {
        await syncStaged(dir, [f.path]); // the digest must never outlive the file it vouches for
        plan = { ...plan, verified: { ...plan.verified, [f.path]: digest } };
        const next = plan;
        await withPlanLock(dir, () => writePlan(dir, next));
      } else {
        bad.push(f.path);
        await rm(abs, { force: true });
      }
    }
    if (bad.length) {
      if (live) {
        await syncArchiveRow(db, storeId, dir, live).catch(() => {});
      }
      throw new StagedFileMismatch(bad);
    }

    // Past this point the job can't be paused or cancelled: a commit only goes
    // forward. If the process dies part-way, startup recovery finishes it.
    job.uninterruptible = true;
    signal.throwIfAborted(); // a stop that landed before the flag still wins
    const committed = plan;
    try {
      await withPlanLock(dir, () => commitUpdate(db, storeId, dir, committed));
    } catch (error) {
      // The plan says "committing" now; show that, and let a retry or restart finish it.
      const meta = await readMeta(dir);
      if (meta) {
        await syncArchiveRow(db, storeId, dir, meta).catch(() => {});
      }
      throw error;
    } finally {
      events.invalidate("archives", "stores");
    }
  }

  // --------------------------------------------------------------------- move
  async function move(job: Job, signal: AbortSignal): Promise<void> {
    const rec = findArchive(db, job.repoId);
    if (!rec) {
      throw new Error("archive no longer exists");
    }
    const dest = stores.require(job.storeId ?? "");
    const srcStore = stores.get(rec.storeId);
    const src = rec.path;
    const target = modelDir(dest.path, job.repoId);

    if (resolve(src) !== resolve(target)) {
      await mkdir(dirname(target), { recursive: true });
      let renamed = false;
      if (!(await exists(target))) {
        try {
          await rename(src, target); // same filesystem: instant
          renamed = true;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EXDEV") {
            throw error;
          }
        }
      }
      if (!renamed) {
        await copyTree(src, target, job, signal);
        await rm(src, { recursive: true, force: true });
      }
      if (srcStore) {
        await pruneEmptyDirs(src, srcStore.path);
      }
    }

    const meta = await readMeta(target);
    if (meta) {
      await syncArchiveRow(db, dest.id, target, meta);
    }
    // A paused download of this model now resumes into the new store.
    const manager = deps.manager();
    for (const dl of manager.activeFor(job.repoId, "download")) {
      if (dl.status === "paused") {
        manager.update(dl, { storeId: dest.id });
      }
    }
    events.invalidate("archives", "stores");
  }

  // ------------------------------------------------------------------- verify
  async function verify(job: Job, signal: AbortSignal): Promise<void> {
    const rec = findArchive(db, job.repoId);
    if (!rec) {
      throw new Error("archive no longer exists");
    }
    const dir = rec.path;
    const meta = await readMeta(dir);
    if (!meta) {
      throw new Error("missing .lmsafe.json metadata; re-import the store");
    }

    const statePath = verifyStatePath(dir);
    let state: z.infer<typeof VerifyState> = { sha: meta.sha, ok: [], bad: [] };
    try {
      const saved = VerifyState.parse(JSON.parse(await readFile(statePath, "utf8")));
      if (saved.sha === meta.sha) {
        state = saved;
      }
    } catch {
      // fresh run
    }
    const ok = new Set(state.ok);
    const bad = new Set(state.bad);
    const save = () =>
      atomicWrite(statePath, JSON.stringify({ sha: meta.sha, ok: [...ok], bad: [...bad] }), {
        durable: false,
      });

    const present: ArchiveMeta["files"] = [];
    for (const f of meta.files) {
      if (await isFilePresent(dir, f.path, f.size)) {
        present.push(f);
      }
    }
    job.totalBytes = present.reduce((n, f) => n + f.size, 0);
    job.doneBytes = present
      .filter((f) => ok.has(f.path) || bad.has(f.path))
      .reduce((n, f) => n + f.size, 0);

    try {
      for (const f of present) {
        if (ok.has(f.path) || bad.has(f.path)) {
          continue;
        }
        signal.throwIfAborted();
        const abs = filePath(dir, f.path);
        const st = await stat(abs);
        const algo = f.lfs ? "sha256" : "gitblob";
        const cached = getFileHash.runSync(db, { repoId: job.repoId, path: f.path });
        let digest: string;
        if (
          cached &&
          cached.algo === algo &&
          cached.size === st.size &&
          cached.mtimeMs === st.mtimeMs
        ) {
          digest = cached.hash;
          job.doneBytes += f.size;
        } else {
          job.activeFiles.set(f.path, { done: 0, total: f.size });
          digest = await hashFile(abs, algo, {
            signal,
            onBytes: (n) => {
              job.doneBytes += n;
              const a = job.activeFiles.get(f.path);
              if (a) {
                a.done += n;
              }
            },
          });
          job.activeFiles.delete(f.path);
          setFileHash.runSync(db, {
            repoId: job.repoId,
            path: f.path,
            size: st.size,
            mtimeMs: st.mtimeMs,
            algo,
            hash: digest,
          });
        }
        if (f.rhash == null || digest === f.rhash) {
          ok.add(f.path);
        } else {
          bad.add(f.path);
        }
        await save();
      }
    } catch (error) {
      await save().catch(() => {});
      throw error;
    }

    await rm(statePath, { force: true });
    const badList = [...bad].sort();
    const attempted = badList.length ? rec.repairAttempted : [];
    setVerification.runSync(db, {
      repoId: job.repoId,
      badFiles: JSON.stringify(badList),
      repairAttempted: JSON.stringify(attempted),
      verifiedAt: nowIso(),
    });
    events.invalidate("archives");

    if (badList.length === 0) {
      return;
    }
    const summary = badList.slice(0, 3).join(", ") + (badList.length > 3 ? ", …" : "");
    if (job.autoRepair) {
      const fresh = badList.filter((p) => !attempted.includes(p));
      if (fresh.length > 0) {
        await deps.repair(job.repoId, fresh, { auto: true });
        throw new VerificationFailedError(
          `${badList.length} file(s) failed verification (${summary}); re-downloading ${fresh.length}`,
          badList,
          fresh.length,
        );
      }
    }
    throw new VerificationFailedError(
      `${badList.length} file(s) failed verification: ${summary}`,
      badList,
      0,
    );
  }

  return { download, move, verify };
}
