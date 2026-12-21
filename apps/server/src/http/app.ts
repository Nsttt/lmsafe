/**
 * Fastify application: security middleware, the JSON API under /api, live
 * events over SSE, the MCP endpoint at /mcp with its OAuth sign-in, the
 * read-only Hub mirror at /hf, and the built web app (SPA) for everything else.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import fastifyCookie from "@fastify/cookie";
import fastifyHelmet from "@fastify/helmet";
import fastifyStatic from "@fastify/static";
import {
  AdoptRequest,
  ApiTokenCreateRequest,
  ArchiveRequest,
  BandwidthRequest,
  CSRF_HEADER,
  FilesChangeRequest,
  HF_TOKEN_REQUIRED,
  HfTokenRequest,
  HubDatasetsQuery,
  HubModelsQuery,
  isValidRepoId,
  JobFilesRequest,
  LoginRequest,
  type Me,
  MoveRequest,
  NotificationSettingsRequest,
  PasswordChangeRequest,
  PasswordSetupRequest,
  RepairRequest,
  RepoRequest,
  repoType,
  StoreCreateRequest,
  UpdateRequest,
  VramRequest,
} from "@lmsafe/shared";
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  LogController,
} from "fastify";
import { z } from "zod";
import { safeReturnTo } from "../auth/oidc.ts";
import { PasswordBusyError } from "../auth/password.ts";
import { SESSION_COOKIE, type Session } from "../auth/sessions.ts";
import { bearerToken } from "../auth/tokens.ts";
import type { AppContext } from "../context.ts";
import { UnsafePathError } from "../fs/archive-dir.ts";
import { describeError } from "../fs/errors.ts";
import { HubError } from "../hub/client.ts";
import type { Job } from "../jobs/job.ts";
import { JobConflictError } from "../jobs/manager.ts";
import { MCP_PATH, registerMcp } from "../mcp/endpoint.ts";
import { AppError } from "../services/errors.ts";
import { settingsView, updateHfToken, updateVram } from "../services/settings-view.ts";
import { VERSION } from "../version.ts";
import { isHfMirrorPath, registerHfMirror } from "./hf-mirror.ts";
import { publicBase, registerOAuthRoutes, resourceMetadataUrl } from "./oauth-routes.ts";

declare module "fastify" {
  interface FastifyRequest {
    session: Session | null;
  }
}

/** Matched route patterns reachable without a session. */
const PUBLIC_ROUTES = new Set([
  "/api/health",
  "/api/auth/me",
  "/api/auth/login",
  "/api/auth/setup",
  "/api/auth/oidc/login",
  "/api/auth/oidc/callback",
]);
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/**
 * Routes that talk to the Hub. They need a Hugging Face token: until one is
 * configured (first-run setup in the UI, or HF_TOKEN), they answer 428.
 */
const HUB_ROUTES = new Set([
  "GET /api/hub/models",
  "GET /api/hub/model",
  "GET /api/hub/datasets",
  "GET /api/hub/dataset",
  "GET /api/hub/avatar",
  "GET /api/files",
  "POST /api/archives",
  "POST /api/archives/check",
  "POST /api/archives/check-all",
  "GET /api/archives/diff",
  "POST /api/archives/update",
  "POST /api/archives/repair",
  "POST /api/archives/files",
  "POST /api/jobs/:id/retry",
  "PUT /api/jobs/:id/files",
  "POST /api/stores/:id/adopt",
]);

function parse<T extends z.ZodType>(schema: T, value: unknown): z.infer<T> {
  const r = schema.safeParse(value);
  if (!r.success) {
    const issue = r.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new AppError(400, `Invalid request: ${where}${issue?.message ?? "bad input"}`);
  }
  return r.data;
}

const RepoQuery = z.object({
  repoId: z
    .string()
    .trim()
    .refine(isValidRepoId, "not a valid repo id (expected owner/name or datasets/owner/name)"),
  revision: z.string().trim().min(1).max(200).optional(),
});

