import { isAbsolute, relative } from "node:path";
import type { Store } from "@lmsafe/shared";
import type { Db } from "../db/index.ts";
import { newId, nowIso, transaction } from "../db/index.ts";
import clearDefaultStore from "../db/queries/clear_default_store.sql";
import countStoreArchives from "../db/queries/count_store_archives.sql";
import deleteStore from "../db/queries/delete_store.sql";
import getDefaultStore from "../db/queries/get_default_store.sql";
import type { Row as StoreRow } from "../db/queries/get_store.sql";
import getStore from "../db/queries/get_store.sql";
import insertStore from "../db/queries/insert_store.sql";
import listStores from "../db/queries/list_stores.sql";
import setDefaultStore from "../db/queries/set_default_store.sql";
import { describeError } from "../fs/errors.ts";
import { describeFs, type FsInfo, realPathOf, toApiFilesystem } from "../fs/mounts.ts";
import { checkWritable, diskSpace, isWritable, TIMED_OUT, withTimeout } from "../fs/util.ts";
import { AppError } from "./errors.ts";

/** How long a store probe may take before the store counts as unreachable. */
const PROBE_MS = 5000;

/**
 * One probe per store path at a time. A probe of a dead hard mount never returns
 * and keeps holding one of libuv's I/O threads; starting a fresh one on every
 * listing would drain the pool until every file operation in the process waited
 * on the NAS. Callers share the in-flight probe instead.
 */
const inFlight = new Map<string, Promise<unknown>>();

export function shared<T>(key: string, run: () => Promise<T>): Promise<T> {
  const existing = inFlight.get(key);
  if (existing) {
    return existing as Promise<T>;
  }
  const probe = run().finally(() => inFlight.delete(key));
  inFlight.set(key, probe);
  return probe;
}

/** Things about a store's filesystem that will lose data or break downloads. */
export function storeWarnings(fs: FsInfo): Array<string> {
  const warnings: Array<string> = [];
  if (fs.softMount) {
    warnings.push(
      "Soft NFS mount: if the NAS stops answering, writes fail instead of waiting. Downloads are " +
        "verified afterwards, but a `hard` mount is safer.",
    );
  }
  if (fs.fsType && /rclone|s3fs|gcsfuse|goofys|mountpoint-s3|blobfuse/i.test(fs.fsType)) {
    warnings.push(
      `${fs.fsType} mounts an object store, which can't take the random-access writes of ` +
        "resumable downloads unless it caches writes locally (rclone: --vfs-cache-mode writes).",
    );
  }
  return warnings;
}

export type StoreRecord = NonNullable<StoreRow>;

/**
 * Absolute path with symlinks resolved, even when it doesn't exist yet. Without
 * this, an overlap check could miss that /var/x and /private/var/x are the same place.
 */
export const normalize = realPathOf;

/** True when the relative path `r` stays inside its base (or is the base itself). */
function isInside(r: string): boolean {
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
}

/** True when a and b are the same directory or one contains the other. */
export function pathsOverlap(a: string, b: string): boolean {
  const ab = relative(a, b);
  const ba = relative(b, a);
  return isInside(ab) || isInside(ba);
}

export class StoreService {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  get(id: string): StoreRecord | null {
    return getStore.runSync(this.#db, { id });
  }

  require(id: string): StoreRecord {
    const store = this.get(id);
    if (!store) {
      throw new AppError(404, "Store not found");
    }
    return store;
  }

