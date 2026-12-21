/**
 * Archive operations behind the API: archiving, file selection, updates,
 * verification/repair, moves, deletion and store import.
 */
import type { Dirent, Stats } from "node:fs";
import { lstat, readdir, realpath, rm } from "node:fs/promises";
import { join, sep } from "node:path";
import {
  type AdoptedRepo,
  type AdoptFailure,
  type AdoptResult,
  type Job as ApiJob,
  type Archive,
  type ArchiveRequest,
  type ArchiveStatus,
  type FilesResponse,
  isValidRepoId,
  type StoreImportResult,
  type Summary,
  type UpdateCheck,
  type UpdateDiff,
} from "@lmsafe/shared";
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
  findArchiveDirs,
  findUntrackedDirs,
  isFileDone,
  isFilePresent,
  isInternalName,
  META_NAME,
  modelDir,
  partPath,
  readMeta,
  totalSize,
  UnsafePathError,
  writeMeta,
} from "../fs/archive-dir.ts";
import { describeError } from "../fs/errors.ts";
import {
  buildPlan,
  clearStaged,
  discardPlan,
  dropStaged,
  fetchFiles,
  readPlan,
  stagedFiles,
  type UpdatePlan,
  withPlanLock,
  writePlan,
} from "../fs/update-plan.ts";
import {
  exists,
  isFilesystemNoise,
  pruneEmptyDirs,
  TIMED_OUT,
  walkFiles,
  withTimeout,
} from "../fs/util.ts";
import { type HubClient, HubError, type RepoInfo } from "../hub/client.ts";
import type { Job } from "../jobs/job.ts";
import type { JobManager } from "../jobs/manager.ts";
import {
  allArchives,
  commitUpdate,
  findArchive,
  finishInterruptedCommit,
  syncArchiveRow,
  toApiArchive,
} from "./archive-rows.ts";
import { AppError } from "./errors.ts";
import type { StoreRecord, StoreService } from "./stores.ts";

const gib = (n: number) => `${(n / 1024 ** 3).toFixed(1)} GB`;

export interface ArchiveServiceDeps {
  db: Db;
  hub: HubClient;
  stores: StoreService;
  manager: () => JobManager;
  events: Events;
  log: Log;
}

const unique = (xs: Iterable<string>) => [...new Set(xs)];

/** How long startup recovery waits on one archive before moving on. */
const RECOVERY_MS = 60_000;
/** How long a bounded store path probe (realpath / stat) may take. */
const STORE_PROBE_MS = 5000;
/** Maximum time spent scanning a store for untracked folders during rescan. */
const UNTRACKED_SCAN_MS = 10_000;
/** Maximum idle wait on a single `readdir` or `lstat` during adoption. */
const ADOPT_OP_TIMEOUT_MS = 10_000;

export interface ImportHooks {
  scanUntracked: typeof findUntrackedDirs | null;
  untrackedTimeoutMs: number | null;
  adoptOpTimeoutMs: number | null;
  adoptReaddir: ((dir: string) => Promise<Array<Dirent>>) | null;
  adoptLstat: ((path: string) => Promise<Stats>) | null;
}

/** Test seams for store rescan and adoption scan timing. */
export const importHooks: ImportHooks = {
  scanUntracked: null,
  untrackedTimeoutMs: null,
  adoptOpTimeoutMs: null,
  adoptReaddir: null,
  adoptLstat: null,
};

