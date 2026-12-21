/**
 * Access to the MCP endpoint: tokens created in Settings, and the grants MCP
 * clients receive through OAuth sign-in. Every secret is `lmsafe_` + 32 random
 * bytes and, like session ids, only its sha256 is stored, so a leaked database
 * cannot be replayed.
 *
 * An OAuth grant holds a short-lived access token and a refresh token. Each
 * refresh swaps in a new pair, and a grant that isn't refreshed for
 * REFRESH_TTL ends on its own. A refresh token that was already traded in and
 * shows up again has leaked: the whole grant is revoked, so neither the thief
 * nor the client keeps it (RFC 9700 §4.14.2). A Settings token lasts until it
 * is revoked.
 */
import { createHash, randomBytes } from "node:crypto";
import type { ApiToken, ApiTokenCreated } from "@lmsafe/shared";
import type { Db } from "../db/index.ts";
import { newId, nowIso, transaction } from "../db/index.ts";
import deleteApiToken from "../db/queries/delete_api_token.sql";
import deleteApiTokenBySecret from "../db/queries/delete_api_token_by_secret.sql";
import deleteExpiredGrants from "../db/queries/delete_expired_grants.sql";
import deleteOldSpentRefresh from "../db/queries/delete_old_spent_refresh.sql";
import getApiTokenByHash from "../db/queries/get_api_token_by_hash.sql";
import getGrantByRefresh from "../db/queries/get_grant_by_refresh.sql";
import getSpentRefresh from "../db/queries/get_spent_refresh.sql";
import insertApiToken from "../db/queries/insert_api_token.sql";
import insertOauthGrant from "../db/queries/insert_oauth_grant.sql";
import insertSpentRefresh from "../db/queries/insert_spent_refresh.sql";
import listApiTokens from "../db/queries/list_api_tokens.sql";
import rotateGrant from "../db/queries/rotate_grant.sql";
import touchApiToken from "../db/queries/touch_api_token.sql";

export const TOKEN_PREFIX = "lmsafe_";
/** Characters of a Settings token kept in the clear to tell tokens apart. */
const VISIBLE_CHARS = TOKEN_PREFIX.length + 4;
/** Record last use at most this often (no write per MCP call). */
const TOUCH_INTERVAL_MS = 60_000;
/** OAuth access tokens. */
export const ACCESS_TTL_S = 3600;
/** OAuth refresh tokens: a client that stays away this long has to sign in again. */
const REFRESH_TTL_MS = 30 * 86_400_000;

const hashSecret = (raw: string) => createHash("sha256").update(raw).digest("hex");
const newSecret = () => TOKEN_PREFIX + randomBytes(32).toString("base64url");
const isSecret = (raw: string | undefined): raw is string =>
  Boolean(raw?.startsWith(TOKEN_PREFIX)) && (raw?.length ?? 0) <= 128;

/** Who a verified token belongs to, as the MCP tools and Hub mirror see it. */
export interface TokenPrincipal {
  id: string;
  name: string;
  kind: "token" | "oauth";
  readOnly: boolean;
}

/** What the OAuth token endpoint hands back to a client. */
export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  readOnly: boolean;
}

export class ApiTokenService {
  readonly #db: Db;

  constructor(db: Db) {
    this.#db = db;
  }

