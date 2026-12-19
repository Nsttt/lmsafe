/**
 * Archive operations behind the API: archiving, file selection, updates,
 * verification/repair, moves, deletion and store import.
 */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type {
  Job as ApiJob,
  Archive,
  ArchiveRequest,
  ArchiveStatus,
  FilesResponse,
  Summary,
  UpdateCheck,
  UpdateDiff,
} from "@hf-cloner/shared";
import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import archiveSummary from "../db/queries/archive_summary.sql";
import deleteArchive from "../db/queries/delete_archive.sql";
import deleteFileHash from "../db/queries/delete_file_hash.sql";
import deleteRepoHashes from "../db/queries/delete_repo_hashes.sql";
import setUpdateStatus from "../db/queries/set_update_status.sql";
import setVerification from "../db/queries/set_verification.sql";
import type { Events, Log } from "../events.ts";
import {
  type ArchiveMeta,
  buildMeta,
  dirState,
  filePath,
  INTERNAL_DIR,
  isFileDone,
  isFilePresent,
  META_NAME,
  modelDir,
  partPath,
  readMeta,
  totalSize,
  writeMeta,
} from "../fs/archive-dir.ts";
import { checkWritable, diskSpace, pruneEmptyDirs, walkFiles } from "../fs/util.ts";
import type { HubClient, RepoInfo } from "../hub/client.ts";
import type { Job } from "../jobs/job.ts";
import type { JobManager } from "../jobs/manager.ts";
import { allArchives, findArchive, syncArchiveRow, toApiArchive } from "./archive-rows.ts";
import { AppError } from "./errors.ts";
import type { StoreRecord, StoreService } from "./stores.ts";

export interface ArchiveServiceDeps {
  db: Db;
  hub: HubClient;
  stores: StoreService;
  manager: () => JobManager;
  events: Events;
  log: Log;
}

const unique = (xs: Iterable<string>) => [...new Set(xs)];

export class ArchiveService {
  readonly #d: ArchiveServiceDeps;
  #checkingAll = false;

  constructor(deps: ArchiveServiceDeps) {
    this.#d = deps;
  }

