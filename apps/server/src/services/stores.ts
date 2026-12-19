import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Store } from "@hf-cloner/shared";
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
import { checkWritable, diskSpace, isWritable } from "../fs/util.ts";
import { AppError } from "./errors.ts";

export type StoreRecord = NonNullable<StoreRow>;

/**
 * Absolute path with symlinks resolved, even when it doesn't exist yet: resolve
 * the nearest existing ancestor and re-append the rest. Without this, an
 * overlap check could miss that /var/x and /private/var/x are the same place.
 */
export async function normalize(path: string): Promise<string> {
  let head = resolve(path);
  const tail: string[] = [];
  for (;;) {
    try {
      return join(await realpath(head), ...tail.reverse());
    } catch {
      const parent = dirname(head);
      if (parent === head) return resolve(path);
      tail.push(basename(head));
      head = parent;
    }
  }
}

/** True when a and b are the same directory or one contains the other. */
export function pathsOverlap(a: string, b: string): boolean {
  const ab = relative(a, b);
  const ba = relative(b, a);
  const inside = (r: string) => r === "" || (!r.startsWith("..") && !isAbsolute(r));
  return inside(ab) || inside(ba);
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
    if (!store) throw new AppError(404, "Store not found");
    return store;
  }

  default(): StoreRecord {
    const store = getDefaultStore.runSync(this.#db);
    if (!store) throw new AppError(500, "No default store configured");
    return store;
  }

  /** Create the default store on first run. */
  async ensureDefault(archiveDir: string): Promise<StoreRecord> {
    const existing = getDefaultStore.runSync(this.#db);
    if (existing) return existing;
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

  async list(): Promise<Store[]> {
    const rows = listStores.runSync(this.#db);
    return Promise.all(
      rows.map(async (row) => {
        const [space, writable] = await Promise.all([diskSpace(row.path), isWritable(row.path)]);
        return {
          ...row,
          freeBytes: space?.free ?? null,
          diskBytes: space?.total ?? null,
          writable,
        };
      }),
    );
  }

  async create(name: string, path: string): Promise<StoreRecord> {
    if (!isAbsolute(path)) throw new AppError(400, "Store path must be absolute");
    const normalized = await normalize(path);
    for (const s of listStores.runSync(this.#db)) {
      if (s.name.toLowerCase() === name.toLowerCase()) {
        throw new AppError(409, `A store named "${s.name}" already exists`);
      }
      if (pathsOverlap(normalized, s.path)) {
        throw new AppError(409, `Path overlaps store "${s.name}" (${s.path})`);
      }
    }
    try {
      await checkWritable(normalized);
    } catch (err) {
      throw new AppError(400, `Path is not writable: ${(err as Error).message}`);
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
    if (store.isDefault) throw new AppError(409, "The default store cannot be removed");
    const { count } = countStoreArchives.runSync(this.#db, { storeId: id });
    if (count > 0) {
      throw new AppError(409, `Store still holds ${count} model(s); move or delete them first`);
    }
    deleteStore.runSync(this.#db, { id });
  }
}
