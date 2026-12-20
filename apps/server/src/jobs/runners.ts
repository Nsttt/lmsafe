/**
 * The work behind each job type. Each runner honours its AbortSignal and leaves
 * resumable state on disk, so pause/preempt/restart continue where they left off.
 */
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, rmdir, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import deleteFileHash from "../db/queries/delete_file_hash.sql";
import getFileHash from "../db/queries/get_file_hash.sql";
import setFileHash from "../db/queries/set_file_hash.sql";
import setVerification from "../db/queries/set_verification.sql";
import { type EngineOptions, type TransferFile, transferFiles } from "../download/engine.ts";
import type { Events, Log } from "../events.ts";
import {
  type ArchiveMeta,
  buildMeta,
  filePath,
  internalDir,
  isFileDone,
  isFilePresent,
  type MetaFile,
  modelDir,
  packedDir,
  packedPath,
  partPath,
  preferPlainFiles,
  readMeta,
  totalSize,
  verifyStatePath,
  writeMeta,
} from "../fs/archive-dir.ts";
import {
  atomicWrite,
  exists,
  hashFile,
  pruneEmptyDirs,
  syncDir,
  syncUpTo,
  walkFiles,
} from "../fs/util.ts";
import type { HubClient } from "../hub/client.ts";
import { PackCorruptError } from "../pack/codec.ts";
import {
  hashPacked,
  isUnpackable,
  type PackCandidate,
  packCandidates,
  packFile,
  sweepPacked,
  unpackTo,
} from "../pack/store.ts";
import { findArchive, syncArchiveRow } from "../services/archive-rows.ts";
import type { StoreService } from "../services/stores.ts";
import type { Job } from "./job.ts";
import type { JobManager, Runners } from "./manager.ts";

export interface RunnerDeps {
  db: Db;
  hub: HubClient;
  stores: StoreService;
  events: Events;
  log: Log;
  engine: { connections: number; chunkBytes: number; stallMs: number };
  manager: () => JobManager;
  /** Queue a re-download of `paths` (used by verify's auto-repair). */
  repair: (repoId: string, paths: string[], opts: { auto: boolean }) => Promise<unknown>;
}

const VerifyState = z.object({
  sha: z.string(),
  ok: z.array(z.string()),
  bad: z.array(z.string()),
});

/** While unpacking, reclaim shared objects after about this many restored bytes. */
const UNPACK_SWEEP_BYTES = 8 * 1024 ** 3;

