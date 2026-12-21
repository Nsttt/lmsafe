/**
 * The OAuth 2.1 authorization server MCP clients sign in through, as the MCP
 * authorization spec lays out: clients register themselves (RFC 7591), send the
 * user to /oauth/authorize, and LMSafe asks a signed-in user to approve them on
 * a consent screen before handing out a code (PKCE S256 only, public clients).
 *
 * Signing in is LMSafe's own sign-in (password or OIDC), so only people who can
 * use the web app can let a client in. Pending requests and codes are short-lived
 * and kept in memory; a restart just means signing in again.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { OAuthRequest } from "@lmsafe/shared";
import type { Db } from "../db/index.ts";
import { newId, nowIso } from "../db/index.ts";
import countOauthClients from "../db/queries/count_oauth_clients.sql";
import deleteUnusedOauthClients from "../db/queries/delete_unused_oauth_clients.sql";
import evictUnusedOauthClients from "../db/queries/evict_unused_oauth_clients.sql";
import getOauthClient from "../db/queries/get_oauth_client.sql";
import insertOauthClient from "../db/queries/insert_oauth_client.sql";

export const SCOPES = ["read", "write"] as const;
/** How long the user has to approve a client. */
const REQUEST_TTL_MS = 10 * 60_000;
/** How long a client has to redeem its authorization code. */
const CODE_TTL_MS = 2 * 60_000;
/** Bounds on in-memory state and registrations, against floods of junk requests. */
const MAX_PENDING = 1000;
/** Pending requests one client may have; a new one replaces its own oldest. */
const PENDING_PER_CLIENT = 5;
/** Authorization requests one address may start per window (the endpoint is public). */
const AUTHORIZATIONS_PER_WINDOW = 30;
const MAX_CLIENTS = 1000;
/** Registrations one address may make per window (registration is public). */
const REGISTRATIONS_PER_WINDOW = 20;
const RATE_WINDOW_MS = 10 * 60_000;
/** Registrations that never got a grant are forgotten after this. */
const UNUSED_CLIENT_TTL_MS = 86_400_000;

/** An OAuth protocol error (RFC 6749 §5.2 / RFC 7591 §3.2.2). */
export class OAuthError extends Error {
  readonly error: string;
  readonly status: number;
  constructor(error: string, description: string, status = 400) {
    super(description);
    this.name = "OAuthError";
    this.error = error;
    this.status = status;
  }
}

export interface OAuthClient {
  id: string;
  name: string;
  redirectUris: Array<string>;
  clientUri: string | null;
}

interface PendingRequest {
  id: string;
  client: OAuthClient;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  readOnlyRequested: boolean;
  /** The issuer the client sent the user to; echoed back as `iss` (RFC 9207). */
  issuer: string;
  expires: number;
}

interface IssuedCode {
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  readOnly: boolean;
  createdBy: string;
  expires: number;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const BLOCKED_SCHEMES = new Set([
  "javascript:",
  "data:",
  "file:",
  "vbscript:",
  "blob:",
  "about:",
  "ftp:",
  "ws:",
  "wss:",
]);

/**
 * Whether a client may register this redirect URI: https anywhere, http only on
 * loopback (native apps, RFC 8252), or an app's private-use scheme. Never a
 * fragment, never a scheme a browser would run or render.
 */
export function redirectUriProblem(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "not an absolute URL";
  }
  if (url.hash || raw.includes("#")) {
    return "must not contain a fragment";
  }
  if (url.username || url.password) {
    return "must not contain credentials";
  }
  if (url.protocol === "https:") {
    return null;
  }
  if (url.protocol === "http:") {
    return LOOPBACK.has(url.hostname) ? null : "http is only allowed on localhost";
  }
  if (BLOCKED_SCHEMES.has(url.protocol)) {
    return `the ${url.protocol} scheme is not allowed`;
  }
  return null;
}

/** Exact match, except that a loopback redirect may use any port (RFC 8252 §7.3). */
function redirectMatches(registered: string, requested: string): boolean {
  if (registered === requested) {
    return true;
  }
  try {
    const a = new URL(registered);
    const b = new URL(requested);
    if (a.protocol !== "http:" || !LOOPBACK.has(a.hostname)) {
      return false;
    }
    a.port = "";
    b.port = "";
    return a.href === b.href;
  } catch {
    return false;
  }
}

/** Where an approval goes, for the consent screen: "localhost:33418", "claude.ai", "cursor://…". */
function redirectTarget(uri: string): string {
  const url = new URL(uri);
  if (url.protocol === "https:" || url.protocol === "http:") {
    return url.host;
  }
  return `${url.protocol}//${url.host}`;
}

/**
 * Whether a client's `resource` (RFC 8707) names this MCP endpoint, ignoring
 * trailing slashes. Bounded and linear: the value comes from public requests.
 */
export function isOurResource(given: string, expected: string): boolean {
  if (given.length > expected.length + 16) {
    return false;
  }
  let end = given.length;
  while (end > 0 && given.charCodeAt(end - 1) === 47 /* "/" */) {
    end--;
  }
  return given.slice(0, end) === expected;
}

