/**
 * OAuth routes for MCP sign-in (see auth/oauth.ts):
 *
 *   /.well-known/oauth-protected-resource[/mcp]  where /mcp sends clients to sign in (RFC 9728)
 *   /.well-known/oauth-authorization-server      what this server supports (RFC 8414)
 *   POST /oauth/register                         dynamic client registration (RFC 7591)
 *   GET  /oauth/authorize                        validates, then hands over to the consent screen
 *   POST /oauth/token                            codes and refresh tokens for access tokens
 *   POST /oauth/revoke                           token revocation (RFC 7009)
 *   /api/oauth/requests/:id                      the consent screen's API (session required)
 *
 * None of /oauth or /.well-known uses the session cookie, so they sit outside the
 * /api auth hook. Approving a client is the only step that needs a signed-in
 * user, and it goes through /api like every other change.
 */
import { OAuthDecisionRequest } from "@lmsafe/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { type AuthorizeParams, isOurResource, OAuthError, SCOPES } from "../auth/oauth.ts";
import type { AppContext } from "../context.ts";
import { MCP_PATH } from "../mcp/endpoint.ts";
import { AppError } from "../services/errors.ts";

/** The server's public origin: LMSAFE_PUBLIC_URL, else what the request was sent to. */
export function publicBase(ctx: AppContext, req: FastifyRequest): string {
  return ctx.config.publicUrl ?? `${req.protocol}://${req.host}`;
}

export const resourceMetadataUrl = (base: string) =>
  `${base}/.well-known/oauth-protected-resource${MCP_PATH}`;

const Registration = z.object({
  redirect_uris: z.array(z.string().min(1).max(2000)).min(1).max(10),
  client_name: z.string().trim().min(1).max(100).optional(),
  client_uri: z.string().max(2000).optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
});

const ConsentParams = z.object({ id: z.string().min(1).max(64) });

const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

function sendOAuthError(reply: FastifyReply, err: OAuthError) {
  return reply
    .code(err.status)
    .header("Cache-Control", "no-store")
    .send({ error: err.error, error_description: err.message });
}

/** Keep a client's self-declared homepage only when it is a plain https URL. */
function httpsUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