const ModelQuery = RepoQuery.refine((q) => repoType(q.repoId) === "model", {
  message: "a dataset id; use /api/hub/dataset",
  path: ["repoId"],
});
const DatasetQuery = RepoQuery.refine((q) => repoType(q.repoId) === "dataset", {
  message: "not a dataset id (expected datasets/owner/name)",
  path: ["repoId"],
});

const IdParams = z.object({ id: z.string().min(1).max(64) });

export interface BuildAppOptions {
  /** Shared pino logger; omit for a silent app (tests). */
  logger?: FastifyBaseLogger;
}

export async function buildApp(
  ctx: AppContext,
  options: BuildAppOptions = {},
): Promise<FastifyInstance> {
  const { config } = ctx;
  const app = Fastify({
    ...(options.logger ? { loggerInstance: options.logger } : { logger: false }),
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
    // Per-request access logs are noise for a single-user app (SSE + polling).
    logController: new LogController({ disableRequestLogging: true }),
  });

  // Accept an empty body sent with a JSON content type (common from scripts/curl) as {}.
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_req, body, done) => {
    const text = typeof body === "string" ? body : body.toString("utf8");
    if (text.trim() === "") {
      return done(null, {});
    }
    try {
      done(null, JSON.parse(text));
    } catch {
      done(new AppError(400, "Malformed JSON body"), undefined);
    }
  });

  // OAuth token and revocation requests are form-encoded (RFC 6749). A form can't
  // carry X-LMSafe-Request, so this opens nothing on the cookie API.
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_req, body, done) => {
      const text = typeof body === "string" ? body : body.toString("utf8");
      done(null, Object.fromEntries(new URLSearchParams(text)));
    },
  );

  await app.register(fastifyCookie);
  await app.register(fastifyHelmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        // Radix positions popovers with inline styles; model cards use inline style attributes.
        styleSrc: ["'self'", "'unsafe-inline'"],
        // Model cards embed images from the Hub and elsewhere.
        imgSrc: ["'self'", "data:", "https:"],
        fontSrc: ["'self'", "data:"],
        connectSrc: ["'self'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        baseUri: ["'self'"],
        objectSrc: ["'none'"],
      },
    },
    hsts: config.secureCookies ? { maxAge: 31_536_000, includeSubDomains: false } : false,
    crossOriginEmbedderPolicy: false,
    frameguard: { action: "deny" },
    referrerPolicy: { policy: "strict-origin-when-cross-origin" },
  });

  app.decorateRequest("session", null);
  app.decorateRequest("apiToken", null);

  app.addHook("onRequest", async (req, reply) => {
    if (config.allowedHosts.length > 0) {
      const host = (req.host ?? "").replace(/:\d+$/, "").toLowerCase();
      if (!config.allowedHosts.includes(host)) {
        return reply.code(421).send({ error: "Host not allowed" });
      }
    }
    // Only origin-form targets ("/path"). Fastify routes an absolute-form target
    // ("http://host/api/x") to the same handler, so any check keyed on the raw
    // URL could be skipped. Refuse those outright...
    if (!req.url.startsWith("/")) {
      return reply.code(400).send({ error: "Bad request target" });
    }
    // ...and decide on the route Fastify actually matched, never on the raw URL.
    const route = req.routeOptions.url;
    const rawPath = req.url.split("?", 1)[0] ?? "";
    if (route === MCP_PATH) {
      // Programs: an OAuth access token or a Settings token in the Authorization
      // header, never the session cookie.
      reply.header("Cache-Control", "no-store");
      const presented = bearerToken(req.headers.authorization);
      req.apiToken = ctx.tokens.verify(presented);
      if (!req.apiToken) {
        // Points MCP clients at the OAuth sign-in (RFC 9728).
        const challenge = `Bearer resource_metadata="${resourceMetadataUrl(publicBase(ctx, req))}"`;
        reply.header(
          "WWW-Authenticate",
          presented ? `${challenge}, error="invalid_token"` : challenge,
        );
        return reply.code(401).send({
          error: "Sign in to LMSafe from your MCP client, or use a token created in Settings",
        });
      }
      return;
    }
    if (isHfMirrorPath(route, rawPath)) {
      // Read-only Hub mirror: Settings API tokens only (never cookies or MCP OAuth grants),
      // GET/HEAD/OPTIONS only.
      reply.header("Cache-Control", "private, no-store");
      const presented = bearerToken(req.headers.authorization);
      const verified = ctx.tokens.verify(presented);
      req.apiToken = verified?.kind === "token" ? verified : null;
      if (!req.apiToken) {
        reply.header("WWW-Authenticate", "Bearer");
        return reply.code(401).send({ error: "Unauthorized" });
      }
      if (!SAFE_METHODS.has(req.method)) {
        reply.header("Allow", "GET, HEAD, OPTIONS");
        return reply.code(405).send({ error: "Method not allowed" });
      }
      if (req.method === "OPTIONS") {
        reply.header("Allow", "GET, HEAD, OPTIONS");
        return reply.code(204).send();
      }
      // Never let unmatched /hf paths fall through to @fastify/static's `/*` wildcard or SPA HTML.
      if (!route || !isHfMirrorPath(route, "")) {
        return reply.code(404).send({ error: "Not found" });
      }
      return;
    }
    const isApi = (route ?? rawPath).startsWith("/api/");
    if (!isApi) {
      return;
    }
    reply.header("Cache-Control", "no-store");

    if (!SAFE_METHODS.has(req.method)) {
      // CSRF: a custom header can't be sent cross-site without a CORS preflight,
      // which this server never grants.
      if (req.headers[CSRF_HEADER.toLowerCase()] !== "1") {
        return reply.code(403).send({ error: `Missing ${CSRF_HEADER} header` });
      }
      const site = req.headers["sec-fetch-site"];
      if (site && site !== "same-origin" && site !== "none") {
        return reply.code(403).send({ error: "Cross-site request refused" });
      }
    }
    req.session = ctx.sessions.read(req.cookies[SESSION_COOKIE]);
    // A password session lives only as long as the password that issued it: rotated,
    // replaced by LMSAFE_PASSWORD or retired by OIDC, and it's gone for good.
    // Likewise an OIDC session ends once OIDC is no longer configured.
    if (req.session?.user.method === "oidc" && !ctx.oidc) {
      ctx.sessions.dropMethod("oidc");
      req.session = null;
    }
    if (req.session?.user.method === "local") {
      const current = ctx.passwords.fingerprint();
      if (req.session.credential !== current) {
        ctx.sessions.dropStalePasswordSessions(current);
        req.session = null;
      }
    }
    const isPublic = route !== undefined && PUBLIC_ROUTES.has(route);
    if (!req.session && !isPublic) {
      return reply.code(401).send({ error: "Not signed in" });
    }
    if (
      route !== undefined &&
      HUB_ROUTES.has(`${req.method} ${route}`) &&
      !ctx.settings.hfToken()
    ) {
      return reply.code(428).send({
        error: "Connect a Hugging Face token to browse and archive models and datasets",
        code: HF_TOKEN_REQUIRED,
      });
    }
  });

  app.setErrorHandler((err: unknown, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.status).send({ error: err.message, code: err.code });
    }
    if (err instanceof HubError) {
      return reply.code(err.status).send({ error: err.message });
    }
    if (err instanceof JobConflictError) {
      return reply.code(409).send({ error: err.message });
    }
    if (err instanceof UnsafePathError) {
      return reply.code(400).send({ error: err.message });
    }
    const e = err as { statusCode?: number; message?: string; path?: unknown; code?: unknown };
    if (e.statusCode && e.statusCode < 500) {
      return reply.code(e.statusCode).send({ error: e.message ?? "Bad request" });
    }
    // A filesystem error (permissions, a full or vanished share): say what happened.
    if (typeof e.path === "string" && typeof e.code === "string") {
      req.log.warn({ err }, "filesystem error");
      return reply.code(500).send({ error: describeError(err) });
    }
    req.log.error({ err }, "unhandled error");
    return reply.code(500).send({ error: "Internal server error" });
  });

  registerAuthRoutes(app, ctx);
  registerApiRoutes(app, ctx);
  registerEvents(app, ctx);
  registerMcp(app, ctx);
  registerHfMirror(app, ctx);
  registerOAuthRoutes(app, ctx);
  await registerWeb(app, ctx);
  return app;
}