const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

function pkceMatches(verifier: string, challenge: string): boolean {
  if (!VERIFIER.test(verifier)) {
    return false;
  }
  const computed = Buffer.from(createHash("sha256").update(verifier).digest("base64url"));
  const expected = Buffer.from(challenge);
  return computed.length === expected.length && timingSafeEqual(computed, expected);
}

/** A fixed-window counter per key (client address), for the public endpoints. */
class WindowLimiter {
  readonly #limit: number;
  readonly #what: string;
  readonly #windows = new Map<string, { count: number; since: number }>();

  constructor(limit: number, what: string) {
    this.#limit = limit;
    this.#what = what;
  }

  hit(key: string): void {
    const now = Date.now();
    for (const [k, w] of this.#windows) {
      if (now - w.since > RATE_WINDOW_MS) {
        this.#windows.delete(k);
      }
    }
    const window = this.#windows.get(key) ?? { count: 0, since: now };
    if (window.count >= this.#limit) {
      throw new OAuthError(
        "temporarily_unavailable",
        `Too many ${this.#what} from this address; try again later`,
        429,
      );
    }
    window.count += 1;
    this.#windows.set(key, window);
  }
}

export interface AuthorizeParams {
  client_id?: string;
  redirect_uri?: string;
  response_type?: string;
  code_challenge?: string;
  code_challenge_method?: string;
  state?: string;
  scope?: string;
  resource?: string;
}

/** A client whose redirect URI checked out, so errors may now go back to it. */
export interface ResolvedClient {
  client: OAuthClient;
  redirectUri: string;
}

export class OAuthServer {
  readonly #db: Db;
  readonly #pending = new Map<string, PendingRequest>();
  readonly #codes = new Map<string, IssuedCode>();
  readonly #registrations = new WindowLimiter(REGISTRATIONS_PER_WINDOW, "client registrations");
  readonly #authorizations = new WindowLimiter(AUTHORIZATIONS_PER_WINDOW, "sign-in requests");

  constructor(db: Db) {
    this.#db = db;
  }

  // -------------------------------------------------------------- clients

