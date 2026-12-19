import type { Job } from "@hf-cloner/shared";
import { FileText, Pause, Play, RotateCcw, Square, Zap } from "lucide-react";
import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/alert-dialog.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Tooltip } from "@/components/ui/misc.tsx";
import { api } from "@/lib/api.ts";
import { useAction } from "@/lib/mutations.ts";
import { qk } from "@/lib/queries.ts";
import { EditFilesDialog } from "./edit-files-dialog.tsx";

/** Inline controls for a single job, shown according to its status. */
export function JobActions({ job, compact = false }: { job: Job; compact?: boolean }) {
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [editFiles, setEditFiles] = useState(false);

  const pause = useAction(() => api.jobs.pause(job.id), { failure: "Couldn't pause" });
  const resume = useAction(() => api.jobs.resume(job.id), { failure: "Couldn't resume" });
  const runNow = useAction(() => api.jobs.runNow(job.id), {
    success: "Moved to the front of the queue",
    failure: "Couldn't prioritise",
  });
  const retry = useAction(() => api.jobs.retry(job.id), {
    success: "Retrying",
    failure: "Couldn't retry",
    invalidate: [qk.archives],
  });
  const cancel = useAction(() => api.jobs.cancel(job.id), {
    success: "Job cancelled",
    failure: "Couldn't cancel",
    invalidate: [qk.archives],
    onSuccess: () => setConfirmCancel(false),
  });

  const size = compact ? "sm" : "sm";
  const isActive = job.status === "running" || job.status === "queued" || job.status === "paused";

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {job.status === "queued" ? (
        <Tooltip content="Start this job now, pausing another if needed">
          <Button
            size={size}
            variant="secondary"
            loading={runNow.isPending}
            onClick={() => runNow.mutate()}
          >
            <Zap />
            Run now
          </Button>
        </Tooltip>
      ) : null}
      {job.status === "running" || job.status === "queued" ? (
        <Button
          size={size}
          variant="secondary"
          loading={pause.isPending}
          onClick={() => pause.mutate()}
        >
          <Pause />
          Pause
        </Button>
      ) : null}
      {job.status === "paused" ? (
        <>
          <Button size={size} loading={resume.isPending} onClick={() => resume.mutate()}>
            <Play />
            Resume
          </Button>
          {job.type === "download" ? (
            <Button size={size} variant="secondary" onClick={() => setEditFiles(true)}>
              <FileText />
              Edit files
            </Button>
          ) : null}
        </>
      ) : null}
      {job.status === "error" ? (
        <Button size={size} loading={retry.isPending} onClick={() => retry.mutate()}>
          <RotateCcw />
          Retry
        </Button>
      ) : null}
      {isActive ? (
        <Tooltip content="Cancel job">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label="Cancel job"
            onClick={() => setConfirmCancel(true)}
          >
            <Square />
          </Button>
        </Tooltip>
      ) : null}

      <ConfirmDialog
        open={confirmCancel}
        onOpenChange={setConfirmCancel}
        title="Cancel this job?"
        description={
          job.type === "download"
            ? "The download stops for good. Files already completed stay in the archive; partial data is discarded."
            : "The job stops for good. You can start it again later."
        }
        confirmLabel="Cancel job"
        destructive
        loading={cancel.isPending}
        onConfirm={() => cancel.mutate()}
      />
      {editFiles ? (
        <EditFilesDialog job={job} open={editFiles} onOpenChange={setEditFiles} />
      ) : null}
    </div>
  );
}
