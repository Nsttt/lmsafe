/**
 * Runtime configuration, read once from the environment at startup.
 * Every variable is documented in `.env.example` at the repository root.
 */
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { MAX_BANDWIDTH_LIMIT, MIN_BANDWIDTH_LIMIT, MIN_PASSWORD_LENGTH } from "@lmsafe/shared";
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

const UNITS = new Map([
  ["", 1],
  ["k", 1024],
  ["m", 1024 ** 2],
  ["g", 1024 ** 3],
]);

/**
 * A download speed such as "20MB" (per second, binary units like the rest of
 * the UI: 1 MB = 1024 KB), "500K" or "1.5 MB/s". "0" or "unlimited" lifts the cap.
 */
export function parseBandwidth(value: string): number | "unlimited" | null {
  const v = value.trim().toLowerCase();
  if (v === "unlimited" || v === "0") {
    return "unlimited";
  }
  // No "ps" suffix: "20Mbps" usually means megabits, and reading it as bytes would be 8x off.
  const m = /^(\d+(?:\.\d+)?)\s*([kmg]?)i?b?(?:\/s)?$/.exec(v);
  if (!m) {
    return null;
  }
  const bytes = Math.round(Number(m[1]) * UNITS.get(m[2]!)!);
  return bytes >= MIN_BANDWIDTH_LIMIT && bytes <= MAX_BANDWIDTH_LIMIT ? bytes : null;
}

const bandwidth = z
  .string()
  .optional()
  .transform((v, c) => {
    if (v == null) {
      return null;
    }
    const parsed = parseBandwidth(v);
    if (parsed === null) {
      c.addIssue({
        code: "custom",
        message: 'expected a speed such as "20MB" or "500K" (at least 1K), or "unlimited"',
      });
      return z.NEVER;
    }
    return parsed;
  });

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

  // Password sign-in.
  /**
   * Admin password for password sign-in. Without it (and without OIDC), the
   * first visitor creates one in the UI. LMSAFE_LOCAL_PASSWORD is the 0.1 name.
   */
  LMSAFE_PASSWORD: z.string().optional(),
  LMSAFE_LOCAL_PASSWORD: z.string().optional(),
  /** 0.1 switch for the local password; no longer needed (the password alone enables it). */
  LMSAFE_LOCAL_LOGIN: bool,

  // Engine
  LMSAFE_MAX_ACTIVE: int(1, 1),
  LMSAFE_MAX_VERIFY: int(1, 1),
  LMSAFE_CONNECTIONS: int(8, 1),
  LMSAFE_CHUNK_MB: int(32, 1),
  LMSAFE_STALL_SECS: int(60, 5),
  /** Default download speed cap shared by all jobs, until a schedule is saved in Settings. */
  LMSAFE_BANDWIDTH_LIMIT: bandwidth,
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
  // A blank line in .env (`LMSAFE_OIDC_ISSUER=`) arrives as an empty string: treat it as unset,
  // so the example file works as copied, with the optional sections left empty.
  const set = Object.fromEntries(
    Object.entries(env).filter(([, v]) => v !== undefined && v !== ""),
  );
  const parsed = Env.safeParse(set);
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
  // The 0.1 name only ever counted with LMSAFE_LOCAL_LOGIN=true: keep that, so an upgrade
  // never turns on a password a deployment had switched off.
  const legacyPassword = e.LMSAFE_LOCAL_LOGIN === true ? e.LMSAFE_LOCAL_PASSWORD : undefined;
  if (e.LMSAFE_LOCAL_LOGIN === true && !e.LMSAFE_PASSWORD && !legacyPassword) {
    // 0.1 refused to start here too. Starting would open first-run setup to whoever comes first.
    throw new Error("LMSAFE_LOCAL_LOGIN=true needs a password: set LMSAFE_PASSWORD");
  }
  const password = e.LMSAFE_PASSWORD || legacyPassword || null;
  if (password !== null && password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`LMSAFE_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters`);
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
    /** Admin password from the environment (null: first-run setup or OIDC only). */
    password,
    /** Old variable names still in use, for a startup notice. */
    deprecatedEnv: [
      legacyPassword && !e.LMSAFE_PASSWORD ? "LMSAFE_LOCAL_PASSWORD (now LMSAFE_PASSWORD)" : null,
      e.LMSAFE_LOCAL_LOGIN === true
        ? "LMSAFE_LOCAL_LOGIN (no longer needed: LMSAFE_PASSWORD alone turns password sign-in on)"
        : null,
      e.LMSAFE_LOCAL_LOGIN === false && e.LMSAFE_LOCAL_PASSWORD
        ? "LMSAFE_LOCAL_PASSWORD (ignored: LMSAFE_LOCAL_LOGIN=false; remove both)"
        : null,
    ].filter((v): v is string => v !== null),
    engine: {
      maxActive: e.LMSAFE_MAX_ACTIVE,
      maxVerify: e.LMSAFE_MAX_VERIFY,
      connections: e.LMSAFE_CONNECTIONS,
      chunkBytes: e.LMSAFE_CHUNK_MB * 1024 * 1024,
      stallMs: e.LMSAFE_STALL_SECS * 1000,
      /** Bytes per second or "unlimited"; null when unset. */
      bandwidthLimit: e.LMSAFE_BANDWIDTH_LIMIT,
      updateCheckHours: e.LMSAFE_UPDATE_CHECK_HOURS,
      jobHistoryDays: e.LMSAFE_JOB_HISTORY_DAYS,
    },
    hf: {
      endpoint: e.HF_ENDPOINT.replace(/\/+$/, ""),
      envToken: e.HF_TOKEN ?? e.HUGGING_FACE_HUB_TOKEN ?? null,
    },
  };
}
