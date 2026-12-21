import type { Json } from "./json.ts";
/**
 * Typed client for the LMSafe HTTP API. The web app is the only client; it
 * runs same-origin and authenticates with the session cookie. (Programs use the
 * MCP endpoint at `/mcp`, signing in through OAuth or with an API token.)
 *
 * Every request carries `X-LMSafe-Request: 1`. Browsers cannot add a custom header
 * to a cross-origin request without a CORS preflight (which the server never
 * grants), so the server uses it as the CSRF guard for cookie-authenticated calls.
 */
import type {
  AdoptRequest,
  AdoptResult,
  ApiToken,
  ApiTokenCreated,
  ApiTokenCreateRequest,
  Archive,
  ArchiveRequest,
  ArchiveStatus,
  Bandwidth,
  BandwidthSchedule,
  FilesResponse,
  HubDatasetDetail,
  HubDatasetsPage,
  HubDatasetsQuery,
  HubModelDetail,
  HubModelsPage,
  HubModelsQuery,
  Job,
  Me,
  NotificationSettings,
  NotificationSettingsRequest,
  NotificationTestResult,
  OAuthDecisionRequest,
  OAuthRequest,
  Settings,
  Store,
  StoreImportResult,
  Summary,
  UpdateCheck,
  UpdateDiff,
} from "./schemas.ts";
import { ApiErrorBody } from "./schemas.ts";

export const CSRF_HEADER = "X-LMSafe-Request";

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export interface ClientOptions {
  /** Server origin, e.g. "https://models.example.com". Empty string = same origin. */
  baseUrl?: string;
  fetch?: typeof fetch;
}

type Query = Record<string, string | number | boolean | undefined | null>;

/** The JSON body, or for a reply that is not JSON (a proxy's error page) its start as `error`. */
function parseBody(text: string): Json {
  try {
    return JSON.parse(text);
  } catch {
    return { error: text.slice(0, 300) };
  }
}

const ErrorReply = ApiErrorBody.partial();

function qs(query?: Query): string {
  if (!query) {
    return "";
  }
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== "") {
      params.set(k, String(v));
    }
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