// ----------------------------------------------------------------------- auth

function setSessionCookie(ctx: AppContext, reply: FastifyReply, raw: string) {
  reply.setCookie(SESSION_COOKIE, raw, {
    httpOnly: true,
    sameSite: "lax",
    secure: ctx.config.secureCookies,
    path: "/",
    maxAge: ctx.sessions.maxAgeSeconds,
  });
}

function me(ctx: AppContext, req: FastifyRequest): Me {
  return {
    authenticated: Boolean(req.session),
    user: req.session?.user ?? null,
    auth: {
      oidc: Boolean(ctx.oidc),
      oidcLabel: ctx.config.oidc?.label ?? "SSO",
      password: ctx.passwords.source() !== "none",
      passwordSetup: ctx.passwords.setupOpen(),
    },
    setup: { hfToken: Boolean(ctx.settings.hfToken()) },
    version: VERSION,
  };
}

function loginErrorRedirect(reply: FastifyReply, message: string) {
  return reply.redirect(`/login?error=${encodeURIComponent(message)}`);
}

/**
 * Check a password against the per-IP lockout. The attempt is counted before the
 * (slow) hash check starts, so parallel requests can't slip past the limit while
 * earlier checks are still running; a correct password clears the count.
 */
async function checkPasswordFor(
  ctx: AppContext,
  req: FastifyRequest,
  password: string,
): Promise<string | null> {
  const wait = ctx.throttle.lockedFor(req.ip);
  if (wait > 0) {
    throw new AppError(429, `Too many failed attempts; try again in ${wait}s`);
  }
  ctx.throttle.fail(req.ip);
  let credential: string | null;
  try {
    credential = await ctx.passwords.verify(password);
  } catch (error) {
    if (error instanceof PasswordBusyError) {
      throw new AppError(429, error.message);
    }
    throw error;
  }
  if (credential) {
    ctx.throttle.succeed(req.ip);
  }
  return credential;
}

