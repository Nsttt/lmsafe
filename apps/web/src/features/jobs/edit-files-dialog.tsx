import { type FileEntry, formatBytes, type Job } from "@lmsafe/shared";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { ErrorState } from "@/components/page.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.tsx";
import { Skeleton } from "@/components/ui/misc.tsx";
import { api, errorMessage } from "@/lib/api.ts";
import { useAction } from "@/lib/mutations.ts";
import { filesQuery, qk } from "@/lib/queries.ts";
import { FilePicker, selectionBytes } from "../archive/file-picker.tsx";

const lockDownloaded = (f: FileEntry) => (f.downloaded ? "downloaded" : null);

/** Change which files a paused download will fetch when resumed. */
export function EditFilesDialog({
  job,
  open,
  onOpenChange,
}: {
  job: Job;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const files = useQuery({ ...filesQuery(job.repoId), enabled: open });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [seeded, setSeeded] = useState(false);

  useEffect(() => {
    if (files.data && !seeded) {
      setSelected(new Set(files.data.files.filter((f) => f.selected).map((f) => f.path)));
      setSeeded(true);
    }
  }, [files.data, seeded]);

  const save = useAction((paths: string[]) => api.jobs.setFiles(job.id, paths), {
    success: "File selection updated",
    failure: "Couldn't update files",
    invalidate: [qk.files(job.repoId), qk.archives],
    onSuccess: () => onOpenChange(false),
  });

  const list = files.data?.files ?? [];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Edit files</DialogTitle>
          <DialogDescription>
            Choose what this paused download fetches. Files already on disk are kept either way.
          </DialogDescription>
        </DialogHeader>
        {files.isPending ? (
          <div className="grid gap-2">
            <Skeleton className="h-9" />
            <Skeleton className="h-64" />
          </div>
        ) : files.isError ? (
          <ErrorState error={errorMessage(files.error)} onRetry={() => files.refetch()} />
        ) : (
          <FilePicker
            files={list}
            selected={selected}
            onChange={setSelected}
            lockReason={lockDownloaded}
            skipDuplicates
          />
        )}
        <DialogFooter className="items-center sm:justify-between">
          <span className="num text-xs text-muted-foreground">
            {selected.size} selected · {formatBytes(selectionBytes(list, selected))}
          </span>
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <Button variant="secondary" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              disabled={selected.size === 0 || !files.data}
              loading={save.isPending}
              onClick={() => save.mutate([...selected])}
            >
              Save selection
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
