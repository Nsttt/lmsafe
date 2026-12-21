/**
 * Thin client for the Hugging Face Hub REST API. Only the endpoints the
 * archiver needs: model and dataset search, repo metadata with per-file blob
 * info, and file resolve URLs. `endpoint` follows HF_ENDPOINT so tests (and
 * mirrors) can point it elsewhere.
 *
 * Repo ids are ours: "owner/name" for models, "datasets/owner/name" for
 * datasets. The Hub API takes the bare id under /api/models or /api/datasets,
 * while file URLs keep the prefix (huggingface.co/datasets/…/resolve/…).
 */
import type {
  HubDataset,
  HubDatasetDetail,
  HubDatasetsPage,
  HubModel,
  HubModelDetail,
  HubModelsPage,
  HubSort,
} from "@lmsafe/shared";
import {
  type Architecture,
  bareRepoId,
  DATASET_SIZES,
  estimateMemory,
  isSafeRepoPath,
  isValidRepoId,
  parseArchitecture,
  repoType,
  toRepoId,
} from "@lmsafe/shared";
import { z } from "zod";

export class HubError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "HubError";
    this.status = status;
  }
}

/** One file in a repo revision, with the hash the Hub expects for it. */
export interface RepoFile {
  path: string;
  size: number;
  lfs: boolean;
  /** sha256 for LFS files, the git blob sha1 for regular files. */
  rhash: string | null;
}

export interface RepoInfo {
  /**
   * Canonical repo id (legacy ids like "gpt2" resolve to "openai-community/gpt2");
   * datasets keep their "datasets/" prefix.
   */
  id: string;
  sha: string;
  pipelineTag: string | null;
  libraryName: string | null;
  gated: boolean;
  files: Array<RepoFile>;
}

const Gated = z.union([z.boolean(), z.string()]).optional();

const ListItem = z.object({
  id: z.string(),
  author: z.string().optional(),
  downloads: z.number().optional(),
  likes: z.number().optional(),
  trendingScore: z.number().optional(),
  lastModified: z.string().optional(),
  createdAt: z.string().optional(),
  pipeline_tag: z.string().optional(),
  library_name: z.string().optional(),
  gated: Gated,
  private: z.boolean().optional(),
  safetensors: z
    .object({
      total: z.number().optional(),
      /** Element count per dtype, e.g. { BF16: 8030261248 }. */
      parameters: z.record(z.string(), z.number()).optional(),
    })
    .optional(),
});

const DetailItem = ListItem.extend({
  sha: z.string(),
  /** GGUF metadata the Hub reads from a repo's .gguf files. */
  gguf: z
    .object({ total: z.number().optional(), context_length: z.number().optional() })
    .passthrough()
    .optional(),
  tags: z.array(z.string()).default([]),
  cardData: z
    .object({
      license: z.union([z.string(), z.array(z.string())]).optional(),
      base_model: z.union([z.string(), z.array(z.string())]).optional(),
    })
    .passthrough()
    .optional(),
});

const LIST_FIELDS = [
  "author",
  "downloads",
  "likes",
  "trendingScore",
  "lastModified",
  "createdAt",
  "pipeline_tag",
  "library_name",
  "gated",
  "private",
  "safetensors",
] as const;

const SORT_FIELD: Record<HubSort, string> = {
  trending: "trendingScore",
  downloads: "downloads",
  likes: "likes",
  updated: "lastModified",
  created: "createdAt",
};

const DATASET_LIST_FIELDS = [
  "author",
  "downloads",
  "likes",
  "trendingScore",
  "lastModified",
  "createdAt",
  "gated",
  "private",
  "tags",
  "mainSize",
] as const;

const DatasetListItem = z.object({
  id: z.string(),
  author: z.string().optional(),
  downloads: z.number().optional(),
  likes: z.number().optional(),
  trendingScore: z.number().optional(),
  lastModified: z.string().optional(),
  createdAt: z.string().optional(),
  gated: Gated,
  private: z.boolean().optional(),
  tags: z.array(z.string()).default([]),
  mainSize: z.number().optional(),
});

const DatasetDetailItem = DatasetListItem.extend({
  sha: z.string(),
  cardData: z
    .object({
      license: z.union([z.string(), z.array(z.string())]).optional(),
      pretty_name: z.string().optional(),
    })
    .passthrough()
    .optional(),
});

/** Values of the "prefix:value" tags the Hub puts on datasets. */
const tagValues = (tags: Array<string>, prefix: string) =>
  tags.flatMap((t) => (t.startsWith(`${prefix}:`) ? [t.slice(prefix.length + 1)] : []));

