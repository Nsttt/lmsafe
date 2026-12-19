/**
 * SQLite via Node's built-in `node:sqlite`, with typed queries from `.sql`
 * files (reylo). Schema lives in `reylo/schema.sql`; migrations in
 * `reylo/migrations` are applied in-process at startup.
 */
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrate } from "reylo";

export type Db = DatabaseSync;

export async function openDatabase(path: string): Promise<{ db: Db; applied: string[] }> {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("pragma journal_mode = wal");
  db.exec("pragma synchronous = normal");
  db.exec("pragma foreign_keys = on");
  db.exec("pragma busy_timeout = 5000");
  const applied = await migrate(db);
  return { db, applied };
}

/** Run `fn` inside a transaction (node:sqlite is synchronous, so this is too). */
export function transaction<T>(db: Db, fn: () => T): T {
  db.exec("begin immediate");
  try {
    const result = fn();
    db.exec("commit");
    return result;
  } catch (err) {
    db.exec("rollback");
    throw err;
  }
}

export const nowIso = () => new Date().toISOString();

/** Short random id (12 hex chars) for stores and jobs. */
export const newId = () => randomBytes(6).toString("hex");
