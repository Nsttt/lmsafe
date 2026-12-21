/**
 * Server-side sessions. The cookie carries 32 random bytes; the DB stores only
 * their sha256, so a leaked database cannot be replayed as cookies.
 */
import { createHash, randomBytes } from "node:crypto";
import type { User } from "@lmsafe/shared";
import { AuthMethod } from "@lmsafe/shared";
import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import deleteExpiredSessions from "../db/queries/delete_expired_sessions.sql";
import deleteSession from "../db/queries/delete_session.sql";
import deleteSessionsByMethod from "../db/queries/delete_sessions_by_method.sql";
import deleteStalePasswordSessions from "../db/queries/delete_stale_password_sessions.sql";
import getSession from "../db/queries/get_session.sql";
import insertSession from "../db/queries/insert_session.sql";
import touchSession from "../db/queries/touch_session.sql";

export const SESSION_COOKIE = "lmsafe_session";
/** Refresh last-seen/expiry at most this often (sliding expiry without a write per request). */
const TOUCH_INTERVAL_MS = 10 * 60 * 1000;

const hashId = (raw: string) => createHash("sha256").update(raw).digest("hex");

export interface Session {
  user: User;
  idToken: string | null;
  /** Password sessions: fingerprint of the password that issued them. */
  credential: string | null;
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

  create(user: User, idToken: string | null, credential: string | null = null): string {
    const raw = randomBytes(32).toString("base64url");
    insertSession.runSync(this.#db, {
      idHash: hashId(raw),
      userId: user.id,
      name: user.name,
      email: user.email,
      method: user.method,
      idToken,
      credential,
      now: nowIso(),
      expiresAt: new Date(Date.now() + this.#ttlMs).toISOString(),
    });
    return raw;
  }

  read(raw: string | undefined): Session | null {
    if (!raw || raw.length > 128) {
      return null;
    }
    const idHash = hashId(raw);
    const row = getSession.runSync(this.#db, { idHash, now: nowIso() });
    if (!row) {
      return null;
    }
    if (Date.now() - Date.parse(row.lastSeenAt) > TOUCH_INTERVAL_MS) {
      touchSession.runSync(this.#db, {
        idHash,
        now: nowIso(),
        expiresAt: new Date(Date.now() + this.#ttlMs).toISOString(),
      });
    }
    const method = AuthMethod.safeParse(row.method);
    if (!method.success) {
      return null;
    }
    return {
      user: { id: row.userId, name: row.name, email: row.email, method: method.data },
      idToken: row.idToken,
      credential: row.credential,
    };
  }

  destroy(raw: string | undefined): void {
    if (raw) {
      deleteSession.runSync(this.#db, { idHash: hashId(raw) });
    }
  }

  /** Delete password sessions not issued under `credential` (null: password sign-in is off). */
  dropStalePasswordSessions(credential: string | null): void {
    deleteStalePasswordSessions.runSync(this.#db, { credential: credential ?? "" });
  }

  /** End every session of a sign-in method that is no longer enabled. */
  dropMethod(method: User["method"]): void {
    deleteSessionsByMethod.runSync(this.#db, { method });
  }

  prune(): void {
    deleteExpiredSessions.runSync(this.#db, { now: nowIso() });
  }
}
