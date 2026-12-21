import { formatBytes, repoType } from "@lmsafe/shared";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { TriangleExclamationPoint } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { RepoId } from "@/components/bits.tsx";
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
import { Label } from "@/components/ui/input.tsx";
import { Skeleton } from "@/components/ui/misc.tsx";
import { api, errorMessage } from "@/lib/api.ts";
import { useAction } from "@/lib/mutations.ts";
import { filesQuery, hubModelQuery, qk, storesQuery } from "@/lib/queries.ts";
import { useGgufTagger } from "../models/memory.tsx";
import { StoreSelect } from "../stores/store-select.tsx";
import { defaultLockReason, FilePicker, selectionBytes } from "./file-picker.tsx";

/**
 * Archive a Hub repo: pick the target store and which files to fetch.
 * For a repo that's already archived, the store is fixed and only missing
 * files can be added.
 */
export function ArchiveDialog({
  repoId,
  open,
  onOpenChange,
  initialSelection,
}: {
  repoId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Preselect only these paths (defaults to everything not yet on disk). */
  initialSelection?: readonly string[];
}) {
  const navigate = useNavigate();
  const files = useQuery({ ...filesQuery(repoId), enabled: open });
  const stores = useQuery({ ...storesQuery, enabled: open });
  // GGUF quant tags from the model page's details, when they are already loaded (never a new Hub call).
  const model = useQuery({ ...hubModelQuery(repoId), enabled: false });
  const ggufTag = useGgufTagger(repoType(repoId) === "model" ? model.data?.memory : null);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [storeId, setStoreId] = useState<string | undefined>(undefined);
  const [seededFor, setSeededFor] = useState<string | null>(null);

  // Seed the selection (everything not on disk yet) once per repo.
  useEffect(() => {
    if (files.data && seededFor !== repoId) {
      const only = initialSelection ? new Set(initialSelection) : null;
      setSelected(
        new Set(
          files.data.files
            .filter((f) => !defaultLockReason(f) && (!only || only.has(f.path)))
            .map((f) => f.path),
        ),
      );
      setSeededFor(repoId);
    }
  }, [files.data, repoId, seededFor, initialSelection]);

  const archived = files.data?.archived ?? false;
  const effectiveStoreId =
    (archived ? files.data?.storeId : storeId) ??
    stores.data?.find((s) => s.isDefault)?.id ??
    stores.data?.[0]?.id;
  const store = stores.data?.find((s) => s.id === effectiveStoreId);

  const list = files.data?.files ?? [];
  const bytes = selectionBytes(list, selected);
  const lowSpace = store?.freeBytes != null && bytes > store.freeBytes;
  const everything = useMemo(
    () => list.every((f) => selected.has(f.path) || defaultLockReason(f) !== null),
    [list, selected],
  );

  const create = useAction(
    () =>
      api.archives.create({
        repoId,
        storeId: effectiveStoreId,
        // The whole repo when nothing is left out, so the archive tracks it as a full snapshot.
        files: everything ? undefined : [...selected],
      }),
    {
      failure: "Couldn't start the download",
      invalidate: [qk.archives, qk.files(repoId), qk.stores],
      onSuccess: () => {
        onOpenChange(false);
        toast.success(archived ? `Adding files to ${repoId}` : `Archiving ${repoId}`, {
          action: { label: "View jobs", onClick: () => void navigate({ to: "/jobs" }) },
        });
      },
    },
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex min-w-0 items-center gap-2">
            {archived ? "Add files" : "Archive"}
            <RepoId repoId={repoId} className="text-[15px]" />
          </DialogTitle>
          <DialogDescription>
            {archived
              ? "This model is already archived. Pick missing files to fetch into its store."
              : "Choose where to store the snapshot and which files to fetch."}
          </DialogDescription>
        </DialogHeader>

        {files.isPending || stores.isPending ? (
          <div className="grid gap-3">
            <Skeleton className="h-9" />
            <Skeleton className="h-9" />
            <Skeleton className="h-60" />
          </div>
        ) : files.isError ? (
          <ErrorState error={errorMessage(files.error)} onRetry={() => files.refetch()} />
        ) : stores.isError ? (
          <ErrorState error={errorMessage(stores.error)} onRetry={() => stores.refetch()} />
        ) : (
          <div className="grid min-h-0 gap-4">
            <div className="grid gap-2">
              <Label htmlFor="archive-store">Data store</Label>
              <StoreSelect
                id="archive-store"
                stores={stores.data}
                value={effectiveStoreId}
                onChange={setStoreId}
                disabled={archived}
              />
              {store ? (
                <p className="truncate font-mono text-xs text-muted-foreground" title={store.path}>
                  {store.path}
                </p>
              ) : null}
            </div>
            <FilePicker
              files={list}
              selected={selected}
              onChange={setSelected}
              tag={ggufTag ? (f) => ggufTag(f.path) : undefined}
            />
          </div>
        )}

        <DialogFooter className="items-center sm:justify-between">
          <div className="grid gap-0.5 text-xs">
            <span className="num text-muted-foreground">
              {selected.size} of {list.length} files ·{" "}
              <span className="text-foreground">{formatBytes(bytes)}</span>
              {store?.freeBytes != null ? ` · ${formatBytes(store.freeBytes)} free` : ""}
            </span>
            {lowSpace ? (
              <span className="flex items-center gap-1 text-danger">
                <TriangleExclamationPoint className="size-3.5" />
                Not enough free space in this store
              </span>
            ) : null}
          </div>
          <div className="flex flex-col-reverse gap-2 sm:flex-row">
            <Button variant="secondary" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              disabled={selected.size === 0 || !effectiveStoreId || !files.data}
              loading={create.isPending}
              onClick={() => create.mutate()}
            >
              {archived ? "Fetch files" : "Start archiving"}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
