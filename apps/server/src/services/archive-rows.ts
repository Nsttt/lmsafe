/**
 * The `archives` table is a cache of each model dir's `.lmsafe.json` plus its
 * on-disk state. These helpers keep it in sync and shape rows for the API.
 */
import type { Archive } from "@lmsafe/shared";
import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import type { Row as ArchiveRow } from "../db/queries/get_archive.sql";
import getArchive from "../db/queries/get_archive.sql";
import listArchives from "../db/queries/list_archives.sql";
import upsertArchive from "../db/queries/upsert_archive.sql";
import { type ArchiveMeta, dirState } from "../fs/archive-dir.ts";

function parseList(json: string): string[] {
  try {
    const v: unknown = JSON.parse(json);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export type ArchiveRecord = Archive & { repairAttempted: string[] };

function toRecord(row: NonNullable<ArchiveRow>): ArchiveRecord {
  return {
    ...row,
    badFiles: parseList(row.badFiles),
    repairAttempted: parseList(row.repairAttempted),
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

export function allArchives(db: Db): ArchiveRecord[] {
  return listArchives.runSync(db).map(toRecord);
}

/** Recompute an archive's cached row from its metadata and the filesystem. */
export async function syncArchiveRow(
  db: Db,
  storeId: string,
  dir: string,
  meta: ArchiveMeta,
): Promise<void> {
  const state = await dirState(dir, meta);
  upsertArchive.runSync(db, {
    repoId: meta.repoId,
    revision: meta.revision,
    sha: meta.sha,
    storeId,
    path: dir,
    totalBytes: state.totalBytes,
    sizeBytes: state.downloadedBytes,
    diskBytes: state.diskBytes,
    nFiles: state.nFiles,
    nDownloaded: state.nDownloaded,
    nPacked: state.nPacked,
    complete: state.complete ? 1 : 0,
    fullSnapshot: meta.fullSnapshot ? 1 : 0,
    now: nowIso(),
    pipelineTag: meta.pipelineTag,
    libraryName: meta.libraryName,
  });
}