/** Drop `.lmsafe/parts` (and `.lmsafe`) once nothing is staged there. */
async function removeEmptyStaging(dir: string): Promise<void> {
  for (const d of [join(dir, ".lmsafe", "parts"), join(dir, ".lmsafe")]) {
    try {
      await rmdir(d);
    } catch {
      return; // not empty (or gone): stop
    }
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
  });

  /**
   * Drop packed data nothing needs any more and bring the archive's cached row
   * up to date. Runs at the end of every job that can change what is packed.
   */
  async function settle(storeId: string, dir: string, meta: ArchiveMeta): Promise<void> {
    // Record first, sweep second. The sweep reclaims whatever `meta` no longer
    // lists as packed, so `.lmsafe.json` has to say the same on disk before it
    // runs: a failed write here throws and nothing is swept.
    if (meta.objectBytes > 0 || meta.files.some((f) => f.packed != null)) {
      await preferPlainFiles(dir, meta);
      await writeMeta(dir, meta);
      meta.objectBytes = await sweepPacked(dir, meta);
      await writeMeta(dir, meta);
    } else if (await exists(packedDir(dir))) {
      await writeMeta(dir, meta);
      await sweepPacked(dir, meta); // containers left by files that are no longer packed
    }
    await removeEmptyStaging(dir);
    await syncArchiveRow(db, storeId, dir, meta);
    events.invalidate("archives", "stores");
  }

  // ----------------------------------------------------------------- download
  async function download(job: Job, signal: AbortSignal): Promise<void> {
    const store = stores.require(job.storeId ?? "");
    const dir = modelDir(store.path, job.repoId);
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
      if (await isFileDone(dir, m, f)) done += f.size;
      else todo.push(f);
    }
    job.doneBytes = done;
    await syncArchiveRow(db, store.id, dir, m);
    events.invalidate("archives");

    const sizes = new Map(todo.map((f) => [f.path, f.size]));
    const transfers: TransferFile[] = todo.map((f) => ({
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

    let finished = false;
    try {
      await transferFiles(transfers, engineOptions(), signal, {
        onResume: touch,
        onBytes: touch,
        onRetry: () => {
          job.retries++;
        },
        onFileDone: (rel) => {
          job.activeFiles.delete(rel);
          const file = m.files.find((f) => f.path === rel);
          if (file?.packed != null) {
            // A freshly downloaded file replaces its packed copy (a repair, or an
            // update). The packed copy is given up once that is on record, so in
            // this order and for this file alone: the replacement's folders reach
            // the disk, then the record changes, then it is written.
            const folder = dirname(filePath(dir, rel));
            metaWrites = metaWrites
              .then(async () => {
                await syncUpTo(folder, resolve(dir));
                delete file.packed;
                m.refetch = m.refetch.filter((p) => p !== rel);
                await writeMeta(dir, m);
              })
              .catch(() => {});
          } else if (m.refetch.includes(rel)) {
            m.refetch = m.refetch.filter((p) => p !== rel);
            persistMeta();
          }
          events.jobsChanged();
        },
      });
      finished = true;
    } finally {
      await metaWrites;
      if (finished) {
        await settle(store.id, dir, m).catch(() => {});
      } else {
        // Paused or failed: the packed copies of files still waiting to be
        // replaced stay until their replacements are in.
        await removeEmptyStaging(dir);
        await syncArchiveRow(db, store.id, dir, m).catch(() => {});
        events.invalidate("archives", "stores");
      }
    }
  }

  // --------------------------------------------------------------------- move
  async function move(job: Job, signal: AbortSignal): Promise<void> {
    const rec = findArchive(db, job.repoId);
    if (!rec) throw new Error("archive no longer exists");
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
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
        }
      }
      if (!renamed) {
        await copyTree(src, target, job, signal);
        await rm(src, { recursive: true, force: true });
      }
      if (srcStore) await pruneEmptyDirs(src, srcStore.path);
    }

    const meta = await readMeta(target);
    if (meta) await syncArchiveRow(db, dest.id, target, meta);
    // A paused download of this model now resumes into the new store.
    const manager = deps.manager();
    for (const dl of manager.activeFor(job.repoId, "download")) {
      if (dl.status === "paused") manager.update(dl, { storeId: dest.id });
    }
    events.invalidate("archives", "stores");
  }

  /** Copy a directory file by file; already-copied files are skipped on resume. */
  async function copyTree(src: string, dst: string, job: Job, signal: AbortSignal) {
    const files = await walkFiles(src);
    job.totalBytes = files.reduce((n, f) => n + f.size, 0);
    job.doneBytes = 0;
    for (const f of files) {
      signal.throwIfAborted();
      const out = join(dst, ...f.rel.split("/"));
      try {
        if ((await stat(out)).size === f.size) {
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
          if (a) a.done += chunk.length;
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

  // ------------------------------------------------------------------- verify
  async function verify(job: Job, signal: AbortSignal): Promise<void> {
    const rec = findArchive(db, job.repoId);
    if (!rec) throw new Error("archive no longer exists");
    const dir = rec.path;
    const meta = await readMeta(dir);
    if (!meta) throw new Error("missing .lmsafe.json metadata; re-import the store");

    const statePath = verifyStatePath(dir);
    let state: z.infer<typeof VerifyState> = { sha: meta.sha, ok: [], bad: [] };
    try {
      const saved = VerifyState.parse(JSON.parse(await readFile(statePath, "utf8")));
      if (saved.sha === meta.sha) state = saved;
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
    for (const f of meta.files) if (await isFilePresent(dir, f)) present.push(f);
    job.totalBytes = present.reduce((n, f) => n + f.size, 0);
    job.doneBytes = present
      .filter((f) => ok.has(f.path) || bad.has(f.path))
      .reduce((n, f) => n + f.size, 0);

    try {
      for (const f of present) {
        if (ok.has(f.path) || bad.has(f.path)) continue;
        signal.throwIfAborted();
        const algo = f.lfs ? "sha256" : "gitblob";
        const onBytes = (n: number) => {
          job.doneBytes += n;
          const a = job.activeFiles.get(f.path);
          if (a) a.done += n;
        };
        if (f.packed != null) {
          // A packed file is decoded and hashed every time: the container's mtime
          // says nothing about the shared objects it is made of.
          job.activeFiles.set(f.path, { done: 0, total: f.size });
          let digest: string | null = null;
          try {
            digest = await hashPacked(dir, f.path, algo, { signal, onBytes });
          } catch (err) {
            if (!(err instanceof PackCorruptError)) throw err;
          }
          job.activeFiles.delete(f.path);
          if (digest !== null && (f.rhash == null || digest === f.rhash)) ok.add(f.path);
          else bad.add(f.path);
          await save();
          continue;
        }
        const abs = filePath(dir, f.path);
        const st = await stat(abs);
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
          digest = await hashFile(abs, algo, { signal, onBytes });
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
        if (f.rhash == null || digest === f.rhash) ok.add(f.path);
        else bad.add(f.path);
        await save();
      }
    } catch (err) {
      await save().catch(() => {});
      throw err;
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

    if (badList.length === 0) return;
    const summary = badList.slice(0, 3).join(", ") + (badList.length > 3 ? ", …" : "");
    if (job.autoRepair) {
      const fresh = badList.filter((p) => !attempted.includes(p));
      if (fresh.length > 0) {
        await deps.repair(job.repoId, fresh, { auto: true });
        throw new Error(
          `${badList.length} file(s) failed verification (${summary}); re-downloading ${fresh.length}`,
        );
      }
    }
    throw new Error(`${badList.length} file(s) failed verification: ${summary}`);
  }

  // --------------------------------------------------------------------- pack

  /** The archive a pack or unpack job works on. */
  async function packTarget(job: Job) {
    const rec = findArchive(db, job.repoId);
    if (!rec) throw new Error("archive no longer exists");
    const meta = await readMeta(rec.path);
    if (!meta) throw new Error("missing .lmsafe.json metadata; re-import the store");
    // Settle what an interrupted run left half done before planning this one.
    if (await preferPlainFiles(rec.path, meta)) await writeMeta(rec.path, meta);
    return { rec, dir: rec.path, meta };
  }

  /** Put a file's record back to `before` after a metadata write that did not happen. */
  const restore = (f: MetaFile, before: MetaFile) => {
    delete f.packed;
    delete f.incompressible;
    Object.assign(f, before);
  };

  const progressFor = (job: Job, f: MetaFile) => {
    job.activeFiles.set(f.path, { done: 0, total: f.size });
    return (n: number) => {
      job.doneBytes += n;
      const a = job.activeFiles.get(f.path);
      if (a) a.done += n;
    };
  };

  /**
   * Pack every large file that isn't packed yet. A file's original is removed
   * only after its packed copy has been read back to the same sha256 and
   * `.lmsafe.json` records it as packed, so stopping at any point loses nothing.
   */
  async function pack(job: Job, signal: AbortSignal): Promise<void> {
    const { rec, dir, meta } = await packTarget(job);
    const todo: PackCandidate[] = [];
    for (const c of packCandidates(meta.files)) {
      if (await isFileDone(dir, meta, c.file)) todo.push(c);
    }
    job.totalBytes = todo.reduce((n, c) => n + c.file.size, 0);
    job.doneBytes = 0;
    let done = 0;
    try {
      for (const { file: f, mayShare } of todo) {
        signal.throwIfAborted();
        const result = await packFile(dir, f.path, {
          signal,
          mayShare,
          expectSha256: f.lfs ? f.rhash : null,
          onBytes: progressFor(job, f),
        });
        const before = { ...f };
        if (result.kept) {
          f.packed = result.containerBytes;
          delete f.incompressible;
        } else {
          f.incompressible = true;
        }
        try {
          await writeMeta(dir, meta);
        } catch (err) {
          // What is in memory decides what the cleanup below removes: it must never
          // say "packed" for a file whose record on disk still says it is not.
          restore(f, before);
          throw err;
        }
        if (result.kept) {
          await rm(filePath(dir, f.path), { force: true });
          await syncDir(dirname(filePath(dir, f.path)));
          deleteFileHash.runSync(db, { repoId: job.repoId, path: f.path });
        }
        job.activeFiles.delete(f.path);
        done += f.size;
        job.doneBytes = done;
        events.jobsChanged();
      }
    } finally {
      await settle(rec.storeId, dir, meta).catch(() => {});
    }
  }

  // ------------------------------------------------------------------- unpack

  /** Restore every packed file to the plain file it was, checked against its sha256. */
  async function unpack(job: Job, signal: AbortSignal): Promise<void> {
    const { rec, dir, meta } = await packTarget(job);
    const todo = meta.files.filter((f) => isUnpackable(meta, f));
    job.totalBytes = todo.reduce((n, f) => n + f.size, 0);
    job.doneBytes = 0;
    let done = 0;
    let sinceSweep = 0;
    try {
      for (const f of todo) {
        signal.throwIfAborted();
        const staged = `${partPath(dir, f.path)}.unpack`;
        const digest = await unpackTo(dir, f.path, staged, {
          signal,
          onBytes: progressFor(job, f),
        });
        if (f.lfs && f.rhash && digest !== f.rhash) {
          await rm(staged, { force: true });
          throw new Error(`${f.path} unpacks to a file that fails its hash; repair it instead`);
        }
        const dest = filePath(dir, f.path);
        await mkdir(dirname(dest), { recursive: true });
        await rename(staged, dest);
        // Its folders may be new as well (pruned when the file was packed): all of
        // them have to be on disk before the packed copy is given up.
        await syncUpTo(dirname(dest), resolve(dir));
        await pruneEmptyDirs(staged, internalDir(dir));
        const container = packedPath(dir, f.path);
        const before = { ...f };
        delete f.packed;
        try {
          await writeMeta(dir, meta);
        } catch (err) {
          restore(f, before); // still packed on record: keep the container
          throw err;
        }
        await rm(container, { force: true });
        job.activeFiles.delete(f.path);
        done += f.size;
        job.doneBytes = done;
        events.jobsChanged();
        // Shared objects are only free once every file using them is restored.
        sinceSweep += f.size;
        if (sinceSweep >= UNPACK_SWEEP_BYTES) {
          sinceSweep = 0;
          meta.objectBytes = await sweepPacked(dir, meta);
        }
      }
    } finally {
      await settle(rec.storeId, dir, meta).catch(() => {});
    }
  }

  return { download, move, verify, pack, unpack };
}
