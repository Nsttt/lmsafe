/**
 * Outgoing notifications: a generic JSON webhook, plus ntfy and Apprise presets
 * that reshape the same message for those servers.
 *
 * Delivery is fire-and-forget. Jobs and the scheduler call `notify*` and move on;
 * each attempt has a timeout, a failed one is retried a couple of times at most,
 * and the outcome only ever reaches the log. A slow or dead destination can never
 * hold up a download or an update check.
 *
 * Nothing secret leaves in a message: payloads are built from job and archive
 * fields only, and anything resembling the Hub token or an LMSafe token is
 * redacted before sending. The operator's own headers go to the operator's URL
 * and nowhere else (redirects are refused, so they can't be forwarded).
 */
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import {
  formatBytes,
  type Json,
  NOTIFICATION_EVENTS,
  type NotificationEvent,
  NotificationEvent as NotificationEventSchema,
  NotificationPayload,
  type NotificationSettings,
  type NotificationSettingsRequest,
  type NotificationSeverity,
  type NotificationTestResult,
  NotificationTransport,
} from "@lmsafe/shared";
import { z } from "zod";
import { nowIso } from "../db/index.ts";
import type { Log } from "../events.ts";
import { type Job, VerificationFailedError } from "../jobs/job.ts";
import { VERSION } from "../version.ts";
import type { AvailableUpdate } from "./archives.ts";
import { AppError } from "./errors.ts";
import { maskToken, type SettingsService } from "./settings.ts";

const StoredConfig = z.object({
  enabled: z.boolean(),
  transport: NotificationTransport,
  url: z.string().nullable(),
  headers: z.array(z.object({ name: z.string(), value: z.string() })),
  events: z.array(NotificationEventSchema),
});
type StoredConfig = z.infer<typeof StoredConfig>;

const DEFAULT_CONFIG: StoredConfig = {
  enabled: false,
  transport: "webhook",
  url: null,
  headers: [],
  events: [...NOTIFICATION_EVENTS],
};

/** Headers LMSafe sets itself or that only the HTTP layer may decide. */
const RESERVED_HEADERS = new Set([
  "host",
  "content-type",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
  "te",
  "trailer",
  "expect",
]);

export const NOTIFY_TIMEOUT_MS = 10_000;
const ATTEMPTS = 3;
const RETRY_DELAY_MS = 2000;
/** Deliveries waiting on a destination at once; beyond this, new messages are dropped. */
const MAX_IN_FLIGHT = 16;
const MAX_LISTED = 50;

/** Scheme and host stay readable; path, query and credentials (topics, webhook keys) don't. */
export function maskUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const rest = `${u.pathname.replace(/^\/+/, "")}${u.search}`;
    const base = `${u.protocol}//${u.host}`;
    if (!rest && !u.username && !u.password) {
      return base;
    }
    return `${base}/${rest.length <= 8 ? "••••" : `…${rest.slice(-4)}`}`;
  } catch {
    return "••••";
  }
}

class DeliveryError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "DeliveryError";
    this.retryable = retryable;
  }
}

type Content = Pick<NotificationPayload, "severity" | "title" | "message" | "url" | "data">;

export interface NotificationDeps {
  settings: SettingsService;
  log: Log;
  /** LMSAFE_PUBLIC_URL, for links back into LMSafe. */
  publicUrl: string | null;
  /** Credentials that must never appear in a message (the Hub token). */
  secrets: () => Array<string | null>;
  storeName?: (storeId: string) => string | null;
  fetch?: typeof fetch;
  timeoutMs?: number;
  retryDelayMs?: number;
}

export class NotificationService {
  readonly #d: NotificationDeps;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #retryDelayMs: number;
  /** Aborted on shutdown: pending deliveries and retry waits end at once. */
  readonly #closing = new AbortController();
  readonly #pending = new Set<Promise<void>>();

  constructor(deps: NotificationDeps) {
    this.#d = deps;
    this.#fetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
    this.#timeoutMs = deps.timeoutMs ?? NOTIFY_TIMEOUT_MS;
    this.#retryDelayMs = deps.retryDelayMs ?? RETRY_DELAY_MS;
  }

  // ---------------------------------------------------------------- settings