export type AvailableUpdate = UpdateCheck & { isNew: boolean };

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
    if (!rec) {
      throw new AppError(404, `${repoId} is not archived`);
    }
    return rec;
  }

  async #requireMeta(dir: string): Promise<ArchiveMeta> {
    const meta = await readMeta(dir);
    if (!meta) {
      throw new AppError(409, "Archive metadata (.lmsafe.json) is missing; re-import the store");
    }
    return meta;
  }

  /** Throw unless `store` can hold `required` more bytes on top of what's already queued for it. */
  async #ensureSpace(store: StoreRecord, required: number, excludeJobId?: string): Promise<void> {
    const space = await this.#d.stores.space(store);
    if (!space) {
      return;
    }
    const pending = this.#m.pendingBytes(store.id, excludeJobId);
    if (required + pending > space.free) {
      throw new AppError(
        507,
        `Not enough space in store "${store.name}": needs ${gib(required)}` +
          (pending ? ` (+${gib(pending)} already queued)` : "") +
          `, ${gib(space.free)} free`,
        "insufficient_space",
      );
    }
  }

  /** Refuse changes to the live archive while an update is staged next to it. */
  async #assertNoPendingUpdate(dir: string): Promise<void> {
    if (await readPlan(dir)) {
      throw new AppError(
        409,
        "An update of this archive is in progress; let it finish, or cancel or discard it first",
        "update_pending",
      );
    }
  }

  #activeDownload(repoId: string): Job | undefined {
    return this.#m.activeFor(repoId, "download")[0];
  }

  // ------------------------------------------------------------------ reads

  list(): Array<Archive> {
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
      pendingUpdate: rec?.pendingUpdate ?? null,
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
    for (const f of files) {
      if (f.downloaded) {
        f.downloading = false;
      }
    }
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
    if (active) {
      return active;
    }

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
    await this.#d.stores.assertWritable(store);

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
    // Under the plan lock, so an update can't be planned between check and write.
    return withPlanLock(dir, async () => {
      await this.#assertNoPendingUpdate(dir);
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
    });
  }

  async addFiles(repoId: string, paths: Array<string>): Promise<Job> {
    const rec = this.#require(repoId);
    return this.archive({ repoId: rec.repoId, files: paths });
  }

  async removeFiles(repoId: string, paths: Array<string>): Promise<Archive> {
    const rec = this.#require(repoId);
    const dl = this.#activeDownload(rec.repoId);
    if (dl && dl.status !== "paused") {
      throw new AppError(409, "Pause or cancel the running download before removing files");
    }
    await withPlanLock(rec.path, () => this.#removeFilesLocked(rec, dl, paths));
    this.#d.events.invalidate("archives", "stores");
    return this.get(rec.repoId);
  }

  async #removeFilesLocked(
    rec: NonNullable<ReturnType<typeof findArchive>>,
    dl: Job | undefined,
    paths: Array<string>,
  ): Promise<void> {
    await this.#assertNoPendingUpdate(rec.path);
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
  }

  async remove(repoId: string): Promise<void> {
    const rec = this.#require(repoId);
    await this.#m.cancelAllFor(rec.repoId);
    const store = this.#d.stores.get(rec.storeId);
    await rm(rec.path, { recursive: true, force: true });
    if (store) {
      await pruneEmptyDirs(rec.path, store.path);
    }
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

  /**
   * Check every archive. `available` lists each one with an update; `isNew` marks those that
   * weren't already flagged with the same upstream revision before this check.
   */
  async checkAll(): Promise<{
    checked: number;
    updates: number;
    available: Array<AvailableUpdate>;
  }> {
    if (this.#checkingAll) {
      throw new AppError(409, "An update check is already running");
    }
    this.#checkingAll = true;
    let checked = 0;
    const available: Array<AvailableUpdate> = [];
    try {
      for (const rec of allArchives(this.#d.db)) {
        try {
          const r = await this.checkUpdate(rec.repoId);
          checked++;
          if (r.updateAvailable) {
            const known = rec.updateAvailable && rec.remoteSha === r.remoteSha;
            available.push({ ...r, isNew: !known });
          }
        } catch (error) {
          this.#d.log.warn(
            { repo: rec.repoId, err: (error as Error).message },
            "update check failed",
          );
        }
      }
    } finally {
      this.#checkingAll = false;
    }
    return { checked, updates: available.length, available };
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
      if (!l) {
        status = "new";
      } else if (l.rhash !== r.rhash || l.size !== r.size) {
        status = "changed";
      } else {
        status = (await isFilePresent(dir, r.path, r.size)) ? "unchanged" : "missing";
      }
      files.push({ path: r.path, size: r.size, status });
    }
    for (const l of meta.files) {
      if (!remote.has(l.path)) {
        files.push({ path: l.path, size: l.size, status: "removed" });
      }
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
   * Move the archive to the latest revision, all at once. New and changed files
   * download into staging while the archive stays at its current commit; once
   * every file is in and matches the Hub's hash, they are swapped in, files gone
   * upstream are deleted and `.lmsafe.json` moves to the new commit (see
   * fs/update-plan.ts). Cancelling before that leaves the archive as it was.
   */
  async update(repoId: string, mode: "changed" | "all"): Promise<Job> {
    const rec = this.#require(repoId);
    this.#assertNoActiveDownload(rec.repoId);
    const store = this.#d.stores.require(rec.storeId);
    await finishInterruptedCommit(this.#d.db, store.id, rec.path);
    const current = await this.#requireMeta(rec.path);
    const info = await this.#d.hub.repoInfo(rec.repoId, rec.revision);
    const remotePaths = new Set(info.files.map((f) => f.path));
    const selection =
      mode === "all" ? null : current.files.map((f) => f.path).filter((p) => remotePaths.has(p));
    const target = buildMeta(info, current.revision, selection, current);

    return withPlanLock(rec.path, async () => {
      this.#assertNoActiveDownload(rec.repoId);
      // Another update may have committed while the Hub was answering.
      const now = await this.#requireMeta(rec.path);
      if (now.sha !== current.sha || now.updatedAt !== current.updatedAt) {
        throw new AppError(
          409,
          "The archive changed while the update was being planned; try again",
        );
      }
      const previous = await readPlan(rec.path);
      if (previous?.state === "committing") {
        // Never replace a journal: finish that commit, then plan again.
        await commitUpdate(this.#d.db, store.id, rec.path, previous);
        throw new AppError(
          409,
          "An earlier update was still committing; it is done now, try again",
        );
      }
      const { plan, stale } = await buildPlan(rec.path, current, target, previous);
      // Staging needs room for every fetched file while the old copies still exist.
      // Without a plan, nothing vouches for leftover staged files: they don't count.
      const staged = previous ? await stagedFiles(rec.path, plan) : new Set<string>();
      for (const p of stale) {
        staged.delete(p);
      }
      const remaining = fetchFiles(plan)
        .filter((f) => !staged.has(f.path))
        .reduce((n, f) => n + f.size, 0);
      await this.#ensureSpace(store, remaining);
      // Only now does anything change on disk.
      await dropStaged(rec.path, stale);
      if (!previous) {
        await clearStaged(rec.path);
      }
      await writePlan(rec.path, plan);
      await syncArchiveRow(this.#d.db, store.id, rec.path, current);
      setUpdateStatus.runSync(this.#d.db, {
        repoId: rec.repoId,
        now: nowIso(),
        remoteSha: info.sha,
        updateAvailable: info.sha === current.sha ? 0 : 1,
      });
      this.#d.events.invalidate("archives", "stores");
      return this.#enqueueUpdate(store, plan, remaining);
    });
  }

  #assertNoActiveDownload(repoId: string): void {
    if (this.#m.activeFor(repoId, "move").length > 0) {
      throw new AppError(409, "This model is being moved; update it once the move is done");
    }
    if (this.#activeDownload(repoId)) {
      throw new AppError(
        409,
        "A download for this model is already queued; finish or cancel it first",
      );
    }
  }

  #enqueueUpdate(store: StoreRecord, plan: UpdatePlan, remaining: number): Job {
    const total = totalSize(plan.meta);
    return this.#m.enqueue({
      type: "download",
      reason: "update",
      repoId: plan.meta.repoId,
      revision: plan.meta.revision,
      sha: plan.meta.sha,
      storeId: store.id,
      totalBytes: total,
      doneBytes: Math.max(0, total - remaining),
    });
  }

  /** Resume a stopped update from its plan, or start over when there is none. */
  async #retryUpdate(repoId: string): Promise<Job> {
    const rec = this.#require(repoId);
    const active = this.#activeDownload(rec.repoId);
    if (active) {
      return active;
    }
    const store = this.#d.stores.require(rec.storeId);
    // The interrupted update only had its commit left: finishing it completes
    // that update (at its own commit, not whatever the Hub has now).
    if (await finishInterruptedCommit(this.#d.db, store.id, rec.path)) {
      return this.verify(rec.repoId, true);
    }
    const resumed = await withPlanLock(rec.path, async () => {
      const plan = await readPlan(rec.path);
      if (!plan || this.#activeDownload(rec.repoId)) {
        return this.#activeDownload(rec.repoId);
      }
      this.#assertNoActiveDownload(rec.repoId); // refuses during a move
      const staged = await stagedFiles(rec.path, plan);
      const remaining = fetchFiles(plan)
        .filter((f) => !staged.has(f.path))
        .reduce((n, f) => n + f.size, 0);
      await this.#ensureSpace(store, remaining);
      return this.#enqueueUpdate(store, plan, remaining);
    });
    if (resumed) {
      return resumed;
    }
    const meta = await this.#requireMeta(rec.path);
    return this.update(rec.repoId, meta.fullSnapshot ? "all" : "changed");
  }

  /**
   * Drop an update that hasn't been committed: its staged files go, the archive
   * stays at its commit. An update caught mid-commit can only go forward, so it
   * is finished instead.
   */
  async discardUpdate(repoId: string): Promise<Archive> {
    const rec = this.#require(repoId);
    if (this.#activeDownload(rec.repoId)) {
      throw new AppError(409, "The update is still queued or running; cancel its job instead");
    }
    let recovered = false;
    await withPlanLock(rec.path, async () => {
      // Checked under the lock that move admission takes too.
      if (this.#m.activeFor(rec.repoId, "move").length > 0) {
        throw new AppError(
          409,
          "This model is being moved; discard the update once the move is done",
        );
      }
      const plan = await readPlan(rec.path);
      if (!plan) {
        throw new AppError(404, "No update is pending for this archive");
      }
      if (plan.state === "committing") {
        await commitUpdate(this.#d.db, rec.storeId, rec.path, plan);
        recovered = true;
      } else {
        await discardPlan(rec.path, plan);
      }
      const meta = await this.#requireMeta(rec.path);
      await syncArchiveRow(this.#d.db, rec.storeId, rec.path, meta);
    });
    this.#d.events.invalidate("archives", "stores");
    if (recovered) {
      this.verify(rec.repoId, true);
    }
    return this.get(rec.repoId);
  }

  /** A cancelled update rolls back: its staging goes, the archive keeps its commit. */
  async onJobCancelled(job: Job): Promise<void> {
    if (job.type !== "download" || job.reason !== "update") {
      return;
    }
    const rec = findArchive(this.#d.db, job.repoId);
    if (!rec) {
      return;
    }
    let recovered = false;
    const touched = await withPlanLock(rec.path, async () => {
      // During a move the directory (and its catalog row) is the move's: the
      // update stays behind as a stopped one, to resume or discard afterwards.
      if (this.#m.activeFor(rec.repoId, "move").length > 0) {
        return false;
      }
      // A newer update already took the plan over.
      if (this.#m.activeFor(rec.repoId, "download").some((j) => j.id !== job.id)) {
        return false;
      }
      const plan = await readPlan(rec.path);
      if (!plan) {
        return false;
      }
      if (plan.state === "committing") {
        await commitUpdate(this.#d.db, rec.storeId, rec.path, plan);
        recovered = true;
      } else {
        await discardPlan(rec.path, plan);
      }
      const meta = await readMeta(rec.path);
      if (meta) {
        await syncArchiveRow(this.#d.db, rec.storeId, rec.path, meta);
      }
      return true;
    });
    if (!touched) {
      return;
    }
    this.#d.events.invalidate("archives", "stores");
    if (recovered) {
      this.verify(rec.repoId, true);
    }
  }

  /**
   * The catalog still shows an update whose plan is gone: the process died
   * between finishing a commit (or discard) and refreshing the row. Resync it
   * from `.lmsafe.json` and verify, since a commit may have just gone live.
   */
  async #refreshStalePending(storeId: string, repoId: string, dir: string): Promise<void> {
    const stale = await withPlanLock(dir, async () => {
      if (!findArchive(this.#d.db, repoId)?.pendingUpdate || (await readPlan(dir))) {
        return false;
      }
      const meta = await readMeta(dir);
      if (!meta) {
        return false;
      }
      await syncArchiveRow(this.#d.db, storeId, dir, meta);
      return true;
    });
    if (!stale) {
      return;
    }
    this.#d.events.invalidate("archives", "stores");
    this.verify(repoId, true);
  }

  /**
   * Finish commits that a crash or restart interrupted, so no archive is left
   * with a mix of two commits. Runs in the background at startup over every
   * archive, then periodically over those with a pending update (`pendingOnly`),
   * so a store that was unreachable at startup recovers once it answers again.
   */
  async recoverInterrupted({ pendingOnly = false }: { pendingOnly?: boolean } = {}): Promise<void> {
    const byStore = new Map<string, ReturnType<typeof allArchives>>();
    for (const rec of allArchives(this.#d.db)) {
      if (pendingOnly && !rec.pendingUpdate) {
        continue;
      }
      byStore.set(rec.storeId, [...(byStore.get(rec.storeId) ?? []), rec]);
    }
    for (const [storeId, recs] of byStore) {
      const store = this.#d.stores.get(storeId);
      if (!store) {
        continue;
      }
      try {
        await this.#d.stores.space(store); // fails fast when the share is gone
      } catch {
        this.#d.log.warn({ store: store.name }, "store unreachable; skipped update recovery");
        continue;
      }
      for (const rec of recs) {
        try {
          const r = await withTimeout(
            finishInterruptedCommit(this.#d.db, storeId, rec.path),
            RECOVERY_MS,
          );
          if (r === TIMED_OUT) {
            this.#d.log.warn({ repo: rec.repoId }, "update recovery timed out");
          } else if (r) {
            this.#d.log.info({ repo: rec.repoId }, "finished an interrupted update commit");
            this.#d.events.invalidate("archives", "stores");
            this.verify(rec.repoId, true); // prove what was swapped in before the crash
          } else if (rec.pendingUpdate) {
            await this.#refreshStalePending(storeId, rec.repoId, rec.path);
          }
        } catch (error) {
          this.#d.log.warn(
            { repo: rec.repoId, err: (error as Error).message },
            "update recovery failed",
          );
        }
      }
    }
  }

  // ---------------------------------------------------- verification/repair

  verify(repoId: string, auto = false): Job {
    const rec = this.#require(repoId);
    const existing = this.#m.activeFor(rec.repoId, "verify")[0];
    if (existing) {
      return existing;
    }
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
  async repair(repoId: string, paths?: Array<string>, opts: { auto: boolean } = { auto: false }) {
    const rec = this.#require(repoId);
    const { meta, targets } = await withPlanLock(rec.path, async () => {
      await this.#assertNoPendingUpdate(rec.path);
      const meta = await this.#requireMeta(rec.path);
      const selected = new Set(meta.files.map((f) => f.path));
      const targets = (paths ?? rec.badFiles).filter((p) => selected.has(p));
      if (targets.length === 0) {
        throw new AppError(400, "Nothing to repair");
      }
      meta.refetch = unique([...meta.refetch, ...targets]);
      meta.updatedAt = nowIso();
      await writeMeta(rec.path, meta);
      return { meta, targets };
    });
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
      if (active.status === "paused") {
        this.#m.resume(active.id);
      }
      return active;
    }
    return this.#startDownload(this.#d.stores.require(rec.storeId), rec.path, meta, "repair");
  }

  // ------------------------------------------------------------------- move

  async move(repoId: string, storeId: string): Promise<Job> {
    const rec = this.#require(repoId);
    if (rec.storeId === storeId) {
      throw new AppError(409, "The model is already in that store");
    }
    for (const j of this.#m.activeFor(rec.repoId)) {
      if (j.type === "download" && j.status !== "paused") {
        throw new AppError(409, "Pause the download before moving this model");
      }
      if (j.type !== "download") {
        throw new AppError(409, `A ${j.type} job is already active for this model`);
      }
    }
    const dest = this.#d.stores.require(storeId);
    await this.#d.stores.assertWritable(dest);
    // Admitted under the plan lock: an update can't be planned and queued
    // against this directory while the move is being set up.
    const job = await withPlanLock(rec.path, async () => {
      // A commit left half-done must finish here first: recovery must never
      // rename or delete files while the move copies them.
      const plan = await readPlan(rec.path);
      if (plan?.state === "committing") {
        await commitUpdate(this.#d.db, rec.storeId, rec.path, plan);
        return null;
      }
      const size = (await walkFiles(rec.path)).reduce((n, f) => n + f.size, 0);
      await this.#ensureSpace(dest, size);
      // Checked after the last await, so nothing can resume in between: from
      // the enqueue on, the manager keeps paused downloads paused.
      for (const j of this.#m.activeFor(rec.repoId)) {
        if (j.type !== "download" || j.status !== "paused") {
          throw new AppError(409, "Another job started for this model; try the move again");
        }
      }
      return this.#m.enqueue({
        type: "move",
        repoId: rec.repoId,
        revision: rec.revision,
        sha: rec.sha,
        storeId: dest.id,
        srcStoreId: rec.storeId,
        totalBytes: size,
      });
    });
    if (!job) {
      this.#d.events.invalidate("archives", "stores");
      this.verify(rec.repoId, true);
      throw new AppError(
        409,
        "An interrupted update had to be finished first and is being verified; move the model once that is done",
      );
    }
    return job;
  }

  // ------------------------------------------------------------------- jobs

  async retry(jobId: string): Promise<Job> {
    const old = this.#m.find(jobId);
    if (!old) {
      throw new AppError(404, "Job not found");
    }
    if (old.status !== "error" && old.status !== "cancelled") {
      throw new AppError(
        409,
        `Only failed or cancelled jobs can be retried (this one is ${old.status})`,
      );
    }
    let job: Job;
    if (old.type === "move") {
      job = await this.move(old.repoId, old.storeId ?? "");
    } else if (old.type === "verify") {
      job = this.verify(old.repoId, false);
    } else if (old.reason === "update" && findArchive(this.#d.db, old.repoId)) {
      job = await this.#retryUpdate(old.repoId);
    } else {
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
  async setJobFiles(jobId: string, files: Array<string>): Promise<Job> {
    const job = this.#m.get(jobId);
    if (job?.type !== "download" || job.status !== "paused") {
      throw new AppError(409, "Only a paused download's files can be edited");
    }
    if (job.reason === "update") {
      throw new AppError(409, "An update's files can't be edited; cancel it and update again");
    }
    const store = this.#d.stores.require(job.storeId ?? "");
    const dir = modelDir(store.path, job.repoId);
    const prev = await readMeta(dir);
    const info = await this.#d.hub.repoInfo(job.repoId, prev?.sha ?? job.sha ?? job.revision);
    const known = new Set(info.files.map((f) => f.path));
    if (files.some((p) => !known.has(p))) {
      throw new AppError(400, "Unknown file in selection");
    }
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

  /** Rebuild the archive cache for a store and list any untracked candidate folders. */
  async importStore(storeId: string): Promise<StoreImportResult> {
    const store = this.#d.stores.require(storeId);
    await this.#d.stores.space(store); // fails fast with a clear message if the share is gone
    let imported = 0;
    let skipped = 0;
    for (const dir of await findArchiveDirs(store.path)) {
      let meta = await readMeta(dir);
      if (!meta || dir !== modelDir(store.path, meta.repoId)) {
        skipped++;
        continue;
      }
      const other = findArchive(this.#d.db, meta.repoId);
      if (other && other.storeId !== store.id) {
        skipped++; // the same model is already tracked in another store
        continue;
      }
      // An update caught mid-commit is finished first; one still staging is
      // imported at the committed commit, with the update shown as pending.
      const recovered = await finishInterruptedCommit(this.#d.db, store.id, dir);
      if (recovered) {
        meta = (await readMeta(dir)) ?? meta;
      }
      await syncArchiveRow(this.#d.db, store.id, dir, meta);
      if (recovered) {
        this.verify(meta.repoId, true);
      }
      imported++;
    }
    const scanAbort = new AbortController();
    const scanFn = importHooks.scanUntracked ?? findUntrackedDirs;
    const timeoutMs = importHooks.untrackedTimeoutMs ?? UNTRACKED_SCAN_MS;
    const scanned = await withTimeout(scanFn(store.path, { signal: scanAbort.signal }), timeoutMs);
    let untrackedTimedOut = false;
    let untracked: StoreImportResult["untracked"] = [];
    if (scanned === TIMED_OUT) {
      scanAbort.abort();
      untrackedTimedOut = true;
      this.#d.log.warn(
        { store: store.name, path: store.path },
        "untracked folder scan timed out during store rescan",
      );
    } else {
      untracked = scanned.filter((c) => !findArchive(this.#d.db, c.repoId));
    }
    if (imported) {
      this.#d.events.invalidate("archives", "stores");
    }
    return { imported, skipped, untracked, untrackedTimedOut };
  }

  /**
   * Register existing untracked repo folders in a store without downloading files.
   * Each folder is matched against the Hub by path and exact size, given a
   * `.lmsafe.json` covering only the matching regular files already on disk, and
   * queued for a non-destructive verify.
   */
  async adoptUntracked(
    storeId: string,
    repoIds: Array<string>,
    revision = "main",
  ): Promise<AdoptResult> {
    const store = this.#d.stores.require(storeId);
    await this.#d.stores.assertWritable(store);
    const realStore = await withTimeout(realpath(store.path), STORE_PROBE_MS);
    if (realStore === TIMED_OUT) {
      throw new AppError(
        503,
        `Store "${store.name}" is not responding (${store.path})`,
        "store_unreachable",
      );
    }

    const adopted: Array<AdoptedRepo> = [];
    const failed: Array<AdoptFailure> = [];

    const uniqueIds = unique(repoIds);
    for (let i = 0; i < uniqueIds.length; i++) {
      const repoId = uniqueIds[i]!;
      try {
        adopted.push(await this.#adoptOne(store, realStore, repoId, revision));
      } catch (error) {
        const message = adoptErrorMessage(error);
        failed.push({ repoId, error: message });
        // Once the store stalls/becomes unreachable, fail remaining entries immediately
        // instead of blocking another probe timeout per repo.
        if (error instanceof AppError && error.code === "store_unreachable") {
          for (let j = i + 1; j < uniqueIds.length; j++) {
            failed.push({ repoId: uniqueIds[j]!, error: message });
          }
          break;
        }
      }
    }

    if (adopted.length > 0) {
      this.#d.events.invalidate("archives", "stores");
    }
    return { adopted, failed };
  }

  async #existingMetaError(store: StoreRecord, dir: string, repoId: string): Promise<AppError> {
    const existingMeta = await readMeta(dir);
    if (!existingMeta) {
      return new AppError(
        409,
        `${repoId} already has an unreadable ${META_NAME}; remove or fix it before adopting`,
      );
    }
    if (modelDir(store.path, existingMeta.repoId) !== dir) {
      return new AppError(
        409,
        `${repoId} already has a stale ${META_NAME} for ${existingMeta.repoId}; remove it before adopting`,
      );
    }
    const other = findArchive(this.#d.db, existingMeta.repoId);
    if (other && other.storeId !== store.id) {
      return new AppError(
        409,
        `${repoId} has a ${META_NAME} for ${existingMeta.repoId}, which is already tracked in another store`,
      );
    }
    return new AppError(409, `${repoId} already has ${META_NAME}; rescan the store to import it`);
  }

  async #adoptOne(
    store: StoreRecord,
    realStore: string,
    repoId: string,
    revision: string,
  ): Promise<AdoptedRepo> {
    if (!isValidRepoId(repoId)) {
      throw new AppError(400, `Not a valid repo id: ${repoId}`);
    }
    if (findArchive(this.#d.db, repoId)) {
      throw new AppError(409, `${repoId} is already archived`);
    }
    if (this.#m.activeFor(repoId).length > 0) {
      throw new AppError(409, `A job is already active for ${repoId}`);
    }

    const dir = modelDir(store.path, repoId);
    const storePrefix = realStore.endsWith(sep) ? realStore : realStore + sep;
    // Check each path segment with lstat so escaping, same-store, and dangling symlinks
    // are refused cleanly, matching `findUntrackedDirs` and file-level symlink rules.
    let segPath = store.path;
    let dirStat: Awaited<ReturnType<typeof lstat>> | null = null;
    for (const seg of repoId.split("/")) {
      segPath = join(segPath, seg);
      let segStat: Awaited<ReturnType<typeof lstat>> | typeof TIMED_OUT;
      try {
        segStat = await withTimeout(lstat(segPath), STORE_PROBE_MS);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT") {
          throw new AppError(404, `Folder ${repoId} not found in store "${store.name}"`);
        }
        if (code === "ENOTDIR") {
          throw new AppError(400, `${repoId} is not a directory`);
        }
        throw error;
      }
      if (segStat === TIMED_OUT) {
        throw new AppError(
          503,
          `Store "${store.name}" is not responding (${store.path})`,
          "store_unreachable",
        );
      }
      if (segStat.isSymbolicLink()) {
        const resolved = await withTimeout(
          realpath(segPath).catch(() => null),
          STORE_PROBE_MS,
        );
        if (resolved === TIMED_OUT) {
          throw new AppError(
            503,
            `Store "${store.name}" is not responding (${store.path})`,
            "store_unreachable",
          );
        }
        if (resolved && resolved !== realStore && !resolved.startsWith(storePrefix)) {
          throw new UnsafePathError(`folder escapes store: ${repoId}`);
        }
        throw new AppError(
          400,
          `Folder ${repoId} is a symlink and cannot be adopted; copy real files into the store first`,
        );
      }
      dirStat = segStat;
    }
    if (!dirStat?.isDirectory()) {
      throw new AppError(400, `${repoId} is not a directory`);
    }
    let realDir: string | typeof TIMED_OUT;
    try {
      realDir = await withTimeout(realpath(dir), STORE_PROBE_MS);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new AppError(404, `Folder ${repoId} not found in store "${store.name}"`);
      }
      throw error;
    }
    if (realDir === TIMED_OUT) {
      throw new AppError(
        503,
        `Store "${store.name}" is not responding (${store.path})`,
        "store_unreachable",
      );
    }
    if (!realDir.startsWith(storePrefix)) {
      throw new UnsafePathError(`folder escapes store: ${repoId}`);
    }
    if (await exists(join(dir, META_NAME))) {
      throw await this.#existingMetaError(store, dir, repoId);
    }

    // Validate the repo on the Hub before walking the directory so an unrelated or
    // non-canonical folder fails fast without traversing a potentially huge NAS tree.
    const info = await this.#d.hub.repoInfo(repoId, revision);
    if (modelDir(store.path, info.id) !== dir) {
      throw new AppError(
        409,
        `Folder "${repoId}" does not match canonical Hub repo "${info.id}"; rename the folder to match`,
      );
    }
    if (findArchive(this.#d.db, info.id)) {
      throw new AppError(409, `${info.id} is already archived`);
    }

    let local: Awaited<ReturnType<typeof scanAdoptDir>>;
    try {
      local = await scanAdoptDir(dir);
    } catch (error) {
      if (error instanceof AdoptScanStalledError) {
        throw new AppError(
          503,
          `Timed out scanning folder ${repoId} in store "${store.name}"`,
          "store_unreachable",
        );
      }
      throw error;
    }
    if (local.files.size === 0 && local.symlinks.size === 0) {
      throw new AppError(400, `Folder ${repoId} contains no files`);
    }

    const matchedPaths: Array<string> = [];
    const sizeMismatches: Array<string> = [];
    const symlinkedHubFiles: Array<string> = [];

    for (const f of info.files) {
      if (isPathUnderSymlink(f.path, local.symlinks)) {
        symlinkedHubFiles.push(f.path);
        continue;
      }
      const localSize = local.files.get(f.path);
      if (localSize === undefined) {
        continue;
      }
      if (localSize === f.size) {
        matchedPaths.push(f.path);
      } else {
        sizeMismatches.push(f.path);
      }
    }

    if (symlinkedHubFiles.length > 0) {
      const sample =
        symlinkedHubFiles.slice(0, 3).join(", ") + (symlinkedHubFiles.length > 3 ? ", …" : "");
      throw new AppError(
        400,
        `Symlinked file(s) in ${repoId} cannot be adopted (${sample}); copy real files into the store first`,
      );
    }

    if (matchedPaths.length === 0) {
      if (sizeMismatches.length > 0) {
        const sample =
          sizeMismatches.slice(0, 3).join(", ") + (sizeMismatches.length > 3 ? ", …" : "");
        throw new AppError(
          400,
          `No files in ${repoId} matched the expected size on the Hub (${sizeMismatches.length} size mismatch(es): ${sample})`,
        );
      }
      throw new AppError(400, `No files in ${repoId} match ${info.id} on the Hub`);
    }
    const meta = buildMeta(info, revision, matchedPaths);

    await withPlanLock(dir, async () => {
      if (await exists(join(dir, META_NAME))) {
        throw await this.#existingMetaError(store, dir, repoId);
      }
      if (findArchive(this.#d.db, meta.repoId)) {
        throw new AppError(409, `${meta.repoId} is already archived`);
      }
      if (this.#m.activeFor(meta.repoId).length > 0) {
        throw new AppError(409, `A job is already active for ${meta.repoId}`);
      }
      await writeMeta(dir, meta);
      await syncArchiveRow(this.#d.db, store.id, dir, meta);
    });

    const job = this.verify(meta.repoId, false);
    return {
      repoId: meta.repoId,
      matchedFiles: matchedPaths.length,
      totalRepoFiles: info.files.length,
      verifyJobId: job.id,
      sizeMismatches,
    };
  }
}

class AdoptScanStalledError extends Error {}

/**
 * Walk a candidate folder once for adoption. Keeps real regular files (including
 * Hub-tracked dotfiles such as `.gitattributes`), skips hidden directories (`.git`,
 * `.cache`), LMSafe internals, and NAS noise, and records any symlinks without
 * following them so symlinked files or directories are refused cleanly.
 * Bounds each individual `readdir` and `lstat` so dead mounts fail fast without
 * capping large healthy folders on slow shares; non-ENOENT I/O errors propagate
 * so adoption never writes incomplete metadata on a failing store.
 */
async function scanAdoptDir(dir: string): Promise<{
  files: Map<string, number>;
  symlinks: Set<string>;
}> {
  const opTimeoutMs = importHooks.adoptOpTimeoutMs ?? ADOPT_OP_TIMEOUT_MS;
  const readDir =
    importHooks.adoptReaddir ?? ((abs: string) => readdir(abs, { withFileTypes: true }));
  const statEntry = importHooks.adoptLstat ?? lstat;
  const files = new Map<string, number>();
  const symlinks = new Set<string>();

  async function visit(abs: string, rel: string): Promise<void> {
    let entries: Array<Dirent>;
    try {
      const result = await withTimeout(readDir(abs), opTimeoutMs);
      if (result === TIMED_OUT) {
        throw new AdoptScanStalledError();
      }
      entries = result;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (isFilesystemNoise(e.name) || isInternalName(e.name, childRel)) {
        continue;
      }
      const childAbs = join(abs, e.name);
      if (e.isSymbolicLink()) {
        symlinks.add(childRel);
        continue;
      }
      if (e.isDirectory()) {
        if (e.name.startsWith(".")) {
          continue;
        }
        await visit(childAbs, childRel);
      } else if (e.isFile()) {
        try {
          const st = await withTimeout(statEntry(childAbs), opTimeoutMs);
          if (st === TIMED_OUT) {
            throw new AdoptScanStalledError();
          }
          if (st.isSymbolicLink()) {
            symlinks.add(childRel);
          } else if (st.isFile()) {
            files.set(childRel, st.size);
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            continue;
          }
          throw error;
        }
      }
    }
  }

  await visit(dir, "");
  return { files, symlinks };
}

function isPathUnderSymlink(rel: string, symlinks: ReadonlySet<string>): boolean {
  if (symlinks.size === 0) {
    return false;
  }
  if (symlinks.has(rel)) {
    return true;
  }
  let idx = rel.indexOf("/");
  while (idx !== -1) {
    if (symlinks.has(rel.slice(0, idx))) {
      return true;
    }
    idx = rel.indexOf("/", idx + 1);
  }
  return false;
}

function adoptErrorMessage(err: unknown): string {
  if (err instanceof AppError || err instanceof HubError || err instanceof UnsafePathError) {
    return err.message;
  }
  const e = err as { path?: unknown; code?: unknown };
  if (typeof e?.path === "string" && typeof e?.code === "string") {
    return describeError(err);
  }
  return err instanceof Error ? err.message : String(err);
}
