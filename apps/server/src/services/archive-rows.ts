/**
 * The `archives` table is a cache of each model dir's `.lmsafe.json` (plus any
 * pending update plan) and its on-disk state. These helpers keep it in sync and
 * shape rows for the API.
 */
import { stat } from "node:fs/promises";
import { type Archive, PendingUpdate } from "@lmsafe/shared";
import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import deleteFileHash from "../db/queries/delete_file_hash.sql";
import type { Row as ArchiveRow } from "../db/queries/get_archive.sql";
import getArchive from "../db/queries/get_archive.sql";
import getArchiveCi from "../db/queries/get_archive_ci.sql";
import listArchives from "../db/queries/list_archives.sql";
import setFileHash from "../db/queries/set_file_hash.sql";
import upsertArchive from "../db/queries/upsert_archive.sql";
import { type ArchiveMeta, dirState, filePath } from "../fs/archive-dir.ts";
import {
  commitPlan,
  fetchFiles,
  planProgress,
  readPlan,
  type UpdatePlan,
  withPlanLock,
} from "../fs/update-plan.ts";

function parseList(json: string): Array<string> {
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function parsePending(json: string | null): PendingUpdate | null {
  if (!json) {
    return null;
  }
  try {
    const r = PendingUpdate.safeParse(JSON.parse(json));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

export type ArchiveRecord = Archive & { repairAttempted: Array<string> };

function toRecord(row: NonNullable<ArchiveRow>): ArchiveRecord {
  return {
    ...row,
    badFiles: parseList(row.badFiles),
    repairAttempted: parseList(row.repairAttempted),
    pendingUpdate: parsePending(row.pendingUpdate),
  };
}

export function toApiArchive(rec: ArchiveRecord): Archive {
  const { repairAttempted: _omit, ...archive } = rec;
  return archive;
}

export function findArchive(db: Db, repoId: string): ArchiveRecord | null {
  const row = getArchive.runSync(db, { repoId });
  return row ? toRecord(row) : null;
}

/** Exact lookup first, falling back to case-insensitive match (the Hub treats ids case-insensitively). */
export function findArchiveCaseInsensitive(db: Db, repoId: string): ArchiveRecord | null {
  const exact = findArchive(db, repoId);
  if (exact) {
    return exact;
  }
  const row = getArchiveCi.runSync(db, { repoId });
  return row ? toRecord(row) : null;
}

export function allArchives(db: Db): Array<ArchiveRecord> {
  return listArchives.runSync(db).map(toRecord);
}

/** The plan's summary, null without one, undefined when it can't be read now. */
async function pendingSummary(dir: string): Promise<PendingUpdate | null | undefined> {
  let plan: UpdatePlan | null;
  try {
    plan = await readPlan(dir);
  } catch {
    return undefined; // EIO, ESTALE, …: the update paths report it when they touch the plan
  }
  if (!plan) {
    return null;
  }
  return {
    sha: plan.meta.sha,
    state: plan.state,
    ...(await planProgress(dir, plan)),
    nRemoved: plan.remove.length,
  };
}

/** Recompute an archive's cached row from its metadata and the filesystem. */
export async function syncArchiveRow(
  db: Db,
  storeId: string,
  dir: string,
  meta: ArchiveMeta,
): Promise<void> {
  const state = await dirState(dir, meta);
  // A plan that can't be read right now keeps the last known marker, so
  // recovery keeps looking at this archive until the store answers again.
  const read = await pendingSummary(dir);
  const pending = read === undefined ? (findArchive(db, meta.repoId)?.pendingUpdate ?? null) : read;
  upsertArchive.runSync(db, {
    repoId: meta.repoId,
    revision: meta.revision,
    sha: meta.sha,
    storeId,
    path: dir,
    totalBytes: state.totalBytes,
    sizeBytes: state.downloadedBytes,
    nFiles: state.nFiles,
    nDownloaded: state.nDownloaded,
    complete: state.complete ? 1 : 0,
    fullSnapshot: meta.fullSnapshot ? 1 : 0,
    now: nowIso(),
    pipelineTag: meta.pipelineTag,
    libraryName: meta.libraryName,
    pendingUpdate: pending ? JSON.stringify(pending) : null,
  });
}

/**
 * Commit `plan` (or finish a commit that was cut short) and refresh the caches.
 * Files hashed before the commit go into the hash cache with their new location,
 * so the verify that follows a download doesn't read them a second time.
 * Callers hold the plan lock.
 */
export async function commitUpdate(
  db: Db,
  storeId: string,
  dir: string,
  plan: UpdatePlan,
): Promise<ArchiveMeta> {
  const { meta, unconfirmed } = await commitPlan(dir, plan);
  const repoId = meta.repoId;
  for (const path of [...plan.fetch, ...plan.remove]) {
    deleteFileHash.runSync(db, { repoId, path });
  }
  for (const f of fetchFiles(plan)) {
    const hash = plan.verified[f.path];
    if (!hash || meta.refetch.includes(f.path) || unconfirmed.includes(f.path)) {
      continue;
    }
    try {
      const st = await stat(filePath(dir, f.path));
      setFileHash.runSync(db, {
        repoId,
        path: f.path,
        size: st.size,
        mtimeMs: st.mtimeMs,
        algo: f.lfs ? "sha256" : "gitblob",
        hash,
      });
    } catch {
      // gone again: the verify will notice
    }
  }
  await syncArchiveRow(db, storeId, dir, meta);
  return meta;
}

/**
 * Finish a commit that a crash or an I/O error interrupted. True if there was
 * one; callers then verify the archive, since files moved before the
 * interruption carry no proof of their content.
 */
export function finishInterruptedCommit(db: Db, storeId: string, dir: string): Promise<boolean> {
  return withPlanLock(dir, async () => {
    const plan = await readPlan(dir);
    if (plan?.state !== "committing") {
      return false;
    }
    await commitUpdate(db, storeId, dir, plan);
    return true;
  });
}
