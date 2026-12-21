/**
 * The wire contract between the server and the web app.
 * Every JSON payload the API returns is described here; the server builds these
 * shapes and clients rely on them. Fields are camelCase throughout.
 */
import { z } from "zod";
import {
  MAX_BANDWIDTH_LIMIT,
  MAX_BANDWIDTH_WINDOWS,
  MIN_BANDWIDTH_LIMIT,
  MIN_PASSWORD_LENGTH,
} from "./limits.ts";
import { MemoryEstimate } from "./memory.ts";
import { isValidRepoId } from "./repo.ts";

export const JOB_TYPES = ["download", "move", "verify"] as const;
export const JobType = z.enum(JOB_TYPES);
export type JobType = z.infer<typeof JobType>;

/**
 * queued    waiting for a slot in its lane
 * running   holds a slot and is moving bytes
 * paused    stopped by the user; keeps its partial data and resumes on request
 * done      finished successfully
 * error     failed; can be retried (the partial data is kept)
 * retried   an errored job that was superseded by a retry
 * cancelled stopped for good by the user
 */
export const JOB_STATUSES = [
  "queued",
  "running",
  "paused",
  "done",
  "error",
  "retried",
  "cancelled",
] as const;
export const JobStatus = z.enum(JOB_STATUSES);
export type JobStatus = z.infer<typeof JobStatus>;

export const ACTIVE_JOB_STATUSES: ReadonlyArray<JobStatus> = ["queued", "running", "paused"];
export const FINISHED_JOB_STATUSES: ReadonlyArray<JobStatus> = [
  "done",
  "error",
  "retried",
  "cancelled",
];

/** Why a download job exists; drives the label shown in the UI. */
export const JobReason = z.enum(["archive", "update", "repair", "add-files"]);
export type JobReason = z.infer<typeof JobReason>;

export const ActiveFile = z.object({
  path: z.string(),
  doneBytes: z.number(),
  totalBytes: z.number(),
});
export type ActiveFile = z.infer<typeof ActiveFile>;

export const Job = z.object({
  id: z.string(),
  type: JobType,
  reason: JobReason.nullable(),
  status: JobStatus,
  repoId: z.string(),
  revision: z.string(),
  sha: z.string().nullable(),
  storeId: z.string().nullable(),
  srcStoreId: z.string().nullable(),
  totalBytes: z.number(),
  doneBytes: z.number(),
  percent: z.number(),
  /** Smoothed bytes/second while running, else 0. */
  rate: z.number(),
  /** Seconds remaining at the current rate, or null when not estimable. */
  eta: z.number().nullable(),
  error: z.string().nullable(),
  /** Number of automatic transient-error retries in the current run. */
  retries: z.number(),
  /** Files currently transferring (download) or hashing (verify). */
  activeFiles: z.array(ActiveFile),
  retriedBy: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  startedAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
});
export type Job = z.infer<typeof Job>;

/** The filesystem a store or the database lives on, as the server detected it. */
export const Filesystem = z.object({
  /** local disk, network share (NFS, SMB, …), FUSE mount, or undetectable. */
  kind: z.enum(["local", "network", "fuse", "unknown"]),
  /** "nfs4", "cifs", "ext4", "fuse.rclone", … */
  type: z.string().nullable(),
  /** "nas:/volume1/models", "//nas/share" (network and FUSE mounts only). */
  source: z.string().nullable(),
  /** Mount settings that put data at risk or will make downloads fail. */
  warnings: z.array(z.string()),
});
export type Filesystem = z.infer<typeof Filesystem>;

export const Store = z.object({
  id: z.string(),
  name: z.string(),
  path: z.string(),
  isDefault: z.boolean(),
  createdAt: z.string(),
  nModels: z.number(),
  /** Bytes of archived model and dataset data in this store. */
  usedBytes: z.number(),
  /** Free / total bytes on the filesystem holding the store (null if unreadable). */
  freeBytes: z.number().nullable(),
  diskBytes: z.number().nullable(),
  writable: z.boolean(),
  /** False when the path didn't answer in time (an unreachable NAS on a hard mount). */
  reachable: z.boolean(),
  filesystem: Filesystem,
});
export type Store = z.infer<typeof Store>;

