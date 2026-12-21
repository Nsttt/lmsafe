/**
 * Password sign-in, for installs without an OpenID Connect provider (or beside
 * one). The admin password comes from one of two places:
 *
 * - LMSAFE_PASSWORD in the environment. Checked in constant time; never stored.
 * - The first-run setup screen. Offered only while no sign-in method exists at
 *   all (no OIDC, no LMSAFE_PASSWORD, nothing stored yet), and stored as a
 *   salted scrypt hash in the settings table.
 *
 * The environment wins when both exist, so setting LMSAFE_PASSWORD is also how
 * an operator recovers a forgotten first-run password. Failed attempts are
 * throttled per client IP.
 */
import { createHash, randomBytes, type ScryptOptions, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Db } from "../db/index.ts";
import getSetting from "../db/queries/get_setting.sql";
import instanceUsed from "../db/queries/instance_used.sql";
import setSetting from "../db/queries/set_setting.sql";

const scryptAsync = promisify(scrypt) as (
  password: string,
  salt: Buffer,
  keylen: number,
  options: ScryptOptions,
) => Promise<Buffer>;

const PASSWORD_KEY = "admin_password";
/** A salted scrypt hash of LMSAFE_PASSWORD, kept only so sessions can be bound to it. */
const ENV_PASSWORD_KEY = "env_password_hash";
/**
 * Set once any sign-in method has been active. First-run setup never reopens on
 * such a database: losing the configuration later must not make it claimable.
 */
const CONFIGURED_KEY = "sign_in_configured";
/** scrypt cost (2^15) with 8-byte blocks: ~32 MiB and tens of ms per check. */
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const KEY_LEN = 32;

/** "scrypt$N$r$p$salt$hash", salt and hash in base64url. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, KEY_LEN, SCRYPT);
  return [
    "scrypt",
    SCRYPT.N,
    SCRYPT.r,
    SCRYPT.p,
    salt.toString("base64url"),
    hash.toString("base64url"),
  ].join("$");
}

export async function verifyHash(stored: string, given: string): Promise<boolean> {
  const [kind, n, r, p, salt, hash] = stored.split("$");
  if (kind !== "scrypt" || !salt || !hash) {
    return false;
  }
  const expected = Buffer.from(hash, "base64url");
  const actual = await scryptAsync(given, Buffer.from(salt, "base64url"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: SCRYPT.maxmem,
  });
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();

/** Constant-time comparison of two plain strings (for the environment password). */
export function passwordMatches(expected: string, given: string): boolean {
  return timingSafeEqual(digest(expected), digest(given));
}

export type PasswordSource = "env" | "stored" | "none";

/** Thrown when too many password checks are already running. */
export class PasswordBusyError extends Error {
  constructor() {
    super("Too many sign-in attempts in progress; try again in a moment");
    this.name = "PasswordBusyError";
  }
}

/**
 * scrypt runs on libuv's thread pool, the same threads as every file operation
 * on the stores. Cap concurrent checks so a burst of sign-in attempts can't
 * starve downloads or NAS probes.
 */
const MAX_CONCURRENT_CHECKS = 2;

export class PasswordService {
  readonly #db: Db;
  readonly #env: string | null;
  readonly #oidc: boolean;
  #checking = 0;

  constructor(db: Db, opts: { envPassword: string | null; oidc: boolean }) {
    this.#db = db;
    this.#env = opts.envPassword;
    this.#oidc = opts.oidc;
  }

  #stored(): string | null {
    return getSetting.runSync(this.#db, { key: PASSWORD_KEY })?.value ?? null;
  }

  /**
   * With OIDC configured, only LMSAFE_PASSWORD keeps a password beside it: a
   * first-run password stops working, so switching to single sign-on really
   * revokes password access.
   */
  source(): PasswordSource {
    if (this.#env) {
      return "env";
    }
    if (this.#oidc) {
      return "none";
    }
    return this.#stored() ? "stored" : "none";
  }

