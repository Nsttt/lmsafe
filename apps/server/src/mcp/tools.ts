/**
 * The LMSafe MCP server: the archiver's operations as tools an agent can call.
 *
 * Tools call the same services as the HTTP API, so a tool and the matching
 * button in the web app behave identically (dedup, space checks, job lanes).
 * A read-only token only gets the tools that look; the rest are not even listed.
 */
import {
  BandwidthSchedule,
  DATASET_FORMATS,
  DATASET_MODALITIES,
  DATASET_SIZES,
  DATASET_TASKS,
  HubDatasetsQuery,
  HubModelsQuery,
  HubSort,
  isValidRepoId,
  LIBRARIES,
  type MemoryEstimate,
  type MemoryFigure,
  memoryFit,
  OVERHEAD_RATIO,
  repoType,
  TASK_GROUPS,
} from "@lmsafe/shared";
import { type CallToolResult, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { AppContext } from "../context.ts";
import { UnsafePathError } from "../fs/archive-dir.ts";
import { describeError } from "../fs/errors.ts";
import { HubError } from "../hub/client.ts";
import type { Job } from "../jobs/job.ts";
import { JobConflictError } from "../jobs/manager.ts";
import { AppError } from "../services/errors.ts";
import { settingsView, updateHfToken } from "../services/settings-view.ts";
import { VERSION } from "../version.ts";

/** Files listed inline by `get_repo`; `list_files` pages through the rest. */
const REPO_FILES_INLINE = 200;

/** The memory estimate with a fit verdict on each figure, when the operator set their VRAM. */
function memoryWithFit(memory: MemoryEstimate, vramBytes: number | null) {
  const verdict = (f: MemoryFigure | null) => (f && vramBytes ? memoryFit(f, vramBytes) : null);
  return {
    ...memory,
    vramBytes,
    assumptions: `Estimates, not measurements. Weights from safetensors dtype metadata or file sizes (GGUF: file size); KV cache in fp16 at contextTokens, assuming full attention on every layer; overhead is ${OVERHEAD_RATIO * 100}% of weights. Null means unknown. fit: "uncertain" means the weights fit but the KV cache is unknown.`,
    model: memory.model ? { ...memory.model, fit: verdict(memory.model) } : null,
    gguf: memory.gguf.map((v) => ({ ...v, fit: verdict(v.estimate) })),
  };
}

const MAX_FILES_LIMIT = 2000;

const INSTRUCTIONS = `LMSafe keeps local, verified copies ("archives") of Hugging Face models and datasets.

Repo ids: models are "owner/name"; datasets are "datasets/owner/name" (use the id exactly as search_datasets returns it).
Typical flow: search_models / search_datasets → get_repo (size, files, license) → archive_repo (optionally only some files) → watch the job with get_job or list_jobs.
Downloads and verifications run in the background as jobs: a tool that starts work returns the job right away; poll get_job for progress. Archives are verified against the Hub's hashes when a download completes.
check_updates compares archives with the Hub; get_update_diff shows what changed; apply_update fetches it.
list_facets lists the task, library and dataset filter values the search tools understand.`;

const repoId = z
  .string()
  .trim()
  .refine(isValidRepoId, "not a valid repo id (expected owner/name or datasets/owner/name)")
  .describe('Model "owner/name" or dataset "datasets/owner/name"');

const paths = z.array(z.string().min(1)).min(1).describe("File paths inside the repo");
const sort = HubSort.default("trending").describe("Ordering, like the Hub's sort menu");
const limit = z.number().int().min(1).max(100).default(20).describe("Results per page");
const cursor = z.string().max(2000).optional().describe("nextCursor from the previous page");

const text = (data: unknown): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(data) }],
});
const jobResult = (j: Job) => ({ job: j.toApi() });
const failure = (message: string): CallToolResult => ({
  content: [{ type: "text", text: message }],
  isError: true,
});

/** Turn a thrown error into a tool error the agent can read (and act on). */
function toToolError(ctx: AppContext, err: unknown): CallToolResult {
  if (
    err instanceof AppError ||
    err instanceof HubError ||
    err instanceof JobConflictError ||
    err instanceof UnsafePathError
  ) {
    return failure(err.message);
  }
  const e = err as { path?: unknown; code?: unknown };
  if (typeof e.path === "string" && typeof e.code === "string") {
    ctx.log.warn({ err }, "filesystem error in MCP tool");
    return failure(describeError(err));
  }
  ctx.log.error({ err }, "unhandled error in MCP tool");
  return failure("Internal server error");
}