/** A candidate Hugging Face folder in a store that has no `.lmsafe.json` yet. */
export const UntrackedRepo = z.object({
  repoId: z.string(),
  fileCount: z.number(),
  sizeBytes: z.number(),
  /** True when the rescan hit its per-folder entry cap, so counts are a lower bound. */
  truncated: z.boolean().default(false),
});
export type UntrackedRepo = z.infer<typeof UntrackedRepo>;

export const StoreImportResult = z.object({
  imported: z.number(),
  skipped: z.number(),
  untracked: z.array(UntrackedRepo),
  /** True when scanning for untracked folders hit its time budget; tracked archives were still imported. */
  untrackedTimedOut: z.boolean().default(false),
});
export type StoreImportResult = z.infer<typeof StoreImportResult>;

export const AdoptedRepo = z.object({
  repoId: z.string(),
  matchedFiles: z.number(),
  totalRepoFiles: z.number(),
  verifyJobId: z.string(),
  /** Hub paths present on disk with a different size; skipped and left untouched. */
  sizeMismatches: z.array(z.string()).default([]),
});
export type AdoptedRepo = z.infer<typeof AdoptedRepo>;

export const AdoptFailure = z.object({
  repoId: z.string(),
  error: z.string(),
});
export type AdoptFailure = z.infer<typeof AdoptFailure>;

export const AdoptResult = z.object({
  adopted: z.array(AdoptedRepo),
  failed: z.array(AdoptFailure),
});
export type AdoptResult = z.infer<typeof AdoptResult>;

/**
 * An update that has started but not yet been committed. Until the commit the
 * archive stays exactly at `Archive.sha`: new files wait in staging and nothing
 * live changes, so a model loaded mid-update never sees two commits mixed.
 */
export const PendingUpdate = z.object({
  /** The commit the archive is moving to. */
  sha: z.string(),
  /**
   * staging: new files are downloading beside the live ones (cancel drops them);
   * committing: they are being swapped in, and the swap always runs to the end.
   */
  state: z.enum(["staging", "committing"]),
  /** Files to fetch (new, changed or missing) and their total size. */
  nFiles: z.number(),
  totalBytes: z.number(),
  /**
   * Bytes of those files downloaded so far: complete staged files plus the
   * recorded progress of partial ones (as of the last pause or checkpoint).
   */
  stagedBytes: z.number(),
  /** Files that will be deleted at commit because they are gone upstream. */
  nRemoved: z.number(),
});
export type PendingUpdate = z.infer<typeof PendingUpdate>;

export const Archive = z.object({
  repoId: z.string(),
  revision: z.string(),
  sha: z.string(),
  storeId: z.string(),
  storeName: z.string().nullable(),
  path: z.string(),
  /** Sum of the selected files' sizes. */
  totalBytes: z.number(),
  /** Bytes of the selected files that are fully on disk. */
  sizeBytes: z.number(),
  nFiles: z.number(),
  nDownloaded: z.number(),
  complete: z.boolean(),
  /** True when every file in the repo is selected (a full snapshot). */
  fullSnapshot: z.boolean(),
  archivedAt: z.string(),
  updatedAt: z.string(),
  lastChecked: z.string().nullable(),
  remoteSha: z.string().nullable(),
  updateAvailable: z.boolean(),
  /** Files that failed the last integrity verification. */
  badFiles: z.array(z.string()),
  verifiedAt: z.string().nullable(),
  pipelineTag: z.string().nullable(),
  libraryName: z.string().nullable(),
  /** An update in progress (`sha` above is still the committed commit), or null. */
  pendingUpdate: PendingUpdate.nullable(),
});
export type Archive = z.infer<typeof Archive>;

export const HubModel = z.object({
  id: z.string(),
  author: z.string().nullable(),
  downloads: z.number(),
  likes: z.number(),
  trendingScore: z.number().nullable(),
  lastModified: z.string().nullable(),
  createdAt: z.string().nullable(),
  pipelineTag: z.string().nullable(),
  libraryName: z.string().nullable(),
  /** Total parameter count from safetensors metadata, when the Hub knows it. */
  parameters: z.number().nullable(),
  gated: z.boolean(),
  private: z.boolean(),
});
export type HubModel = z.infer<typeof HubModel>;

export const HUB_SORTS = ["trending", "downloads", "likes", "updated", "created"] as const;
export const HubSort = z.enum(HUB_SORTS);
export type HubSort = z.infer<typeof HubSort>;