const SIZE_RANK = new Map(DATASET_SIZES.map((f, i) => [f.id, i]));
const sizeRank = (s: string) => SIZE_RANK.get(s) ?? -1;

/** The largest row-count bucket tagged (datasets with several configs list one each). */
function largestSizeCategory(tags: Array<string>): string | null {
  return tagValues(tags, "size_categories").reduce<string | null>(
    (best, s) => (best === null || sizeRank(s) > sizeRank(best) ? s : best),
    null,
  );
}

function toHubDataset(d: z.infer<typeof DatasetListItem>): HubDataset {
  return {
    id: toRepoId("dataset", d.id),
    author: d.author ?? (d.id.includes("/") ? d.id.split("/")[0]! : null),
    downloads: d.downloads ?? 0,
    likes: d.likes ?? 0,
    trendingScore: d.trendingScore ?? null,
    lastModified: d.lastModified ?? null,
    createdAt: d.createdAt ?? null,
    tasks: tagValues(d.tags, "task_categories"),
    modalities: tagValues(d.tags, "modality"),
    formats: tagValues(d.tags, "format"),
    sizeCategory: largestSizeCategory(d.tags),
    sizeBytes: d.mainSize ?? null,
    gated: isGated(d.gated),
    private: d.private ?? false,
  };
}

const MAX_CARD_BYTES = 512 * 1024;
/** config.json is a few KB; anything far larger is not one we should parse. */
const MAX_CONFIG_BYTES = 256 * 1024;

function toHubModel(m: z.infer<typeof ListItem>): HubModel {
  return {
    id: m.id,
    author: m.author ?? (m.id.includes("/") ? m.id.split("/")[0]! : null),
    downloads: m.downloads ?? 0,
    likes: m.likes ?? 0,
    trendingScore: m.trendingScore ?? null,
    lastModified: m.lastModified ?? null,
    createdAt: m.createdAt ?? null,
    pipelineTag: m.pipeline_tag ?? null,
    libraryName: m.library_name ?? null,
    parameters: m.safetensors?.total ?? null,
    gated: isGated(m.gated),
    private: m.private ?? false,
  };
}

const asList = (v: string | Array<string> | undefined) =>
  v == null ? [] : Array.isArray(v) ? v : [v];

/** Strip a leading YAML front matter block from a model card. */
export function stripFrontMatter(md: string): string {
  const m = /^\uFEFF?---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(md);
  return m ? md.slice(m[0].length) : md;
}

export interface DatasetsQuery {
  q?: string;
  task?: string;
  modality?: string;
  format?: string;
  size?: string;
  author?: string;
  sort: HubSort;
  cursor?: string;
  limit: number;
}

export interface ModelsQuery {
  q?: string;
  task?: string;
  library?: string;
  author?: string;
  sort: HubSort;
  cursor?: string;
  limit: number;
}

const Sibling = z.object({
  rfilename: z.string(),
  size: z.number().optional(),
  blobId: z.string().optional(),
  lfs: z.object({ sha256: z.string(), size: z.number().optional() }).optional(),
});

const ModelInfo = z.object({
  id: z.string(),
  sha: z.string(),
  pipeline_tag: z.string().optional(),
  library_name: z.string().optional(),
  gated: Gated,
  siblings: z.array(Sibling).default([]),
});

const WhoAmI = z.object({ name: z.string() });

const isGated = (g: boolean | string | undefined) => g !== undefined && g !== false;

