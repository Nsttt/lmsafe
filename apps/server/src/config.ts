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
  HFC_HOST: z.string().default("127.0.0.1"),
  HFC_PORT: int(7860, 1),
  HFC_HOME: z.string().optional(),
  HFC_ARCHIVE_DIR: z.string().optional(),
  /**
   * SQLite journal: "auto" picks WAL on local disks and a rollback journal with an
   * exclusive lock on NFS/SMB/FUSE shares. "wal" or "delete" force one.
   */
  HFC_DB_JOURNAL: z.enum(["auto", "wal", "delete"]).default("auto"),
  HFC_WEB_DIR: z.string().optional(),
  /** Public URL the app is reached at, e.g. https://models.example.com. Required for OIDC. */
  HFC_PUBLIC_URL: z.url().optional(),
  HFC_TRUST_PROXY: bool,
  HFC_ALLOWED_HOSTS: list,
  HFC_SESSION_DAYS: int(14, 1),
  HFC_LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace"]).default("info"),

  // OpenID Connect sign-in. Enabled when issuer + client id are set.
  HFC_OIDC_ISSUER: z.url().optional(),
  HFC_OIDC_CLIENT_ID: z.string().optional(),
  HFC_OIDC_CLIENT_SECRET: z.string().optional(),
  HFC_OIDC_SCOPES: z.string().default("openid profile email"),
  HFC_OIDC_LABEL: z.string().default("SSO"),
  /** Only members of one of these groups (from the `groups` claim) may sign in. Empty = anyone the IdP authenticates. */
  HFC_OIDC_ALLOWED_GROUPS: list,
  HFC_OIDC_GROUPS_CLAIM: z.string().default("groups"),

  // Break-glass local login. Off unless explicitly enabled.
  HFC_LOCAL_LOGIN: bool,
  HFC_LOCAL_PASSWORD: z.string().optional(),

  // Engine
  HFC_MAX_ACTIVE: int(1, 1),
  HFC_MAX_VERIFY: int(1, 1),
  HFC_CONNECTIONS: int(8, 1),
  HFC_CHUNK_MB: int(32, 1),
  HFC_STALL_SECS: int(60, 5),
  HFC_UPDATE_CHECK_HOURS: int(12, 0),
  HFC_JOB_HISTORY_DAYS: int(30, 1),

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
  const home = resolve(expandHome(e.HFC_HOME ?? join(homedir(), ".hf-cloner")));
  const archiveDir = resolve(expandHome(e.HFC_ARCHIVE_DIR ?? join(home, "archives")));
  const webDir = e.HFC_WEB_DIR
    ? resolve(e.HFC_WEB_DIR)
    : resolve(import.meta.dirname, "../../web/dist");

  const oidcEnabled = Boolean(e.HFC_OIDC_ISSUER && e.HFC_OIDC_CLIENT_ID);
  if (oidcEnabled && !e.HFC_PUBLIC_URL) {
    throw new Error(
      "HFC_PUBLIC_URL is required when OIDC is configured (it builds the redirect URI)",
    );
  }
  const localLogin = e.HFC_LOCAL_LOGIN ?? false;
  if (localLogin && !e.HFC_LOCAL_PASSWORD) {
    throw new Error("HFC_LOCAL_LOGIN=true requires HFC_LOCAL_PASSWORD");
  }
  if (localLogin && (e.HFC_LOCAL_PASSWORD?.length ?? 0) < 12) {
    throw new Error("HFC_LOCAL_PASSWORD must be at least 12 characters");
  }
  const publicUrl = e.HFC_PUBLIC_URL?.replace(/\/+$/, "") ?? null;

  return {
    host: e.HFC_HOST,
    port: e.HFC_PORT,
    home,
    dbPath: join(home, "hf-cloner.db"),
    dbJournal: e.HFC_DB_JOURNAL,
    archiveDir,
    webDir: isAbsolute(webDir) ? webDir : resolve(webDir),
    publicUrl,
    /** Secure cookies when served over https. */
    secureCookies: publicUrl?.startsWith("https://") ?? false,
    trustProxy: e.HFC_TRUST_PROXY ?? false,
    allowedHosts: e.HFC_ALLOWED_HOSTS,
    sessionDays: e.HFC_SESSION_DAYS,
    logLevel: e.HFC_LOG_LEVEL,
    oidc: oidcEnabled
      ? {
          issuer: e.HFC_OIDC_ISSUER!,
          clientId: e.HFC_OIDC_CLIENT_ID!,
          clientSecret: e.HFC_OIDC_CLIENT_SECRET ?? null,
          scopes: e.HFC_OIDC_SCOPES,
          label: e.HFC_OIDC_LABEL,
          allowedGroups: e.HFC_OIDC_ALLOWED_GROUPS,
          groupsClaim: e.HFC_OIDC_GROUPS_CLAIM,
          redirectUri: `${publicUrl}/api/auth/oidc/callback`,
        }
      : null,
    localLogin: localLogin ? { password: e.HFC_LOCAL_PASSWORD! } : null,
    engine: {
      maxActive: e.HFC_MAX_ACTIVE,
      maxVerify: e.HFC_MAX_VERIFY,
      connections: e.HFC_CONNECTIONS,
      chunkBytes: e.HFC_CHUNK_MB * 1024 * 1024,
      stallMs: e.HFC_STALL_SECS * 1000,
      updateCheckHours: e.HFC_UPDATE_CHECK_HOURS,
      jobHistoryDays: e.HFC_JOB_HISTORY_DAYS,
    },
    hf: {
      endpoint: e.HF_ENDPOINT.replace(/\/+$/, ""),
      envToken: e.HF_TOKEN ?? e.HUGGING_FACE_HUB_TOKEN ?? null,
    },
  };
}