export const HubModelsQuery = z.object({
  q: z.string().trim().max(200).optional(),
  /** Pipeline tag, e.g. "text-generation". */
  task: z.string().trim().max(80).optional(),
  /** Library, e.g. "transformers", "gguf", "mlx". */
  library: z.string().trim().max(80).optional(),
  author: z.string().trim().max(96).optional(),
  sort: HubSort.default("trending"),
  /** Opaque cursor from a previous page's `nextCursor`. */
  cursor: z.string().max(2000).optional(),
  limit: z.number().int().min(1).max(100).default(30),
});
export type HubModelsQuery = z.input<typeof HubModelsQuery>;

export const HubModelsPage = z.object({
  models: z.array(HubModel),
  nextCursor: z.string().nullable(),
});
export type HubModelsPage = z.infer<typeof HubModelsPage>;

export const HubModelDetail = HubModel.extend({
  sha: z.string(),
  tags: z.array(z.string()),
  license: z.string().nullable(),
  baseModels: z.array(z.string()),
  /** Sum of all file sizes at this revision. */
  totalBytes: z.number(),
  files: z.array(z.object({ path: z.string(), size: z.number(), lfs: z.boolean() })),
  /** Model card markdown (README.md) with the YAML front matter stripped. */
  card: z.string().nullable(),
  /** Base URL for resolving relative links/images in the card. */
  cardBaseUrl: z.string(),
  /** The model's page on the Hub. */
  hubUrl: z.string(),
  /** Estimated memory to run it (see memory.ts); figures stay null when unknown. */
  memory: MemoryEstimate,
});
export type HubModelDetail = z.infer<typeof HubModelDetail>;

/**
 * A dataset in a Hub listing. `id` is our repo id ("datasets/owner/name"); the
 * facets come from the Hub's tags.
 */
export const HubDataset = z.object({
  id: z.string(),
  author: z.string().nullable(),
  downloads: z.number(),
  likes: z.number(),
  trendingScore: z.number().nullable(),
  lastModified: z.string().nullable(),
  createdAt: z.string().nullable(),
  /** Task categories, e.g. "question-answering". */
  tasks: z.array(z.string()),
  /** Modalities, e.g. "text", "image", "tabular". */
  modalities: z.array(z.string()),
  /** File formats, e.g. "parquet", "json". */
  formats: z.array(z.string()),
  /** Row-count bucket as the Hub tags it, e.g. "10K<n<100K". */
  sizeCategory: z.string().nullable(),
  /** Bytes on the main branch, when the Hub reports it. */
  sizeBytes: z.number().nullable(),
  gated: z.boolean(),
  private: z.boolean(),
});
export type HubDataset = z.infer<typeof HubDataset>;

export const HubDatasetsQuery = z.object({
  q: z.string().trim().max(200).optional(),
  /** Task category, e.g. "question-answering". */
  task: z.string().trim().max(80).optional(),
  modality: z.string().trim().max(40).optional(),
  format: z.string().trim().max(40).optional(),
  /** Row-count bucket, e.g. "10K<n<100K". */
  size: z.string().trim().max(40).optional(),
  author: z.string().trim().max(96).optional(),
  sort: HubSort.default("trending"),
  cursor: z.string().max(2000).optional(),
  limit: z.number().int().min(1).max(100).default(30),
});
export type HubDatasetsQuery = z.input<typeof HubDatasetsQuery>;

export const HubDatasetsPage = z.object({
  datasets: z.array(HubDataset),
  nextCursor: z.string().nullable(),
});
export type HubDatasetsPage = z.infer<typeof HubDatasetsPage>;

export const HubDatasetDetail = HubDataset.extend({
  sha: z.string(),
  tags: z.array(z.string()),
  license: z.string().nullable(),
  /** Display name from the dataset card, when it sets one. */
  prettyName: z.string().nullable(),
  totalBytes: z.number(),
  files: z.array(z.object({ path: z.string(), size: z.number(), lfs: z.boolean() })),
  /** Dataset card markdown (README.md) with the YAML front matter stripped. */
  card: z.string().nullable(),
  cardBaseUrl: z.string(),
  hubUrl: z.string(),
});
export type HubDatasetDetail = z.infer<typeof HubDatasetDetail>;