  #markConfigured(): void {
    if (!getSetting.runSync(this.#db, { key: CONFIGURED_KEY })) {
      setSetting.runSync(this.#db, { key: CONFIGURED_KEY, value: new Date().toISOString() });
    }
  }

  /**
   * Sign-in was set up on this database before, whatever is configured now: the
   * marker, or for databases older than it, any sign of use (sessions, archives,
   * jobs, saved settings). Only a database with neither counts as fresh.
   */
  wasConfigured(): boolean {
    if (getSetting.runSync(this.#db, { key: CONFIGURED_KEY })) {
      return true;
    }
    return Boolean(instanceUsed.runSync(this.#db)?.used);
  }

  /**
   * True only on a fresh database where nobody could sign in: the first visitor
   * creates the admin password. Never again once any sign-in method existed.
   */
  setupOpen(): boolean {
    return !this.#oidc && this.source() === "none" && !this.wasConfigured();
  }

  /**
   * Startup: remember a salted scrypt hash of LMSAFE_PASSWORD, renewed whenever
   * the environment password changes. Sessions are bound to that hash, so the
   * database never holds anything faster to guess than scrypt.
   */
  async init(): Promise<void> {
    // Record prior use before anything (session cleanup, pruning) can erase the evidence.
    if (this.#oidc || this.#env || this.#stored() || instanceUsed.runSync(this.#db)?.used) {
      this.#markConfigured();
    }
    if (!this.#env) {
      return;
    }
    const known = getSetting.runSync(this.#db, { key: ENV_PASSWORD_KEY })?.value;
    if (known && (await verifyHash(known, this.#env))) {
      return;
    }
    setSetting.runSync(this.#db, { key: ENV_PASSWORD_KEY, value: await hashPassword(this.#env) });
  }

  /**
   * Identifies the current password without revealing it: sessions record it,
   * and stay valid only while it is unchanged. Derived from a salted scrypt hash
   * (never from the password itself). Null when password sign-in is off.
   */
  fingerprint(): string | null {
    const source = this.source();
    if (source === "none") {
      return null;
    }
    const hash =
      source === "env"
        ? getSetting.runSync(this.#db, { key: ENV_PASSWORD_KEY })?.value
        : this.#stored();
    if (!hash) {
      return null;
    }
    return createHash("sha256").update(`${source}:${hash}`).digest("base64url");
  }

  /**
   * Check a password. Returns the fingerprint it matched, or null. The answer is
   * null as well when the password changed while the (slow) check ran, so a
   * sign-in that began before a rotation can't finish after it.
   */
  async verify(given: string): Promise<string | null> {
    const credential = this.fingerprint();
    if (!credential) {
      return null;
    }
    let ok: boolean;
    if (this.#env) {
      ok = passwordMatches(this.#env, given);
    } else {
      if (this.#checking >= MAX_CONCURRENT_CHECKS) {
        throw new PasswordBusyError();
      }
      this.#checking++;
      try {
        ok = await verifyHash(this.#stored() ?? "", given);
      } finally {
        this.#checking--;
      }
    }
    return ok && this.fingerprint() === credential ? credential : null;
  }

  /** First run: store the admin password. False if setup was already closed. */
  async setup(password: string): Promise<boolean> {
    if (!this.setupOpen()) {
      return false;
    }
    const hash = await hashPassword(password);
    // Re-check after the async hash: two racing first visitors must not both win.
    if (!this.setupOpen()) {
      return false;
    }
    setSetting.runSync(this.#db, { key: PASSWORD_KEY, value: hash });
    this.#markConfigured();
    return true;
  }

  /**
   * Replace the stored first-run password, but only if it is still the one the
   * caller verified (`verified` is that fingerprint). Two concurrent changes
   * can't overwrite each other: the second finds the password moved and fails.
   */
  async replace(next: string, verified: string): Promise<boolean> {
    if (this.source() !== "stored") {
      return false;
    }
    const hash = await hashPassword(next);
    if (this.fingerprint() !== verified) {
      return false;
    }
    setSetting.runSync(this.#db, { key: PASSWORD_KEY, value: hash });
    return true;
  }
}

const MAX_FAILURES = 5;
const LOCK_MS = 5 * 60 * 1000;

/** In-memory per-IP lockout: fine for a single-process self-hosted app. */
export class LoginThrottle {
  readonly #failures = new Map<string, { count: number; until: number }>();

  /** Seconds until `ip` may try again, or 0. */
  lockedFor(ip: string): number {
    const f = this.#failures.get(ip);
    if (!f || f.count < MAX_FAILURES) {
      return 0;
    }
    const left = f.until - Date.now();
    if (left <= 0) {
      this.#failures.delete(ip);
      return 0;
    }
    return Math.ceil(left / 1000);
  }

  fail(ip: string): void {
    const f = this.#failures.get(ip) ?? { count: 0, until: 0 };
    f.count++;
    f.until = Date.now() + LOCK_MS;
    this.#failures.set(ip, f);
    if (this.#failures.size > 10_000) {
      this.#failures.clear();
    }
  }

  succeed(ip: string): void {
    this.#failures.delete(ip);
  }
}