export function createApiClient(options: ClientOptions = {}) {
  const base = (options.baseUrl ?? "").replace(/\/+$/, "");
  const doFetch = options.fetch ?? globalThis.fetch.bind(globalThis);

  async function request<T>(
    method: string,
    path: string,
    init: { query?: Query; body?: unknown } = {},
  ): Promise<T> {
    const res = await doFetch(`${base}${path}${qs(init.query)}`, {
      method,
      headers: {
        [CSRF_HEADER]: "1",
        Accept: "application/json",
        ...(init.body === undefined ? null : { "Content-Type": "application/json" }),
      },
      credentials: "same-origin",
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const text = await res.text();
    const data = text ? parseBody(text) : null;
    if (!res.ok) {
      const body = ErrorReply.safeParse(data).data;
      throw new ApiError(res.status, body?.error ?? `HTTP ${res.status}`, body?.code);
    }
    return data as T;
  }

  const get = <T>(path: string, query?: Query) => request<T>("GET", path, { query });
  const post = <T>(path: string, body?: unknown) => request<T>("POST", path, { body: body ?? {} });

  return {
    request,
    ping: () => get<{ ok: true; version: string }>("/api/ping"),

    auth: {
      me: () => get<Me>("/api/auth/me"),
      /** Password sign-in; only available when a password is configured. */
      login: (password: string) => post<Me>("/api/auth/login", { password }),
      /** First run only: create the admin password and sign in with it. */
      setupPassword: (password: string) => post<Me>("/api/auth/setup", { password }),
      /** Ends the session. `logoutUrl` is the IdP end-session URL to visit next, if any. */
      logout: () => post<{ ok: true; logoutUrl: string | null }>("/api/auth/logout"),
      /** Full-page navigation target that starts the OIDC login flow. */
      oidcLoginUrl: (returnTo = "/") =>
        `${base}/api/auth/oidc/login?returnTo=${encodeURIComponent(returnTo)}`,
    },

    summary: () => get<Summary>("/api/summary"),

    hub: {
      /** Browse/search the Hub like huggingface.co/models (filtered, sorted, paginated). */
      models: (query: HubModelsQuery = {}) => get<HubModelsPage>("/api/hub/models", { ...query }),
      /** Image URL for an author's avatar (redirects to the Hub CDN; 404 when there is none). */
      avatarUrl: (author: string) => `${base}/api/hub/avatar?author=${encodeURIComponent(author)}`,
      /** Everything the model page needs: metadata, files, and the rendered card source. */
      model: (repoId: string) => get<HubModelDetail>("/api/hub/model", { repoId }),
      /** Browse/search datasets like huggingface.co/datasets. */
      datasets: (query: HubDatasetsQuery = {}) =>
        get<HubDatasetsPage>("/api/hub/datasets", { ...query }),
      /** Everything the dataset page needs. `repoId` is "datasets/owner/name". */
      dataset: (repoId: string) => get<HubDatasetDetail>("/api/hub/dataset", { repoId }),
    },

    files: (repoId: string, revision?: string) =>
      get<FilesResponse>("/api/files", { repoId, revision }),

    archives: {
      list: () => get<{ archives: Array<Archive> }>("/api/archives"),
      status: (repoId: string) => get<ArchiveStatus>("/api/archives/status", { repoId }),
      create: (req: ArchiveRequest) => post<{ job: Job }>("/api/archives", req),
      remove: (repoId: string) =>
        request<{ ok: true }>("DELETE", "/api/archives", { query: { repoId } }),
      check: (repoId: string) => post<UpdateCheck>("/api/archives/check", { repoId }),
      checkAll: () => post<{ checked: number; updates: number }>("/api/archives/check-all"),
      diff: (repoId: string) => get<UpdateDiff>("/api/archives/diff", { repoId }),
      update: (repoId: string, mode: "changed" | "all") =>
        post<{ job: Job }>("/api/archives/update", { repoId, mode }),
      /** Drop an uncommitted update's staged files; the archive stays at its commit. */
      discardUpdate: (repoId: string) =>
        request<{ archive: Archive }>("DELETE", "/api/archives/update", { query: { repoId } }),
      verify: (repoId: string) => post<{ job: Job }>("/api/archives/verify", { repoId }),
      repair: (repoId: string, paths?: Array<string>) =>
        post<{ job: Job }>("/api/archives/repair", { repoId, paths }),
      move: (repoId: string, storeId: string) =>
        post<{ job: Job }>("/api/archives/move", { repoId, storeId }),
      addFiles: (repoId: string, paths: Array<string>) =>
        post<{ job: Job }>("/api/archives/files", { repoId, paths }),
      removeFiles: (repoId: string, paths: Array<string>) =>
        request<{ archive: Archive }>("DELETE", "/api/archives/files", {
          body: { repoId, paths },
        }),
    },

    jobs: {
      list: (scope: "active" | "all" = "all") => get<{ jobs: Array<Job> }>("/api/jobs", { scope }),
      get: (id: string) => get<{ job: Job }>(`/api/jobs/${encodeURIComponent(id)}`),
      pause: (id: string) => post<{ job: Job }>(`/api/jobs/${encodeURIComponent(id)}/pause`),
      resume: (id: string) => post<{ job: Job }>(`/api/jobs/${encodeURIComponent(id)}/resume`),
      runNow: (id: string) => post<{ job: Job }>(`/api/jobs/${encodeURIComponent(id)}/run-now`),
      retry: (id: string) => post<{ job: Job }>(`/api/jobs/${encodeURIComponent(id)}/retry`),
      cancel: (id: string) => post<{ job: Job }>(`/api/jobs/${encodeURIComponent(id)}/cancel`),
      setFiles: (id: string, files: Array<string>) =>
        request<{ job: Job }>("PUT", `/api/jobs/${encodeURIComponent(id)}/files`, {
          body: { files },
        }),
      clearFinished: () => request<{ removed: number }>("DELETE", "/api/jobs/finished"),
    },

    stores: {
      list: () => get<{ stores: Array<Store> }>("/api/stores"),
      create: (name: string, path: string) => post<{ store: Store }>("/api/stores", { name, path }),
      importScan: (id: string) =>
        post<StoreImportResult>(`/api/stores/${encodeURIComponent(id)}/import`),
      adopt: (id: string, req: AdoptRequest) =>
        post<AdoptResult>(`/api/stores/${encodeURIComponent(id)}/adopt`, req),
      makeDefault: (id: string) =>
        post<{ ok: true }>(`/api/stores/${encodeURIComponent(id)}/default`),
      remove: (id: string) =>
        request<{ ok: true }>("DELETE", `/api/stores/${encodeURIComponent(id)}`),
    },

    tokens: {
      list: () => get<{ tokens: Array<ApiToken> }>("/api/tokens"),
      /** The response carries the secret; it is never shown again. */
      create: (req: ApiTokenCreateRequest) => post<ApiTokenCreated>("/api/tokens", req),
      revoke: (id: string) =>
        request<{ ok: true }>("DELETE", `/api/tokens/${encodeURIComponent(id)}`),
    },

    oauth: {
      /** A pending MCP client sign-in, for the consent screen. */
      request: (id: string) => get<OAuthRequest>(`/api/oauth/requests/${encodeURIComponent(id)}`),
      /** Approve or deny it; the browser then goes to `redirectTo` (back to the client). */
      decide: (id: string, decision: OAuthDecisionRequest) =>
        post<{ redirectTo: string }>(`/api/oauth/requests/${encodeURIComponent(id)}`, decision),
    },

    bandwidth: {
      /** The schedule and the limit in force right now. */
      get: () => get<Bandwidth>("/api/bandwidth"),
      /** Save a schedule (applied to running downloads at once), or null to drop the saved one. */
      set: (schedule: BandwidthSchedule | null) =>
        request<Bandwidth>("PUT", "/api/bandwidth", { body: { schedule } }),
    },

    settings: {
      get: () => get<Settings>("/api/settings"),
      setHfToken: (token: string | null) =>
        request<Settings>("PUT", "/api/settings/hf-token", { body: { token } }),
      /** GPU memory for the fit marks on model pages; null clears it. */
      setVram: (vramBytes: number | null) =>
        request<Settings>("PUT", "/api/settings/vram", { body: { vramBytes } }),
      /** Change the admin password created on first run (not one set in the environment). */
      changePassword: (current: string, password: string) =>
        request<{ ok: true }>("PUT", "/api/settings/password", { body: { current, password } }),
      notifications: {
        get: () => get<NotificationSettings>("/api/settings/notifications"),
        update: (req: NotificationSettingsRequest) =>
          request<NotificationSettings>("PUT", "/api/settings/notifications", { body: req }),
        /** Send a test message with the saved settings (even when notifications are off). */
        test: () => post<NotificationTestResult>("/api/settings/notifications/test"),
      },
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