export const FileEntry = z.object({
  path: z.string(),
  size: z.number(),
  lfs: z.boolean(),
  /** Fully present on disk in the archive (size matches). */
  downloaded: z.boolean(),
  /** Part of an active (queued/running) download. */
  downloading: z.boolean(),
  /** Part of the archive's selection. */
  selected: z.boolean(),
});
export type FileEntry = z.infer<typeof FileEntry>;

export const FilesResponse = z.object({
  repoId: z.string(),
  revision: z.string(),
  sha: z.string(),
  totalBytes: z.number(),
  archived: z.boolean(),
  storeId: z.string().nullable(),
  files: z.array(FileEntry),
});
export type FilesResponse = z.infer<typeof FilesResponse>;

/** Compact per-repo state for one model or dataset. */
export const ArchiveStatus = z.object({
  repoId: z.string(),
  archived: z.boolean(),
  complete: z.boolean(),
  updateAvailable: z.boolean(),
  sha: z.string().nullable(),
  sizeBytes: z.number(),
  totalBytes: z.number(),
  storeName: z.string().nullable(),
  pendingUpdate: PendingUpdate.nullable(),
  job: Job.nullable(),
});
export type ArchiveStatus = z.infer<typeof ArchiveStatus>;

export const DiffStatus = z.enum(["unchanged", "changed", "missing", "new", "removed"]);
export type DiffStatus = z.infer<typeof DiffStatus>;

export const UpdateDiff = z.object({
  repoId: z.string(),
  localSha: z.string(),
  remoteSha: z.string(),
  fullSnapshot: z.boolean(),
  files: z.array(
    z.object({
      path: z.string(),
      size: z.number(),
      status: DiffStatus,
    }),
  ),
});
export type UpdateDiff = z.infer<typeof UpdateDiff>;

export const UpdateCheck = z.object({
  repoId: z.string(),
  localSha: z.string(),
  remoteSha: z.string(),
  updateAvailable: z.boolean(),
});
export type UpdateCheck = z.infer<typeof UpdateCheck>;

export const AuthMethod = z.enum(["oidc", "local"]);
export type AuthMethod = z.infer<typeof AuthMethod>;

export const User = z.object({
  /** OIDC `sub`, or "local" for password sign-in. */
  id: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  method: AuthMethod,
});
export type User = z.infer<typeof User>;

export const Me = z.object({
  authenticated: z.boolean(),
  user: User.nullable(),
  /** Which sign-in methods this deployment offers. */
  auth: z.object({
    oidc: z.boolean(),
    /** Button label for the OIDC provider, e.g. "SSO" or the provider's name. */
    oidcLabel: z.string(),
    /** Password sign-in (LMSAFE_PASSWORD, or the admin password created on first run). */
    password: z.boolean(),
    /**
     * No sign-in method exists yet: the first visitor creates the admin password.
     * Only true without OIDC, without LMSAFE_PASSWORD and before a password is stored.
     */
    passwordSetup: z.boolean(),
  }),
  /** First-run setup still owed before the app can be used. */
  setup: z.object({
    /** A verified Hugging Face token is configured (from Settings or HF_TOKEN). */
    hfToken: z.boolean(),
  }),
  version: z.string(),
});
export type Me = z.infer<typeof Me>;

/** Error code the API returns (HTTP 428) while no Hugging Face token is configured. */
export const HF_TOKEN_REQUIRED = "hf_token_required";

export const Settings = z.object({
  version: z.string(),
  /** Where the admin password comes from: the environment, the first-run setup, or nowhere. */
  password: z.enum(["env", "stored", "none"]),
  hfToken: z.object({
    source: z.enum(["ui", "env", "none"]),
    /** Masked preview such as "hf_…a1b2", never the full token. */
    preview: z.string().nullable(),
    /** Account the token belongs to, when it could be resolved. */
    user: z.string().nullable(),
  }),
  engine: z.object({
    maxActive: z.number(),
    maxVerify: z.number(),
    connections: z.number(),
    updateCheckHours: z.number(),
    hfEndpoint: z.string(),
  }),
  database: z.object({
    path: z.string(),
    filesystem: Filesystem,
    /** "wal" on local disks; "delete" (rollback journal) on shared filesystems. */
    journal: z.enum(["wal", "delete"]),
    /** Held exclusively by this process (no other process can open it). */
    exclusive: z.boolean(),
  }),
  /** GPU memory the operator has for inference, to mark what fits; null when not set. */
  vramBytes: z.number().nullable(),
});
export type Settings = z.infer<typeof Settings>;