  #config(): StoredConfig {
    const raw = this.#d.settings.notificationsJson();
    if (!raw) {
      return DEFAULT_CONFIG;
    }
    try {
      return StoredConfig.parse(JSON.parse(raw));
    } catch (error) {
      this.#d.log.warn(
        { err: (error as Error).message },
        "stored notification settings unreadable",
      );
      return DEFAULT_CONFIG;
    }
  }

  view(): NotificationSettings {
    const c = this.#config();
    return {
      enabled: c.enabled,
      transport: c.transport,
      url: c.url ? maskUrl(c.url) : null,
      headers: c.headers.map((h) => ({ name: h.name, preview: maskToken(h.value) })),
      events: c.events,
    };
  }

  update(req: NotificationSettingsRequest): NotificationSettings {
    const prev = this.#config();
    // Stored as the URL parser sees it (tabs and line breaks dropped), so the credential
    // check below looks at exactly what would be sent.
    const raw = req.url === undefined ? prev.url : req.url;
    const url = raw ? normalizeUrl(raw) : null;
    if (url && hasUserinfo(url)) {
      throw new AppError(400, "Put credentials in an Authorization header, not in the URL");
    }
    // Saved header values only stay with the destination they were entered for.
    const sameOrigin = Boolean(url && prev.url && originOf(url) === originOf(prev.url));
    const seen = new Set<string>();
    const headers = req.headers.map((h) => {
      const key = h.name.toLowerCase();
      if (RESERVED_HEADERS.has(key)) {
        throw new AppError(400, `LMSafe sets the ${h.name} header itself`);
      }
      if (seen.has(key)) {
        throw new AppError(400, `The ${h.name} header is listed twice`);
      }
      seen.add(key);
      const saved = sameOrigin
        ? prev.headers.find((p) => p.name.toLowerCase() === key)?.value
        : undefined;
      const value = h.value ?? saved;
      if (value === undefined) {
        throw new AppError(
          400,
          prev.headers.some((p) => p.name.toLowerCase() === key) && !sameOrigin
            ? `The destination changed: enter the ${h.name} header's value again`
            : `The ${h.name} header needs a value`,
        );
      }
      return { name: h.name, value };
    });
    if (req.enabled && !url) {
      throw new AppError(400, "Add a URL before turning notifications on");
    }
    // The operator's own destination still mustn't receive LMSafe's credentials.
    for (const value of [url, ...headers.flatMap((h) => [h.name, h.value])]) {
      if (value && this.#hasCredential(value)) {
        throw new AppError(
          400,
          "That looks like the Hugging Face token or an LMSafe token; notifications never send those",
        );
      }
    }
    if (url && req.transport === "ntfy" && !ntfyTopic(url)) {
      throw new AppError(400, "An ntfy URL ends with the topic, e.g. https://ntfy.sh/my-topic");
    }
    const next: StoredConfig = {
      enabled: req.enabled,
      transport: req.transport,
      url,
      headers,
      events: NOTIFICATION_EVENTS.filter((e) => req.events.includes(e)),
    };
    this.#d.settings.setNotificationsJson(JSON.stringify(next));
    return this.view();
  }

  /** Send a test message with the saved settings, enabled or not, and report what happened. */
  async test(): Promise<NotificationTestResult> {
    const cfg = this.#config();
    if (!cfg.url) {
      throw new AppError(400, "Save a URL before sending a test");
    }
    const payload = this.#payload("test", {
      severity: "info",
      title: "LMSafe test notification",
      message: "Notifications from LMSafe reach this destination.",
      url: this.#link(""),
      data: {},
    });
    try {
      return { ok: true, status: await this.#send(cfg, payload) };
    } catch (error) {
      throw new AppError(
        502,
        `The test notification wasn't delivered: ${(error as Error).message}`,
      );
    }
  }

  // ------------------------------------------------------------------ events

  /** One message per scheduled check, sent only when it found something new. */
  updatesAvailable(result: { checked: number; available: Array<AvailableUpdate> }): void {
    const { available } = result;
    const fresh = available.filter((u) => u.isNew);
    if (fresh.length === 0) {
      return;
    }
    this.#emit("updates_available", () => {
      const names = available.map((u) => u.repoId);
      const listed =
        names.length > 5
          ? `${names.slice(0, 5).join(", ")} and ${names.length - 5} more`
          : names.join(", ");
      return {
        severity: "info",
        title:
          available.length === 1
            ? `Update available: ${names[0]}`
            : `Updates available for ${available.length} archives`,
        message: `New upstream revisions: ${listed}.`,
        url: this.#link("/archives"),
        data: {
          checked: result.checked,
          updates: available.slice(0, MAX_LISTED).map((u) => ({
            repoId: u.repoId,
            localSha: u.localSha,
            remoteSha: u.remoteSha,
            new: u.isNew,
          })),
          total: available.length,
        },
      };
    });
  }

  /** A job reached `done`. Only finished downloads are worth a message. */
  jobDone(job: Job): void {
    if (job.type !== "download") {
      return;
    }
    this.#emit("download_finished", () => {
      const size = formatBytes(job.totalBytes);
      const what = {
        archive: `${job.repoId} is archived (${size}).`,
        update: `${job.repoId} is updated to ${job.sha?.slice(0, 7) ?? "the latest revision"} (${size}).`,
        repair: `${job.repoId}: the re-downloaded files are in place.`,
        "add-files": `${job.repoId}: the added files are in place (${size} in total).`,
      }[job.reason ?? "archive"];
      return {
        severity: "success",
        title: `Download finished: ${job.repoId}`,
        message: `${what} Verification runs next.`,
        url: this.#link(`/archives/${job.repoId}`),
        data: {
          jobId: job.id,
          repoId: job.repoId,
          revision: job.revision,
          sha: job.sha,
          reason: job.reason,
          bytes: job.totalBytes,
          store: job.storeId ? (this.#d.storeName?.(job.storeId) ?? null) : null,
        },
      };
    });
  }

  /** A job ended in `error`. Verification failures get their own event. */
  jobFailed(job: Job, err: unknown): void {
    if (err instanceof VerificationFailedError) {
      if (err.repairing > 0) {
        return;
      } // auto-repair is re-downloading; the next verify reports
      this.#emit("verification_failed", () => {
        const bad = err.badFiles;
        const listed = bad.slice(0, 3).join(", ") + (bad.length > 3 ? ", …" : "");
        return {
          severity: "error",
          title: `Verification failed: ${job.repoId}`,
          message:
            `${bad.length} file(s) don't match their recorded hashes` +
            (job.autoRepair ? " even after an automatic re-download" : "") +
            `: ${listed}. Open the archive to re-download them.`,
          url: this.#link(`/archives/${job.repoId}`),
          data: {
            jobId: job.id,
            repoId: job.repoId,
            sha: job.sha,
            badFiles: bad.slice(0, MAX_LISTED),
            badCount: bad.length,
            repairAttempted: job.autoRepair,
          },
        };
      });
      return;
    }
    this.#emit("job_failed", () => ({
      severity: "error",
      title: `${capitalize(job.type)} failed: ${job.repoId}`,
      message: job.error ?? "The job failed.",
      url: this.#link("/jobs"),
      data: {
        jobId: job.id,
        type: job.type,
        reason: job.reason,
        repoId: job.repoId,
        error: job.error,
      },
    }));
  }

  // ---------------------------------------------------------------- delivery

  #emit(event: NotificationEvent, build: () => Content): void {
    const cfg = this.#config();
    if (!cfg.enabled || !cfg.url || !cfg.events.includes(event)) {
      return;
    }
    if (this.#closing.signal.aborted) {
      return;
    }
    if (this.#pending.size >= MAX_IN_FLIGHT) {
      this.#d.log.warn({ event }, "notification dropped: too many deliveries pending");
      return;
    }
    let payload: NotificationPayload;
    try {
      payload = this.#payload(event, build());
    } catch (error) {
      this.#d.log.error({ err: error, event }, "couldn't build notification");
      return;
    }
    const delivery = this.#deliver(cfg, payload).finally(() => this.#pending.delete(delivery));
    this.#pending.add(delivery);
  }

  async #deliver(cfg: StoredConfig, payload: NotificationPayload): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        const status = await this.#send(cfg, payload);
        this.#d.log.debug({ event: payload.event, status }, "notification sent");
        return;
      } catch (error) {
        const retryable = error instanceof DeliveryError && error.retryable;
        if (this.#closing.signal.aborted) {
          return;
        }
        if (!retryable || attempt >= ATTEMPTS) {
          this.#d.log.warn(
            { event: payload.event, attempts: attempt, err: (error as Error).message },
            "notification not delivered",
          );
          return;
        }
        try {
          await sleep(this.#retryDelayMs * 4 ** (attempt - 1), undefined, {
            signal: this.#closing.signal,
          });
        } catch {
          return; // shutting down
        }
      }
    }
  }

  /** One POST. Resolves with the HTTP status; throws a DeliveryError otherwise. */
  async #send(cfg: StoredConfig, payload: NotificationPayload): Promise<number> {
    if (!cfg.url) {
      throw new DeliveryError("no URL configured", false);
    }
    // Checked again at send time: the Hub token may have changed since the settings were saved.
    const target = normalizeUrl(cfg.url);
    const outgoing = [cfg.url, target, ...cfg.headers.flatMap((h) => [h.name, h.value])];
    if (outgoing.some((v) => this.#hasCredential(v))) {
      throw new DeliveryError("the URL or a header contains an LMSafe or Hub credential", false);
    }
    const { url, body } = buildRequest(cfg.transport, target, payload);
    const headers = new Headers();
    for (const h of cfg.headers) {
      headers.set(h.name, h.value);
    }
    headers.set("content-type", "application/json");
    headers.set("user-agent", `lmsafe/${VERSION}`);
    const signal = AbortSignal.any([AbortSignal.timeout(this.#timeoutMs), this.#closing.signal]);
    let res: Response;
    try {
      res = await this.#fetch(url, {
        method: "POST",
        headers,
        body,
        // Never follow a redirect: it would carry the operator's headers somewhere else.
        redirect: "error",
        signal,
      });
    } catch (error) {
      throw new DeliveryError(scrub(this.#describeFetchError(error), cfg), true);
    }
    if (res.ok) {
      await res.body?.cancel().catch(() => {});
      return res.status;
    }
    let detail = "";
    try {
      detail = (await readPrefix(res, 1024)).trim().replaceAll(/\s+/g, " ").slice(0, 200);
    } catch {
      // the body is only a hint
    }
    // The reason phrase and body come from the receiver, which may echo what it was sent.
    const reason = res.statusText ? ` ${res.statusText}` : "";
    throw new DeliveryError(
      scrub(
        this.#redact(
          `the destination answered ${res.status}${reason}${detail ? ` (${detail})` : ""}`,
        ),
        cfg,
      ),
      res.status >= 500 || res.status === 429,
    );
  }

  #describeFetchError(err: unknown): string {
    const e = err as Error & { cause?: { message?: string; code?: string } };
    if (e.name === "TimeoutError") {
      return `no answer within ${this.#timeoutMs / 1000}s`;
    }
    if (e.name === "AbortError") {
      return "LMSafe is shutting down";
    }
    const cause = e.cause?.message ?? e.cause?.code;
    if (cause?.includes("redirect")) {
      return "the destination redirected the request; use the final URL instead";
    }
    return this.#redact(cause ? `${e.message}: ${cause}` : e.message);
  }

  #payload(event: NotificationPayload["event"], content: Content): NotificationPayload {
    const payload: NotificationPayload = {
      version: 1,
      id: randomUUID(),
      event,
      timestamp: nowIso(),
      ...content,
    };
    // Redact each string before serializing: JSON escapes (\n, \") would otherwise sit
    // right against a token and hide it from the patterns.
    return NotificationPayload.parse(this.#redactDeep(payload));
  }

  /**
   * Whether `value` carries a credential: as written, percent-decoded, or wrapped in base64
   * (Basic auth, or a query value such as ntfy's `?auth=`, which holds a base64 header).
   */
  #hasCredential(value: string): boolean {
    // Escapes decode as bytes with invalid UTF-8 replaced, like a receiver's query parser:
    // malformed bytes never hide the valid ones around them.
    const decoded = value
      .replaceAll("+", " ")
      .replaceAll(/(%[0-9a-fA-F]{2})+/g, (run) =>
        Buffer.from(run.replaceAll("%", ""), "hex").toString("utf8"),
      );
    const candidates = [value, decoded];
    try {
      for (const v of new URL(value).searchParams.values()) {
        candidates.push(v, unbase64(v));
      }
    } catch {
      // not a URL
    }
    // Base64 is no disguise: a token used as a Basic password is still that token.
    // A snapshot: the loop appends Basic-decoded values, which need no second pass.
    for (const c of candidates.slice()) {
      const basic = /^\s*basic\s+([A-Za-z0-9+/=_-]+)\s*$/i.exec(c)?.[1];
      if (basic) {
        candidates.push(unbase64(basic));
      }
    }
    return candidates.some((v) => this.#redact(v) !== v);
  }

  /** `value` as the JSON it will be sent as, with every string redacted. */
  #redactDeep(value: unknown): Json | undefined {
    if (typeof value === "string") {
      return this.#redact(value);
    }
    if (typeof value === "number" || typeof value === "boolean" || value === null) {
      return value;
    }
    if (Array.isArray(value)) {
      // JSON.stringify writes null for array slots it cannot represent.
      return value.map((v) => this.#redactDeep(v) ?? null);
    }
    if (typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value).map(([k, v]) => [this.#redact(k), this.#redactDeep(v)]),
      );
    }
    // Functions, symbols and undefined have no JSON form; serializing drops them.
    return undefined;
  }

  /** Strip anything that looks like a credential from outgoing text. */
  #redact(text: string): string {
    let out = text;
    for (const secret of this.#d.secrets()) {
      if (secret && secret.length >= 8) {
        out = out.split(secret).join("[redacted]");
      }
    }
    return out
      .replaceAll(/hf_[A-Za-z0-9]{10,}/g, "[redacted]")
      .replaceAll(/lmsafe_[A-Za-z0-9_-]{10,}/g, "[redacted]");
  }

  #link(path: string): string | null {
    return this.#d.publicUrl ? `${this.#d.publicUrl}${path}` : null;
  }

  /** Resolves once every delivery started so far has finished (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.#pending.size) {
      await Promise.allSettled(this.#pending);
    }
  }

  /** Abort pending deliveries; nothing new is sent afterwards. */
  async close(): Promise<void> {
    this.#closing.abort();
    await this.idle();
  }
}

