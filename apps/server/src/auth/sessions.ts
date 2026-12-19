/**
 * Server-side sessions. The cookie carries 32 random bytes; the DB stores only
 * their sha256, so a leaked database cannot be replayed as cookies.
 */
import { createHash, randomBytes } from "node:crypto";
import type { User } from "@hf-cloner/shared";
import { AuthMethod } from "@hf-cloner/shared";
import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import deleteExpiredSessions from "../db/queries/delete_expired_sessions.sql";
import deleteSession from "../db/queries/delete_session.sql";
import getSession from "../db/queries/get_session.sql";
import insertSession from "../db/queries/insert_session.sql";
import touchSession from "../db/queries/touch_session.sql";

export const SESSION_COOKIE = "hfc_session";
/** Refresh last-seen/expiry at most this often (sliding expiry without a write per request). */
const TOUCH_INTERVAL_MS = 10 * 60 * 1000;

const hashId = (raw: string) => createHash("sha256").update(raw).digest("hex");

export interface Session {
  user: User;
  idToken: string | null;
}

export class SessionStore {
  readonly #db: Db;
  readonly #ttlMs: number;

  constructor(db: Db, days: number) {
    this.#db = db;
    this.#ttlMs = days * 86_400_000;
  }

  get maxAgeSeconds(): number {
    return Math.floor(this.#ttlMs / 1000);
  }

  create(user: User, idToken: string | null): string {
    const raw = randomBytes(32).toString("base64url");
    insertSession.runSync(this.#db, {
      idHash: hashId(raw),
      userId: user.id,
      name: user.name,
      email: user.email,
      method: user.method,
      idToken,
      now: nowIso(),
      expiresAt: new Date(Date.now() + this.#ttlMs).toISOString(),
    });
    return raw;
  }

  read(raw: string | undefined): Session | null {
    if (!raw || raw.length > 128) return null;
    const idHash = hashId(raw);
    const row = getSession.runSync(this.#db, { idHash, now: nowIso() });
    if (!row) return null;
    if (Date.now() - Date.parse(row.lastSeenAt) > TOUCH_INTERVAL_MS) {
      touchSession.runSync(this.#db, {
        idHash,
        now: nowIso(),
        expiresAt: new Date(Date.now() + this.#ttlMs).toISOString(),
      });
    }
    const method = AuthMethod.safeParse(row.method);
    if (!method.success) return null;
    return {
      user: { id: row.userId, name: row.name, email: row.email, method: method.data },
      idToken: row.idToken,
    };
  }

  destroy(raw: string | undefined): void {
    if (raw) deleteSession.runSync(this.#db, { idHash: hashId(raw) });
  }

  prune(): void {
    deleteExpiredSessions.runSync(this.#db, { now: nowIso() });
  }
}
