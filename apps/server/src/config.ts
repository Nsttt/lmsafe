/**
 * Runtime configuration, read once from the environment at startup.
 * Every variable is documented in `.env.example` at the repository root.
 */
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";

const bool = z
  .string()
  .optional()
  .transform((v) => (v == null ? undefined : ["1", "true", "yes", "on"].includes(v.toLowerCase())));

const list = z
  .string()
  .optional()
  .transform((v) =>
    v
      ? v
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [],
  );

const int = (def: number, min = 0) =>
  z.coerce
    .number()
    .int()
    .min(min)
    .optional()
    .transform((v) => v ?? def);

const Env = z.object({
  LMSAFE_HOST: z.string().default("127.0.0.1"),
  LMSAFE_PORT: int(7860, 1),
  LMSAFE_HOME: z.string().optional(),
  LMSAFE_ARCHIVE_DIR: z.string().optional(),
  /**
   * SQLite journal: "auto" picks WAL on local disks and a rollback journal with an
   * exclusive lock on NFS/SMB/FUSE shares. "wal" or "delete" force one.
   */
  LMSAFE_DB_JOURNAL: z.enum(["auto", "wal", "delete"]).default("auto"),
  LMSAFE_WEB_DIR: z.string().optional(),
  /** Public URL the app is reached at, e.g. https://models.example.com. Required for OIDC. */
  LMSAFE_PUBLIC_URL: z.url().optional(),
  LMSAFE_TRUST_PROXY: bool,
  LMSAFE_ALLOWED_HOSTS: list,
  LMSAFE_SESSION_DAYS: int(14, 1),
  LMSAFE_LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),

  // OpenID Connect sign-in. Enabled when issuer + client id are set.
  LMSAFE_OIDC_ISSUER: z.url().optional(),
  LMSAFE_OIDC_CLIENT_ID: z.string().optional(),
  LMSAFE_OIDC_CLIENT_SECRET: z.string().optional(),
  LMSAFE_OIDC_SCOPES: z.string().default("openid profile email"),
  LMSAFE_OIDC_LABEL: z.string().default("SSO"),
  /** Only members of one of these groups (from the `groups` claim) may sign in. Empty = anyone the IdP authenticates. */
  LMSAFE_OIDC_ALLOWED_GROUPS: list,
  LMSAFE_OIDC_GROUPS_CLAIM: z.string().default("groups"),

  // Break-glass local login. Off unless explicitly enabled.
  LMSAFE_LOCAL_LOGIN: bool,
  LMSAFE_LOCAL_PASSWORD: z.string().optional(),

  // Engine
  LMSAFE_MAX_ACTIVE: int(1, 1),
  LMSAFE_MAX_VERIFY: int(1, 1),
  LMSAFE_CONNECTIONS: int(8, 1),
  LMSAFE_CHUNK_MB: int(32, 1),
  LMSAFE_STALL_SECS: int(60, 5),
  LMSAFE_UPDATE_CHECK_HOURS: int(12, 0),
  LMSAFE_JOB_HISTORY_DAYS: int(30, 1),

  HF_TOKEN: z.string().optional(),
  HUGGING_FACE_HUB_TOKEN: z.string().optional(),
  HF_ENDPOINT: z.url().default("https://huggingface.co"),
});

export type Config = ReturnType<typeof loadConfig>;

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const e = parsed.data;
  const home = resolve(expandHome(e.LMSAFE_HOME ?? join(homedir(), ".lmsafe")));
  const archiveDir = resolve(expandHome(e.LMSAFE_ARCHIVE_DIR ?? join(home, "archives")));
  const webDir = e.LMSAFE_WEB_DIR
    ? resolve(e.LMSAFE_WEB_DIR)
    : resolve(import.meta.dirname, "../../web/dist");

  const oidcEnabled = Boolean(e.LMSAFE_OIDC_ISSUER && e.LMSAFE_OIDC_CLIENT_ID);
  if (oidcEnabled && !e.LMSAFE_PUBLIC_URL) {
    throw new Error(
      "LMSAFE_PUBLIC_URL is required when OIDC is configured (it builds the redirect URI)",
    );
  }
  const localLogin = e.LMSAFE_LOCAL_LOGIN ?? false;
  if (localLogin && !e.LMSAFE_LOCAL_PASSWORD) {
    throw new Error("LMSAFE_LOCAL_LOGIN=true requires LMSAFE_LOCAL_PASSWORD");
  }
  if (localLogin && (e.LMSAFE_LOCAL_PASSWORD?.length ?? 0) < 12) {
    throw new Error("LMSAFE_LOCAL_PASSWORD must be at least 12 characters");
  }
  const publicUrl = e.LMSAFE_PUBLIC_URL?.replace(/\/+$/, "") ?? null;

  return {
    host: e.LMSAFE_HOST,
    port: e.LMSAFE_PORT,
    home,
    dbPath: join(home, "lmsafe.db"),
    dbJournal: e.LMSAFE_DB_JOURNAL,
    archiveDir,
    webDir: isAbsolute(webDir) ? webDir : resolve(webDir),
    publicUrl,
    /** Secure cookies when served over https. */
    secureCookies: publicUrl?.startsWith("https://") ?? false,
    trustProxy: e.LMSAFE_TRUST_PROXY ?? false,
    allowedHosts: e.LMSAFE_ALLOWED_HOSTS,
    sessionDays: e.LMSAFE_SESSION_DAYS,
    logLevel: e.LMSAFE_LOG_LEVEL,
    oidc: oidcEnabled
      ? {
          issuer: e.LMSAFE_OIDC_ISSUER!,
          clientId: e.LMSAFE_OIDC_CLIENT_ID!,
          clientSecret: e.LMSAFE_OIDC_CLIENT_SECRET ?? null,
          scopes: e.LMSAFE_OIDC_SCOPES,
          label: e.LMSAFE_OIDC_LABEL,
          allowedGroups: e.LMSAFE_OIDC_ALLOWED_GROUPS,
          groupsClaim: e.LMSAFE_OIDC_GROUPS_CLAIM,
          redirectUri: `${publicUrl}/api/auth/oidc/callback`,
        }
      : null,
    localLogin: localLogin ? { password: e.LMSAFE_LOCAL_PASSWORD! } : null,
    engine: {
      maxActive: e.LMSAFE_MAX_ACTIVE,
      maxVerify: e.LMSAFE_MAX_VERIFY,
      connections: e.LMSAFE_CONNECTIONS,
      chunkBytes: e.LMSAFE_CHUNK_MB * 1024 * 1024,
      stallMs: e.LMSAFE_STALL_SECS * 1000,
      updateCheckHours: e.LMSAFE_UPDATE_CHECK_HOURS,
      jobHistoryDays: e.LMSAFE_JOB_HISTORY_DAYS,
    },
    hf: {
      endpoint: e.HF_ENDPOINT.replace(/\/+$/, ""),
      envToken: e.HF_TOKEN ?? e.HUGGING_FACE_HUB_TOKEN ?? null,
    },
  };
}