function registerAuthRoutes(app: FastifyInstance, ctx: AppContext) {
  const checkPassword = (req: FastifyRequest, password: string) =>
    checkPasswordFor(ctx, req, password);
  app.get("/api/health", async () => ({ ok: true, version: VERSION }));
  app.get("/api/auth/me", async (req) => me(ctx, req));

  /** Start a password session bound to the password (`credential`) it was signed in with. */
  const signInAdmin = (req: FastifyRequest, reply: FastifyReply, credential: string | null) => {
    const user = { id: "local", name: "Admin", email: null, method: "local" as const };
    setSessionCookie(ctx, reply, ctx.sessions.create(user, null, credential));
    req.session = { user, idToken: null, credential };
    return me(ctx, req);
  };

  app.post("/api/auth/login", async (req, reply) => {
    if (ctx.passwords.source() === "none") {
      throw new AppError(404, "Password sign-in is not enabled");
    }
    const { password } = parse(LoginRequest, req.body);
    const credential = await checkPassword(req, password);
    if (!credential) {
      req.log.warn({ ip: req.ip }, "failed password sign-in");
      throw new AppError(401, "Wrong password");
    }
    return signInAdmin(req, reply, credential);
  });

  // First run without OIDC or LMSAFE_PASSWORD: the first visitor creates the admin password.
  app.post("/api/auth/setup", async (req, reply) => {
    const { password } = parse(PasswordSetupRequest, req.body);
    if (!(await ctx.passwords.setup(password))) {
      throw new AppError(409, "Sign-in is already set up");
    }
    req.log.info({ ip: req.ip }, "admin password created on first run");
    return signInAdmin(req, reply, ctx.passwords.fingerprint());
  });

  app.post("/api/auth/logout", async (req, reply) => {
    const session = req.session;
    ctx.sessions.destroy(req.cookies[SESSION_COOKIE]);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    let logoutUrl: string | null = null;
    if (ctx.oidc && session?.user.method === "oidc" && ctx.config.publicUrl) {
      logoutUrl = await ctx.oidc.endSessionUrl(session.idToken, `${ctx.config.publicUrl}/login`);
    }
    return { ok: true as const, logoutUrl };
  });

  app.get("/api/auth/oidc/login", async (req, reply) => {
    if (!ctx.oidc) {
      return loginErrorRedirect(reply, "Single sign-on is not configured");
    }
    const { returnTo } = (req.query ?? {}) as { returnTo?: string };
    let url: URL;
    try {
      url = await ctx.oidc.authorizationUrl(safeReturnTo(returnTo));
    } catch (error) {
      return loginErrorRedirect(reply, (error as Error).message);
    }
    return reply.redirect(url.href);
  });

  app.get("/api/auth/oidc/callback", async (req, reply) => {
    if (!ctx.oidc || !ctx.config.publicUrl) {
      return loginErrorRedirect(reply, "Single sign-on is not configured");
    }
    let returnTo: string;
    try {
      const callbackUrl = new URL(req.url, ctx.config.publicUrl);
      const result = await ctx.oidc.callback(callbackUrl);
      setSessionCookie(ctx, reply, ctx.sessions.create(result.user, result.idToken));
      req.log.info({ user: result.user.id, name: result.user.name }, "signed in via OIDC");
      returnTo = result.returnTo;
    } catch (error) {
      return loginErrorRedirect(reply, (error as Error).message);
    }
    return reply.redirect(returnTo);
  });
}