/** Pull the `cursor` of the rel="next" URL out of a Link header. */
export function nextCursor(link: string | null): string | null {
  if (!link) {
    return null;
  }
  for (const part of link.split(",")) {
    const m = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part);
    if (m) {
      try {
        return new URL(m[1]!).searchParams.get("cursor");
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** API base for a repo: "/api/models/owner/name" or "/api/datasets/owner/name". */
function repoApi(repoId: string): string {
  return `/api/${repoType(repoId) === "dataset" ? "datasets" : "models"}/${bareRepoId(repoId)}`;
}

function encodePath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

export interface HubClientOptions {
  endpoint: string;
  /** Called per request so a token changed in Settings applies immediately. */
  getToken: () => string | null;
  fetch?: typeof fetch;
  userAgent?: string;
}

export class HubClient {
  readonly endpoint: string;
  readonly #getToken: () => string | null;
  readonly #fetch: typeof fetch;
  readonly #userAgent: string;

  constructor(options: HubClientOptions) {
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.#getToken = options.getToken;
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#userAgent = options.userAgent ?? "lmsafe";
  }

  /** Headers for a request to the Hub itself. Never sent to CDN redirect targets. */
  authHeaders() {
    const token = this.#getToken();
    return {
      "User-Agent": this.#userAgent,
      ...(token ? { Authorization: `Bearer ${token}` } : null),
    };
  }

  /** A Hub API response, parsed by `schema`. */
  async #json<T>(path: string, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
    return schema.parse(await (await this.#request(path, signal)).json());
  }

  async #request(path: string, signal?: AbortSignal): Promise<Response> {
    const res = await this.#fetch(`${this.endpoint}${path}`, {
      headers: { ...this.authHeaders(), Accept: "application/json" },
      signal: signal ?? AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      let detail = "";
      try {
        const body = (await res.json()) as { error?: string };
        detail = body.error ?? "";
      } catch {
        // non-JSON error body
      }
      if (res.status === 401 || res.status === 404) {
        throw new HubError(
          404,
          "Repository not found, or it is private/gated and needs an HF token with access",
        );
      }
      if (res.status === 403) {
        throw new HubError(
          403,
          detail || "Access denied: accept the repository's terms on the Hub first",
        );
      }
      if (res.status === 429) {
        throw new HubError(429, "Rate limited by the Hub; try again shortly");
      }
      throw new HubError(502, `Hub request failed (${res.status})${detail ? `: ${detail}` : ""}`);
    }
    return res;
  }

  /** Browse/search models like huggingface.co/models. */
  async models(query: ModelsQuery): Promise<HubModelsPage> {
    const params = new URLSearchParams({
      sort: SORT_FIELD[query.sort],
      direction: "-1",
      limit: String(query.limit),
    });
    if (query.q?.trim()) {
      params.set("search", query.q.trim());
    }
    if (query.task) {
      params.set("pipeline_tag", query.task);
    }
    if (query.library) {
      params.set("library", query.library);
    }
    if (query.author) {
      params.set("author", query.author);
    }
    if (query.cursor) {
      params.set("cursor", query.cursor);
    }
    for (const field of LIST_FIELDS) {
      params.append("expand[]", field);
    }
    const res = await this.#request(`/api/models?${params}`);
    const models = z
      .array(ListItem)
      .parse(await res.json())
      .map(toHubModel);
    return { models, nextCursor: nextCursor(res.headers.get("link")) };
  }

  /** Everything a model page shows: metadata, files and the model card. */
  async model(repoId: string): Promise<HubModelDetail> {
    const params = new URLSearchParams();
    for (const field of [...LIST_FIELDS, "sha", "tags", "cardData", "gguf"]) {
      params.append("expand[]", field);
    }
    const [detail, info] = await Promise.all([
      this.#json(`/api/models/${repoId}?${params}`, DetailItem),
      this.repoInfo(repoId, "main"),
    ]);
    const hasReadme = info.files.some((f) => f.path === "README.md");
    const [card, architecture] = await Promise.all([
      hasReadme ? this.#card(info.id, info.sha).catch(() => null) : null,
      this.#architecture(info, detail.tags),
    ]);
    const tags = detail.tags.filter((t) => !t.startsWith("region:") && !t.startsWith("deploy:"));
    const hub = toHubModel(detail);
    return {
      ...hub,
      parameters: hub.parameters ?? detail.gguf?.total ?? null,
      id: info.id,
      sha: info.sha,
      tags,
      license:
        asList(detail.cardData?.license)[0] ??
        tags.find((t) => t.startsWith("license:"))?.slice(8) ??
        null,
      baseModels: asList(detail.cardData?.base_model),
      totalBytes: info.files.reduce((n, f) => n + f.size, 0),
      files: info.files.map((f) => ({ path: f.path, size: f.size, lfs: f.lfs })),
      card,
      cardBaseUrl: `${this.endpoint}/${info.id}/resolve/${info.sha}/`,
      hubUrl: `${this.endpoint}/${info.id}`,
      memory: estimateMemory({
        parametersByDtype: detail.safetensors?.parameters ?? null,
        files: info.files,
        architecture,
        ggufContextTokens: detail.gguf?.context_length ?? null,
      }),
    };
  }

  /**
   * Layer and head counts for the KV cache estimate: this repo's config.json,
   * or, for a quantization without one (most GGUF repos), the config of the
   * model it was quantized from, which shares its architecture. Null when
   * neither is readable; the estimate then reports the KV cache as unknown.
   */
  async #architecture(
    info: RepoInfo,
    tags: Array<string>,
  ): Promise<(Architecture & { source: "repo" | "base-model"; repoId: string }) | null> {
    if (info.files.some((f) => f.path === "config.json")) {
      const arch = await this.#configArchitecture(info.id, info.sha);
      if (arch) {
        return { ...arch, source: "repo", repoId: info.id };
      }
    }
    const QUANTIZED = "base_model:quantized:";
    const base = tags.find((t) => t.startsWith(QUANTIZED))?.slice(QUANTIZED.length);
    if (!base || !isValidRepoId(base) || repoType(base) !== "model") {
      return null;
    }
    const arch = await this.#configArchitecture(base, "main");
    return arch ? { ...arch, source: "base-model", repoId: base } : null;
  }

  /**
   * The architecture in a repo's config.json, or null when the file is missing,
   * too large, not JSON or not a supported layout. Redirects are followed only
   * within the Hub (a renamed repo), so the token never reaches another origin.
   */
  async #configArchitecture(repoId: string, revision: string): Promise<Architecture | null> {
    try {
      let url = this.resolveUrl(repoId, revision, "config.json");
      let res: Response | null = null;
      for (let hop = 0; hop < 3; hop++) {
        res = await this.#fetch(url, {
          headers: this.authHeaders(),
          redirect: "manual",
          signal: AbortSignal.timeout(15_000),
        });
        const location = res.status >= 300 && res.status < 400 && res.headers.get("location");
        if (!location) {
          break;
        }
        await res.body?.cancel();
        const next = new URL(location, url);
        if (next.origin !== new URL(this.endpoint).origin) {
          return null;
        }
        url = next.href;
        res = null;
      }
      if (!res?.ok) {
        return null;
      }
      const declared = Number(res.headers.get("content-length"));
      if (declared > MAX_CONFIG_BYTES) {
        await res.body?.cancel();
        return null;
      }
      const text = await res.text();
      return text.length > MAX_CONFIG_BYTES ? null : parseArchitecture(JSON.parse(text));
    } catch {
      return null;
    }
  }

  /** Browse/search datasets like huggingface.co/datasets. */
  async datasets(query: DatasetsQuery): Promise<HubDatasetsPage> {
    const params = new URLSearchParams({
      sort: SORT_FIELD[query.sort],
      direction: "-1",
      limit: String(query.limit),
    });
    if (query.q?.trim()) {
      params.set("search", query.q.trim());
    }
    if (query.task) {
      params.append("filter", `task_categories:${query.task}`);
    }
    if (query.modality) {
      params.append("filter", `modality:${query.modality}`);
    }
    if (query.format) {
      params.append("filter", `format:${query.format}`);
    }
    if (query.size) {
      params.append("filter", `size_categories:${query.size}`);
    }
    if (query.author) {
      params.set("author", query.author);
    }
    if (query.cursor) {
      params.set("cursor", query.cursor);
    }
    for (const field of DATASET_LIST_FIELDS) {
      params.append("expand[]", field);
    }
    const res = await this.#request(`/api/datasets?${params}`);
    const datasets = z
      .array(DatasetListItem)
      .parse(await res.json())
      .map(toHubDataset);
    return { datasets, nextCursor: nextCursor(res.headers.get("link")) };
  }

  /** Everything a dataset page shows. `repoId` is "datasets/owner/name". */
  async dataset(repoId: string): Promise<HubDatasetDetail> {
    const params = new URLSearchParams();
    for (const field of [...DATASET_LIST_FIELDS, "sha", "cardData"]) {
      params.append("expand[]", field);
    }
    const [detail, info] = await Promise.all([
      this.#json(`${repoApi(repoId)}?${params}`, DatasetDetailItem),
      this.repoInfo(repoId, "main"),
    ]);
    const hasReadme = info.files.some((f) => f.path === "README.md");
    const card = hasReadme ? await this.#card(info.id, info.sha).catch(() => null) : null;
    const tags = detail.tags.filter((t) => !t.startsWith("region:"));
    return {
      ...toHubDataset(detail),
      id: info.id,
      sha: info.sha,
      tags,
      license: asList(detail.cardData?.license)[0] ?? tagValues(tags, "license")[0] ?? null,
      prettyName: detail.cardData?.pretty_name?.trim() || null,
      totalBytes: info.files.reduce((n, f) => n + f.size, 0),
      files: info.files.map((f) => ({ path: f.path, size: f.size, lfs: f.lfs })),
      card,
      cardBaseUrl: `${this.endpoint}/${info.id}/resolve/${info.sha}/`,
      hubUrl: `${this.endpoint}/${info.id}`,
    };
  }

  async #card(repoId: string, sha: string): Promise<string | null> {
    const res = await this.#fetch(this.resolveUrl(repoId, sha, "README.md"), {
      headers: this.authHeaders(),
      redirect: "follow",
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      return null;
    }
    const text = await res.text();
    return stripFrontMatter(text.length > MAX_CARD_BYTES ? text.slice(0, MAX_CARD_BYTES) : text);
  }

  /** Metadata for a model or dataset revision, including every file's size and expected hash. */
  async repoInfo(repoId: string, revision = "main"): Promise<RepoInfo> {
    const info = await this.#json(
      `${repoApi(repoId)}/revision/${encodeURIComponent(revision)}?blobs=true`,
      ModelInfo,
    );
    const files: Array<RepoFile> = [];
    for (const s of info.siblings) {
      // Never trust a path we will join onto the filesystem.
      if (!isSafeRepoPath(s.rfilename)) {
        continue;
      }
      files.push({
        path: s.rfilename,
        size: s.lfs?.size ?? s.size ?? 0,
        lfs: Boolean(s.lfs),
        rhash: s.lfs?.sha256 ?? s.blobId ?? null,
      });
    }
    files.sort((a, b) => a.path.localeCompare(b.path));
    return {
      id: toRepoId(repoType(repoId), info.id),
      sha: info.sha,
      pipelineTag: info.pipeline_tag ?? null,
      libraryName: info.library_name ?? null,
      gated: isGated(info.gated),
      files,
    };
  }

  /** Current commit sha of a revision (cheap: no file list). */
  async remoteSha(repoId: string, revision = "main"): Promise<string> {
    const data = await this.#json(
      `${repoApi(repoId)}/revision/${encodeURIComponent(revision)}?expand[]=sha`,
      z.object({ sha: z.string() }),
    );
    return data.sha;
  }

  /**
   * Check a token with the Hub before it is saved. Resolves to the account name;
   * rejects with a 400 HubError when the Hub refuses the token.
   */
  async verifyToken(token: string): Promise<string> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.endpoint}/api/whoami-v2`, {
        headers: {
          "User-Agent": this.#userAgent,
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
        },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new HubError(
        502,
        `Could not reach the Hub to check the token: ${(error as Error).message}`,
      );
    }
    if (res.status === 401 || res.status === 403) {
      throw new HubError(
        400,
        "Hugging Face rejected this token. Check that it was copied whole and has not been revoked.",
      );
    }
    if (!res.ok) {
      throw new HubError(502, `The Hub could not check the token (HTTP ${res.status})`);
    }
    return WhoAmI.parse(await res.json()).name;
  }

  /**
   * Avatar image URL for an author (organisation or user), as huggingface.co
   * shows next to each model. Null when the author has none or doesn't exist.
   */
  async avatarUrl(author: string): Promise<string | null> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(author)) {
      return null;
    }
    for (const kind of ["organizations", "users"] as const) {
      const res = await this.#fetch(
        `${this.endpoint}/api/${kind}/${encodeURIComponent(author)}/avatar`,
        {
          headers: { ...this.authHeaders(), Accept: "application/json" },
          signal: AbortSignal.timeout(10_000),
        },
      );
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        continue;
      }
      const data = z.object({ avatarUrl: z.string() }).safeParse(await res.json());
      if (!data.success) {
        continue;
      }
      // Only ever hand the browser an https image URL.
      try {
        if (new URL(data.data.avatarUrl).protocol === "https:") {
          return data.data.avatarUrl;
        }
      } catch {
        // malformed URL from the Hub: treat as no avatar
      }
    }
    return null;
  }

  /** Account name for the current token, or null if there is no usable token. */
  async whoami(): Promise<string | null> {
    if (!this.#getToken()) {
      return null;
    }
    try {
      return (await this.#json("/api/whoami-v2", WhoAmI)).name;
    } catch {
      return null;
    }
  }

  /** The resolve URL for a file at an exact commit (datasets resolve under /datasets/…). */
  resolveUrl(repoId: string, sha: string, path: string): string {
    return `${this.endpoint}/${repoId}/resolve/${sha}/${encodePath(path)}`;
  }

  get fetch(): typeof fetch {
    return this.#fetch;
  }
}
