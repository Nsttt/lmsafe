import { formatBytes, type UntrackedRepo } from "@lmsafe/shared";
import { TriangleExclamationPoint, X } from "lucide-react";
import { type Dispatch, type SetStateAction, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button.tsx";
import { Checkbox } from "@/components/ui/misc.tsx";
import { api } from "@/lib/api.ts";
import { useAction } from "@/lib/mutations.ts";
import { qk } from "@/lib/queries.ts";

interface UntrackedFoldersPanelProps {
  storeId: string;
  storeName: string;
  writable: boolean;
  folders: Array<UntrackedRepo>;
  onChange: Dispatch<SetStateAction<Array<UntrackedRepo>>>;
  onPendingChange?: (pending: boolean) => void;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/**
 * Inline checklist shown inside a StoreCard when a rescan discovers existing
 * Hugging Face folders without `.lmsafe.json`. Adopting registers them without
 * re-downloading files and starts background hash verification.
 */
export function UntrackedFoldersPanel({
  storeId,
  storeName,
  writable,
  folders,
  onChange,
  onPendingChange,
}: UntrackedFoldersPanelProps) {
  const [selected, setSelected] = useState<Set<string>>(
    () => new Set(folders.map((f) => f.repoId)),
  );
  const [errors, setErrors] = useState<Map<string, string>>(() => new Map());

  const selectedIds = folders.filter((f) => selected.has(f.repoId)).map((f) => f.repoId);
  const allState: boolean | "indeterminate" =
    folders.length > 0 && selectedIds.length === folders.length
      ? true
      : selectedIds.length > 0
        ? "indeterminate"
        : false;

  const adopt = useAction((repoIds: Array<string>) => api.stores.adopt(storeId, { repoIds }), {
    failure: "Couldn't adopt folders",
    invalidate: [qk.stores, qk.archives, qk.jobs],
    onSuccess: (res, requestedIds) => {
      const adoptedIds = new Set(res.adopted.map((a) => a.repoId));
      const requestedSet = new Set(requestedIds);

      setErrors((prev) => {
        const next = new Map(prev);
        for (const id of requestedSet) {
          next.delete(id);
        }
        for (const f of res.failed) {
          next.set(f.repoId, f.error);
        }
        return next;
      });
      setSelected((prev) => {
        const next = new Set(prev);
        for (const id of adoptedIds) {
          next.delete(id);
        }
        return next;
      });
      onChange((prev) => prev.filter((f) => !adoptedIds.has(f.repoId)));

      const skippedMismatches = res.adopted.reduce((n, a) => n + a.sizeMismatches.length, 0);
      const mismatchNote =
        skippedMismatches > 0
          ? `Skipped ${plural(skippedMismatches, "file")} whose size differed from the Hub.`
          : undefined;

      if (res.adopted.length > 0 && res.failed.length === 0) {
        toast.success(
          `Adopted ${plural(res.adopted.length, "folder")} in ${storeName}; verifying in the background`,
          mismatchNote ? { description: mismatchNote } : undefined,
        );
      } else if (res.adopted.length > 0) {
        toast.warning(
          `Adopted ${plural(res.adopted.length, "folder")} in ${storeName}; ${res.failed.length} failed`,
          mismatchNote ? { description: mismatchNote } : undefined,
        );
      } else if (res.failed.length === 1) {
        toast.error(`Couldn't adopt ${res.failed[0]!.repoId}`, {
          description: res.failed[0]!.error,
        });
      } else if (res.failed.length > 1) {
        toast.error(`Couldn't adopt ${plural(res.failed.length, "folder")}`, {
          description: "See the error on each folder below.",
        });
      }
    },
  });

  useEffect(() => {
    onPendingChange?.(adopt.isPending);
    return () => onPendingChange?.(false);
  }, [adopt.isPending, onPendingChange]);

  if (folders.length === 0) {
    return null;
  }

  const toggleAll = (on: boolean) => {
    setSelected(on ? new Set(folders.map((f) => f.repoId)) : new Set());
  };

  const toggleOne = (repoId: string, on: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) {
        next.add(repoId);
      } else {
        next.delete(repoId);
      }
      return next;
    });
  };

  const adoptLabel =
    selectedIds.length === 0
      ? "Adopt selected"
      : selectedIds.length === 1
        ? "Adopt"
        : `Adopt ${selectedIds.length} folders`;

  return (
    <div className="grid gap-3 rounded-md border border-border bg-surface-2/60 p-3.5">
      <div className="flex items-start justify-between gap-2">
        <div className="grid gap-0.5">
          <h3 className="text-xs font-semibold text-foreground">
            {plural(folders.length, "untracked folder")} found
          </h3>
          <p className="text-xs text-muted-foreground">
            Register existing folders without re-downloading, then verify against Hub checksums.
          </p>
        </div>
        <Button
          variant="ghost"
          size="icon-sm"
          className="-mt-1 -mr-1 size-7"
          disabled={adopt.isPending}
          onClick={() => onChange([])}
          aria-label="Dismiss untracked folders"
        >
          <X className="size-3.5" />
        </Button>
      </div>

      <div className="overflow-hidden rounded-md border border-border bg-surface">
        {folders.length > 1 ? (
          <div className="flex items-center justify-between gap-2 border-b border-border bg-surface-2 px-3 py-1.5 text-xs text-muted-foreground">
            <label className="flex cursor-pointer items-center gap-2.5 font-medium">
              <Checkbox
                checked={allState}
                disabled={adopt.isPending}
                onCheckedChange={(v) => toggleAll(v === true)}
                aria-label="Select all untracked folders"
              />
              <span>{allState === true ? "Deselect all" : "Select all"}</span>
            </label>
            <span className="num">
              {selectedIds.length} of {folders.length} selected
            </span>
          </div>
        ) : null}

        <ul className="scrollbar-thin max-h-60 divide-y divide-border/60 overflow-y-auto">
          {folders.map((folder) => {
            const err = errors.get(folder.repoId);
            return (
              <li key={folder.repoId} className="grid gap-1 px-3 py-2">
                <label className="flex cursor-pointer items-center gap-2.5 text-sm">
                  <Checkbox
                    checked={selected.has(folder.repoId)}
                    disabled={adopt.isPending}
                    onCheckedChange={(v) => toggleOne(folder.repoId, v === true)}
                  />
                  <span
                    className="min-w-0 flex-1 truncate font-mono text-[12.5px] text-foreground"
                    title={folder.repoId}
                  >
                    {folder.repoId}
                  </span>
                  <span className="num shrink-0 text-xs text-muted-foreground">
                    {folder.truncated
                      ? `${folder.fileCount}+ files · ≥${formatBytes(folder.sizeBytes)}`
                      : `${plural(folder.fileCount, "file")} · ${formatBytes(folder.sizeBytes)}`}
                  </span>
                </label>
                {err ? (
                  <p className="flex items-start gap-1.5 pl-6 text-xs text-danger">
                    <TriangleExclamationPoint className="mt-0.5 size-3.5 shrink-0" aria-hidden />
                    <span>{err}</span>
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button variant="ghost" size="sm" disabled={adopt.isPending} onClick={() => onChange([])}>
          Dismiss
        </Button>
        <Button
          size="sm"
          loading={adopt.isPending}
          disabled={!writable || selectedIds.length === 0}
          onClick={() => adopt.mutate(selectedIds)}
        >
          {adoptLabel}
        </Button>
      </div>
    </div>
  );
}