// ------------------------------------------------------------------------ api

const jobResult = (job: Job) => ({ job: job.toApi() });

function registerApiRoutes(app: FastifyInstance, ctx: AppContext) {
  const { archives, manager, stores } = ctx;

  app.get("/api/ping", async () => ({ ok: true as const, version: VERSION }));
  app.get("/api/summary", async () => archives.summary());

  // Hub browsing (cached briefly: Discover pages are re-requested a lot)
  app.get("/api/hub/models", async (req) => {
    const raw = (req.query ?? {}) as Record<string, string | undefined>;
    const q = parse(HubModelsQuery, {
      ...raw,
      limit: raw.limit ? Number(raw.limit) : undefined,
      q: raw.q || undefined,
      task: raw.task || undefined,
      library: raw.library || undefined,
      author: raw.author || undefined,
      cursor: raw.cursor || undefined,
    });
    return ctx.cache.models.get(JSON.stringify(q), () => ctx.hub.models(q));
  });
  app.get("/api/hub/model", async (req) => {
    const { repoId } = parse(ModelQuery, req.query);
    return ctx.cache.model.get(repoId, () => ctx.hub.model(repoId));
  });
  app.get("/api/hub/datasets", async (req) => {
    const raw = (req.query ?? {}) as Record<string, string | undefined>;
    const q = parse(HubDatasetsQuery, {
      ...raw,
      limit: raw.limit ? Number(raw.limit) : undefined,
      q: raw.q || undefined,
      task: raw.task || undefined,
      modality: raw.modality || undefined,
      format: raw.format || undefined,
      size: raw.size || undefined,
      author: raw.author || undefined,
      cursor: raw.cursor || undefined,
    });
    return ctx.cache.datasets.get(JSON.stringify(q), () => ctx.hub.datasets(q));
  });
  app.get("/api/hub/dataset", async (req) => {
    const { repoId } = parse(DatasetQuery, req.query);
    return ctx.cache.dataset.get(repoId, () => ctx.hub.dataset(repoId));
  });

  // Author avatars for the catalogue: resolve once a day, then send the browser to the CDN.
  app.get("/api/hub/avatar", async (req, reply) => {
    const { author } = parse(
      z.object({ author: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/, "invalid author") }),
      req.query,
    );
    const url = await ctx.cache.avatars.get(author, () => ctx.hub.avatarUrl(author));
    if (!url) {
      reply.header("Cache-Control", "private, max-age=3600");
      return reply.code(404).send({ error: "No avatar" });
    }
    reply.header("Cache-Control", "private, max-age=86400");
    return reply.redirect(url);
  });

  app.get("/api/files", async (req) => {
    const { repoId, revision } = parse(RepoQuery, req.query);
    return archives.files(repoId, revision);
  });

  // Archives
  app.get("/api/archives", async () => ({ archives: archives.list() }));
  app.get("/api/archives/status", async (req) =>
    archives.status(parse(RepoQuery, req.query).repoId),
  );
  app.post("/api/archives", async (req) => {
    const body = parse(ArchiveRequest, req.body);
    if (!isValidRepoId(body.repoId)) {
      throw new AppError(400, "Not a valid repo id");
    }
    return jobResult(await archives.archive(body));
  });
  app.delete("/api/archives", async (req) => {
    await archives.remove(parse(RepoQuery, req.query).repoId);
    return { ok: true as const };
  });
  app.post("/api/archives/check", async (req) =>
    archives.checkUpdate(parse(RepoRequest, req.body).repoId),
  );
  app.post("/api/archives/check-all", async () => {
    const { checked, updates } = await archives.checkAll();
    return { checked, updates };
  });
  app.get("/api/archives/diff", async (req) => archives.diff(parse(RepoQuery, req.query).repoId));
  app.post("/api/archives/update", async (req) => {
    const { repoId, mode } = parse(UpdateRequest, req.body);
    return jobResult(await archives.update(repoId, mode));
  });
  app.delete("/api/archives/update", async (req) => ({
    archive: await archives.discardUpdate(parse(RepoQuery, req.query).repoId),
  }));
  app.post("/api/archives/verify", async (req) =>
    jobResult(archives.verify(parse(RepoRequest, req.body).repoId)),
  );
  app.post("/api/archives/repair", async (req) => {
    const { repoId, paths } = parse(RepairRequest, req.body);
    return jobResult(await archives.repair(repoId, paths));
  });
  app.post("/api/archives/move", async (req) => {
    const { repoId, storeId } = parse(MoveRequest, req.body);
    return jobResult(await archives.move(repoId, storeId));
  });
  app.post("/api/archives/files", async (req) => {
    const { repoId, paths } = parse(FilesChangeRequest, req.body);
    return jobResult(await archives.addFiles(repoId, paths));
  });
  app.delete("/api/archives/files", async (req) => {
    const { repoId, paths } = parse(FilesChangeRequest, req.body);
    return { archive: await archives.removeFiles(repoId, paths) };
  });

  // Jobs
  app.get("/api/jobs", async (req) => {
    const { scope } = parse(
      z.object({ scope: z.enum(["active", "all"]).default("all") }),
      req.query,
    );
    return { jobs: manager.list(scope) };
  });
  app.delete("/api/jobs/finished", async () => ({ removed: manager.clearFinished() }));
  app.get("/api/jobs/:id", async (req) => {
    const job = manager.find(parse(IdParams, req.params).id);
    if (!job) {
      throw new AppError(404, "Job not found");
    }
    return { job };
  });
  const action = (name: string, fn: (id: string) => Job | Promise<Job>) =>
    app.post(`/api/jobs/:id/${name}`, async (req) =>
      jobResult(await fn(parse(IdParams, req.params).id)),
    );
  action("pause", (id) => manager.pause(id));
  action("resume", (id) => manager.resume(id));
  action("run-now", (id) => manager.runNow(id));
  action("cancel", (id) => manager.cancel(id));
  action("retry", (id) => archives.retry(id));
  app.put("/api/jobs/:id/files", async (req) => {
    const { id } = parse(IdParams, req.params);
    const { files } = parse(JobFilesRequest, req.body);
    return jobResult(await archives.setJobFiles(id, files));
  });

  // Stores
  app.get("/api/stores", async () => ({ stores: await stores.list() }));
  app.post("/api/stores", async (req) => {
    const { name, path } = parse(StoreCreateRequest, req.body);
    const created = await stores.create(name, path);
    ctx.events.invalidate("stores");
    const store = (await stores.list()).find((s) => s.id === created.id);
    return { store };
  });
  app.post("/api/stores/:id/import", async (req) =>
    archives.importStore(parse(IdParams, req.params).id),
  );
  app.post("/api/stores/:id/adopt", async (req) => {
    const { id } = parse(IdParams, req.params);
    const body = parse(AdoptRequest, req.body);
    return archives.adoptUntracked(id, body.repoIds, body.revision);
  });
  app.post("/api/stores/:id/default", async (req) => {
    stores.makeDefault(parse(IdParams, req.params).id);
    ctx.events.invalidate("stores");
    return { ok: true as const };
  });
  app.delete("/api/stores/:id", async (req) => {
    stores.remove(parse(IdParams, req.params).id);
    ctx.events.invalidate("stores");
    return { ok: true as const };
  });

  // MCP access: Settings tokens and OAuth grants. Managed with a session only, so
  // an MCP client can't mint more access for itself.
  app.get("/api/tokens", async () => ({ tokens: ctx.tokens.list() }));
  app.post("/api/tokens", async (req) => {
    const { name, readOnly } = parse(ApiTokenCreateRequest, req.body);
    const created = ctx.tokens.create(name, readOnly, req.session?.user.name ?? "unknown");
    req.log.info({ token: created.token.id, name, readOnly }, "API token created");
    return created;
  });
  app.delete("/api/tokens/:id", async (req) => {
    const { id } = parse(IdParams, req.params);
    if (!ctx.tokens.revoke(id)) {
      throw new AppError(404, "Token not found");
    }
    req.log.info({ token: id }, "API token revoked");
    return { ok: true as const };
  });

  // Settings
  app.get("/api/settings", async () => settingsView(ctx));
  app.put("/api/settings/hf-token", async (req) =>
    updateHfToken(ctx, parse(HfTokenRequest, req.body).token),
  );
  app.put("/api/settings/vram", async (req) =>
    updateVram(ctx, parse(VramRequest, req.body).vramBytes),
  );

  // Notifications: kept off MCP on purpose (an agent must not redirect where LMSafe posts).
  app.get("/api/settings/notifications", async () => ctx.notifier.view());
  app.put("/api/settings/notifications", async (req) => {
    const view = ctx.notifier.update(parse(NotificationSettingsRequest, req.body));
    req.log.info(
      { enabled: view.enabled, transport: view.transport },
      "notification settings saved",
    );
    return view;
  });
  app.post("/api/settings/notifications/test", async () => ctx.notifier.test());

  // Bandwidth: applied to running downloads as soon as it is saved.
  app.get("/api/bandwidth", async () => ctx.bandwidth.state());
  app.put("/api/bandwidth", async (req) => {
    const { schedule } = parse(BandwidthRequest, req.body);
    const state = ctx.bandwidth.set(schedule);
    req.log.info(
      { cleared: schedule === null, windows: schedule?.windows.length ?? 0 },
      "bandwidth schedule changed",
    );
    return state;
  });

  app.put("/api/settings/password", async (req, reply) => {
    const { current, password } = parse(PasswordChangeRequest, req.body);
    const source = ctx.passwords.source();
    if (source === "env") {
      throw new AppError(409, "The password is set by LMSAFE_PASSWORD; change it there");
    }
    if (source === "none") {
      throw new AppError(409, "No admin password is set");
    }
    const verified = await checkPasswordFor(ctx, req, current);
    if (!verified) {
      throw new AppError(400, "The current password isn't right");
    }
    if (!(await ctx.passwords.replace(password, verified))) {
      throw new AppError(409, "The password was changed at the same time; sign in again");
    }
    // Every session issued under the old password ends; this browser gets a fresh one.
    const credential = ctx.passwords.fingerprint();
    ctx.sessions.dropStalePasswordSessions(credential);
    const user = { id: "local", name: "Admin", email: null, method: "local" as const };
    setSessionCookie(ctx, reply, ctx.sessions.create(user, null, credential));
    req.log.info("admin password changed; other password sessions signed out");
    return { ok: true as const };
  });
}

