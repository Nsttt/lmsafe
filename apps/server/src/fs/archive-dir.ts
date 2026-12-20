/**
 * Layout of one archived repo directory (datasets nest one level deeper, under
 * `<store>/datasets/<owner>/<name>/`, mirroring their huggingface.co URL):
 *
 *   <store>/<owner>/<name>/            the model files, exactly as on the Hub
 *   <store>/<owner>/<name>/.lmsafe.json   metadata: the source of truth for this archive
 *   <store>/<owner>/<name>/.lmsafe/       internal staging (partial downloads, verify state)
 *
 * Partial downloads live under `.lmsafe/parts/` and are renamed into place only
 * when complete, so the model directory never contains a truncated file.
 *
 * A compacted archive keeps its large files packed instead (see pack/store.ts):
 *
 *   .lmsafe/packed/<path>.lmpack   one container per packed file
 *   .lmsafe/objects/<aa>/<sha256>  tensors shared between the containers
 *
 * A packed file is gone from the model directory; `.lmsafe.json` records that
 * it is packed, and unpacking restores it byte for byte.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { isSafeRepoPath, isValidRepoId } from "@lmsafe/shared";
import { z } from "zod";
import type { RepoFile, RepoInfo } from "../hub/client.ts";
import { atomicWrite, exists, isFilesystemNoise, syncUpTo } from "./util.ts";

export const META_NAME = ".lmsafe.json";
export const INTERNAL_DIR = ".lmsafe";

const MetaFile = z.object({
  path: z.string(),
  size: z.number(),
  lfs: z.boolean(),
  rhash: z.string().nullable(),
  /**
   * Set when the file is stored packed: the size of its container on disk. While
   * the path is in `refetch`, the container may hold the version being replaced.
   */
  packed: z.number().optional(),
  /** Packing was tried and saved too little, so the file stays as it is. */
  incompressible: z.boolean().optional(),
});
export type MetaFile = z.infer<typeof MetaFile>;