  get #m(): JobManager {
    return this.#d.manager();
  }

  #require(repoId: string) {
    const rec = findArchive(this.#d.db, repoId);
    if (!rec) throw new AppError(404, `${repoId} is not archived`);
    return rec;
  }

  async #requireMeta(dir: string): Promise<ArchiveMeta> {
    const meta = await readMeta(dir);
    if (!meta)
      throw new AppError(409, "Archive metadata (.hfc.json) is missing; re-import the store");
    return meta;
  }

  /** Throw unless `store` can hold `required` more bytes on top of what's already queued for it. */
  async #ensureSpace(store: StoreRecord, required: number, excludeJobId?: string): Promise<void> {
    const space = await diskSpace(store.path);
    if (!space) return;
    const pending = this.#m.pendingBytes(store.id, excludeJobId);
    if (required + pending > space.free) {
      const gb = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;
      throw new AppError(
        507,
        `Not enough space in store "${store.name}": needs ${gb(required)}` +
          (pending ? ` (+${gb(pending)} already queued)` : "") +
          `, ${gb(space.free)} free`,
        "insufficient_space",
      );
    }
  }

  #activeDownload(repoId: string): Job | undefined {
    return this.#m.activeFor(repoId, "download")[0];
  }

  // ------------------------------------------------------------------ reads

  list(): Archive[] {
    return allArchives(this.#d.db).map(toApiArchive);
  }

  get(repoId: string): Archive {
    return toApiArchive(this.#require(repoId));
  }

  status(repoId: string): ArchiveStatus {
    const rec = findArchive(this.#d.db, repoId);
    const jobs = this.#m.activeFor(repoId);
    const job = jobs.find((j) => j.status === "running") ?? jobs[0] ?? null;
    return {
      repoId,
      archived: Boolean(rec),
      complete: rec?.complete ?? false,
      updateAvailable: rec?.updateAvailable ?? false,
      sha: rec?.sha ?? null,
      sizeBytes: rec?.sizeBytes ?? 0,
      totalBytes: rec?.totalBytes ?? 0,
      storeName: rec?.storeName ?? null,
      job: job?.toApi() ?? null,
    };
  }

  summary(): Summary {
    const s = archiveSummary.runSync(this.#d.db);
    const c = this.#m.counts();
    return { ...s, activeJobs: c.active, runningJobs: c.running, rate: c.rate };
  }

  /** The repo's files, flagged with what this archive holds. */
  async files(repoId: string, revision?: string): Promise<FilesResponse> {
    let rec = findArchive(this.#d.db, repoId);
    let meta = rec ? await readMeta(rec.path) : null;
    // Pin to the archived commit so the listing matches what is on disk.
    const info = await this.#d.hub.repoInfo(repoId, meta?.sha ?? rec?.sha ?? revision ?? "main");
    if (!rec && info.id !== repoId) {
      rec = findArchive(this.#d.db, info.id);
      meta = rec ? await readMeta(rec.path) : null;
    }
    const selected = new Set(meta?.files.map((f) => f.path) ?? []);
    const dl = this.#activeDownload(info.id);
    const downloading = dl && dl.status !== "paused" ? selected : new Set<string>();
    const files = await Promise.all(
      info.files.map(async (f) => ({
        path: f.path,
        size: f.size,
        lfs: f.lfs,
        downloaded: Boolean(
          rec && meta && selected.has(f.path) && (await isFileDone(rec.path, meta, f)),
        ),
        downloading: downloading.has(f.path),
        selected: selected.has(f.path),
      })),
    );
    for (const f of files) if (f.downloaded) f.downloading = false;
    return {
      repoId: info.id,
      revision: meta?.revision ?? revision ?? "main",
      sha: info.sha,
      totalBytes: info.files.reduce((n, f) => n + f.size, 0),
      archived: Boolean(rec),
      storeId: rec?.storeId ?? null,
      files,
    };
  }

  // ---------------------------------------------------------------- archive

  async archive(req: ArchiveRequest): Promise<Job> {
    const revision = req.revision ?? "main";
    let info = await this.#d.hub.repoInfo(req.repoId, revision);
    const repoId = info.id;

    const active = this.#activeDownload(repoId);
    if (active) return active;

    const existing = findArchive(this.#d.db, repoId);
    let store: StoreRecord;
    if (existing) {
      if (req.storeId && req.storeId !== existing.storeId) {
        throw new AppError(
          409,
          `${repoId} is already archived in store "${existing.storeName}"; move it instead`,
        );
      }
      store = this.#d.stores.require(existing.storeId);
    } else {
      store = req.storeId ? this.#d.stores.require(req.storeId) : this.#d.stores.default();
    }
    await checkWritable(store.path).catch((err: Error) => {
      throw new AppError(400, `Store "${store.name}" is not writable: ${err.message}`);
    });

    const dir = modelDir(store.path, repoId);
    const prev = await readMeta(dir);
    if (prev && prev.sha !== info.sha) {
      // Adding files to an existing archive: stay on its commit.
      info = await this.#d.hub.repoInfo(repoId, prev.sha);
    }
    if (req.files) {
      const known = new Set(info.files.map((f) => f.path));
      const unknown = req.files.filter((p) => !known.has(p));
      if (unknown.length) {
        throw new AppError(400, `Unknown file(s) in ${repoId}: ${unknown.slice(0, 5).join(", ")}`);
      }
    }
    const selection = prev
      ? req.files
        ? unique([...prev.files.map((f) => f.path), ...req.files])
        : null
      : (req.files ?? null);
    const meta = buildMeta(info, prev?.revision ?? revision, selection, prev);
    return this.#startDownload(store, dir, meta, prev ? "add-files" : "archive");
  }

  async #startDownload(
    store: StoreRecord,
    dir: string,
    meta: ArchiveMeta,
    reason: "archive" | "update" | "repair" | "add-files",
  ): Promise<Job> {
    const state = await dirState(dir, meta);
    const total = totalSize(meta);
    await this.#ensureSpace(store, Math.max(0, total - state.downloadedBytes));
    await writeMeta(dir, meta);
    await syncArchiveRow(this.#d.db, store.id, dir, meta);
    this.#d.events.invalidate("archives", "stores");
    return this.#m.enqueue({
      type: "download",
      reason,
      repoId: meta.repoId,
      revision: meta.revision,
      sha: meta.sha,
      storeId: store.id,
      totalBytes: total,
      doneBytes: state.downloadedBytes,
    });
  }

  async addFiles(repoId: string, paths: string[]): Promise<Job> {
    const rec = this.#require(repoId);
    return this.archive({ repoId: rec.repoId, files: paths });
  }

  async removeFiles(repoId: string, paths: string[]): Promise<Archive> {
    const rec = this.#require(repoId);
    const dl = this.#activeDownload(rec.repoId);
    if (dl && dl.status !== "paused") {
      throw new AppError(409, "Pause or cancel the running download before removing files");
    }
    const meta = await this.#requireMeta(rec.path);
    const drop = new Set(paths);
    for (const rel of drop) {
      const abs = filePath(rec.path, rel);
      await rm(abs, { force: true });
      await rm(partPath(rec.path, rel), { force: true });
      await rm(`${partPath(rec.path, rel)}.json`, { force: true });
      await pruneEmptyDirs(abs, rec.path);
      deleteFileHash.runSync(this.#d.db, { repoId: rec.repoId, path: rel });
    }
    meta.files = meta.files.filter((f) => !drop.has(f.path));
    meta.refetch = meta.refetch.filter((p) => !drop.has(p));
    meta.fullSnapshot = false;
    meta.updatedAt = nowIso();
    await writeMeta(rec.path, meta);
    await syncArchiveRow(this.#d.db, rec.storeId, rec.path, meta);
    const bad = rec.badFiles.filter((p) => !drop.has(p));
    setVerification.runSync(this.#d.db, {
      repoId: rec.repoId,
      badFiles: JSON.stringify(bad),
      repairAttempted: JSON.stringify(rec.repairAttempted.filter((p) => !drop.has(p))),
      verifiedAt: rec.verifiedAt,
    });
    if (dl) {
      const state = await dirState(rec.path, meta);
      this.#m.update(dl, { totalBytes: state.totalBytes, doneBytes: state.downloadedBytes });
    }
    this.#d.events.invalidate("archives", "stores");
    return this.get(rec.repoId);
  }

  async remove(repoId: string): Promise<void> {
    const rec = this.#require(repoId);
    await this.#m.cancelAllFor(rec.repoId);
    const store = this.#d.stores.get(rec.storeId);
    await rm(rec.path, { recursive: true, force: true });
    if (store) await pruneEmptyDirs(rec.path, store.path);
    deleteArchive.runSync(this.#d.db, { repoId: rec.repoId });
    deleteRepoHashes.runSync(this.#d.db, { repoId: rec.repoId });
    this.#d.events.invalidate("archives", "stores");
  }

  // ---------------------------------------------------------------- updates

  async checkUpdate(repoId: string): Promise<UpdateCheck> {
    const rec = this.#require(repoId);
    const remoteSha = await this.#d.hub.remoteSha(rec.repoId, rec.revision);
    const updateAvailable = remoteSha !== rec.sha;
    setUpdateStatus.runSync(this.#d.db, {
      repoId: rec.repoId,
      now: nowIso(),
      remoteSha,
      updateAvailable: updateAvailable ? 1 : 0,
    });
    this.#d.events.invalidate("archives");
    return { repoId: rec.repoId, localSha: rec.sha, remoteSha, updateAvailable };
  }

  async checkAll(): Promise<{ checked: number; updates: number }> {
    if (this.#checkingAll) throw new AppError(409, "An update check is already running");
    this.#checkingAll = true;
    let checked = 0;
    let updates = 0;
    try {
      for (const rec of allArchives(this.#d.db)) {
        try {
          const r = await this.checkUpdate(rec.repoId);
          checked++;
          if (r.updateAvailable) updates++;
        } catch (err) {
          this.#d.log.warn(
            { repo: rec.repoId, err: (err as Error).message },
            "update check failed",
          );
        }
      }
    } finally {
      this.#checkingAll = false;
    }
    return { checked, updates };
  }

  /** What an update would change. Compares hashes from the Hub, so nothing is re-hashed. */
  async diff(repoId: string): Promise<UpdateDiff> {
    const rec = this.#require(repoId);
    const meta = await this.#requireMeta(rec.path);
    const info = await this.#d.hub.repoInfo(rec.repoId, rec.revision);
    return { ...(await this.#diffAgainst(rec.path, meta, info)), repoId: rec.repoId };
  }

  async #diffAgainst(dir: string, meta: ArchiveMeta, info: RepoInfo) {
    const local = new Map(meta.files.map((f) => [f.path, f]));
    const remote = new Set(info.files.map((f) => f.path));
    const files: UpdateDiff["files"] = [];
    for (const r of info.files) {
      const l = local.get(r.path);
      let status: UpdateDiff["files"][number]["status"];
      if (!l) status = "new";
      else if (l.rhash !== r.rhash || l.size !== r.size) status = "changed";
      else status = (await isFilePresent(dir, r.path, r.size)) ? "unchanged" : "missing";
      files.push({ path: r.path, size: r.size, status });
    }
    for (const l of meta.files) {
      if (!remote.has(l.path)) files.push({ path: l.path, size: l.size, status: "removed" });
    }
    return {
      repoId: meta.repoId,
      localSha: meta.sha,
      remoteSha: info.sha,
      fullSnapshot: meta.fullSnapshot,
      files,
    };
  }

  /**
   * Move the archive to the latest revision. Changed files are refetched into
   * staging and swapped in atomically, so the old copy stays usable until then.
   */
  async update(repoId: string, mode: "changed" | "all"): Promise<Job> {
    const rec = this.#require(repoId);
    if (this.#activeDownload(rec.repoId)) {
      throw new AppError(
        409,
        "A download for this model is already queued; finish or cancel it first",
      );
    }
    const prev = await this.#requireMeta(rec.path);
    const info = await this.#d.hub.repoInfo(rec.repoId, rec.revision);
    const remotePaths = new Set(info.files.map((f) => f.path));
    const selection =
      mode === "all" ? null : prev.files.map((f) => f.path).filter((p) => remotePaths.has(p));
    const meta = buildMeta(info, prev.revision, selection, prev);
    const before = new Map(prev.files.map((f) => [f.path, f]));
    const refetch = meta.files
      .filter((f) => {
        const old = before.get(f.path);
        return old && (old.rhash !== f.rhash || old.size !== f.size);
      })
      .map((f) => f.path);
    meta.refetch = unique([...meta.refetch, ...refetch]);

    // Files gone upstream are no longer part of the snapshot.
    for (const old of prev.files) {
      if (remotePaths.has(old.path)) continue;
      const abs = filePath(rec.path, old.path);
      await rm(abs, { force: true });
      await pruneEmptyDirs(abs, rec.path);
      deleteFileHash.runSync(this.#d.db, { repoId: rec.repoId, path: old.path });
    }

    const store = this.#d.stores.require(rec.storeId);
    const job = await this.#startDownload(store, rec.path, meta, "update");
    setUpdateStatus.runSync(this.#d.db, {
      repoId: rec.repoId,
      now: nowIso(),
      remoteSha: info.sha,
      updateAvailable: 0,
    });
    return job;
  }

  // ---------------------------------------------------- verification/repair

  verify(repoId: string, auto = false): Job {
    const rec = this.#require(repoId);
    const existing = this.#m.activeFor(rec.repoId, "verify")[0];
    if (existing) return existing;
    return this.#m.enqueue({
      type: "verify",
      repoId: rec.repoId,
      revision: rec.revision,
      sha: rec.sha,
      storeId: rec.storeId,
      totalBytes: rec.sizeBytes,
      autoRepair: auto,
    });
  }

  /** Re-download `paths` (default: the files that failed verification). */
  async repair(repoId: string, paths?: string[], opts: { auto: boolean } = { auto: false }) {
    const rec = this.#require(repoId);
    const meta = await this.#requireMeta(rec.path);
    const selected = new Set(meta.files.map((f) => f.path));
    const targets = (paths ?? rec.badFiles).filter((p) => selected.has(p));
    if (targets.length === 0) throw new AppError(400, "Nothing to repair");
    meta.refetch = unique([...meta.refetch, ...targets]);
    meta.updatedAt = nowIso();
    await writeMeta(rec.path, meta);
    const attempted = opts.auto
      ? unique([...rec.repairAttempted, ...targets])
      : rec.repairAttempted.filter((p) => !targets.includes(p)); // manual repair resets auto history
    setVerification.runSync(this.#d.db, {
      repoId: rec.repoId,
      badFiles: JSON.stringify(rec.badFiles),
      repairAttempted: JSON.stringify(attempted),
      verifiedAt: rec.verifiedAt,
    });
    const active = this.#activeDownload(rec.repoId);
    if (active) {
      if (active.status === "paused") this.#m.resume(active.id);
      return active;
    }
    return this.#startDownload(this.#d.stores.require(rec.storeId), rec.path, meta, "repair");
  }

  // ------------------------------------------------------------------- move

  async move(repoId: string, storeId: string): Promise<Job> {
    const rec = this.#require(repoId);
    if (rec.storeId === storeId) throw new AppError(409, "The model is already in that store");
    for (const j of this.#m.activeFor(rec.repoId)) {
      if (j.type === "download" && j.status !== "paused") {
        throw new AppError(409, "Pause the download before moving this model");
      }
      if (j.type !== "download")
        throw new AppError(409, `A ${j.type} job is already active for this model`);
    }
    const dest = this.#d.stores.require(storeId);
    await checkWritable(dest.path).catch((err: Error) => {
      throw new AppError(400, `Store "${dest.name}" is not writable: ${err.message}`);
    });
    const size = (await walkFiles(rec.path)).reduce((n, f) => n + f.size, 0);
    await this.#ensureSpace(dest, size);
    return this.#m.enqueue({
      type: "move",
      repoId: rec.repoId,
      revision: rec.revision,
      sha: rec.sha,
      storeId: dest.id,
      srcStoreId: rec.storeId,
      totalBytes: size,
    });
  }

  // ------------------------------------------------------------------- jobs

  async retry(jobId: string): Promise<Job> {
    const old = this.#m.find(jobId);
    if (!old) throw new AppError(404, "Job not found");
    if (old.status !== "error" && old.status !== "cancelled") {
      throw new AppError(
        409,
        `Only failed or cancelled jobs can be retried (this one is ${old.status})`,
      );
    }
    let job: Job;
    if (old.type === "move") job = await this.move(old.repoId, old.storeId ?? "");
    else if (old.type === "verify") job = this.verify(old.repoId, false);
    else {
      const rec = findArchive(this.#d.db, old.repoId);
      const meta = rec ? await readMeta(rec.path) : null;
      if (rec && meta) {
        job =
          this.#activeDownload(rec.repoId) ??
          (await this.#startDownload(
            this.#d.stores.require(rec.storeId),
            rec.path,
            meta,
            old.reason ?? "archive",
          ));
      } else {
        job = await this.archive({
          repoId: old.repoId,
          revision: old.revision,
          storeId: old.storeId ?? undefined,
        });
      }
    }
    this.#m.markRetried(old as ApiJob, job.id);
    return job;
  }

  /** Change which files a paused download will fetch. */
  async setJobFiles(jobId: string, files: string[]): Promise<Job> {
    const job = this.#m.get(jobId);
    if (job?.type !== "download" || job.status !== "paused") {
      throw new AppError(409, "Only a paused download's files can be edited");
    }
    const store = this.#d.stores.require(job.storeId ?? "");
    const dir = modelDir(store.path, job.repoId);
    const prev = await readMeta(dir);
    const info = await this.#d.hub.repoInfo(job.repoId, prev?.sha ?? job.sha ?? job.revision);
    const known = new Set(info.files.map((f) => f.path));
    if (files.some((p) => !known.has(p))) throw new AppError(400, "Unknown file in selection");
    const meta = buildMeta(info, prev?.revision ?? job.revision, files, prev);
    const state = await dirState(dir, meta);
    await this.#ensureSpace(store, Math.max(0, state.totalBytes - state.downloadedBytes), job.id);
    await writeMeta(dir, meta);
    await syncArchiveRow(this.#d.db, store.id, dir, meta);
    this.#m.update(job, { totalBytes: state.totalBytes, doneBytes: state.downloadedBytes });
    this.#d.events.invalidate("archives");
    return job;
  }

  /** After a download completes, verify it (auto-repairing bad files once). */
  async onJobDone(job: Job): Promise<void> {
    if (job.type === "download" && findArchive(this.#d.db, job.repoId)) {
      this.verify(job.repoId, true);
    }
  }

  // ----------------------------------------------------------------- import

  /** Rebuild the archive cache for a store by scanning its `.hfc.json` files. */
  async importStore(storeId: string): Promise<{ imported: number; skipped: number }> {
    const store = this.#d.stores.require(storeId);
    const metas = await walkFiles(
      store.path,
      (name) => name === INTERNAL_DIR || name === "node_modules",
    );
    let imported = 0;
    let skipped = 0;
    for (const f of metas) {
      if (!(f.rel === META_NAME || f.rel.endsWith(`/${META_NAME}`))) continue;
      const dir = join(store.path, ...f.rel.split("/").slice(0, -1));
      const meta = await readMeta(dir);
      if (!meta || dir !== modelDir(store.path, meta.repoId)) {
        skipped++;
        continue;
      }
      const other = findArchive(this.#d.db, meta.repoId);
      if (other && other.storeId !== store.id) {
        skipped++; // the same model is already tracked in another store
        continue;
      }
      await syncArchiveRow(this.#d.db, store.id, dir, meta);
      imported++;
    }
    if (imported) this.#d.events.invalidate("archives", "stores");
    return { imported, skipped };
  }
}
