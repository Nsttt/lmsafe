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
import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { DATASET_PREFIX, isSafeRepoPath, isValidRepoId, type UntrackedRepo } from "@lmsafe/shared";
import { z } from "zod";
import type { RepoFile, RepoInfo } from "../hub/client.ts";
import { atomicWrite, exists, isFilesystemNoise } from "./util.ts";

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
  if (!isValidRepoId(repoId)) {
    throw new UnsafePathError(`unsafe repo id: ${repoId}`);
  }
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
  if (!abs.startsWith(root + sep)) {
    throw new UnsafePathError(`path escapes model dir: ${rel}`);
  }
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
  selected: Array<string> | null,
  previous?: ArchiveMeta | null,
): ArchiveMeta {
  const wanted = selected ? new Set(selected) : null;
  const files: Array<RepoFile> = wanted ? info.files.filter((f) => wanted.has(f.path)) : info.files;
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
  if (meta.refetch.includes(file.path)) {
    return false;
  }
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
export async function findArchiveDirs(storePath: string, maxDepth = 3): Promise<Array<string>> {
  const found: Array<string> = [];
  async function visit(dir: string, depth: number) {
    if (depth > 0 && (await exists(join(dir, META_NAME)))) {
      found.push(dir);
      return;
    }
    if (depth === maxDepth) {
      return;
    }
    let entries: Array<import("node:fs").Dirent>;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      // Repo id segments never start with "." (see isValidRepoId).
      if (!e.isDirectory() || e.name.startsWith(".") || isFilesystemNoise(e.name)) {
        continue;
      }
      await visit(join(dir, e.name), depth + 1);
    }
  }
  await visit(storePath, 0);
  return found;
}

/** Maximum regular files inspected per untracked candidate during a store rescan. */
export const MAX_UNTRACKED_SCAN_FILES = 1000;

interface DirEntries {
  dirs: Array<string>;
  hasMeta: boolean;
  hasDirectFile: boolean;
}

async function inspectDirEntries(dir: string, signal?: AbortSignal): Promise<DirEntries> {
  if (signal?.aborted) {
    return { dirs: [], hasMeta: false, hasDirectFile: false };
  }
  let entries: Array<import("node:fs").Dirent>;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return { dirs: [], hasMeta: false, hasDirectFile: false };
  }
  const dirs: Array<string> = [];
  let hasMeta = false;
  let hasDirectFile = false;
  for (const e of entries) {
    if (e.name === META_NAME) {
      hasMeta = true;
      continue;
    }
    if (e.name.startsWith(".") || isFilesystemNoise(e.name)) {
      continue;
    }
    if (e.isDirectory()) {
      dirs.push(e.name);
    } else if (e.isFile()) {
      hasDirectFile = true;
    }
  }
  return { dirs, hasMeta, hasDirectFile };
}

/**
 * Count non-hidden, non-symlink regular files inside a candidate directory up
 * to `maxFiles`. Stops early once the cap is exceeded or `signal` aborts, so a
 * giant unrelated tree or a slow NAS share never stalls rescan.
 */
async function scanCandidateDir(
  dir: string,
  maxFiles: number,
  signal?: AbortSignal,
): Promise<{ fileCount: number; sizeBytes: number; truncated: boolean }> {
  let fileCount = 0;
  let sizeBytes = 0;
  let truncated = false;

  async function visit(abs: string, rel: string): Promise<void> {
    if (truncated || signal?.aborted) {
      return;
    }
    let entries: Array<import("node:fs").Dirent>;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (truncated || signal?.aborted) {
        return;
      }
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (isFilesystemNoise(e.name) || isIgnoredUntrackedEntry(e.name, childRel)) {
        continue;
      }
      const childAbs = join(abs, e.name);
      if (e.isDirectory()) {
        await visit(childAbs, childRel);
      } else if (e.isFile()) {
        if (fileCount >= maxFiles) {
          truncated = true;
          return;
        }
        try {
          const st = await lstat(childAbs);
          if (!st.isFile()) {
            continue;
          }
          sizeBytes += st.size;
          fileCount++;
        } catch {
          // vanished mid-walk
        }
      }
    }
  }

  await visit(dir, "");
  return { fileCount, sizeBytes, truncated };
}

export interface FindUntrackedOptions {
  maxFilesPerDir?: number;
  signal?: AbortSignal;
}

/**
 * Candidate Hugging Face repo folders inside a store that have no `.lmsafe.json`
 * yet: `<owner>/<name>` for models and `datasets/<owner>/<name>` for datasets.
 * Never recurses into existing archives, hidden folders, NAS noise, or first-level
 * folders that hold files directly (such as legacy single-segment repos), and caps
 * per-folder inspection so large unrelated trees stay fast on network shares.
 */
export async function findUntrackedDirs(
  storePath: string,
  opts: FindUntrackedOptions = {},
): Promise<Array<UntrackedRepo>> {
  const maxFiles = opts.maxFilesPerDir ?? MAX_UNTRACKED_SCAN_FILES;
  const { signal } = opts;
  const candidates: Array<{ repoId: string; dir: string }> = [];

  const root = await inspectDirEntries(storePath, signal);
  for (const first of root.dirs) {
    if (signal?.aborted) {
      break;
    }
    const firstDir = join(storePath, first);
    const firstInfo = await inspectDirEntries(firstDir, signal);
    if (firstInfo.hasMeta) {
      continue;
    }

    if (first === "datasets") {
      for (const owner of firstInfo.dirs) {
        if (signal?.aborted) {
          break;
        }
        const ownerDir = join(firstDir, owner);
        const ownerInfo = await inspectDirEntries(ownerDir, signal);
        if (ownerInfo.hasMeta || ownerInfo.hasDirectFile) {
          continue;
        }
        for (const name of ownerInfo.dirs) {
          if (signal?.aborted) {
            break;
          }
          const repoId = `${DATASET_PREFIX}${owner}/${name}`;
          if (!isValidRepoId(repoId)) {
            continue;
          }
          const dir = join(ownerDir, name);
          if (await exists(join(dir, META_NAME))) {
            continue;
          }
          candidates.push({ repoId, dir });
        }
      }
      continue;
    }

    // A first-level folder with files directly inside it (e.g. a legacy single-segment
    // repo with an `onnx/` subfolder) is not an owner directory.
    if (firstInfo.hasDirectFile) {
      continue;
    }

    for (const name of firstInfo.dirs) {
      if (signal?.aborted) {
        break;
      }
      const repoId = `${first}/${name}`;
      if (!isValidRepoId(repoId)) {
        continue;
      }
      const dir = join(firstDir, name);
      if (await exists(join(dir, META_NAME))) {
        continue;
      }
      candidates.push({ repoId, dir });
    }
  }

  const found: Array<UntrackedRepo> = [];
  for (const { repoId, dir } of candidates) {
    if (signal?.aborted) {
      break;
    }
    const { fileCount, sizeBytes, truncated } = await scanCandidateDir(dir, maxFiles, signal);
    if (fileCount === 0) {
      continue;
    }
    found.push({ repoId, fileCount, sizeBytes, truncated });
  }
  found.sort((a, b) => (a.repoId < b.repoId ? -1 : a.repoId > b.repoId ? 1 : 0));
  return found;
}