// ---------------------------------------------------------------------------
// Bandwidth

/**
 * A download speed cap in bytes per second, "unlimited", or "paused" (no new
 * bytes at all; running downloads hold their place and continue when it lifts).
 */
export const BandwidthLimit = z.union([
  z.literal("unlimited"),
  z.literal("paused"),
  z.number().int().min(MIN_BANDWIDTH_LIMIT).max(MAX_BANDWIDTH_LIMIT),
]);
export type BandwidthLimit = z.infer<typeof BandwidthLimit>;

const clockTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'expected "HH:MM" (24-hour)');

/**
 * A weekly window, in the server's local time. It starts at `start` on each of
 * `days` (0 = Sunday … 6 = Saturday) and ends at `end`; an `end` at or before
 * `start` runs past midnight into the next day, and `end` equal to `start`
 * covers 24 hours. Where windows overlap, the most restrictive limit applies.
 */
export const BandwidthWindow = z.object({
  days: z
    .array(z.number().int().min(0).max(6))
    .min(1)
    .max(7)
    .refine((days) => new Set(days).size === days.length, "list each day once"),
  start: clockTime,
  end: clockTime,
  limit: BandwidthLimit,
});
export type BandwidthWindow = z.infer<typeof BandwidthWindow>;

export const BandwidthSchedule = z.object({
  /** Applies whenever no window does. */
  defaultLimit: BandwidthLimit,
  windows: z.array(BandwidthWindow).max(MAX_BANDWIDTH_WINDOWS),
});
export type BandwidthSchedule = z.infer<typeof BandwidthSchedule>;

export const Bandwidth = z.object({
  schedule: BandwidthSchedule,
  /** Saved in the UI, from LMSAFE_BANDWIDTH_LIMIT, or neither (unlimited). */
  source: z.enum(["ui", "env", "none"]),
  /** The server's IANA time zone: windows are read in it. */
  timeZone: z.string(),
  /** What applies right now, shared by every running download. */
  effective: z.object({
    limit: BandwidthLimit,
    /** Index into `schedule.windows` of the window in force, or null for the default. */
    window: z.number().int().nullable(),
    /** When the limit next changes (ISO time), or null if it never does. */
    until: z.string().nullable(),
  }),
});
export type Bandwidth = z.infer<typeof Bandwidth>;

/**
 * Access to the MCP endpoint at `/mcp`. Either a token created in Settings (for
 * scripts; the secret is shown once) or the grant an MCP client received by
 * signing in through OAuth and being approved by a signed-in user.
 */
export const ApiToken = z.object({
  id: z.string(),
  /** The name given in Settings, or the client's own name for OAuth grants. */
  name: z.string(),
  kind: z.enum(["token", "oauth"]),
  /** Settings tokens: the first characters of the secret, e.g. "lmsafe_3fK9". */
  prefix: z.string().nullable(),
  /** Read-only access can browse and inspect but never start, change or delete anything. */
  readOnly: z.boolean(),
  /** The signed-in user who created the token or approved the client. */
  createdBy: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string().nullable(),
  /** OAuth grants end when the client stops refreshing them by this time. */
  expiresAt: z.string().nullable(),
});
export type ApiToken = z.infer<typeof ApiToken>;

export const ApiTokenCreated = z.object({
  token: ApiToken,
  /** The full secret. Never stored and never shown again. */
  secret: z.string(),
});
export type ApiTokenCreated = z.infer<typeof ApiTokenCreated>;

/** A pending MCP sign-in, as the consent screen shows it. */
export const OAuthRequest = z.object({
  id: z.string(),
  /** The name the client registered with (self-declared: not verified). */
  clientName: z.string(),
  clientUri: z.string().nullable(),
  /** Where the approval is sent, e.g. "localhost:33418" or "claude.ai". */
  redirectTarget: z.string(),
  /** The client asked for read-only access, so full access can't be granted. */
  readOnlyRequested: z.boolean(),
  expiresAt: z.string(),
});
export type OAuthRequest = z.infer<typeof OAuthRequest>;

export const Summary = z.object({
  archives: z.number(),
  completeArchives: z.number(),
  updatesAvailable: z.number(),
  storedBytes: z.number(),
  activeJobs: z.number(),
  runningJobs: z.number(),
  rate: z.number(),
});
export type Summary = z.infer<typeof Summary>;

