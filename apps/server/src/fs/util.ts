import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, readdir, rename, rm, rmdir, stat, statfs, writeFile } from "node:fs/promises";
import { dirname, join, parse } from "node:path";

/** Write a file atomically: temp file + rename, so a crash never leaves it torn. */
export async function atomicWrite(path: string, data: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    await writeFile(tmp, data, "utf8");
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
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
    if (p === root) return null;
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
  const probe = join(dir, `.hfc-write-test-${process.pid}-${Date.now()}`);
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
      if (opts.signal?.aborted) throw new HashAborted();
      hash.update(chunk as Buffer);
      opts.onBytes?.((chunk as Buffer).length);
    }
  } finally {
    stream.destroy();
  }
  return hash.digest("hex");
}

/** Recursively list files under `dir` (relative, "/"-separated), skipping `skip(name)` entries. */
export async function walkFiles(
  dir: string,
  skip: (name: string, rel: string) => boolean = () => false,
): Promise<{ rel: string; size: number }[]> {
  const out: { rel: string; size: number }[] = [];
  async function visit(abs: string, rel: string) {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(abs, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (skip(e.name, childRel)) continue;
      const childAbs = join(abs, e.name);
      if (e.isDirectory()) await visit(childAbs, childRel);
      else if (e.isFile()) {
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