  default(): StoreRecord {
    const store = getDefaultStore.runSync(this.#db);
    if (!store) {
      throw new AppError(500, "No default store configured");
    }
    return store;
  }

  /** Create the default store on first run. */
  async ensureDefault(archiveDir: string): Promise<StoreRecord> {
    const existing = getDefaultStore.runSync(this.#db);
    if (existing) {
      return existing;
    }
    await checkWritable(archiveDir);
    const id = newId();
    insertStore.runSync(this.#db, {
      id,
      name: "default",
      path: await normalize(archiveDir),
      isDefault: 1,
      createdAt: nowIso(),
    });
    return this.require(id);
  }

  /**
   * Every store with its free space, writability and filesystem. Each probe is
   * bounded, so a NAS that went away shows up as unreachable instead of hanging.
   */
  async list(): Promise<Array<Store>> {
    const rows = listStores.runSync(this.#db);
    return Promise.all(
      rows.map(async (row) => {
        const [space, writable, fs] = await Promise.all([
          withTimeout(
            shared(`space:${row.path}`, () => diskSpace(row.path)),
            PROBE_MS,
          ),
          withTimeout(
            shared(`write:${row.path}`, () => isWritable(row.path)),
            PROBE_MS,
          ),
          withTimeout(
            shared(`fs:${row.path}`, () => describeFs(row.path)),
            PROBE_MS,
          ),
        ]);
        return {
          ...row,
          freeBytes: space === TIMED_OUT ? null : (space?.free ?? null),
          diskBytes: space === TIMED_OUT ? null : (space?.total ?? null),
          writable: writable === true,
          reachable: space !== TIMED_OUT && writable !== TIMED_OUT && fs !== TIMED_OUT,
          filesystem:
            fs === TIMED_OUT
              ? { kind: "unknown" as const, type: null, source: null, warnings: [] }
              : toApiFilesystem(fs, storeWarnings(fs)),
        };
      }),
    );
  }

  /** Throw a clear error unless `store` answers and can be written to. */
  async assertWritable(store: StoreRecord): Promise<void> {
    let answered: boolean;
    try {
      answered = await probeWritable(store.path);
    } catch (error) {
      throw new AppError(400, `Store "${store.name}" is not writable: ${describeError(error)}`);
    }
    if (!answered) {
      throw unreachable(store);
    }
  }

  /** Free and total bytes of a store, or null when the filesystem won't say. */
  async space(store: StoreRecord): Promise<{ free: number; total: number } | null> {
    const space = await withTimeout(
      shared(`space:${store.path}`, () => diskSpace(store.path)),
      PROBE_MS,
    );
    if (space === TIMED_OUT) {
      throw unreachable(store);
    }
    return space;
  }

  async create(name: string, path: string): Promise<StoreRecord> {
    if (!isAbsolute(path)) {
      throw new AppError(400, "Store path must be absolute");
    }
    const normalized = await withTimeout(
      shared(`resolve:${path}`, () => normalize(path)),
      PROBE_MS,
    );
    if (normalized === TIMED_OUT) {
      throw new AppError(503, `${path} is not responding. Is the share mounted and reachable?`);
    }
    for (const s of listStores.runSync(this.#db)) {
      if (s.name.toLowerCase() === name.toLowerCase()) {
        throw new AppError(409, `A store named "${s.name}" already exists`);
      }
      if (pathsOverlap(normalized, s.path)) {
        throw new AppError(409, `Path overlaps store "${s.name}" (${s.path})`);
      }
    }
    let answered: boolean;
    try {
      answered = await probeWritable(normalized);
    } catch (error) {
      throw new AppError(400, `Path is not writable: ${describeError(error)}`);
    }
    if (!answered) {
      throw new AppError(
        503,
        `${normalized} is not responding. Is the share mounted and reachable?`,
      );
    }
    const id = newId();
    insertStore.runSync(this.#db, {
      id,
      name,
      path: normalized,
      isDefault: 0,
      createdAt: nowIso(),
    });
    return this.require(id);
  }

  makeDefault(id: string): void {
    this.require(id);
    transaction(this.#db, () => {
      clearDefaultStore.runSync(this.#db);
      setDefaultStore.runSync(this.#db, { id });
    });
  }

  remove(id: string): void {
    const store = this.require(id);
    if (store.isDefault) {
      throw new AppError(409, "The default store cannot be removed");
    }
    const { count } = countStoreArchives.runSync(this.#db, { storeId: id });
    if (count > 0) {
      throw new AppError(409, `Store still holds ${count} model(s); move or delete them first`);
    }
    deleteStore.runSync(this.#db, { id });
  }
}

/** Write a probe file under `path`. False when the filesystem didn't answer in time. */
async function probeWritable(path: string): Promise<boolean> {
  const result = await withTimeout(
    shared(`check:${path}`, () => checkWritable(path).then(() => true)),
    PROBE_MS * 2,
  );
  return result !== TIMED_OUT;
}

function unreachable(store: StoreRecord): AppError {
  return new AppError(
    503,
    `Store "${store.name}" is not responding (${store.path}). Check that the share is mounted ` +
      "and the NAS is reachable.",
    "store_unreachable",
  );
}
