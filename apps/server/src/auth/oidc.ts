/**
 * OpenID Connect login with any compliant provider, via openid-client:
 * authorization code flow with PKCE, state and nonce. Access can be limited to
 * members of given groups, read from a configurable claim (`groups` by default).
 */
import type { User } from "@lmsafe/shared";
import {
  allowInsecureRequests,
  authorizationCodeGrant,
  buildAuthorizationUrl,
  buildEndSessionUrl,
  calculatePKCECodeChallenge,
  ClientSecretPost,
  type Configuration,
  discovery,
  None as NoClientAuth,
  randomNonce,
  randomPKCECodeVerifier,
  randomState,
} from "openid-client";
import type { Log } from "../events.ts";
import { AppError } from "../services/errors.ts";

export interface OidcSettings {
  issuer: string;
  clientId: string;
  clientSecret: string | null;
  scopes: string;
  label: string;
  allowedGroups: Array<string>;
  groupsClaim: string;
  redirectUri: string;
}

interface PendingLogin {
  verifier: string;
  nonce: string;
  returnTo: string;
  expires: number;
}

const PENDING_TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 1000;

/** Only same-app relative paths; never "//host" or absolute URLs. */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) {
    return "/";
  }
  if (value.includes("\\") || value.startsWith("/api/")) {
    return "/";
  }
  return value.slice(0, 512);
}

/** A non-empty string claim, else null. */
const claimString = (v: unknown) => (typeof v === "string" && v ? v : null);

export class OidcProvider {
  readonly settings: OidcSettings;
  readonly #log: Log;
  #config: Promise<Configuration> | null = null;
  readonly #pending = new Map<string, PendingLogin>();

  constructor(settings: OidcSettings, log: Log) {
    this.settings = settings;
    this.#log = log;
  }

  /** Discover the provider lazily (and retry after a failure), so startup never depends on the IdP. */
  #configuration(): Promise<Configuration> {
    this.#config ??= (async () => {
      const s = this.settings;
      const issuer = new URL(s.issuer);
      const insecure = issuer.protocol === "http:";
      const config = await discovery(
        issuer,
        s.clientId,
        s.clientSecret ?? undefined,
        s.clientSecret ? ClientSecretPost(s.clientSecret) : NoClientAuth(),
        insecure ? { execute: [allowInsecureRequests] } : undefined,
      );
      this.#log.info({ issuer: s.issuer }, "OIDC provider discovered");
      return config;
    })().catch((error: unknown) => {
      this.#config = null;
      this.#log.error({ err: (error as Error).message }, "OIDC discovery failed");
      throw new AppError(502, `Cannot reach the identity provider: ${(error as Error).message}`);
    });
    return this.#config;
  }

  async authorizationUrl(returnTo: string): Promise<URL> {
    const config = await this.#configuration();
    this.#gc();
    const verifier = randomPKCECodeVerifier();
    const state = randomState();
    const nonce = randomNonce();
    this.#pending.set(state, {
      verifier,
      nonce,
      returnTo: safeReturnTo(returnTo),
      expires: Date.now() + PENDING_TTL_MS,
    });
    return buildAuthorizationUrl(config, {
      redirect_uri: this.settings.redirectUri,
      scope: this.settings.scopes,
      code_challenge: await calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
      state,
      nonce,
    });
  }

  /** Complete the flow from the callback URL (as the browser saw it). */
  async callback(
    callbackUrl: URL,
  ): Promise<{ user: User; idToken: string | null; returnTo: string }> {
    const providerError = callbackUrl.searchParams.get("error");
    if (providerError) {
      const desc = callbackUrl.searchParams.get("error_description");
      throw new AppError(401, `Sign-in was rejected: ${desc ?? providerError}`);
    }
    const state = callbackUrl.searchParams.get("state") ?? "";
    const pending = this.#pending.get(state);
    this.#pending.delete(state);
    if (!pending || pending.expires < Date.now()) {
      throw new AppError(400, "Sign-in session expired or invalid; please try again");
    }
    const config = await this.#configuration();
    let tokens: Awaited<ReturnType<typeof authorizationCodeGrant>>;
    try {
      tokens = await authorizationCodeGrant(config, callbackUrl, {
        pkceCodeVerifier: pending.verifier,
        expectedState: state,
        expectedNonce: pending.nonce,
        idTokenExpected: true,
      });
    } catch (error) {
      this.#log.warn({ err: (error as Error).message }, "OIDC code exchange failed");
      throw new AppError(401, "Sign-in failed while validating the identity provider's response");
    }
    const claims = tokens.claims();
    if (!claims) {
      throw new AppError(401, "The identity provider returned no ID token");
    }

    const { allowedGroups, groupsClaim } = this.settings;
    if (allowedGroups.length > 0) {
      const raw = claims[groupsClaim];
      const groups = Array.isArray(raw) ? raw.map(String) : typeof raw === "string" ? [raw] : [];
      if (!groups.some((g) => allowedGroups.includes(g))) {
        throw new AppError(403, "Your account is not in a group allowed to use LMSafe");
      }
    }
    const email = claimString(claims.email);
    const name =
      claimString(claims.name) ?? claimString(claims.preferred_username) ?? email ?? claims.sub;
    return {
      user: { id: claims.sub, name, email, method: "oidc" },
      idToken: tokens.id_token ?? null,
      returnTo: pending.returnTo,
    };
  }

  /** RP-initiated logout URL at the provider, when it supports one. */
  async endSessionUrl(idToken: string | null, postLogoutRedirect: string): Promise<string | null> {
    try {
      const config = await this.#configuration();
      if (!config.serverMetadata().end_session_endpoint) {
        return null;
      }
      return buildEndSessionUrl(config, {
        post_logout_redirect_uri: postLogoutRedirect,
        ...(idToken ? { id_token_hint: idToken } : null),
      }).href;
    } catch {
      return null;
    }
  }

  #gc(): void {
    const now = Date.now();
    for (const [k, v] of this.#pending) {
      if (v.expires < now) {
        this.#pending.delete(k);
      }
    }
    // Bound memory if someone hammers the login endpoint.
    while (this.#pending.size >= MAX_PENDING) {
      const first = this.#pending.keys().next().value;
      if (first === undefined) {
        break;
      }
      this.#pending.delete(first);
    }
  }
}