// ---------------------------------------------------------------------------
// Request bodies

const repoIdField = z.string().trim().min(1).max(200);

export const ArchiveRequest = z.object({
  repoId: repoIdField,
  revision: z.string().trim().min(1).max(200).optional(),
  /** Paths to fetch; omitted = the whole repo. */
  files: z.array(z.string().min(1)).optional(),
  storeId: z.string().optional(),
});
export type ArchiveRequest = z.infer<typeof ArchiveRequest>;

export const RepoRequest = z.object({ repoId: repoIdField });
export type RepoRequest = z.infer<typeof RepoRequest>;

export const MoveRequest = z.object({ repoId: repoIdField, storeId: z.string().min(1) });
export type MoveRequest = z.infer<typeof MoveRequest>;

export const UpdateRequest = z.object({
  repoId: repoIdField,
  /** "changed": fetch changed + missing files of the current selection; "all": the whole new snapshot. */
  mode: z.enum(["changed", "all"]),
});
export type UpdateRequest = z.infer<typeof UpdateRequest>;

export const FilesChangeRequest = z.object({
  repoId: repoIdField,
  paths: z.array(z.string().min(1)).min(1),
});
export type FilesChangeRequest = z.infer<typeof FilesChangeRequest>;

export const RepairRequest = z.object({
  repoId: repoIdField,
  paths: z.array(z.string().min(1)).optional(),
});
export type RepairRequest = z.infer<typeof RepairRequest>;

export const JobFilesRequest = z.object({ files: z.array(z.string().min(1)).min(1) });
export type JobFilesRequest = z.infer<typeof JobFilesRequest>;

export const StoreCreateRequest = z.object({
  name: z.string().trim().min(1).max(60),
  path: z.string().trim().min(1).max(1024),
});
export type StoreCreateRequest = z.infer<typeof StoreCreateRequest>;

export const AdoptRequest = z.object({
  repoIds: z
    .array(
      repoIdField.refine(
        isValidRepoId,
        "not a valid repo id (expected owner/name or datasets/owner/name)",
      ),
    )
    .min(1)
    .max(100),
  revision: z.string().trim().min(1).max(200).optional(),
});
export type AdoptRequest = z.infer<typeof AdoptRequest>;

export const LoginRequest = z.object({ password: z.string().min(1).max(1024) });
export type LoginRequest = z.infer<typeof LoginRequest>;

const newPassword = z
  .string()
  .min(MIN_PASSWORD_LENGTH, `Use at least ${MIN_PASSWORD_LENGTH} characters`)
  .max(1024);

export const PasswordSetupRequest = z.object({ password: newPassword });
export type PasswordSetupRequest = z.infer<typeof PasswordSetupRequest>;

export const PasswordChangeRequest = z.object({
  current: z.string().min(1).max(1024),
  password: newPassword,
});
export type PasswordChangeRequest = z.infer<typeof PasswordChangeRequest>;

export const OAuthDecisionRequest = z.object({
  approve: z.boolean(),
  readOnly: z.boolean().default(false),
});
export type OAuthDecisionRequest = z.input<typeof OAuthDecisionRequest>;

export const ApiTokenCreateRequest = z.object({
  name: z.string().trim().min(1).max(60),
  readOnly: z.boolean().default(false),
});
export type ApiTokenCreateRequest = z.input<typeof ApiTokenCreateRequest>;

export const HfTokenRequest = z.object({ token: z.string().trim().max(512).nullable() });
export type HfTokenRequest = z.infer<typeof HfTokenRequest>;

/** Save a schedule, or null to drop the saved one (back to LMSAFE_BANDWIDTH_LIMIT or unlimited). */
export const BandwidthRequest = z.object({ schedule: BandwidthSchedule.nullable() });
export type BandwidthRequest = z.infer<typeof BandwidthRequest>;

/** Largest GPU memory LMSafe accepts: 64 TiB covers any multi-GPU box. */
export const MAX_VRAM_BYTES = 64 * 1024 ** 4;
export const VramRequest = z.object({
  vramBytes: z.number().int().positive().max(MAX_VRAM_BYTES).nullable(),
});
export type VramRequest = z.infer<typeof VramRequest>;

// ---------------------------------------------------------------------------
// Outgoing notifications

