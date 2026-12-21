/**
 * SQLite via Node's built-in `node:sqlite`, with typed queries from `.sql`
 * files (reylo). Schema lives in `reylo/schema.sql`; migrations in
 * `reylo/migrations` are applied in-process at startup.
 *
 * Where the database file lives decides how it is opened:
 *
 * - On a local disk: WAL journal, normal locking. Fast, and other processes
 *   (a `sqlite3 .backup`, say) can read it while LMSafe runs.
 * - On NFS, SMB, FUSE or a Docker Desktop share: a rollback journal and an
 *   exclusive lock held for the life of the process. WAL keeps its index in
 *   shared memory that network filesystems can't provide, and the exclusive
 *   lock both avoids per-transaction lock traffic to the NAS and stops a second
 *   LMSafe instance from opening the same file.
 *
 * `LMSAFE_DB_JOURNAL=wal|delete` overrides the choice.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrate } from "reylo";
import { describeFs, type FsInfo, fsLabel, isShared } from "../fs/mounts.ts";

export type Db = DatabaseSync;

export type JournalSetting = "auto" | "wal" | "delete";

export type JournalMode = "wal" | "delete";

/** The journal and locking mode chosen for a database. */
export interface JournalChoice {
  journal: JournalMode;
  exclusive: boolean;
}

/** How the database ended up being opened, for logs and Settings. */
export interface DbStorage {
  path: string;
  fs: FsInfo;
  journal: JournalMode;
  /** Exclusive locking: held from startup until the process exits. */
  exclusive: boolean;
  /** Things the operator should fix about where the database lives. */
  warnings: Array<string>;
}

export class DatabaseLockedError extends Error {
  constructor(path: string) {
    super(
      `The database ${path} is locked by another process. Only one LMSafe instance may use a ` +
        "database: stop the other one (on any machine sharing this directory) and start again.",
    );
    this.name = "DatabaseLockedError";
  }
}

const SQLITE_BUSY = 5;
const isBusy = (err: unknown) =>
  (err as { errcode?: number }).errcode === SQLITE_BUSY ||
  /database is locked/i.test((err as Error).message ?? "");

/** Pick the journal and locking mode for a database on `fs`. */
export function chooseJournal(fs: FsInfo, setting: JournalSetting = "auto"): JournalChoice {
  const journal = setting === "auto" ? (isShared(fs) ? "delete" : "wal") : setting;
  // A rollback journal always pairs with exclusive locking here; WAL on a shared
  // filesystem needs it too, so SQLite keeps the WAL index in heap memory.
  return { journal, exclusive: journal === "delete" || isShared(fs) };
}

export function storageWarnings(fs: FsInfo, journal: JournalMode): Array<string> {
  const warnings: Array<string> = [];
  const where = fsLabel(fs);
  if (fs.softMount) {
    warnings.push(
      `The database is on a soft NFS mount (${where}). If the NAS stops answering, writes fail ` +
        "half-way and the database can be corrupted. Mount the share with the `hard` option.",
    );
  }
  if (fs.localLocks) {
    warnings.push(
      `File locks on ${where} stay on this machine (nolock, local_lock or nobrl), so they can't ` +
        "stop a second host. Never run LMSafe from two machines against this database.",
    );
  }
  if (fs.kind === "fuse") {
    warnings.push(
      `The database is on a FUSE filesystem (${where}). It runs with a rollback journal; if it ` +
        "misbehaves, keep LMSAFE_HOME on a local disk and put only the stores on the share.",
    );
  }
  if (journal === "wal" && isShared(fs)) {
    warnings.push(
      `LMSAFE_DB_JOURNAL=wal on a shared filesystem (${where}) is only safe for a single process on ` +
        "a single host. Unset it to use the rollback journal.",
    );
  }
  return warnings;
}

export async function openDatabase(
  path: string,
  opts: { journal?: JournalSetting; busyTimeoutMs?: number } = {},
): Promise<{ db: Db; applied: Array<string>; storage: DbStorage }> {
  const memory = path === ":memory:";
  if (!memory) {
    mkdirSync(dirname(path), { recursive: true });
  }
  const fs = memory ? await describeFs(".") : await describeFs(dirname(path));
  const { journal, exclusive } = chooseJournal(fs, opts.journal);

  const db = new DatabaseSync(path);
  try {
    db.exec(`pragma busy_timeout = ${Math.max(0, Math.trunc(opts.busyTimeoutMs ?? 5000))}`);
    // Must precede the first read: in exclusive mode WAL never touches shared memory.
    if (exclusive) {
      db.exec("pragma locking_mode = exclusive");
    }
    const row = db.prepare(`pragma journal_mode = ${journal}`).get() as { journal_mode: string };
    if (!memory && row.journal_mode !== journal) {
      throw new Error(`SQLite refused journal_mode=${journal} (still ${row.journal_mode})`);
    }
    // A rollback journal is only crash-safe when every commit reaches the disk.
    db.exec(`pragma synchronous = ${journal === "wal" ? "normal" : "full"}`);
    db.exec("pragma foreign_keys = on");
    // Take the exclusive lock now, so a second instance fails at startup, not mid-job.
    if (exclusive) {
      db.exec("begin exclusive");
      db.exec("commit");
    }
  } catch (error) {
    db.close();
    if (isBusy(error)) {
      throw new DatabaseLockedError(path);
    }
    throw error;
  }

  const applied = await migrate(db);
  return {
    db,
    applied,
    storage: { path, fs, journal, exclusive, warnings: storageWarnings(fs, journal) },
  };
}

/** Run `fn` inside a transaction (node:sqlite is synchronous, so this is too). */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec("begin immediate");
  try {
    const result = fn();
    db.exec("commit");
    return result;
  } catch (error) {
    db.exec("rollback");
    throw error;
  }
}

export const nowIso = () => new Date().toISOString();

/** Short random id (12 hex chars) for stores and jobs. */
export const newId = () => randomBytes(6).toString("hex");
