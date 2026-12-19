import { type Archive, formatBytes, formatRelative, type Job } from "@hf-cloner/shared";
import { Link } from "@tanstack/react-router";
import { ArrowUpRight, CircleCheck, Download, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button.tsx";
import { Progress } from "@/components/ui/misc.tsx";
import { pct } from "@/lib/utils.ts";
import { jobKind, progressTone, StatusPill } from "../jobs/job-meta.tsx";

/** Our side of the story for a Hub model: in flight, archived, or not yet. */
export function ArchivePanel({
  repoId,
  totalBytes,
  archive,
  job,
  onArchive,
  onUpdate,
}: {
  repoId: string;
  totalBytes: number;
  archive?: Archive;
  job?: Job;
  onArchive: () => void;
  onUpdate: () => void;
}) {
  return (
    <section className="grid gap-3 rounded-lg border border-border bg-surface p-4 shadow-soft">
      <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
        In your archive
      </h2>

      {job ? (
        <div className="grid gap-2">
          <div className="flex items-center justify-between gap-2 text-sm">
            <span className="font-medium">{jobKind(job).label}</span>
            <StatusPill status={job.status} />
          </div>
          <Progress value={job.percent} tone={progressTone(job.status)} />
          <span className="num text-xs text-muted-foreground">
            {formatBytes(job.doneBytes)} of {formatBytes(job.totalBytes)}
          </span>
        </div>
      ) : null}

      {archive ? (
        <div className="grid gap-2">
          <div className="flex items-center gap-2 text-sm font-medium">
            {archive.complete ? (
              <>
                <CircleCheck className="size-4 text-success" /> Archived
              </>
            ) : (
              <>
                {archive.nDownloaded} of {archive.nFiles} files on disk
              </>
            )}
          </div>
          <Progress
            value={pct(archive.sizeBytes, archive.totalBytes)}
            tone={archive.complete ? "success" : "warning"}
          />
          <p className="num text-xs text-muted-foreground">
            {formatBytes(archive.sizeBytes)} in {archive.storeName ?? "store"} · checked{" "}
            {formatRelative(archive.lastChecked)}
          </p>
          {archive.updateAvailable ? (
            <Button onClick={onUpdate}>
              <RefreshCw />
              Update available…
            </Button>
          ) : null}
          <Button asChild variant="secondary">
            <Link to="/archives/$" params={{ _splat: repoId }}>
              Open archive <ArrowUpRight />
            </Link>
          </Button>
        </div>
      ) : job ? null : (
        <div className="grid gap-3">
          <p className="text-sm text-muted-foreground">
            Not in the safe yet. The full snapshot is{" "}
            <span className="num text-foreground">{formatBytes(totalBytes)}</span>.
          </p>
          <Button onClick={onArchive}>
            <Download />
            Add to safe
          </Button>
        </div>
      )}
    </section>
  );
}
