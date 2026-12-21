import {
  type Job as ApiJob,
  JobReason,
  type JobReason as JobReasonT,
  JobStatus,
  type JobStatus as JobStatusT,
  JobType,
  type JobType as JobTypeT,
} from "@lmsafe/shared";
import { newId, nowIso } from "../db/index.ts";
import type { Row as JobRow } from "../db/queries/get_job.sql";
import type { Params as UpsertJobParams } from "../db/queries/upsert_job.sql";

/**
 * A verification that found files whose hashes don't match. `repairing` counts the files
 * auto-repair queued for a re-download (0 when it already tried them, or wasn't asked to).
 */
export class VerificationFailedError extends Error {
  readonly badFiles: Array<string>;
  readonly repairing: number;
  constructor(message: string, badFiles: Array<string>, repairing: number) {
    super(message);
    this.name = "VerificationFailedError";
    this.badFiles = badFiles;
    this.repairing = repairing;
  }
}

/** Why a running job was asked to stop; decides the status it lands in. */
export type StopIntent = "pause" | "preempt" | "cancel" | "shutdown";

export interface JobInit {
  type: JobTypeT;
  reason?: JobReasonT | null;
  repoId: string;
  revision: string;
  sha?: string | null;
  storeId?: string | null;
  srcStoreId?: string | null;
  totalBytes?: number;
  doneBytes?: number;
  autoRepair?: boolean;
  position: number;
}

const MAX_ACTIVE_FILES = 6;
const RATE_ALPHA = 0.4;

export class Job {
  id: string;
  type: JobTypeT;
  reason: JobReasonT | null;
  status: JobStatusT;
  repoId: string;
  revision: string;
  sha: string | null;
  storeId: string | null;
  srcStoreId: string | null;
  totalBytes: number;
  doneBytes: number;
  error: string | null;
  autoRepair: boolean;
  position: number;
  retriedBy: string | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  finishedAt: string | null;

  // runtime only
  rate = 0;
  retries = 0;
  readonly activeFiles = new Map<string, { done: number; total: number }>();
  controller: AbortController | null = null;
  stopIntent: StopIntent | null = null;
  /** Set while the run can't be stopped (an update's commit); pause/cancel are refused. */
  uninterruptible = false;
  /** Resolves when the current run (if any) has fully stopped. */
  running: Promise<void> | null = null;
  #sample = { t: 0, bytes: 0 };

  private constructor(row: NonNullable<JobRow>) {
    this.id = row.id;
    this.type = JobType.parse(row.type);
    this.reason = row.reason == null ? null : JobReason.parse(row.reason);
    this.status = JobStatus.parse(row.status);
    this.repoId = row.repoId;
    this.revision = row.revision;
    this.sha = row.sha;
    this.storeId = row.storeId;
    this.srcStoreId = row.srcStoreId;
    this.totalBytes = row.totalBytes;
    this.doneBytes = row.doneBytes;
    this.error = row.error;
    this.autoRepair = row.autoRepair;
    this.position = row.position;
    this.retriedBy = row.retriedBy;
    this.createdAt = row.createdAt;
    this.updatedAt = row.updatedAt;
    this.startedAt = row.startedAt;
    this.finishedAt = row.finishedAt;
  }

  static fromRow(row: NonNullable<JobRow>): Job {
    return new Job(row);
  }

  static create(init: JobInit): Job {
    const now = nowIso();
    return new Job({
      id: newId(),
      type: init.type,
      reason: init.reason ?? null,
      status: "queued",
      repoId: init.repoId,
      revision: init.revision,
      sha: init.sha ?? null,
      storeId: init.storeId ?? null,
      srcStoreId: init.srcStoreId ?? null,
      totalBytes: init.totalBytes ?? 0,
      doneBytes: init.doneBytes ?? 0,
      error: null,
      autoRepair: init.autoRepair ?? false,
      position: init.position,
      retriedBy: null,
      createdAt: now,
      updatedAt: now,
      startedAt: null,
      finishedAt: null,
    });
  }

  get active(): boolean {
    return this.status === "queued" || this.status === "running" || this.status === "paused";
  }

  get percent(): number {
    if (this.status === "done") {
      return 100;
    }
    if (this.totalBytes <= 0) {
      return 0;
    }
    return Math.min(100, Math.floor((this.doneBytes * 100) / this.totalBytes));
  }

  get eta(): number | null {
    if (this.status !== "running" || this.rate <= 0) {
      return null;
    }
    const remaining = this.totalBytes - this.doneBytes;
    if (remaining <= 0) {
      return null;
    }
    const secs = remaining / this.rate;
    return Number.isFinite(secs) ? Math.round(secs) : null;
  }

  /** Feed the smoothed rate; called about once a second while running. */
  sampleRate(now = Date.now()): void {
    if (this.#sample.t === 0) {
      this.#sample = { t: now, bytes: this.doneBytes };
      return;
    }
    const dt = (now - this.#sample.t) / 1000;
    if (dt < 0.5) {
      return;
    }
    const inst = Math.max(0, this.doneBytes - this.#sample.bytes) / dt;
    this.rate = this.rate <= 0 ? inst : RATE_ALPHA * inst + (1 - RATE_ALPHA) * this.rate;
    this.#sample = { t: now, bytes: this.doneBytes };
  }

  resetRuntime(): void {
    this.rate = 0;
    this.retries = 0;
    this.activeFiles.clear();
    this.#sample = { t: 0, bytes: 0 };
  }

  toParams(): UpsertJobParams {
    return {
      id: this.id,
      type: this.type,
      reason: this.reason,
      status: this.status,
      repoId: this.repoId,
      revision: this.revision,
      sha: this.sha,
      storeId: this.storeId,
      srcStoreId: this.srcStoreId,
      totalBytes: Math.round(this.totalBytes),
      doneBytes: Math.round(this.doneBytes),
      error: this.error,
      autoRepair: this.autoRepair ? 1 : 0,
      position: this.position,
      retriedBy: this.retriedBy,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
    };
  }

  toApi(): ApiJob {
    const running = this.status === "running";
    return {
      id: this.id,
      type: this.type,
      reason: this.reason,
      status: this.status,
      repoId: this.repoId,
      revision: this.revision,
      sha: this.sha,
      storeId: this.storeId,
      srcStoreId: this.srcStoreId,
      totalBytes: this.totalBytes,
      doneBytes: Math.min(this.doneBytes, this.totalBytes || this.doneBytes),
      percent: this.percent,
      rate: running ? Math.round(this.rate) : 0,
      eta: this.eta,
      error: this.error,
      retries: this.retries,
      activeFiles: running
        ? [...this.activeFiles.entries()]
            .slice(0, MAX_ACTIVE_FILES)
            .map(([path, f]) => ({ path, doneBytes: f.done, totalBytes: f.total }))
        : [],
      retriedBy: this.retriedBy,
      createdAt: this.createdAt,
      updatedAt: this.updatedAt,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
    };
  }
}
