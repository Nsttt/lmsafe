import { type Archive, formatBytes, type Job } from "@hf-cloner/shared";
import { Progress } from "@/components/ui/misc.tsx";
import { pct } from "@/lib/utils.ts";
import { jobKind, progressTone } from "../jobs/job-meta.tsx";

/** Size + completeness for an archive, switching to live job progress when one runs. */
export function ArchiveProgress({ archive, job }: { archive: Archive; job?: Job }) {
  if (job) {
    return (
      <div className="grid min-w-0 gap-1">
        <Progress value={job.percent} tone={progressTone(job.status)} className="h-1" />
        <span className="num text-xs text-muted-foreground">
          {jobKind(job).label} {Math.floor(job.percent)}% · {job.status}
        </span>
      </div>
    );
  }
  const complete = archive.complete;
  return (
    <div className="grid min-w-0 gap-1">
      <Progress
        value={pct(archive.sizeBytes, archive.totalBytes)}
        tone={complete ? "success" : "warning"}
        className="h-1"
      />
      <span className="num text-xs text-muted-foreground">
        {formatBytes(archive.sizeBytes)}
        {complete ? "" : ` of ${formatBytes(archive.totalBytes)}`}
        {" · "}
        {archive.nDownloaded}/{archive.nFiles} files
      </span>
    </div>
  );
}