/**
 * updates_available    a scheduled update check found at least one new upstream revision
 *                      (one message per check, listing every archive with an update)
 * download_finished    a download job completed (verification follows on its own)
 * job_failed           a download, move or verify job ended in an error
 * verification_failed  files still fail their hash check and nothing more will happen on its
 *                      own: auto-repair already re-downloaded them once, or the check was manual
 */
export const NOTIFICATION_EVENTS = [
  "updates_available",
  "download_finished",
  "job_failed",
  "verification_failed",
] as const;
export const NotificationEvent = z.enum(NOTIFICATION_EVENTS);
export type NotificationEvent = z.infer<typeof NotificationEvent>;

/**
 * webhook  POST the JSON payload below to any URL
 * ntfy     publish to an ntfy topic URL (https://ntfy.sh/my-topic or self-hosted)
 * apprise  POST to an Apprise API notify URL (http://apprise:8000/notify/<key>), which fans
 *          out to Telegram, Discord, Matrix, email and the rest of Apprise's services
 */
export const NotificationTransport = z.enum(["webhook", "ntfy", "apprise"]);
export type NotificationTransport = z.infer<typeof NotificationTransport>;

export const NotificationSeverity = z.enum(["info", "success", "warning", "error"]);
export type NotificationSeverity = z.infer<typeof NotificationSeverity>;

/** The notification settings as read back: the URL and header values are masked. */
export const NotificationSettings = z.object({
  enabled: z.boolean(),
  transport: NotificationTransport,
  /** Masked: scheme and host stay readable, the rest (path, query, credentials) does not. */
  url: z.string().nullable(),
  /** Header names in clear, values masked like the Hugging Face token. */
  headers: z.array(z.object({ name: z.string(), preview: z.string() })),
  events: z.array(NotificationEvent),
});
export type NotificationSettings = z.infer<typeof NotificationSettings>;

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const NO_CONTROL_CHARS = /^[^\r\n\0]*$/;

export const NotificationSettingsRequest = z.object({
  enabled: z.boolean(),
  transport: NotificationTransport,
  /** Omitted: keep the saved URL. null: clear it. */
  url: z
    .url({ protocol: /^https?$/, error: "use an http:// or https:// URL" })
    .max(2048)
    .nullable()
    .optional(),
  /**
   * The full list of headers to send. A header given without `value` keeps the value saved
   * under the same name, so the masked values never need to be sent back.
   */
  headers: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(100).regex(HEADER_NAME, "not a valid header name"),
        value: z.string().max(4096).regex(NO_CONTROL_CHARS, "no line breaks").optional(),
      }),
    )
    .max(20),
  events: z.array(NotificationEvent),
});
export type NotificationSettingsRequest = z.infer<typeof NotificationSettingsRequest>;

export const NotificationTestResult = z.object({
  ok: z.literal(true),
  /** HTTP status the destination answered with. */
  status: z.number(),
});
export type NotificationTestResult = z.infer<typeof NotificationTestResult>;

/**
 * The JSON body the generic webhook receives (version 1). New fields may be added; existing
 * ones keep their meaning. `data` depends on `event`; see the notifications docs.
 */
export const NotificationPayload = z.object({
  version: z.literal(1),
  /** Unique per notification; a retry of the same notification reuses it. */
  id: z.string(),
  event: z.union([NotificationEvent, z.literal("test")]),
  timestamp: z.string(),
  severity: NotificationSeverity,
  title: z.string(),
  message: z.string(),
  /** A link into LMSafe when LMSAFE_PUBLIC_URL is set. */
  url: z.string().nullable(),
  data: z.record(z.string(), z.unknown()),
});
export type NotificationPayload = z.infer<typeof NotificationPayload>;

// ---------------------------------------------------------------------------
// Live events (Server-Sent Events on /api/events)

export const JobsEvent = z.object({ jobs: z.array(Job) });
export type JobsEvent = z.infer<typeof JobsEvent>;

export const INVALIDATE_KEYS = ["archives", "stores", "settings", "bandwidth"] as const;
export const InvalidateEvent = z.object({ keys: z.array(z.enum(INVALIDATE_KEYS)) });
export type InvalidateEvent = z.infer<typeof InvalidateEvent>;

export const ApiErrorBody = z.object({ error: z.string(), code: z.string().optional() });
export type ApiErrorBody = z.infer<typeof ApiErrorBody>;