// --------------------------------------------------------------------- events

const KEEPALIVE_MS = 20_000;

function registerEvents(app: FastifyInstance, ctx: AppContext) {
  // Open streams never go idle, so close() would wait on them forever: end them first.
  const streams = new Set<import("node:http").ServerResponse>();
  app.addHook("preClose", async () => {
    for (const res of streams) {
      res.end();
    }
  });

  app.get("/api/events", (req, reply) => {
    reply.hijack();
    const res = reply.raw;
    streams.add(res);
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no", // nginx: don't buffer the stream
    });
    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const onJobs = () => send("jobs", { jobs: ctx.manager.list("all") });
    const onInvalidate = (keys: Array<string>) => send("invalidate", { keys });
    res.write("retry: 3000\n\n");
    onJobs();
    ctx.events.on("jobs", onJobs);
    ctx.events.on("invalidate", onInvalidate);
    const keepalive = setInterval(() => res.write(": keepalive\n\n"), KEEPALIVE_MS);
    const cleanup = () => {
      streams.delete(res);
      clearInterval(keepalive);
      ctx.events.off("jobs", onJobs);
      ctx.events.off("invalidate", onInvalidate);
    };
    req.raw.on("close", cleanup);
    res.on("error", cleanup);
  });
}

// ------------------------------------------------------------------------ web