export interface McpPrincipal {
  /** API token name, for logs. */
  name: string;
  readOnly: boolean;
}

export function createMcpServer(ctx: AppContext, principal: McpPrincipal): McpServer {
  const server = new McpServer(
    { name: "lmsafe", title: "LMSafe", version: VERSION },
    { instructions: INSTRUCTIONS },
  );
  const { archives, manager, stores } = ctx;

  /** Run a tool body, mapping errors to tool errors. */
  const run =
    <A, R>(fn: (args: A) => R, opts: { hub?: boolean } = {}) =>
    async (args: A): Promise<CallToolResult> => {
      if (opts.hub && !ctx.settings.hfToken()) {
        return failure(
          "No Hugging Face token is configured. Connect one in LMSafe's Settings (or set HF_TOKEN) first.",
        );
      }
      try {
        return text(await fn(args));
      } catch (error) {
        return toToolError(ctx, error);
      }
    };

  const READ = { readOnlyHint: true, openWorldHint: false } as const;
  const READ_HUB = { readOnlyHint: true, openWorldHint: true } as const;

  // ------------------------------------------------------------------ reads

  server.registerTool(
    "get_summary",
    {
      title: "Archive summary",
      description:
        "Counts of archives (complete, with updates available), bytes stored, and active/running jobs with the combined transfer rate in bytes/s.",
      annotations: READ,
    },
    run(() => archives.summary()),
  );

  server.registerTool(
    "search_models",
    {
      title: "Search Hub models",
      description:
        "Search and browse models on the Hugging Face Hub, like huggingface.co/models. Returns one page; pass nextCursor back as cursor for more.",
      inputSchema: z.object({
        q: z.string().trim().max(200).optional().describe("Free-text search"),
        task: z
          .string()
          .trim()
          .max(80)
          .optional()
          .describe('Pipeline tag, e.g. "text-generation", "automatic-speech-recognition"'),
        library: z
          .string()
          .trim()
          .max(80)
          .optional()
          .describe('Library, e.g. "transformers", "gguf", "mlx", "diffusers"'),
        author: z.string().trim().max(96).optional().describe("Owner (user or organization)"),
        sort,
        limit,
        cursor,
      }),
      annotations: READ_HUB,
    },
    run(
      (args) => {
        const q = HubModelsQuery.parse(args);
        return ctx.cache.models.get(JSON.stringify(q), () => ctx.hub.models(q));
      },
      { hub: true },
    ),
  );

  server.registerTool(
    "search_datasets",
    {
      title: "Search Hub datasets",
      description:
        'Search and browse datasets on the Hugging Face Hub, like huggingface.co/datasets. Dataset ids come back as "datasets/owner/name". Pass nextCursor back as cursor for more.',
      inputSchema: z.object({
        q: z.string().trim().max(200).optional().describe("Free-text search"),
        task: z
          .string()
          .trim()
          .max(80)
          .optional()
          .describe('Task category, e.g. "question-answering", "text-classification"'),
        modality: z
          .string()
          .trim()
          .max(40)
          .optional()
          .describe('e.g. "text", "image", "audio", "tabular"'),
        format: z.string().trim().max(40).optional().describe('e.g. "parquet", "json", "csv"'),
        size: z.string().trim().max(40).optional().describe('Row-count bucket, e.g. "10K<n<100K"'),
        author: z.string().trim().max(96).optional().describe("Owner (user or organization)"),
        sort,
        limit,
        cursor,
      }),
      annotations: READ_HUB,
    },
    run(
      (args) => {
        const q = HubDatasetsQuery.parse(args);
        return ctx.cache.datasets.get(JSON.stringify(q), () => ctx.hub.datasets(q));
      },
      { hub: true },
    ),
  );

  server.registerTool(
    "get_repo",
    {
      title: "Model or dataset details",
      description: `Hub details for one model or dataset: commit sha, license, tags, total size and files (the first ${REPO_FILES_INLINE}; use list_files for all), plus the model/dataset card on request. Models include a memory (VRAM) estimate, per GGUF quant file too, marked with whether it fits the GPU memory set in Settings.`,
      inputSchema: z.object({
        repoId,
        includeCard: z
          .boolean()
          .default(false)
          .describe("Include the README card markdown (can be long)"),
      }),
      annotations: READ_HUB,
    },
    run(
      async ({ repoId: id, includeCard }: { repoId: string; includeCard: boolean }) => {
        const detail =
          repoType(id) === "model"
            ? await ctx.cache.model.get(id, () => ctx.hub.model(id))
            : await ctx.cache.dataset.get(id, () => ctx.hub.dataset(id));
        const { files, card, cardBaseUrl, ...rest } = detail;
        return {
          ...rest,
          ...("memory" in rest
            ? { memory: memoryWithFit(rest.memory, ctx.settings.vramBytes()) }
            : null),
          nFiles: files.length,
          files: files.slice(0, REPO_FILES_INLINE),
          filesTruncated: files.length > REPO_FILES_INLINE,
          ...(includeCard ? { card, cardBaseUrl } : null),
        };
      },
      { hub: true },
    ),
  );

  server.registerTool(
    "list_files",
    {
      title: "List repo files",
      description:
        "A repo's files at a revision with their archive state: downloaded (on disk), downloading, and selected (part of the archive). Filter by a substring of the path.",
      inputSchema: z.object({
        repoId,
        revision: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe("Branch, tag or commit; defaults to the archived commit, else main"),
        match: z.string().max(200).optional().describe("Only paths containing this text"),
        limit: z.number().int().min(1).max(MAX_FILES_LIMIT).default(500),
      }),
      annotations: READ_HUB,
    },
    run(
      async (args: { repoId: string; revision?: string; match?: string; limit: number }) => {
        const res = await archives.files(args.repoId, args.revision);
        const needle = args.match?.toLowerCase();
        const matching = needle
          ? res.files.filter((f) => f.path.toLowerCase().includes(needle))
          : res.files;
        return {
          ...res,
          nFiles: res.files.length,
          nMatching: matching.length,
          files: matching.slice(0, args.limit),
          truncated: matching.length > args.limit,
        };
      },
      { hub: true },
    ),
  );

  server.registerTool(
    "list_archives",
    {
      title: "List archives",
      description:
        "Every archived model and dataset: commit, store, size on disk vs selected size, completeness, update availability and files that failed verification.",
      inputSchema: z.object({
        filter: z
          .enum(["all", "incomplete", "updates", "damaged"])
          .default("all")
          .describe(
            "incomplete: not fully downloaded; updates: newer commit on the Hub; damaged: failed verification",
          ),
      }),
      annotations: READ,
    },
    run(({ filter }: { filter: "all" | "incomplete" | "updates" | "damaged" }) => {
      const all = archives.list();
      const pick = {
        all: () => all,
        incomplete: () => all.filter((a) => !a.complete),
        updates: () => all.filter((a) => a.updateAvailable),
        damaged: () => all.filter((a) => a.badFiles.length > 0),
      }[filter];
      return { archives: pick() };
    }),
  );

  server.registerTool(
    "get_archive_status",
    {
      title: "Archive status",
      description:
        "Whether a repo is archived, complete and up to date, with its active job (if any).",
      inputSchema: z.object({ repoId }),
      annotations: READ,
    },
    run(({ repoId: id }: { repoId: string }) => archives.status(id)),
  );

  server.registerTool(
    "get_update_diff",
    {
      title: "Diff an archive against the Hub",
      description:
        "Per-file comparison of an archive with the Hub's latest commit: unchanged, changed, missing (selected but not on disk), new and removed.",
      inputSchema: z.object({ repoId }),
      annotations: READ_HUB,
    },
    run(({ repoId: id }: { repoId: string }) => archives.diff(id), { hub: true }),
  );

  server.registerTool(
    "list_jobs",
    {
      title: "List jobs",
      description:
        "Download, verify and move jobs with progress (bytes, percent, rate, eta) and errors. active: queued, running or paused only.",
      inputSchema: z.object({ scope: z.enum(["active", "all"]).default("active") }),
      annotations: READ,
    },
    run(({ scope }: { scope: "active" | "all" }) => ({ jobs: manager.list(scope) })),
  );

  server.registerTool(
    "get_job",
    {
      title: "Get a job",
      description: "One job's current state and progress, including the files in flight.",
      inputSchema: z.object({ jobId: z.string().min(1).max(64) }),
      annotations: READ,
    },
    run(({ jobId }: { jobId: string }) => {
      const job = manager.find(jobId);
      if (!job) {
        throw new AppError(404, `No job ${jobId}`);
      }
      return { job };
    }),
  );

  server.registerTool(
    "list_stores",
    {
      title: "List stores",
      description:
        "Directories archives live in: free and used space, whether each is writable and reachable, and which is the default for new archives.",
      annotations: READ,
    },
    run(async () => ({ stores: await stores.list() })),
  );

  server.registerTool(
    "list_facets",
    {
      title: "Search filters",
      description:
        "The filter values Discover offers: model tasks (grouped) and libraries for search_models; dataset tasks, modalities, formats and row-count sizes for search_datasets.",
      annotations: READ,
    },
    run(() => ({
      models: {
        tasks: TASK_GROUPS.map((g) => ({ group: g.label, tasks: g.items.map((t) => t.id) })),
        libraries: LIBRARIES.map((l) => l.id),
      },
      datasets: {
        tasks: DATASET_TASKS.map((t) => t.id),
        modalities: DATASET_MODALITIES.map((m) => m.id),
        formats: DATASET_FORMATS.map((f) => f.id),
        sizes: DATASET_SIZES.map((s) => s.id),
      },
    })),
  );

  server.registerTool(
    "get_settings",
    {
      title: "Settings",
      description:
        "How LMSafe is set up: the Hugging Face token (masked, and the account it belongs to), the download engine's limits, where the database lives, and the GPU memory (vramBytes) models are checked against.",
      annotations: READ_HUB,
    },
    run(() => settingsView(ctx)),
  );

  server.registerTool(
    "get_bandwidth",
    {
      title: "Download bandwidth",
      description:
        'The download speed schedule and the limit in force now (bytes/s, "unlimited" or "paused"), shared by all running downloads. Windows are weekly, in the server\'s time zone (timeZone); effective.until is when the limit next changes.',
      annotations: READ,
    },
    run(() => ctx.bandwidth.state()),
  );

  if (principal.readOnly) {
    return server;
  }

  // ---------------------------------------------------------------- changes

  const START = { readOnlyHint: false, destructiveHint: false, openWorldHint: true } as const;
  const DESTROY = {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  } as const;

  server.registerTool(
    "archive_repo",
    {
      title: "Archive a model or dataset",
      description:
        "Start downloading a repo into a store (the whole snapshot, or only some files). Returns the download job immediately; it is verified when it completes. Archiving an already archived repo with files adds them to it; asking again while it downloads returns the running job.",
      inputSchema: z.object({
        repoId,
        revision: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe("Branch, tag or commit (default main)"),
        files: z
          .array(z.string().min(1))
          .min(1)
          .optional()
          .describe("Only these paths; omit for the whole repo"),
        storeId: z
          .string()
          .optional()
          .describe("Target store (list_stores); default store if omitted"),
      }),
      annotations: START,
    },
    run(
      async (args: {
        repoId: string;
        revision?: string;
        files?: Array<string>;
        storeId?: string;
      }) => jobResult(await archives.archive(args)),
      { hub: true },
    ),
  );

  server.registerTool(
    "check_updates",
    {
      title: "Check for updates",
      description:
        "Compare one archive (or all, when repoId is omitted) with the Hub's latest commit and record whether an update is available.",
      inputSchema: z.object({ repoId: repoId.optional() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    run(
      ({ repoId: id }: { repoId?: string }) =>
        id ? archives.checkUpdate(id) : archives.checkAll(),
      { hub: true },
    ),
  );

  server.registerTool(
    "apply_update",
    {
      title: "Update an archive",
      description:
        "Move an archive to the Hub's latest commit. changed: fetch only changed and missing files of the current selection; all: fetch the whole new snapshot. Returns the download job.",
      inputSchema: z.object({ repoId, mode: z.enum(["changed", "all"]).default("changed") }),
      annotations: START,
    },
    run(
      async ({ repoId: id, mode }: { repoId: string; mode: "changed" | "all" }) =>
        jobResult(await archives.update(id, mode)),
      { hub: true },
    ),
  );

  server.registerTool(
    "verify_archive",
    {
      title: "Verify an archive",
      description:
        "Re-hash an archive's files against the Hub's checksums in the background. Failures show up as badFiles on the archive; fix them with repair_archive.",
      inputSchema: z.object({ repoId }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    run(({ repoId: id }: { repoId: string }) => jobResult(archives.verify(id))),
  );

  server.registerTool(
    "repair_archive",
    {
      title: "Repair an archive",
      description:
        "Delete and re-download damaged files (by default every file that failed the last verification).",
      inputSchema: z.object({ repoId, paths: paths.optional() }),
      annotations: START,
    },
    run(
      async ({ repoId: id, paths: p }: { repoId: string; paths?: Array<string> }) =>
        jobResult(await archives.repair(id, p)),
      { hub: true },
    ),
  );

  server.registerTool(
    "move_archive",
    {
      title: "Move an archive",
      description: "Move an archive to another store (list_stores). Returns the move job.",
      inputSchema: z.object({ repoId, storeId: z.string().min(1) }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    run(async ({ repoId: id, storeId }: { repoId: string; storeId: string }) =>
      jobResult(await archives.move(id, storeId)),
    ),
  );

  server.registerTool(
    "add_files",
    {
      title: "Add files to an archive",
      description:
        "Download more files of an archived repo, at the archive's commit. Returns the download job.",
      inputSchema: z.object({ repoId, paths }),
      annotations: START,
    },
    run(
      async ({ repoId: id, paths: p }: { repoId: string; paths: Array<string> }) =>
        jobResult(await archives.addFiles(id, p)),
      { hub: true },
    ),
  );

  server.registerTool(
    "remove_files",
    {
      title: "Remove files from an archive",
      description:
        "Delete files from an archive's selection and from disk. The rest of the archive stays.",
      inputSchema: z.object({ repoId, paths }),
      annotations: DESTROY,
    },
    run(async ({ repoId: id, paths: p }: { repoId: string; paths: Array<string> }) => ({
      archive: await archives.removeFiles(id, p),
    })),
  );

  server.registerTool(
    "delete_archive",
    {
      title: "Delete an archive",
      description:
        "Cancel the repo's jobs and delete its archive from disk for good. Confirm with the user before calling this.",
      inputSchema: z.object({ repoId }),
      annotations: DESTROY,
    },
    run(async ({ repoId: id }: { repoId: string }) => {
      await archives.remove(id);
      ctx.log.info({ repoId: id, token: principal.name }, "archive deleted over MCP");
      return { ok: true };
    }),
  );

  server.registerTool(
    "control_job",
    {
      title: "Pause, resume, cancel or retry a job",
      description:
        "pause: stop a job and keep its partial data; resume: queue it again; run-now: start it ahead of the queue; cancel: stop it for good; retry: re-run a failed job.",
      inputSchema: z.object({
        jobId: z.string().min(1).max(64),
        action: z.enum(["pause", "resume", "run-now", "cancel", "retry"]),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    run(async ({ jobId, action }: { jobId: string; action: string }) => {
      switch (action) {
        case "pause":
          return jobResult(manager.pause(jobId));
        case "resume":
          return jobResult(manager.resume(jobId));
        case "run-now":
          return jobResult(manager.runNow(jobId));
        case "cancel":
          return jobResult(await manager.cancel(jobId));
        default:
          if (!ctx.settings.hfToken()) {
            throw new AppError(428, "No Hugging Face token is configured; connect one first.");
          }
          return jobResult(await archives.retry(jobId));
      }
    }),
  );

  server.registerTool(
    "set_job_files",
    {
      title: "Change a paused download's files",
      description:
        "Replace the file selection of a paused download job (pause it first with control_job). Resume it afterwards.",
      inputSchema: z.object({ jobId: z.string().min(1).max(64), files: paths }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    run(
      async ({ jobId, files }: { jobId: string; files: Array<string> }) =>
        jobResult(await archives.setJobFiles(jobId, files)),
      { hub: true },
    ),
  );

  server.registerTool(
    "clear_finished_jobs",
    {
      title: "Clear job history",
      description: "Remove finished, failed and cancelled jobs from the history.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    run(() => ({ removed: manager.clearFinished() })),
  );

  server.registerTool(
    "create_store",
    {
      title: "Add a store",
      description:
        "Register a directory on the server (a local disk or a mounted share) as a store archives can live in. The path must exist or be creatable, and writable.",
      inputSchema: z.object({
        name: z.string().trim().min(1).max(60).describe("Display name, unique"),
        path: z.string().trim().min(1).max(1024).describe("Absolute directory path on the server"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    run(async ({ name, path }: { name: string; path: string }) => {
      const created = await stores.create(name, path);
      ctx.events.invalidate("stores");
      const store = (await stores.list()).find((s) => s.id === created.id);
      return { store };
    }),
  );

  server.registerTool(
    "rescan_store",
    {
      title: "Rescan a store",
      description:
        "Rebuild the catalog from the .lmsafe.json files in a store, picking up archives made by another install or restored from backup. Also reports untracked model and dataset folders that can be adopted with adopt_store_folders.",
      inputSchema: z.object({ storeId: z.string().min(1).max(64) }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    run(({ storeId }: { storeId: string }) => archives.importStore(storeId)),
  );

  server.registerTool(
    "adopt_store_folders",
    {
      title: "Adopt untracked store folders",
      description:
        "Register existing untracked model or dataset folders in a store (reported by rescan_store) without re-downloading files already on disk. Matches local files against the Hub, writes .lmsafe.json, and queues a verification job for each adopted folder.",
      inputSchema: z.object({
        storeId: z.string().min(1).max(64),
        repoIds: z
          .array(repoId)
          .min(1)
          .max(100)
          .describe(
            'Untracked repo ids from rescan_store, e.g. "owner/name" or "datasets/owner/name"',
          ),
        revision: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe("Branch, tag or commit to match against (default main)"),
      }),
      annotations: START,
    },
    run(
      ({
        storeId,
        repoIds,
        revision,
      }: {
        storeId: string;
        repoIds: Array<string>;
        revision?: string;
      }) => archives.adoptUntracked(storeId, repoIds, revision),
      { hub: true },
    ),
  );

  server.registerTool(
    "set_default_store",
    {
      title: "Set the default store",
      description: "Make a store the default for new archives.",
      inputSchema: z.object({ storeId: z.string().min(1).max(64) }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    run(({ storeId }: { storeId: string }) => {
      stores.makeDefault(storeId);
      ctx.events.invalidate("stores");
      return { ok: true };
    }),
  );

  server.registerTool(
    "remove_store",
    {
      title: "Remove a store",
      description:
        "Unregister an empty store (its directory stays on disk). The default store, or one still holding archives, can't be removed.",
      inputSchema: z.object({ storeId: z.string().min(1).max(64) }),
      annotations: DESTROY,
    },
    run(({ storeId }: { storeId: string }) => {
      stores.remove(storeId);
      ctx.events.invalidate("stores");
      return { ok: true };
    }),
  );

  server.registerTool(
    "set_bandwidth",
    {
      title: "Set the download bandwidth schedule",
      description:
        'Replace the download speed schedule; running downloads pick it up at once. defaultLimit applies outside every window. A limit is bytes per second (at least 1024), "unlimited", or "paused" (downloads wait until it lifts). Windows: days 0 = Sunday … 6 = Saturday, start/end "HH:MM" in the server\'s time zone; an end at or before the start runs past midnight; overlapping windows take the most restrictive limit. Pass schedule null to drop the saved schedule (back to LMSAFE_BANDWIDTH_LIMIT, or unlimited). Read get_bandwidth first and change only what the user asked for.',
      inputSchema: z.object({ schedule: BandwidthSchedule.nullable() }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    run(({ schedule }: { schedule: BandwidthSchedule | null }) => {
      const state = ctx.bandwidth.set(schedule);
      ctx.log.info(
        { token: principal.name, cleared: schedule === null },
        "bandwidth schedule changed over MCP",
      );
      return state;
    }),
  );

  server.registerTool(
    "set_hf_token",
    {
      title: "Set the Hugging Face token",
      description:
        "Save the Hugging Face token LMSafe browses and downloads with (checked with the Hub first), or clear the saved one with null. A saved token takes precedence over HF_TOKEN. Only call this with a token the user gave you for this purpose.",
      inputSchema: z.object({
        token: z
          .string()
          .trim()
          .min(1)
          .max(512)
          .nullable()
          .describe("hf_… token, or null to clear"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    run(async ({ token }: { token: string | null }) => {
      const settings = await updateHfToken(ctx, token);
      ctx.log.info({ token: principal.name, cleared: token === null }, "HF token changed over MCP");
      return settings;
    }),
  );

  return server;
}