function unbase64(v: string): string {
  return /^[A-Za-z0-9+/=_-]{8,}$/.test(v) ? Buffer.from(v, "base64").toString("utf8") : "";
}

/** The URL as fetch will send it; unparsable input is left for validation to reject. */
function normalizeUrl(raw: string): string {
  try {
    return new URL(raw).href;
  } catch {
    return raw;
  }
}

function originOf(raw: string): string | null {
  try {
    return new URL(raw).origin;
  } catch {
    return null;
  }
}

function hasUserinfo(raw: string): boolean {
  try {
    const u = new URL(raw);
    return Boolean(u.username || u.password);
  } catch {
    return false;
  }
}

/**
 * Remove the destination's own secrets (URL path and query, header values) from a
 * diagnostic: error text and receiver bodies can echo them, and these reach the log.
 */
function scrub(text: string, cfg: StoredConfig): string {
  const secrets: Array<string> = cfg.headers.map((h) => h.value);
  if (cfg.url) {
    secrets.push(cfg.url);
    try {
      const u = new URL(cfg.url);
      secrets.push(`${u.pathname}${u.search}`, u.pathname, u.search.slice(1));
    } catch {
      // nothing more to strip
    }
  }
  let out = text;
  for (const s of secrets
    .filter((v) => v.length >= 4 && v !== "/")
    .sort((a, b) => b.length - a.length)) {
    out = out.split(s).join("[redacted]");
  }
  return out;
}