export function registerOAuthRoutes(app: FastifyInstance, ctx: AppContext) {
  const { oauth, tokens } = ctx;

  // --------------------------------------------------------------- discovery

  const protectedResource = async (req: FastifyRequest) => {
    const base = publicBase(ctx, req);
    return {
      resource: `${base}${MCP_PATH}`,
      authorization_servers: [base],
      scopes_supported: SCOPES,
      bearer_methods_supported: ["header"],
      resource_name: "LMSafe",
    };
  };
  app.get("/.well-known/oauth-protected-resource", protectedResource);
  app.get(`/.well-known/oauth-protected-resource${MCP_PATH}`, protectedResource);

  app.get("/.well-known/oauth-authorization-server", async (req) => {
    const base = publicBase(ctx, req);
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      revocation_endpoint: `${base}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: SCOPES,
      authorization_response_iss_parameter_supported: true,
    };
  });

  // ------------------------------------------------------------ registration

  app.post("/oauth/register", async (req, reply) => {
    const parsed = Registration.safeParse(req.body);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      return sendOAuthError(
        reply,
        new OAuthError(
          issue?.path[0] === "redirect_uris" ? "invalid_redirect_uri" : "invalid_client_metadata",
          `${issue?.path.join(".") ?? "body"}: ${issue?.message ?? "invalid"}`,
        ),
      );
    }
    const meta = parsed.data;
    const badGrant = meta.grant_types?.find(
      (g) => g !== "authorization_code" && g !== "refresh_token",
    );
    const badResponse = meta.response_types?.find((r) => r !== "code");
    if (badGrant || badResponse) {
      return sendOAuthError(
        reply,
        new OAuthError(
          "invalid_client_metadata",
          `Unsupported ${badGrant ? `grant type ${badGrant}` : `response type ${badResponse}`}`,
        ),
      );
    }
    try {
      const client = oauth.register(
        {
          name: meta.client_name ?? "MCP client",
          redirectUris: meta.redirect_uris,
          clientUri: httpsUrl(meta.client_uri),
        },
        req.ip,
      );
      req.log.info({ client: client.id, name: client.name }, "OAuth client registered");
      return reply
        .code(201)
        .header("Cache-Control", "no-store")
        .send({
          client_id: client.id,
          client_id_issued_at: Math.floor(Date.now() / 1000),
          client_name: client.name,
          ...(client.clientUri ? { client_uri: client.clientUri } : {}),
          redirect_uris: client.redirectUris,
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          // Public client: PKCE stands in for a secret, whatever the client asked for.
          token_endpoint_auth_method: "none",
        });
    } catch (err) {
      if (err instanceof OAuthError) return sendOAuthError(reply, err);
      throw err;
    }
  });

  // ----------------------------------------------------------- authorization

  app.get("/oauth/authorize", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const q = (req.query ?? {}) as Record<string, unknown>;
    const params: AuthorizeParams = {
      client_id: str(q.client_id),
      redirect_uri: str(q.redirect_uri),
      response_type: str(q.response_type),
      code_challenge: str(q.code_challenge),
      code_challenge_method: str(q.code_challenge_method),
      state: str(q.state),
      scope: str(q.scope),
      resource: str(q.resource),
    };
    const base = publicBase(ctx, req);
    let resolved: ReturnType<typeof oauth.resolveClient>;
    try {
      resolved = oauth.resolveClient(params);
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      // Not a redirect we trust yet: tell the user, not the (unverified) client.
      return reply.redirect(`/connect?error=${encodeURIComponent(err.message)}`);
    }
    try {
      const id = oauth.begin(
        params,
        resolved.client,
        resolved.redirectUri,
        base,
        `${base}${MCP_PATH}`,
        req.ip,
      );
      return reply.redirect(`/connect?request=${encodeURIComponent(id)}`);
    } catch (err) {
      if (!(err instanceof OAuthError)) throw err;
      const back = new URL(resolved.redirectUri);
      back.searchParams.set("error", err.error);
      back.searchParams.set("error_description", err.message);
      if (params.state) back.searchParams.set("state", params.state);
      back.searchParams.set("iss", base);
      return reply.redirect(back.href);
    }
  });

  // The consent screen (signed-in users only: these are /api routes).
  app.get("/api/oauth/requests/:id", async (req) => {
    const request = oauth.request(parse(ConsentParams, req.params).id);
    if (!request) {
      throw new AppError(404, "This sign-in request has expired. Start again from the app.");
    }
    return request;
  });

  app.post("/api/oauth/requests/:id", async (req) => {
    const { id } = parse(ConsentParams, req.params);
    const { approve, readOnly } = parse(OAuthDecisionRequest, req.body);
    const user = req.session?.user.name ?? "unknown";
    const request = oauth.request(id);
    const redirectTo = oauth.decide(id, { approve, readOnly, user });
    if (!redirectTo) {
      throw new AppError(404, "This sign-in request has expired. Start again from the app.");
    }
    req.log.info(
      { client: request?.clientName, approve, readOnly, user },
      approve ? "MCP client approved" : "MCP client denied",
    );
    return { redirectTo };
  });

  // ------------------------------------------------------------------ tokens

  app.post("/oauth/token", async (req, reply) => {
    reply.header("Cache-Control", "no-store").header("Pragma", "no-cache");
    const body = (req.body ?? {}) as Record<string, unknown>;
    const grantType = str(body.grant_type);
    const clientId = str(body.client_id);
    try {
      const client = oauth.client(clientId);
      if (!client) throw new OAuthError("invalid_client", "Unknown client_id", 401);
      if (grantType === "authorization_code") {
        const resource = str(body.resource);
        const expected = `${publicBase(ctx, req)}${MCP_PATH}`;
        if (resource && !isOurResource(resource, expected)) {
          throw new OAuthError("invalid_target", `The only resource here is ${expected}`);
        }
        const code = oauth.redeem({
          code: str(body.code),
          clientId: client.id,
          redirectUri: str(body.redirect_uri),
          codeVerifier: str(body.code_verifier),
        });
        const issued = tokens.grant({
          clientId: client.id,
          name: code.clientName,
          readOnly: code.readOnly,
          createdBy: code.createdBy,
        });
        return tokenResponse(issued);
      }
      if (grantType === "refresh_token") {
        const issued = tokens.refresh(str(body.refresh_token), client.id);
        if (issued === "reused") {
          req.log.warn(
            { client: client.id, name: client.name },
            "spent refresh token presented again; the grant was revoked",
          );
        }
        if (!issued || issued === "reused") {
          throw new OAuthError("invalid_grant", "The refresh token is invalid, used or expired");
        }
        return tokenResponse(issued);
      }
      throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token");
    } catch (err) {
      if (err instanceof OAuthError) return sendOAuthError(reply, err);
      throw err;
    }
  });

  app.post("/oauth/revoke", async (req, reply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    tokens.revokeSecret(str(body.token));
    // RFC 7009: answer 200 whether or not the token existed.
    return reply.header("Cache-Control", "no-store").send({});
  });
}

function tokenResponse(issued: {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  readOnly: boolean;
}) {
  return {
    access_token: issued.accessToken,
    token_type: "Bearer",
    expires_in: issued.expiresIn,
    refresh_token: issued.refreshToken,
    scope: issued.readOnly ? "read" : "read write",
  };
}

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) {
    const issue = r.error.issues[0];
    throw new AppError(400, `Invalid request: ${issue?.message ?? "bad input"}`);
  }
  return r.data;
}
