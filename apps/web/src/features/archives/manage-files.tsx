import { type Archive, type FileEntry, formatBytes } from "@lmsafe/shared";
import { useQuery } from "@tanstack/react-query";
import { Download, Package, Trash } from "lucide-react";
import { useMemo, useState } from "react";
import { ErrorState } from "@/components/page.tsx";
import { ConfirmDialog } from "@/components/ui/alert-dialog.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card.tsx";
import { Skeleton, Tooltip } from "@/components/ui/misc.tsx";
import { FilterChips } from "@/components/ui/tabs.tsx";
import { api, errorMessage } from "@/lib/api.ts";
import { useAction } from "@/lib/mutations.ts";
import { filesQuery, qk } from "@/lib/queries.ts";
import { FilePicker } from "../archive/file-picker.tsx";

type View = "all" | "disk" | "missing";

const lockInFlight = (f: FileEntry) => (f.downloading ? "downloading" : null);

/** Per-file view of an archive: fetch missing files or remove downloaded ones. */
export function ManageFiles({ archive }: { archive: Archive }) {
  const files = useQuery(filesQuery(archive.repoId));
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [view, setView] = useState<View>("all");
  const [confirmRemove, setConfirmRemove] = useState(false);
  const bad = useMemo(() => new Set(archive.badFiles), [archive.badFiles]);

  const list = files.data?.files ?? [];
  const visible = useMemo(
    () =>
      list.filter((f) =>
        view === "disk" ? f.downloaded : view === "missing" ? !f.downloaded : true,
      ),
    [list, view],
  );

  const picked = list.filter((f) => selected.has(f.path));
  const toFetch = picked.filter((f) => !f.downloaded && !f.downloading);
  const toRemove = picked.filter((f) => f.downloaded && !f.downloading);
  const removeBytes = toRemove.reduce((s, f) => s + f.size, 0);
  const fetchBytes = toFetch.reduce((s, f) => s + f.size, 0);

  const add = useAction(
    () =>
      api.archives.addFiles(
        archive.repoId,
        toFetch.map((f) => f.path),
      ),
    {
      success: `Fetching ${toFetch.length} file${toFetch.length === 1 ? "" : "s"}`,
      failure: "Couldn't start the download",
      invalidate: [qk.files(archive.repoId), qk.archives],
      onSuccess: () => setSelected(new Set()),
    },
  );
  const remove = useAction(
    () =>
      api.archives.removeFiles(
        archive.repoId,
        toRemove.map((f) => f.path),
      ),
    {
      success: `Removed ${toRemove.length} file${toRemove.length === 1 ? "" : "s"}`,
      failure: "Couldn't remove files",
      invalidate: [qk.files(archive.repoId), qk.archives, qk.stores],
      onSuccess: () => {
        setSelected(new Set());
        setConfirmRemove(false);
      },
    },
  );

  const tag = (f: FileEntry) => (
    <>
      {bad.has(f.path) ? <Badge tone="danger">failed hash</Badge> : null}
      {f.packed ? (
        <Tooltip content="Stored packed to save space. Unpack the archive to get the plain file back.">
          <Badge tone="success">
            <Package /> packed
          </Badge>
        </Tooltip>
      ) : f.downloaded ? (
        <Badge tone="success">on disk</Badge>
      ) : f.selected ? (
        <Badge tone="warning">missing</Badge>
      ) : (
        <Badge tone="outline">not archived</Badge>
      )}
      {f.lfs ? (
        <span className="text-[10px] font-medium tracking-wide text-muted-foreground uppercase">
          lfs
        </span>
      ) : null}
    </>
  );

  return (
    <Card>
      <CardHeader>
        <div className="grid gap-1">
          <CardTitle>Files</CardTitle>
          <CardDescription>
            Select files to fetch what's missing, or free space by removing what you don't need.
          </CardDescription>
        </div>
        <FilterChips
          value={view}
          onChange={setView}
          options={[
            { value: "all", label: "All", count: list.length },
            { value: "disk", label: "On disk", count: list.filter((f) => f.downloaded).length },
            {
              value: "missing",
              label: "Not on disk",
              count: list.filter((f) => !f.downloaded).length,
            },
          ]}
        />
      </CardHeader>
      <CardContent className="grid gap-3">
        {files.isPending ? (
          <Skeleton className="h-72" />
        ) : files.isError ? (
          <ErrorState error={errorMessage(files.error)} onRetry={() => files.refetch()} />
        ) : (
          <FilePicker
            files={visible}
            selected={selected}
            onChange={setSelected}
            lockReason={lockInFlight}
            tag={tag}
          />
        )}
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <span className="num text-xs text-muted-foreground">{selected.size} selected</span>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="secondary"
              disabled={toRemove.length === 0}
              onClick={() => setConfirmRemove(true)}
            >
              <Trash />
              Remove {toRemove.length > 0 ? `${toRemove.length} (${formatBytes(removeBytes)})` : ""}
            </Button>
            <Button
              disabled={toFetch.length === 0}
              loading={add.isPending}
              onClick={() => add.mutate()}
            >
              {add.isPending ? null : <Download />}
              Fetch{" "}
              {toFetch.length > 0 ? `${toFetch.length} (${formatBytes(fetchBytes)})` : "missing"}
            </Button>
          </div>
        </div>
      </CardContent>

      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title={`Remove ${toRemove.length} file${toRemove.length === 1 ? "" : "s"}?`}
        description={`${formatBytes(removeBytes)} will be deleted from disk. You can fetch them again later.`}
        confirmLabel="Remove files"
        destructive
        loading={remove.isPending}
        onConfirm={() => remove.mutate()}
      />
    </Card>
  );
}