/** At most `limit` bytes of the body, then the rest is discarded unread. */
async function readPrefix(res: Response, limit: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) {
    return "";
  }
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      chunks.push(value);
      size += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, limit).toString("utf8");
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** The topic is the URL's last path segment: https://ntfy.sh/my-topic. */
function ntfyTopic(raw: string): string | null {
  try {
    const segments = new URL(raw).pathname.split("/").filter(Boolean);
    return segments.at(-1) ?? null;
  } catch {
    return null;
  }
}

const APPRISE_TYPE: Record<NotificationSeverity, string> = {
  info: "info",
  success: "success",
  warning: "warning",
  error: "failure",
};

const NTFY_TAGS: Record<NotificationPayload["event"], string> = {
  updates_available: "arrows_counterclockwise",
  download_finished: "white_check_mark",
  job_failed: "x",
  verification_failed: "warning",
  test: "bell",
};

/** Where a notification goes and the JSON body sent there. */
export interface OutgoingRequest {
  url: string;
  body: string;
}

/** Shape the message for the destination. Every transport sends JSON. */
export function buildRequest(
  transport: z.infer<typeof NotificationTransport>,
  rawUrl: string,
  p: NotificationPayload,
): OutgoingRequest {
  switch (transport) {
    case "webhook":
      return { url: rawUrl, body: JSON.stringify(p) };
    case "ntfy": {
      // JSON publishing goes to the server root with the topic in the body, which keeps
      // titles out of HTTP headers (no encoding trouble). A query string (?auth=) is kept.
      const u = new URL(rawUrl);
      const segments = u.pathname.split("/").filter(Boolean);
      const topic = segments.pop();
      u.pathname = `/${segments.join("/")}`;
      return {
        url: u.toString(),
        body: JSON.stringify({
          topic,
          title: p.title,
          message: p.message,
          tags: [NTFY_TAGS[p.event]],
          priority: p.severity === "error" || p.severity === "warning" ? 4 : 3,
          ...(p.url ? { click: p.url } : null),
        }),
      };
    }
    case "apprise":
      return {
        url: rawUrl,
        body: JSON.stringify({
          title: p.title,
          body: p.url ? `${p.message}\n${p.url}` : p.message,
          type: APPRISE_TYPE[p.severity],
          format: "text",
        }),
      };
  }
}