  list(): Array<ApiToken> {
    return listApiTokens.runSync(this.#db).map(({ oauth, refreshExpiresAt, ...row }) => ({
      ...row,
      kind: oauth ? "oauth" : "token",
      expiresAt: refreshExpiresAt,
    }));
  }

  /** A Settings token for scripts. */
  create(name: string, readOnly: boolean, createdBy: string): ApiTokenCreated {
    const secret = newSecret();
    const id = newId();
    const createdAt = nowIso();
    const prefix = secret.slice(0, VISIBLE_CHARS);
    insertApiToken.runSync(this.#db, {
      id,
      name,
      tokenHash: hashSecret(secret),
      prefix,
      readOnly: readOnly ? 1 : 0,
      createdBy,
      createdAt,
    });
    return {
      token: {
        id,
        name,
        kind: "token",
        prefix,
        readOnly,
        createdBy,
        createdAt,
        lastUsedAt: null,
        expiresAt: null,
      },
      secret,
    };
  }

  /** A new OAuth grant for a client a signed-in user just approved. */
  grant(opts: {
    clientId: string;
    name: string;
    readOnly: boolean;
    createdBy: string;
  }): IssuedTokens {
    const accessToken = newSecret();
    const refreshToken = newSecret();
    insertOauthGrant.runSync(this.#db, {
      id: newId(),
      name: opts.name,
      tokenHash: hashSecret(accessToken),
      readOnly: opts.readOnly ? 1 : 0,
      createdBy: opts.createdBy,
      clientId: opts.clientId,
      expiresAt: new Date(Date.now() + ACCESS_TTL_S * 1000).toISOString(),
      refreshHash: hashSecret(refreshToken),
      refreshExpiresAt: new Date(Date.now() + REFRESH_TTL_MS).toISOString(),
      createdAt: nowIso(),
    });
    return { accessToken, refreshToken, expiresIn: ACCESS_TTL_S, readOnly: opts.readOnly };
  }

  /**
   * Trade a refresh token for a new pair. "reused" when it was already traded in
   * (the grant is revoked); null when it is unknown, expired, revoked, or belongs
   * to another client.
   */
  refresh(refreshToken: string | undefined, clientId: string): IssuedTokens | "reused" | null {
    if (!isSecret(refreshToken)) {
      return null;
    }
    const oldRefreshHash = hashSecret(refreshToken);
    return transaction(this.#db, () => {
      const row = getGrantByRefresh.runSync(this.#db, { refreshHash: oldRefreshHash });
      if (!row) {
        const spent = getSpentRefresh.runSync(this.#db, { refreshHash: oldRefreshHash });
        if (!spent) {
          return null;
        }
        deleteApiToken.runSync(this.#db, { id: spent.grantId });
        return "reused";
      }
      if (row.clientId !== clientId) {
        return null;
      }
      if (!row.refreshExpiresAt || Date.parse(row.refreshExpiresAt) <= Date.now()) {
        return null;
      }
      const accessToken = newSecret();
      const next = newSecret();
      const rotated = rotateGrant.runSync(this.#db, {
        id: row.id,
        oldRefreshHash,
        tokenHash: hashSecret(accessToken),
        refreshHash: hashSecret(next),
        expiresAt: new Date(Date.now() + ACCESS_TTL_S * 1000).toISOString(),
        refreshExpiresAt: new Date(Date.now() + REFRESH_TTL_MS).toISOString(),
      });
      if (!rotated) {
        return null;
      }
      insertSpentRefresh.runSync(this.#db, {
        refreshHash: oldRefreshHash,
        grantId: row.id,
        spentAt: nowIso(),
      });
      return { accessToken, refreshToken: next, expiresIn: ACCESS_TTL_S, readOnly: row.readOnly };
    });
  }

  /** The owner of an access token, or null for an unknown, expired or revoked one. */
  verify(raw: string | undefined): TokenPrincipal | null {
    if (!isSecret(raw)) {
      return null;
    }
    const row = getApiTokenByHash.runSync(this.#db, { tokenHash: hashSecret(raw) });
    if (!row) {
      return null;
    }
    if (row.expiresAt && Date.parse(row.expiresAt) <= Date.now()) {
      return null;
    }
    if (!row.lastUsedAt || Date.now() - Date.parse(row.lastUsedAt) > TOUCH_INTERVAL_MS) {
      touchApiToken.runSync(this.#db, { id: row.id, now: nowIso() });
    }
    return {
      id: row.id,
      name: row.name,
      kind: row.oauth ? "oauth" : "token",
      readOnly: row.readOnly,
    };
  }

  /** False when no such token exists. */
  revoke(id: string): boolean {
    return deleteApiToken.runSync(this.#db, { id }) !== null;
  }

  /** End the grant or token an access or refresh secret belongs to (RFC 7009). */
  revokeSecret(raw: string | undefined): void {
    if (isSecret(raw)) {
      deleteApiTokenBySecret.runSync(this.#db, { secretHash: hashSecret(raw) });
    }
  }

  /** Drop OAuth grants whose refresh token expired unused, and old spent tokens. */
  prune(): void {
    deleteExpiredGrants.runSync(this.#db, { now: nowIso() });
    deleteOldSpentRefresh.runSync(this.#db, {
      before: new Date(Date.now() - REFRESH_TTL_MS).toISOString(),
    });
  }
}

/** The secret from an `Authorization: Bearer …` header. */
export function bearerToken(header: string | undefined): string | undefined {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header ?? "");
  return match?.[1];
}
