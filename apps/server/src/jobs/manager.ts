/**
 * Job scheduling: downloads, moves and integrity verifications.
 *
 * - Two lanes run independently: transfers (download + move, `maxActive`
 *   at once) and verifies (`maxVerify`), so hashing a finished model never
 *   blocks the next download.
 * - The queue is ordered by `position`. "Run now" moves a job to the front
 *   and, if its lane is full, preempts the running job that has made the
 *   least progress (it goes back to queued and resumes later).
 * - Pause, resume, cancel and preemption all go through an AbortController;
 *   the runners leave resumable state on disk.
 * - Jobs are persisted. On startup, jobs that were running are re-queued.
 *
 * The work itself is done by injected runners (see runners.ts).
 */

import type { Job as ApiJob, JobType } from "@lmsafe/shared";
import { FINISHED_JOB_STATUSES } from "@lmsafe/shared";
import type { Db } from "../db/index.ts";
import { nowIso } from "../db/index.ts";
import deleteFinishedJobs from "../db/queries/delete_finished_jobs.sql";
import getJob from "../db/queries/get_job.sql";
import listFinishedJobs from "../db/queries/list_finished_jobs.sql";
import listUnfinishedJobs from "../db/queries/list_unfinished_jobs.sql";
import pruneFinishedJobs from "../db/queries/prune_finished_jobs.sql";
import upsertJob from "../db/queries/upsert_job.sql";
import type { Events, Log } from "../events.ts";
import { describeError } from "../fs/errors.ts";
import { Job, type JobInit, type StopIntent } from "./job.ts";

export type Runner = (job: Job, signal: AbortSignal) => Promise<void>;

export interface Runners {
  download: Runner;
  move: Runner;
  verify: Runner;
}

export interface ManagerOptions {
  db: Db;
  events: Events;
  log: Log;
  maxActive: number;
  maxVerify: number;
  runners: Runners;
  /** Called after a job reaches `done` (e.g. to chain a verify after a download). */
  onDone?: (job: Job) => void | Promise<void>;
  /**
   * Called when a job is cancelled, before the cancellation is visible (e.g. to
   * drop an update's staged files). Errors are logged, never fatal.
   */
  onCancelled?: (job: Job) => void | Promise<void>;
  /** Called after a job ends in `error`, with what it threw. Must not throw or block. */
  onFailed?: (job: Job, err: unknown) => void;
}

type Lane = "transfer" | "verify";
const laneOf = (type: JobType): Lane => (type === "verify" ? "verify" : "transfer");

export class JobConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JobConflictError";
  }
}

const HISTORY_LIMIT = 100;
const PERSIST_PROGRESS_MS = 5000;

/** Live job totals: queued or running, running, and their combined download rate. */
export interface JobCounts {
  active: number;
  running: number;
  rate: number;
}

export class JobManager {
  readonly #o: ManagerOptions;
  readonly #jobs = new Map<string, Job>();
  #ticker: NodeJS.Timeout | null = null;
  #lastPersist = 0;
  #shuttingDown = false;

  constructor(options: ManagerOptions) {
    this.#o = options;
  }

