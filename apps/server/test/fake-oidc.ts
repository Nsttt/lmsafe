/**
 * A minimal OpenID Connect provider for tests: discovery, JWKS, an authorize
 * endpoint that immediately "logs in" a configured user, and a token endpoint
 * that checks PKCE and issues an RS256-signed ID token.
 */
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

const b64url = (b: Buffer | string) => Buffer.from(b).toString("base64url");

/** The claims of an ID token: the standard ones plus the configured user's. */
interface IdTokenClaims extends OidcUser {
  iss: string;
  aud: string;
  iat: number;
  exp: number;
  nonce: string;
}

export interface OidcUser {
  sub: string;
  name?: string;
  email?: string;
  groups?: Array<string>;
}

export class FakeOidc {
  readonly clientId = "lmsafe";
  readonly clientSecret = "s3cret";
  user: OidcUser = {
    sub: "u-1",
    name: "Ada Lovelace",
    email: "ada@example.com",
    groups: ["admins"],
  };
  server!: Server;
  issuer = "";
  readonly #keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  readonly #kid = "test-key";
  readonly #codes = new Map<string, { challenge: string; nonce: string; redirectUri: string }>();

  async start(): Promise<this> {
    this.server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", this.issuer);
      const json = (status: number, body: unknown) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === "/.well-known/openid-configuration") {
        return json(200, {
          issuer: this.issuer,
          authorization_endpoint: `${this.issuer}/authorize`,
          token_endpoint: `${this.issuer}/token`,
          jwks_uri: `${this.issuer}/jwks`,
          end_session_endpoint: `${this.issuer}/logout`,
          response_types_supported: ["code"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        });
      }
      if (url.pathname === "/jwks") {
        const jwk = this.#keys.publicKey.export({ format: "jwk" });
        return json(200, { keys: [{ ...jwk, kid: this.#kid, alg: "RS256", use: "sig" }] });
      }
      if (url.pathname === "/authorize") {
        const p = url.searchParams;
        if (p.get("client_id") !== this.clientId || p.get("code_challenge_method") !== "S256") {
          return json(400, { error: "invalid_request" });
        }
        const code = randomBytes(12).toString("hex");
        this.#codes.set(code, {
          challenge: p.get("code_challenge") ?? "",
          nonce: p.get("nonce") ?? "",
          redirectUri: p.get("redirect_uri") ?? "",
        });
        const back = new URL(p.get("redirect_uri") ?? "");
        back.searchParams.set("code", code);
        back.searchParams.set("state", p.get("state") ?? "");
        res.writeHead(302, { Location: back.href });
        return res.end();
      }
      if (url.pathname === "/token" && req.method === "POST") {
        let raw = "";
        for await (const chunk of req) {
          raw += chunk;
        }
        const form = new URLSearchParams(raw);
        const entry = this.#codes.get(form.get("code") ?? "");
        this.#codes.delete(form.get("code") ?? "");
        const verifier = form.get("code_verifier") ?? "";
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        if (
          !entry ||
          entry.challenge !== challenge ||
          entry.redirectUri !== form.get("redirect_uri") ||
          form.get("client_secret") !== this.clientSecret
        ) {
          return json(400, { error: "invalid_grant" });
        }
        const now = Math.floor(Date.now() / 1000);
        const idToken = this.#jwt({
          iss: this.issuer,
          aud: this.clientId,
          iat: now,
          exp: now + 300,
          nonce: entry.nonce,
          ...this.user,
        });
        return json(200, {
          access_token: "at",
          token_type: "Bearer",
          expires_in: 300,
          id_token: idToken,
        });
      }
      json(404, { error: "not_found" });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    this.issuer = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  #jwt(payload: IdTokenClaims): string {
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT", kid: this.#kid }));
    const body = b64url(JSON.stringify(payload));
    const sig = sign("sha256", Buffer.from(`${header}.${body}`), this.#keys.privateKey);
    return `${header}.${body}.${b64url(sig)}`;
  }
}
