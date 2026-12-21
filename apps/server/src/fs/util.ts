import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, rename, rm, rmdir, stat, statfs } from "node:fs/promises";
import { dirname, join, parse } from "node:path";

/**
 * Write a file atomically: temp file, fsync, rename. The fsync matters on NAS
 * shares and on filesystems without ext4's rename heuristics: without it a power
 * cut can leave the renamed file empty. `durable: false` skips the syncs for
 * frequently rewritten files whose loss only costs work, never data.
 */
export async function atomicWrite(
  path: string,
  data: string,
  { durable = true }: { durable?: boolean } = {},
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    const handle = await open(tmp, "w");
    try {
      await handle.writeFile(data, "utf8");
      if (durable) {
        await handle.datasync();
      }
    } finally {
      await handle.close();
    }
    await rename(tmp, path);
    if (durable) {
      await syncDir(dirname(path));
    }
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

/**
 * fsync a directory so a rename in it is durable. Best effort: SMB, 9p, exFAT
 * and Windows refuse to open or sync directories, and the rename still stands.
 */
export async function syncDir(dir: string): Promise<void> {
  try {
    const handle = await open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // not supported on this filesystem
  }
}

/** Marker a `withTimeout` call resolves to when the operation didn't finish in time. */
export const TIMED_OUT: unique symbol = Symbol("timed out");

/**
 * Race `promise` against a timer. A hard-mounted NFS share whose server is gone
 * blocks filesystem calls indefinitely; probes use this so one dead store shows
 * as unreachable instead of hanging every page that lists stores.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
): Promise<T | typeof TIMED_OUT> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((r) => {
    timer = setTimeout(() => r(TIMED_OUT), ms);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Names that filesystems and NASes create on their own: NFS silly-renames of
 * open files (.nfsXXXX), FUSE/SMB equivalents, Synology/QNAP thumbnail and
 * recycle folders, snapshot directories, Windows and macOS volume metadata.
 * Never part of an archive; never worth walking into (a .snapshot tree can hold
 * every archive several times over).
 */
const SYSTEM_NAMES = new Set([
  "@eaDir",
  "@Recycle",
  "@Recently-Snapshot",
  "#recycle",
  "#snapshot",
  ".snapshot",
  ".snapshots",
  ".zfs",
  ".@__thumb",
  "$RECYCLE.BIN",
  "System Volume Information",
  "lost+found",
  ".Trashes",
  ".Spotlight-V100",
  ".fseventsd",
  ".TemporaryItems",
]);

export function isFilesystemNoise(name: string): boolean {
  return (
    SYSTEM_NAMES.has(name) ||
    name.startsWith(".nfs") ||
    name.startsWith(".fuse_hidden") ||
    name.startsWith(".smbdelete") ||
    name.startsWith(".Trash-")
  );
}

export async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Free and total bytes of the filesystem holding `path` (walks up to an existing parent). */
export async function diskSpace(path: string): Promise<{ free: number; total: number } | null> {
  let p = path;
  const root = parse(p).root;
  while (!(await exists(p))) {
    if (p === root) {
      return null;
    }
    p = dirname(p);
  }
  try {
    const s = await statfs(p);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  } catch {
    return null;
  }
}

/** Ensure `dir` exists and is writable, else throw. */
export async function checkWritable(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const probe = join(dir, `.lmsafe-write-test-${process.pid}-${Date.now()}`);
  const handle = await open(probe, "w");
  await handle.close();
  await rm(probe, { force: true });
}

export async function isWritable(dir: string): Promise<boolean> {
  try {
    await checkWritable(dir);
    return true;
  } catch {
    return false;
  }
}

export class HashAborted extends Error {
  constructor() {
    super("hash aborted");
    this.name = "HashAborted";
  }
}

export type HashAlgo = "sha256" | "gitblob";

/**
 * Hash a file. "sha256" matches the Hub's LFS oid; "gitblob" matches a regular
 * file's git blob id: sha1("blob <size>\0" + content).
 */
export async function hashFile(
  path: string,
  algo: HashAlgo,
  opts: { onBytes?: (n: number) => void; signal?: AbortSignal } = {},
): Promise<string> {
  const hash = algo === "sha256" ? createHash("sha256") : createHash("sha1");
  if (algo === "gitblob") {
    const { size } = await stat(path);
    hash.update(`blob ${size}\0`);
  }
  const stream = createReadStream(path, { highWaterMark: 4 * 1024 * 1024 });
  try {
    for await (const chunk of stream) {
      if (opts.signal?.aborted) {
        throw new HashAborted();
      }
      hash.update(chunk as Buffer);
      opts.onBytes?.((chunk as Buffer).length);
    }
  } finally {
    stream.destroy();
  }
  return hash.digest("hex");
}

/**
 * Recursively list files under `dir` (relative, "/"-separated), skipping
 * filesystem noise (see `isFilesystemNoise`) and `skip(name)` entries.
 */
export async function walkFiles(
  dir: string,
  skip: (name: string, rel: string) => boolean = () => false,
): Promise<Array<{ rel: string; size: number }>> {
  const out: Array<{ rel: string; size: number }> = [];
  async function visit(abs: string, rel: string) {
    let entries: Array<import("node:fs").Dirent>;
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (isFilesystemNoise(e.name) || skip(e.name, childRel)) {
        continue;
      }
      const childAbs = join(abs, e.name);
      if (e.isDirectory()) {
        await visit(childAbs, childRel);
      } else if (e.isFile()) {
        try {
          out.push({ rel: childRel, size: (await stat(childAbs)).size });
        } catch {
          // vanished mid-walk
        }
      }
    }
  }
  await visit(dir, "");
  return out;
}

/**
 * Remove a tree of empty directories, deepest first. Only `rmdir`, which fails
 * on a non-empty directory, so a file that appears meanwhile is never deleted.
 */
export async function removeEmptyTree(dir: string): Promise<void> {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      await removeEmptyTree(join(dir, e.name));
    }
  }
  await rmdir(dir);
}

/** Remove `dirs` in order while they are empty; stop at the first that isn't. */
export async function removeEmptyDirs(dirs: Array<string>): Promise<void> {
  for (const d of dirs) {
    try {
      await rmdir(d);
    } catch {
      return; // not empty (or gone): stop
    }
  }
}

/** Remove empty parent directories of `path` up to (not including) `stopAt`. */
export async function pruneEmptyDirs(path: string, stopAt: string): Promise<void> {
  let dir = dirname(path);
  while (dir.startsWith(stopAt) && dir !== stopAt) {
    try {
      await rmdir(dir); // fails unless empty, which is exactly the check we want
    } catch {
      return;
    }
    dir = dirname(dir);
  }
}