  /** Load unfinished jobs from the DB (re-queueing interrupted ones) and start scheduling. */
  start(): void {
    for (const row of listUnfinishedJobs.runSync(this.#o.db)) {
      const job = Job.fromRow(row);
      if (job.status === "running") {
        job.status = "queued";
      } // interrupted by a restart
      this.#jobs.set(job.id, job);
      this.#persist(job);
    }
    this.#ticker = setInterval(() => this.#tick(), 1000);
    this.#ticker.unref();
    this.#schedule();
  }

  // ---------------------------------------------------------------- queries

  get(id: string): Job | undefined {
    return this.#jobs.get(id);
  }

  /** Active jobs in queue order, then recent history. */
  list(scope: "active" | "all" = "all"): Array<ApiJob> {
    const active = [...this.#jobs.values()]
      .filter((j) => j.active)
      .sort((a, b) => statusRank(a) - statusRank(b) || a.position - b.position);
    const out = active.map((j) => j.toApi());
    if (scope === "active") {
      return out;
    }
    const seen = new Set(out.map((j) => j.id));
    const finishedInMemory = [...this.#jobs.values()].filter((j) => !j.active);
    const finished = new Map<string, ApiJob>();
    for (const row of listFinishedJobs.runSync(this.#o.db, { limit: HISTORY_LIMIT })) {
      finished.set(row.id, Job.fromRow(row).toApi());
    }
    for (const j of finishedInMemory) {
      finished.set(j.id, j.toApi());
    }
    const history = [...finished.values()]
      .filter((j) => !seen.has(j.id))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, HISTORY_LIMIT);
    return [...out, ...history];
  }

  /** A job by id, from memory or history. */
  find(id: string): ApiJob | null {
    const job = this.#jobs.get(id);
    if (job) {
      return job.toApi();
    }
    const row = getJob.runSync(this.#o.db, { id });
    return row ? Job.fromRow(row).toApi() : null;
  }

  activeFor(repoId: string, type?: JobType): Array<Job> {
    return [...this.#jobs.values()].filter(
      (j) => j.active && j.repoId === repoId && (type === undefined || j.type === type),
    );
  }

  /** Bytes still to be written into `storeId` by queued/running jobs. */
  pendingBytes(storeId: string, excludeJobId?: string): number {
    let total = 0;
    for (const j of this.#jobs.values()) {
      if (j.id === excludeJobId || j.storeId !== storeId) {
        continue;
      }
      if (j.type === "verify" || !(j.status === "queued" || j.status === "running")) {
        continue;
      }
      total += Math.max(0, j.totalBytes - j.doneBytes);
    }
    return total;
  }

  counts(): JobCounts {
    let active = 0;
    let running = 0;
    let rate = 0;
    for (const j of this.#jobs.values()) {
      if (!j.active) {
        continue;
      }
      active++;
      if (j.status === "running") {
        running++;
        if (j.type !== "verify") {
          rate += j.rate;
        }
      }
    }
    return { active, running, rate: Math.round(rate) };
  }

  // ------------------------------------------------------------- mutations

  enqueue(init: Omit<JobInit, "position">): Job {
    const job = Job.create({ ...init, position: this.#nextPosition() });
    this.#jobs.set(job.id, job);
    this.#persist(job);
    this.#schedule();
    return job;
  }

  pause(id: string): Job {
    const job = this.#require(id);
    this.#assertStoppable(job);
    if (job.status === "running") {
      this.#stop(job, "pause");
    } else if (job.status === "queued") {
      this.#setStatus(job, "paused");
    } else {
      throw new JobConflictError(`cannot pause a ${job.status} job`);
    }
    return job;
  }

  resume(id: string): Job {
    const job = this.#require(id);
    if (job.status !== "paused") {
      throw new JobConflictError(`cannot resume a ${job.status} job`);
    }
    this.#assertNotMoving(job);
    job.error = null;
    this.#setStatus(job, "queued");
    this.#schedule();
    return job;
  }

  /** Resolves once the job has stopped and its cancellation hook has run. */
  async cancel(id: string): Promise<Job> {
    const job = this.#require(id);
    this.#assertStoppable(job);
    if (job.status === "running") {
      this.#stop(job, "cancel");
      await job.running;
    } else if (job.status === "queued" || job.status === "paused") {
      await this.#cancelIdle(job);
    } else {
      throw new JobConflictError(`cannot cancel a ${job.status} job`);
    }
    return job;
  }

  /** Move a queued job to the front; preempt a running one if its lane is full. */
  runNow(id: string): Job {
    const job = this.#require(id);
    if (job.status === "paused") {
      this.#assertNotMoving(job);
      job.error = null;
      job.status = "queued";
    }
    if (job.status !== "queued") {
      throw new JobConflictError(`cannot prioritise a ${job.status} job`);
    }
    job.position = this.#frontPosition();
    this.#persist(job);
    const lane = laneOf(job.type);
    const running = [...this.#jobs.values()].filter(
      (j) => j.status === "running" && laneOf(j.type) === lane && !j.stopIntent,
    );
    const preemptible = running.filter((j) => !j.uninterruptible);
    if (running.length >= this.#cap(lane) && preemptible.length > 0) {
      // Demote the job furthest from done: the least work to redo.
      const victim = preemptible.reduce((a, b) => (b.percent < a.percent ? b : a));
      this.#stop(victim, "preempt");
    } else {
      this.#schedule();
    }
    return job;
  }

  /** Mark an errored/cancelled job as superseded by `replacement`. */
  markRetried(old: ApiJob, replacementId: string): void {
    const job = this.#jobs.get(old.id);
    if (job) {
      job.retriedBy = replacementId;
      this.#setStatus(job, "retried");
      return;
    }
    const row = getJob.runSync(this.#o.db, { id: old.id });
    if (!row) {
      return;
    }
    const loaded = Job.fromRow(row);
    loaded.retriedBy = replacementId;
    loaded.status = "retried";
    loaded.updatedAt = nowIso();
    this.#persist(loaded);
  }

  /** Update a job's totals (e.g. after its file selection changed). */
  update(
    job: Job,
    patch: Partial<Pick<Job, "totalBytes" | "doneBytes" | "storeId" | "sha">>,
  ): void {
    Object.assign(job, patch);
    this.#persist(job);
  }

  clearFinished(): number {
    for (const [id, j] of this.#jobs) {
      if (!j.active) {
        this.#jobs.delete(id);
      }
    }
    const removed = deleteFinishedJobs.runSync(this.#o.db).length;
    this.#o.events.jobsChanged();
    return removed;
  }

  pruneHistory(days: number): void {
    const before = new Date(Date.now() - days * 86_400_000).toISOString();
    pruneFinishedJobs.runSync(this.#o.db, { before });
    for (const [id, j] of this.#jobs) {
      if (!j.active && j.updatedAt < before) {
        this.#jobs.delete(id);
      }
    }
  }

  /** Cancel every active job for a repo and wait for running ones to stop. */
  async cancelAllFor(repoId: string): Promise<void> {
    const jobs = this.activeFor(repoId);
    // An uninterruptible run (a commit) isn't stopped, only waited for.
    for (const j of jobs) {
      if (j.status === "running") {
        this.#stop(j, "cancel");
      }
    }
    await Promise.all(jobs.map((j) => (j.status === "running" ? j.running : this.#cancelIdle(j))));
  }

  /** Stop running jobs (they resume on next start) and stop scheduling. */
  async shutdown(timeoutMs = 10_000): Promise<void> {
    this.#shuttingDown = true;
    if (this.#ticker) {
      clearInterval(this.#ticker);
    }
    const running = [...this.#jobs.values()].filter((j) => j.status === "running");
    for (const j of running) {
      this.#stop(j, "shutdown");
    }
    const all = Promise.all(running.map((j) => j.running ?? Promise.resolve()));
    await Promise.race([all, new Promise((r) => setTimeout(r, timeoutMs).unref())]);
  }

  // -------------------------------------------------------------- internals

  #require(id: string): Job {
    const job = this.#jobs.get(id);
    if (!job) {
      throw new JobConflictError("job not found or already finished");
    }
    return job;
  }

  /** A paused download stays paused while its model is moved (it would race the copy). */
  #assertNotMoving(job: Job): void {
    if (job.type === "download" && this.activeFor(job.repoId, "move").length > 0) {
      throw new JobConflictError("the model is being moved; resume this once the move is done");
    }
  }

  #assertStoppable(job: Job): void {
    if (job.uninterruptible) {
      throw new JobConflictError(
        "the update is being committed and can't be stopped; it finishes in a moment",
      );
    }
  }

  /** Cancel a job that isn't running. */
  async #cancelIdle(job: Job): Promise<void> {
    job.finishedAt = nowIso();
    job.status = "cancelled";
    await this.#runCancelled(job);
    this.#persist(job);
  }

  async #runCancelled(job: Job): Promise<void> {
    if (!this.#o.onCancelled) {
      return;
    }
    try {
      await this.#o.onCancelled(job);
    } catch (error) {
      this.#o.log.error({ err: error, job: job.id }, "post-cancel hook failed");
    }
  }

  #cap(lane: Lane): number {
    return lane === "verify" ? this.#o.maxVerify : this.#o.maxActive;
  }

  #nextPosition(): number {
    let max = 0;
    for (const j of this.#jobs.values()) {
      if (j.active) {
        max = Math.max(max, j.position);
      }
    }
    return max + 1;
  }

  #frontPosition(): number {
    let min = Number.POSITIVE_INFINITY;
    for (const j of this.#jobs.values()) {
      if (j.active) {
        min = Math.min(min, j.position);
      }
    }
    return Number.isFinite(min) ? min - 1 : 0;
  }

  #persist(job: Job): void {
    job.updatedAt = nowIso();
    upsertJob.runSync(this.#o.db, job.toParams());
    this.#o.events.jobsChanged();
  }

  #setStatus(job: Job, status: Job["status"]): void {
    job.status = status;
    this.#persist(job);
  }

  #stop(job: Job, intent: StopIntent): void {
    if (!job.controller || job.uninterruptible) {
      return;
    }
    // A cancel or shutdown overrides a softer intent already in flight.
    if (!job.stopIntent || intent === "cancel" || intent === "shutdown") {
      job.stopIntent = intent;
    }
    job.controller.abort(new DOMException(`job ${intent}`, "AbortError"));
  }

  #schedule(): void {
    if (this.#shuttingDown) {
      return;
    }
    const free: Record<Lane, number> = {
      transfer: this.#o.maxActive,
      verify: this.#o.maxVerify,
    };
    for (const j of this.#jobs.values()) {
      if (j.status === "running") {
        free[laneOf(j.type)]--;
      }
    }
    const queued = [...this.#jobs.values()]
      .filter((j) => j.status === "queued")
      .sort((a, b) => a.position - b.position);
    for (const job of queued) {
      const lane = laneOf(job.type);
      if (free[lane] <= 0) {
        continue;
      }
      free[lane]--;
      this.#launch(job);
    }
  }

  #launch(job: Job): void {
    const controller = new AbortController();
    job.controller = controller;
    job.stopIntent = null;
    job.error = null;
    job.resetRuntime();
    job.startedAt ??= nowIso();
    this.#setStatus(job, "running");
    const runner = this.#o.runners[job.type];
    job.running = (async () => {
      let ok = false;
      // What the runner threw, for the failure hook; set whenever the job ends in error.
      let failure: unknown;
      try {
        await runner(job, controller.signal);
        ok = !controller.signal.aborted;
        if (!ok) {
          throw controller.signal.reason;
        }
      } catch (error) {
        if (controller.signal.aborted) {
          const intent = job.stopIntent ?? "pause";
          job.status = intent === "pause" ? "paused" : intent === "cancel" ? "cancelled" : "queued";
          if (job.status === "cancelled") {
            job.finishedAt = nowIso();
          }
        } else {
          job.status = "error";
          failure = error;
          job.error = describeError(error);
          job.finishedAt = nowIso();
          this.#o.log.warn({ job: job.id, repo: job.repoId, err: job.error }, "job failed");
        }
      }
      if (ok) {
        job.status = "done";
        job.finishedAt = nowIso();
        if (job.totalBytes > 0) {
          job.doneBytes = job.totalBytes;
        }
      }
      job.controller = null;
      job.stopIntent = null;
      job.uninterruptible = false;
      job.rate = 0;
      job.activeFiles.clear();
      if (job.status === "cancelled") {
        await this.#runCancelled(job);
      }
      this.#persist(job);
      if (job.status === "error" && this.#o.onFailed) {
        try {
          this.#o.onFailed(job, failure);
        } catch (error) {
          this.#o.log.error({ err: error, job: job.id }, "job failure hook failed");
        }
      }
      if (ok && this.#o.onDone && !this.#shuttingDown) {
        try {
          await this.#o.onDone(job);
        } catch (error) {
          this.#o.log.error({ err: error, job: job.id }, "post-job hook failed");
        }
      }
    })().finally(() => {
      job.running = null;
      this.#schedule();
    });
  }

  #tick(): void {
    let any = false;
    const now = Date.now();
    for (const j of this.#jobs.values()) {
      if (j.status !== "running") {
        continue;
      }
      any = true;
      j.sampleRate(now);
    }
    if (!any) {
      return;
    }
    this.#o.events.jobsChanged();
    if (now - this.#lastPersist >= PERSIST_PROGRESS_MS) {
      this.#lastPersist = now;
      for (const j of this.#jobs.values()) {
        if (j.status === "running") {
          upsertJob.runSync(this.#o.db, j.toParams());
        }
      }
    }
  }
}

function statusRank(j: Job): number {
  return j.status === "running" ? 0 : j.status === "queued" ? 1 : 2;
}

export const isFinishedStatus = (s: string) =>
  (FINISHED_JOB_STATUSES as ReadonlyArray<string>).includes(s);