export const ArchiveMeta = z.object({
  /** 2 once any file is packed, so a release that predates packing leaves the archive alone. */
  version: z.union([z.literal(1), z.literal(2)]),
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
  /** Bytes held by the shared tensor objects of packed files. */
  objectBytes: z.number().default(0),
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
  if (!isSafeRepoPath(rel) || rel === META_NAME || rel.split("/")[0] === INTERNAL_DIR) {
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

export const PACKED_SUFFIX = ".lmpack";
export const packedDir = (dir: string) => join(dir, INTERNAL_DIR, "packed");
export const objectsDir = (dir: string) => join(dir, INTERNAL_DIR, "objects");
/** Container of a packed file. Refuses the same paths `filePath` does. */
export function packedPath(dir: string, rel: string): string {
  filePath(dir, rel);
  return `${join(packedDir(dir), ...rel.split("/"))}${PACKED_SUFFIX}`;
}
/** A shared tensor object, named by the sha256 of its content. */
export function objectPath(dir: string, id: string): string {
  if (!/^[0-9a-f]{64}$/.test(id)) throw new UnsafePathError(`not an object id: ${id}`);
  return join(objectsDir(dir), id.slice(0, 2), id);
}

/** True for names that belong to LMSafe, not the repo. */
export const isInternalName = (name: string, rel: string) =>
  rel === META_NAME || rel === INTERNAL_DIR || name.startsWith(".lmsafe-");

export function buildMeta(
  info: RepoInfo,
  revision: string,
  selected: string[] | null,
  previous?: ArchiveMeta | null,
): ArchiveMeta {
  const wanted = selected ? new Set(selected) : null;
  const files: RepoFile[] = wanted ? info.files.filter((f) => wanted.has(f.path)) : info.files;
  const now = new Date().toISOString();
  const before = new Map(previous?.files.map((f) => [f.path, f]));
  const sameContent = (f: RepoFile) => {
    const old = before.get(f.path);
    return old !== undefined && old.size === f.size && old.rhash === f.rhash;
  };
  // A packed copy stays on record until the file is replaced, even when upstream
  // changed it: it is the only local copy of the old version. Such a file is
  // queued for refetching below, which is what keeps it from counting as present.
  const storage = (f: RepoFile) => {
    const old = before.get(f.path);
    return {
      ...(old?.packed != null ? { packed: old.packed } : {}),
      ...(old?.incompressible && sameContent(f) ? { incompressible: true } : {}),
    };
  };
  const outdated = files
    .filter((f) => before.get(f.path)?.packed != null && !sameContent(f))
    .map((f) => f.path);
  const refetch = previous?.refetch.filter((p) => files.some((f) => f.path === p)) ?? [];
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
    files: files.map((f) => ({
      path: f.path,
      size: f.size,
      lfs: f.lfs,
      rhash: f.rhash,
      ...storage(f),
    })),
    refetch: [...new Set([...refetch, ...outdated])],
    objectBytes: previous?.objectBytes ?? 0,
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
  meta.version = meta.files.some((f) => f.packed != null) ? 2 : 1;
  await atomicWrite(join(dir, META_NAME), `${JSON.stringify(meta, null, 2)}\n`);
}

export const totalSize = (meta: ArchiveMeta) => meta.files.reduce((n, f) => n + f.size, 0);

/** Present with the expected size, and not queued for a refetch. */
export async function isFileDone(dir: string, meta: ArchiveMeta, file: MetaFile): Promise<boolean> {
  if (meta.refetch.includes(file.path)) return false;
  return isFilePresent(dir, file);
}

/**
 * Whether a file's bytes are on disk: the file itself with the expected size,
 * or its container when it is stored packed.
 */
export async function isFilePresent(
  dir: string,
  file: Pick<MetaFile, "path" | "size" | "packed">,
): Promise<boolean> {
  try {
    if (file.packed != null) {
      const s = await stat(packedPath(dir, file.path));
      return s.isFile() && s.size === file.packed;
    }
    const s = await stat(filePath(dir, file.path));
    return s.isFile() && s.size === file.size;
  } catch {
    return false;
  }
}

/**
 * Forget that a file is packed when its plain file is on disk as well, and
 * report whether anything changed. Both exist only after an interruption (a
 * pack that had not yet removed the original, an unpack or a repair that had
 * not yet recorded its result). The plain file arrived by an atomic rename and
 * is known good, so it wins; nothing here decides to delete an original.
 */
export async function preferPlainFiles(dir: string, meta: ArchiveMeta): Promise<boolean> {
  let changed = false;
  for (const f of meta.files) {
    if (f.packed == null) continue;
    if (!(await isFilePresent(dir, { path: f.path, size: f.size }))) continue;
    // The rename that put it there may not have reached the disk yet, and the
    // packed copy is given up next: make the file's place durable first.
    await syncUpTo(dirname(filePath(dir, f.path)), resolve(dir));
    delete f.packed;
    changed = true;
  }
  return changed;
}

export interface DirState {
  nFiles: number;
  nDownloaded: number;
  /** Bytes of the downloaded files as the Hub counts them. */
  downloadedBytes: number;
  totalBytes: number;
  complete: boolean;
  /** Files stored packed. */
  nPacked: number;
  /** Bytes the downloaded files take on disk, which is less once files are packed. */
  diskBytes: number;
}

/** Download state of a model dir, derived from the filesystem. */
export async function dirState(dir: string, meta: ArchiveMeta): Promise<DirState> {
  let nDownloaded = 0;
  let downloadedBytes = 0;
  let nPacked = 0;
  let diskBytes = 0;
  for (const f of meta.files) {
    if (!(await isFileDone(dir, meta, f))) continue;
    nDownloaded++;
    downloadedBytes += f.size;
    if (f.packed != null) nPacked++;
    diskBytes += f.packed ?? f.size;
  }
  const nFiles = meta.files.length;
  return {
    nFiles,
    nDownloaded,
    downloadedBytes,
    totalBytes: totalSize(meta),
    complete: nFiles > 0 && nDownloaded === nFiles,
    nPacked,
    diskBytes: diskBytes + (nPacked > 0 ? meta.objectBytes : 0),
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
