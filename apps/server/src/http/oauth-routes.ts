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
import { isJsonObject, OAuthDecisionRequest } from "@lmsafe/shared";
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

/** An OAuth query or form field: anything but a single string reads as absent. */
const field = z
  .unknown()
  .transform((v) => (typeof v === "string" ? v : undefined))
  .optional();

/** OAuth parameters, read leniently: a query or body that isn't an object reads as empty. */
const oauthParams = <T extends z.ZodRawShape>(shape: T) =>
  z.preprocess((v) => (isJsonObject(v) ? v : {}), z.object(shape));

const AuthorizeQuery = oauthParams({
  client_id: field,
  redirect_uri: field,
  response_type: field,
  code_challenge: field,
  code_challenge_method: field,
  state: field,
  scope: field,
  resource: field,
});

const TokenForm = oauthParams({
  grant_type: field,
  client_id: field,
  resource: field,
  code: field,
  redirect_uri: field,
  code_verifier: field,
  refresh_token: field,
});

const RevokeForm = oauthParams({ token: field });

function sendOAuthError(reply: FastifyReply, err: OAuthError) {
  return reply
    .code(err.status)
    .header("Cache-Control", "no-store")
    .send({ error: err.error, error_description: err.message });
}

/** Keep a client's self-declared homepage only when it is a plain https URL. */
function httpsUrl(raw: string | undefined): string | null {
  if (!raw) {
    return null;
  }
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
    let client: ReturnType<typeof oauth.register>;
    try {
      client = oauth.register(
        {
          name: meta.client_name ?? "MCP client",
          redirectUris: meta.redirect_uris,
          clientUri: httpsUrl(meta.client_uri),
        },
        req.ip,
      );
    } catch (error) {
      if (error instanceof OAuthError) {
        return sendOAuthError(reply, error);
      }
      throw error;
    }
    req.log.info({ client: client.id, name: client.name }, "OAuth client registered");
    return reply
      .code(201)
      .header("Cache-Control", "no-store")
      .send({
        client_id: client.id,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: client.name,
        ...(client.clientUri ? { client_uri: client.clientUri } : null),
        redirect_uris: client.redirectUris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        // Public client: PKCE stands in for a secret, whatever the client asked for.
        token_endpoint_auth_method: "none",
      });
  });

  // ----------------------------------------------------------- authorization

  app.get("/oauth/authorize", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    const params: AuthorizeParams = AuthorizeQuery.parse(req.query);
    const base = publicBase(ctx, req);
    let resolved: ReturnType<typeof oauth.resolveClient>;
    try {
      resolved = oauth.resolveClient(params);
    } catch (error) {
      if (!(error instanceof OAuthError)) {
        throw error;
      }
      // Not a redirect we trust yet: tell the user, not the (unverified) client.
      return reply.redirect(`/connect?error=${encodeURIComponent(error.message)}`);
    }
    let id: string;
    try {
      id = oauth.begin(
        params,
        resolved.client,
        resolved.redirectUri,
        base,
        `${base}${MCP_PATH}`,
        req.ip,
      );
    } catch (error) {
      if (!(error instanceof OAuthError)) {
        throw error;
      }
      const back = new URL(resolved.redirectUri);
      back.searchParams.set("error", error.error);
      back.searchParams.set("error_description", error.message);
      if (params.state) {
        back.searchParams.set("state", params.state);
      }
      back.searchParams.set("iss", base);
      return reply.redirect(back.href);
    }
    return reply.redirect(`/connect?request=${encodeURIComponent(id)}`);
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
    const body = TokenForm.parse(req.body);
    const grantType = body.grant_type;
    const clientId = body.client_id;
    try {
      const client = oauth.client(clientId);
      if (!client) {
        throw new OAuthError("invalid_client", "Unknown client_id", 401);
      }
      if (grantType === "authorization_code") {
        const resource = body.resource;
        const expected = `${publicBase(ctx, req)}${MCP_PATH}`;
        if (resource && !isOurResource(resource, expected)) {
          throw new OAuthError("invalid_target", `The only resource here is ${expected}`);
        }
        const code = oauth.redeem({
          code: body.code,
          clientId: client.id,
          redirectUri: body.redirect_uri,
          codeVerifier: body.code_verifier,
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
        const issued = tokens.refresh(body.refresh_token, client.id);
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
    } catch (error) {
      if (error instanceof OAuthError) {
        return sendOAuthError(reply, error);
      }
      throw error;
    }
  });

  app.post("/oauth/revoke", async (req, reply) => {
    tokens.revokeSecret(RevokeForm.parse(req.body).token);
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