  /**
   * Registration is public, so it is bounded twice over: per address, and in
   * total. At the cap the oldest registrations that never got a grant make room,
   * so junk registrations can't lock out new clients, and approved ones are
   * never touched.
   */
  register(
    meta: { name: string; redirectUris: Array<string>; clientUri: string | null },
    from: string,
  ): OAuthClient {
    for (const uri of meta.redirectUris) {
      const problem = redirectUriProblem(uri);
      if (problem) {
        throw new OAuthError("invalid_redirect_uri", `${uri}: ${problem}`);
      }
    }
    this.#registrations.hit(from);
    const { count } = countOauthClients.runSync(this.#db);
    if (count >= MAX_CLIENTS) {
      evictUnusedOauthClients.runSync(this.#db, { count: count - MAX_CLIENTS + 1 });
      if (countOauthClients.runSync(this.#db).count >= MAX_CLIENTS) {
        throw new OAuthError("temporarily_unavailable", "Too many registered clients", 503);
      }
    }
    const client = { id: `mcp_${newId()}${newId()}`, ...meta };
    insertOauthClient.runSync(this.#db, {
      id: client.id,
      name: client.name,
      redirectUris: JSON.stringify(client.redirectUris),
      clientUri: client.clientUri,
      createdAt: nowIso(),
    });
    return client;
  }

  client(id: string | undefined): OAuthClient | null {
    if (!id || id.length > 100) {
      return null;
    }
    const row = getOauthClient.runSync(this.#db, { id });
    if (!row) {
      return null;
    }
    const uris: unknown = JSON.parse(row.redirectUris);
    return {
      id: row.id,
      name: row.name,
      redirectUris: Array.isArray(uris) ? uris.filter((u) => typeof u === "string") : [],
      clientUri: row.clientUri,
    };
  }

  pruneClients(): void {
    deleteUnusedOauthClients.runSync(this.#db, {
      before: new Date(Date.now() - UNUSED_CLIENT_TTL_MS).toISOString(),
    });
  }

  // ---------------------------------------------------------- authorization

  /**
   * Check the client and redirect URI. Until both are known good, errors must be
   * shown to the user, never sent to the redirect URI (RFC 6749 §4.1.2.1).
   */
  resolveClient(params: AuthorizeParams): ResolvedClient {
    const client = this.client(params.client_id);
    if (!client) {
      throw new OAuthError("invalid_client", "This app isn't registered with LMSafe.");
    }
    const redirectUri = params.redirect_uri;
    if (!redirectUri || !client.redirectUris.some((r) => redirectMatches(r, redirectUri))) {
      throw new OAuthError("invalid_request", "The app sent an unregistered redirect address.");
    }
    return { client, redirectUri };
  }

  /** Validate the rest of the request and park it until the user decides. */
  begin(
    params: AuthorizeParams,
    client: OAuthClient,
    redirectUri: string,
    issuer: string,
    resource: string,
    from: string,
  ): string {
    if (params.response_type !== "code") {
      throw new OAuthError("unsupported_response_type", "Only response_type=code is supported");
    }
    if (!params.code_challenge || params.code_challenge_method !== "S256") {
      throw new OAuthError("invalid_request", "PKCE with code_challenge_method=S256 is required");
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(params.code_challenge)) {
      throw new OAuthError("invalid_request", "Malformed code_challenge");
    }
    if (params.resource && !isOurResource(params.resource, resource)) {
      throw new OAuthError("invalid_target", `The only resource here is ${resource}`);
    }
    const scopes = params.scope?.split(" ").filter(Boolean) ?? [];
    const unknown = scopes.filter((s) => !(SCOPES as ReadonlyArray<string>).includes(s));
    if (unknown.length) {
      throw new OAuthError("invalid_scope", `Unknown scope: ${unknown[0]}`);
    }

    this.#authorizations.hit(from);
    this.#sweep();
    // A client only ever displaces its own requests, never one another app's
    // user is about to approve.
    const own = [...this.#pending.values()].filter((p) => p.client.id === client.id);
    if (own.length >= PENDING_PER_CLIENT && own[0]) {
      this.#pending.delete(own[0].id);
    }
    if (this.#pending.size >= MAX_PENDING) {
      throw new OAuthError(
        "temporarily_unavailable",
        "Too many sign-ins in progress; try again soon",
      );
    }
    const id = randomBytes(18).toString("base64url");
    this.#pending.set(id, {
      id,
      client,
      redirectUri,
      codeChallenge: params.code_challenge,
      state: params.state ?? null,
      readOnlyRequested: scopes.length > 0 && !scopes.includes("write"),
      issuer,
      expires: Date.now() + REQUEST_TTL_MS,
    });
    return id;
  }

  /** A pending request, for the consent screen. */
  request(id: string): OAuthRequest | null {
    const p = this.#pending.get(id);
    if (!p || p.expires <= Date.now()) {
      return null;
    }
    return {
      id,
      clientName: p.client.name,
      clientUri: p.client.clientUri,
      redirectTarget: redirectTarget(p.redirectUri),
      readOnlyRequested: p.readOnlyRequested,
      expiresAt: new Date(p.expires).toISOString(),
    };
  }

  /**
   * The user's answer. Single use: the request is gone afterwards. Returns where
   * to send the browser (back to the client, with a code or access_denied).
   */
  decide(
    id: string,
    decision: { approve: boolean; readOnly: boolean; user: string },
  ): string | null {
    const p = this.#pending.get(id);
    this.#pending.delete(id);
    if (!p || p.expires <= Date.now()) {
      return null;
    }
    const url = new URL(p.redirectUri);
    if (decision.approve) {
      this.#sweep();
      const code = randomBytes(32).toString("base64url");
      this.#codes.set(code, {
        clientId: p.client.id,
        clientName: p.client.name,
        redirectUri: p.redirectUri,
        codeChallenge: p.codeChallenge,
        readOnly: p.readOnlyRequested || decision.readOnly,
        createdBy: decision.user,
        expires: Date.now() + CODE_TTL_MS,
      });
      url.searchParams.set("code", code);
    } else {
      url.searchParams.set("error", "access_denied");
      url.searchParams.set("error_description", "The request was denied in LMSafe");
    }
    if (p.state !== null) {
      url.searchParams.set("state", p.state);
    }
    url.searchParams.set("iss", p.issuer); // RFC 9207
    return url.href;
  }

  /** Redeem an authorization code (single use) once PKCE and the client check out. */
  redeem(params: {
    code?: string;
    clientId?: string;
    redirectUri?: string;
    codeVerifier?: string;
  }): IssuedCode {
    if (!params.code || !params.clientId || !params.redirectUri || !params.codeVerifier) {
      throw new OAuthError(
        "invalid_request",
        "code, client_id, redirect_uri and code_verifier are required",
      );
    }
    const code = this.#codes.get(params.code);
    this.#codes.delete(params.code);
    if (!code || code.expires <= Date.now()) {
      throw new OAuthError("invalid_grant", "The authorization code is invalid or expired");
    }
    if (code.clientId !== params.clientId) {
      throw new OAuthError("invalid_grant", "The code was issued to another client");
    }
    if (params.redirectUri !== code.redirectUri) {
      throw new OAuthError("invalid_grant", "redirect_uri doesn't match the authorization request");
    }
    if (!pkceMatches(params.codeVerifier, code.codeChallenge)) {
      throw new OAuthError("invalid_grant", "PKCE verification failed");
    }
    return code;
  }

  #sweep(): void {
    const now = Date.now();
    for (const [id, p] of this.#pending) {
      if (p.expires <= now) {
        this.#pending.delete(id);
      }
    }
    for (const [c, v] of this.#codes) {
      if (v.expires <= now) {
        this.#codes.delete(c);
      }
    }
  }
}
