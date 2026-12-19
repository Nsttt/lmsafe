import {
  formatBytes,
  formatDuration,
  formatRate,
  formatRelative,
  type Job,
} from "@hf-cloner/shared";
import { Link } from "@tanstack/react-router";
import { RepoId } from "@/components/bits.tsx";
import { Progress } from "@/components/ui/misc.tsx";
import { cn, pct } from "@/lib/utils.ts";
import { JobActions } from "./job-actions.tsx";
import { jobDuration, jobKind, progressTone, StatusPill } from "./job-meta.tsx";

function basename(path: string): { dir: string; name: string } {
  const i = path.lastIndexOf("/");
  return i < 0 ? { dir: "", name: path } : { dir: path.slice(0, i + 1), name: path.slice(i + 1) };
}

function ActiveFiles({ job }: { job: Job }) {
  if (job.activeFiles.length === 0) return null;
  const shown = job.activeFiles.slice(0, 4);
  const more = job.activeFiles.length - shown.length;
  return (
    <ul className="grid gap-1.5 rounded-md bg-surface-2 p-2.5">
      {shown.map((f) => {
        const { dir, name } = basename(f.path);
        return (
          <li key={f.path} className="grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-1">
            <span className="min-w-0 truncate font-mono text-xs" title={f.path}>
              <span className="text-muted-foreground">{dir}</span>
              {name}
            </span>
            <span className="num text-[11px] text-muted-foreground">
              {formatBytes(f.doneBytes)} / {formatBytes(f.totalBytes)}
            </span>
            <Progress
              value={pct(f.doneBytes, f.totalBytes)}
              className="col-span-2 h-1"
              tone="accent"
              label={`${f.path} progress`}
            />
          </li>
        );
      })}
      {more > 0 ? (
        <li className="text-[11px] text-muted-foreground">+{more} more in flight</li>
      ) : null}
    </ul>
  );
}

/** A job with live progress, stats and its controls. */
export function JobCard({
  job,
  showActions = true,
  showFiles = true,
  className,
}: {
  job: Job;
  showActions?: boolean;
  showFiles?: boolean;
  className?: string;
}) {
  const kind = jobKind(job);
  const Icon = kind.icon;
  const finished = !["running", "queued", "paused"].includes(job.status);
  const duration = jobDuration(job);

  return (
    <article
      className={cn(
        "grid gap-3 rounded-lg border border-border bg-surface p-4 shadow-soft",
        job.status === "running" && "border-primary/25",
        className,
      )}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <div className="flex min-w-0 items-center gap-3">
          <div
            className={cn(
              "grid size-8 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground",
              job.status === "running" && "bg-primary-soft text-primary-soft-foreground",
            )}
          >
            <Icon className="size-4" />
          </div>
          <div className="grid min-w-0 gap-0.5">
            <Link
              to="/archives/$"
              params={{ _splat: job.repoId }}
              className="min-w-0 truncate rounded-sm hover:underline hover:decoration-muted-foreground/50 hover:underline-offset-4"
            >
              <RepoId repoId={job.repoId} />
            </Link>
            <span className="text-xs text-muted-foreground">
              {kind.label}
              {job.revision !== "main" ? ` · ${job.revision}` : ""}
              {" · "}
              {finished && job.finishedAt
                ? formatRelative(job.finishedAt)
                : `created ${formatRelative(job.createdAt)}`}
            </span>
          </div>
        </div>
        <StatusPill status={job.status} />
      </div>

      {job.status !== "retried" && job.status !== "cancelled" ? (
        <div className="grid gap-1.5">
          <Progress
            value={job.status === "done" ? 100 : job.percent}
            tone={progressTone(job.status)}
            label={`${job.repoId} progress`}
          />
          <div className="num flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span>
              <span className="text-foreground">{formatBytes(job.doneBytes)}</span> of{" "}
              {formatBytes(job.totalBytes)} · {Math.floor(job.percent)}%
            </span>
            <span className="flex gap-3">
              {job.status === "running" ? (
                <>
                  <span className="text-foreground">{formatRate(job.rate)}</span>
                  <span>ETA {formatDuration(job.eta)}</span>
                </>
              ) : finished && duration !== null ? (
                <span>took {formatDuration(duration)}</span>
              ) : null}
              {job.retries > 0 ? (
                <span className="text-warning-soft-foreground">
                  {job.retries} {job.retries === 1 ? "retry" : "retries"}
                </span>
              ) : null}
            </span>
          </div>
        </div>
      ) : null}

      {job.error ? (
        <p className="rounded-md border border-danger/25 bg-danger-soft px-3 py-2 text-xs break-words text-danger-soft-foreground">
          {job.error}
        </p>
      ) : null}

      {showFiles && job.status === "running" ? <ActiveFiles job={job} /> : null}

      {showActions ? <JobActions job={job} /> : null}
    </article>
  );
}