async function registerWeb(app: FastifyInstance, ctx: AppContext) {
  const root = ctx.config.webDir;
  const hasWeb = existsSync(join(root, "index.html"));
  if (hasWeb) {
    await app.register(fastifyStatic, {
      root,
      wildcard: true,
      index: false,
      setHeaders(res, path) {
        // Vite fingerprints everything under /assets.
        if (path.includes(`${join(root, "assets")}`)) {
          res.header("Cache-Control", "public, max-age=31536000, immutable");
        } else {
          res.header("Cache-Control", "no-cache");
        }
      },
    });
  } else {
    ctx.log.warn({ webDir: root }, "web app not built; only the API is served (run `pnpm build`)");
  }
  if (hasWeb) {
    // The static plugin refuses "/" (a directory); the SPA shell lives there.
    app.get("/", (_req, reply) => {
      reply.header("Cache-Control", "no-cache");
      return reply.sendFile("index.html");
    });
  }
  app.setNotFoundHandler((req, reply) => {
    const rawPath = req.url.split("?", 1)[0] ?? "";
    if (
      rawPath.startsWith("/api/") ||
      isHfMirrorPath(undefined, rawPath) ||
      req.method !== "GET" ||
      !hasWeb
    ) {
      return reply.code(404).send({ error: "Not found" });
    }
    reply.header("Cache-Control", "no-cache");
    return reply.sendFile("index.html");
  });
}
