/**
 * Layout of one archived repo directory (datasets nest one level deeper, under
 * `<store>/datasets/<owner>/<name>/`, mirroring their huggingface.co URL):
 *
 *   <store>/<owner>/<name>/            the model files, exactly as on the Hub
 *   <store>/<owner>/<name>/.lmsafe.json   metadata: the source of truth for this archive
 *   <store>/<owner>/<name>/.lmsafe/       internal staging (partial downloads, verify state)
 *
 * Partial downloads live under `.lmsafe/parts/` and are renamed into place only
 * when complete, so the model directory never contains a truncated file. An
 * update parks its files in `.lmsafe/staged/` behind a plan (`.lmsafe/update.json`)
 * and swaps them in together at commit (see update-plan.ts).
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { DATASET_PREFIX, isSafeRepoPath, isValidRepoId, type UntrackedRepo } from "@lmsafe/shared";
import { z } from "zod";
import type { RepoFile, RepoInfo } from "../hub/client.ts";
import { atomicWrite, exists, isFilesystemNoise, walkFiles } from "./util.ts";

export const META_NAME = ".lmsafe.json";
export const INTERNAL_DIR = ".lmsafe";

const MetaFile = z.object({
  path: z.string(),
  size: z.number(),
  lfs: z.boolean(),
  rhash: z.string().nullable(),
});

export const ArchiveMeta = z.object({
  version: z.literal(1),
  repoId: z.string(),
  revision: z.string(),
  sha: z.string(),
  archivedAt: z.string(),
  updatedAt: z.string(),
  /** Every file of the revision is selected. */
  fullSnapshot: z.boolean(),
  pipelineTag: z.string().nullable().default(null),
  libraryName: z.string().nullable().default(null),
  /** The selected files. */
  files: z.array(MetaFile),
  /** Paths that must be (re)downloaded even if a file is present (updates, repairs). */
  refetch: z.array(z.string()).default([]),
});
export type ArchiveMeta = z.infer<typeof ArchiveMeta>;

export class UnsafePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafePathError";
  }
}

/** Directory for a repo inside a store. Refuses ids that could escape the store. */
export function modelDir(storePath: string, repoId: string): string {
  if (!isValidRepoId(repoId)) throw new UnsafePathError(`unsafe repo id: ${repoId}`);
  return join(storePath, ...repoId.split("/"));
}

/** Absolute path of a repo file inside a model dir, refusing traversal. */
export function filePath(dir: string, rel: string): string {
  // Case-insensitively: on SMB or macOS stores ".LMSAFE/update.json" is our journal.
  const lower = rel.toLowerCase();
  if (!isSafeRepoPath(rel) || lower === META_NAME || lower.split("/")[0] === INTERNAL_DIR) {
    throw new UnsafePathError(`unsafe file path: ${rel}`);
  }
  const root = resolve(dir);
  const abs = resolve(root, rel);
  if (!abs.startsWith(root + sep)) throw new UnsafePathError(`path escapes model dir: ${rel}`);
  return abs;
}

export const internalDir = (dir: string) => join(dir, INTERNAL_DIR);
export const partPath = (dir: string, rel: string) =>
  `${join(dir, INTERNAL_DIR, "parts", ...rel.split("/"))}.part`;
export const verifyStatePath = (dir: string) => join(dir, INTERNAL_DIR, "verify.json");

/** True for names that belong to LMSafe, not the repo. */
export const isInternalName = (name: string, rel: string) =>
  rel === META_NAME || rel === INTERNAL_DIR || name.startsWith(".lmsafe-");

/** True for entries ignored when scanning or adopting untracked repo folders. */
export const isIgnoredUntrackedEntry = (name: string, rel: string) =>
  name.startsWith(".") || isInternalName(name, rel);

export function buildMeta(
  info: RepoInfo,
  revision: string,
  selected: string[] | null,
  previous?: ArchiveMeta | null,
): ArchiveMeta {
  const wanted = selected ? new Set(selected) : null;
  const files: RepoFile[] = wanted ? info.files.filter((f) => wanted.has(f.path)) : info.files;
  const now = new Date().toISOString();
  return {
    version: 1,
    repoId: info.id,
    revision,
    sha: info.sha,
    archivedAt: previous?.archivedAt ?? now,
    updatedAt: now,
    fullSnapshot: files.length === info.files.length,
    pipelineTag: info.pipelineTag,
    libraryName: info.libraryName,
    files: files.map((f) => ({ path: f.path, size: f.size, lfs: f.lfs, rhash: f.rhash })),
    refetch: previous?.refetch.filter((p) => files.some((f) => f.path === p)) ?? [],
  };
}

export async function readMeta(dir: string): Promise<ArchiveMeta | null> {
  try {
    return ArchiveMeta.parse(JSON.parse(await readFile(join(dir, META_NAME), "utf8")));
  } catch {
    return null;
  }
}

export async function writeMeta(dir: string, meta: ArchiveMeta): Promise<void> {
  await atomicWrite(join(dir, META_NAME), `${JSON.stringify(meta, null, 2)}\n`);
}

export const totalSize = (meta: ArchiveMeta) => meta.files.reduce((n, f) => n + f.size, 0);

/** Present with the expected size, and not queued for a refetch. */
export async function isFileDone(dir: string, meta: ArchiveMeta, file: RepoFile): Promise<boolean> {
  if (meta.refetch.includes(file.path)) return false;
  return isFilePresent(dir, file.path, file.size);
}

export async function isFilePresent(dir: string, rel: string, size?: number): Promise<boolean> {
  try {
    const s = await stat(filePath(dir, rel));
    return s.isFile() && (size === undefined || s.size === size);
  } catch {
    return false;
  }
}

export interface DirState {
  nFiles: number;
  nDownloaded: number;
  downloadedBytes: number;
  totalBytes: number;
  complete: boolean;
}

/** Download state of a model dir, derived from the filesystem. */
export async function dirState(dir: string, meta: ArchiveMeta): Promise<DirState> {
  let nDownloaded = 0;
  let downloadedBytes = 0;
  for (const f of meta.files) {
    if (await isFileDone(dir, meta, f)) {
      nDownloaded++;
      downloadedBytes += f.size;
    }
  }
  const nFiles = meta.files.length;
  return {
    nFiles,
    nDownloaded,
    downloadedBytes,
    totalBytes: totalSize(meta),
    complete: nFiles > 0 && nDownloaded === nFiles,
  };
}

/**
 * Directories under a store that hold an archive (a `.lmsafe.json`). Archives sit
 * at <owner>/<name>, datasets/<owner>/<name> or, for legacy ids, <name>, so the
 * scan goes at most three levels deep and never walks into an archive's own
 * files: on a NAS share, listing every file of every dataset takes minutes.
 * Hidden and NAS-managed folders (.lmsafe, @eaDir, #recycle, .snapshot) are skipped.
 */
export async function findArchiveDirs(storePath: string, maxDepth = 3): Promise<string[]> {
  const found: string[] = [];
  async function visit(dir: string, depth: number) {
    if (depth > 0 && (await exists(join(dir, META_NAME)))) {
      found.push(dir);
      return;
    }
    if (depth === maxDepth) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      // Repo id segments never start with "." (see isValidRepoId).
      if (!e.isDirectory() || e.name.startsWith(".") || isFilesystemNoise(e.name)) continue;
      await visit(join(dir, e.name), depth + 1);
    }
  }
  await visit(storePath, 0);
  return found;
}

async function listChildDirs(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !isFilesystemNoise(e.name))
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/**
 * Candidate Hugging Face repo folders inside a store that have no `.lmsafe.json`
 * yet: `<owner>/<name>` for models and `datasets/<owner>/<name>` for datasets.
 * Never recurses into existing archives, hidden folders or NAS noise, and skips
 * empty directories.
 */
export async function findUntrackedDirs(storePath: string): Promise<UntrackedRepo[]> {
  const candidates: { repoId: string; dir: string }[] = [];

  for (const first of await listChildDirs(storePath)) {
    const firstDir = join(storePath, first);
    if (await exists(join(firstDir, META_NAME))) continue;

    if (first === "datasets") {
      for (const owner of await listChildDirs(firstDir)) {
        const ownerDir = join(firstDir, owner);
        if (await exists(join(ownerDir, META_NAME))) continue;
        for (const name of await listChildDirs(ownerDir)) {
          const repoId = `${DATASET_PREFIX}${owner}/${name}`;
          if (!isValidRepoId(repoId)) continue;
          const dir = join(ownerDir, name);
          if (await exists(join(dir, META_NAME))) continue;
          candidates.push({ repoId, dir });
        }
      }
      continue;
    }

    for (const name of await listChildDirs(firstDir)) {
      const repoId = `${first}/${name}`;
      if (!isValidRepoId(repoId)) continue;
      const dir = join(firstDir, name);
      if (await exists(join(dir, META_NAME))) continue;
      candidates.push({ repoId, dir });
    }
  }

  const found: UntrackedRepo[] = [];
  for (const { repoId, dir } of candidates) {
    const files = await walkFiles(dir, isIgnoredUntrackedEntry);
    if (files.length === 0) continue;
    found.push({
      repoId,
      fileCount: files.length,
      sizeBytes: files.reduce((n, f) => n + f.size, 0),
    });
  }
  found.sort((a, b) => (a.repoId < b.repoId ? -1 : a.repoId > b.repoId ? 1 : 0));
  return found;
}
