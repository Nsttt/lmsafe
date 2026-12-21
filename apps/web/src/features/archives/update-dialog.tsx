import { type DiffStatus, formatBytes, type UpdateDiff } from "@lmsafe/shared";
import { useQuery } from "@tanstack/react-query";
import { ArrowRight } from "lucide-react";
import { useMemo, useState } from "react";
import { Sha } from "@/components/bits.tsx";
import { ErrorState } from "@/components/page.tsx";
import { Badge } from "@/components/ui/badge.tsx";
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
import { diffQuery, qk } from "@/lib/queries.ts";
import { cn } from "@/lib/utils.ts";

const TONE: Record<DiffStatus, "neutral" | "warning" | "danger" | "accent" | "outline"> = {
  changed: "warning",
  missing: "danger",
  new: "accent",
  removed: "outline",
  unchanged: "neutral",
};
const ORDER: Array<DiffStatus> = ["changed", "missing", "new", "removed", "unchanged"];

type Mode = "changed" | "all";

function bytesFor(diff: UpdateDiff, statuses: Array<DiffStatus>): number {
  return diff.files.filter((f) => statuses.includes(f.status)).reduce((s, f) => s + f.size, 0);
}

/** Review what changed upstream, then fetch only the changes or the full new snapshot. */
export function UpdateDialog({
  repoId,
  open,
  onOpenChange,
}: {
  repoId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const diff = useQuery({ ...diffQuery(repoId), enabled: open });
  const [mode, setMode] = useState<Mode>("changed");

  const counts = useMemo(() => {
    const c: Record<DiffStatus, number> = {
      changed: 0,
      missing: 0,
      new: 0,
      removed: 0,
      unchanged: 0,
    };
    for (const f of diff.data?.files ?? []) {
      c[f.status]++;
    }
    return c;
  }, [diff.data]);

  const sorted = useMemo(
    () =>
      [...(diff.data?.files ?? [])].sort(
        (a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.path.localeCompare(b.path),
      ),
    [diff.data],
  );

  const update = useAction(() => api.archives.update(repoId, mode), {
    success: `Updating ${repoId}`,
    failure: "Couldn't start the update",
    invalidate: [qk.archives, qk.files(repoId)],
    onSuccess: () => onOpenChange(false),
  });

  const d = diff.data;
  const options: Array<{ value: Mode; title: string; body: string; bytes: number }> = d
    ? [
        {
          value: "changed",
          title: "Changed files only",
          body: "Re-fetch changed and missing files in your current selection.",
          bytes: bytesFor(d, ["changed", "missing"]),
        },
        {
          value: "all",
          title: "Full new snapshot",
          body: "Mirror the whole new revision, including newly added files.",
          bytes: bytesFor(d, ["changed", "missing", "new"]),
        },
      ]
    : [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Update {repoId}</DialogTitle>
          <DialogDescription asChild>
            <div className="flex flex-wrap items-center gap-2">
              {d ? (
                <>
                  <Sha sha={d.localSha} />
                  <ArrowRight className="size-3.5" />
                  <Sha sha={d.remoteSha} className="text-foreground" />
                  <span>· files are compared by size, then hash</span>
                </>
              ) : (
                <span>Comparing your copy with the Hub…</span>
              )}
            </div>
          </DialogDescription>
        </DialogHeader>

        {diff.isPending ? (
          <div className="grid gap-2">
            <Skeleton className="h-16" />
            <Skeleton className="h-48" />
          </div>
        ) : diff.isError ? (
          <ErrorState error={errorMessage(diff.error)} onRetry={() => diff.refetch()} />
        ) : (
          <div className="grid min-h-0 gap-4">
            <div className="flex flex-wrap gap-1.5">
              {ORDER.flatMap((s) =>
                counts[s] > 0
                  ? [
                      <Badge key={s} tone={TONE[s]}>
                        {counts[s]} {s}
                      </Badge>,
                    ]
                  : [],
              )}
            </div>

            <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Update mode">
              {options.map((o) => (
                // A card-style radio; a native <input type="radio"> cannot hold this layout.
                <button
                  key={o.value}
                  type="button"
                  role="radio"
                  aria-checked={mode === o.value}
                  onClick={() => setMode(o.value)}
                  className={cn(
                    "grid gap-1 rounded-lg border p-3 text-left transition-colors",
                    mode === o.value
                      ? "border-primary bg-primary-soft/50 ring-1 ring-primary"
                      : "border-border hover:bg-muted/60",
                  )}
                >
                  <span className="flex items-center justify-between gap-2 text-sm font-medium">
                    {o.title}
                    <span className="num text-xs text-muted-foreground">
                      {formatBytes(o.bytes)}
                    </span>
                  </span>
                  <span className="text-xs text-muted-foreground">{o.body}</span>
                </button>
              ))}
            </div>

            <ul className="scrollbar-thin max-h-[min(18rem,35dvh)] overflow-y-auto rounded-md border border-border">
              {sorted.map((f) => (
                <li
                  key={f.path}
                  className="flex items-center gap-3 border-b border-border/60 px-3 py-1.5 last:border-0"
                >
                  <Badge tone={TONE[f.status]} className="w-20 justify-center">
                    {f.status}
                  </Badge>
                  <span
                    className={cn(
                      "min-w-0 flex-1 truncate font-mono text-[12.5px]",
                      f.status === "unchanged" && "text-muted-foreground",
                      f.status === "removed" && "line-through decoration-muted-foreground/60",
                    )}
                    title={f.path}
                  >
                    {f.path}
                  </span>
                  <span className="num shrink-0 text-xs text-muted-foreground">
                    {formatBytes(f.size)}
                  </span>
                </li>
              ))}
            </ul>
            {counts.removed > 0 ? (
              <p className="text-xs text-muted-foreground">
                Files removed upstream are deleted from your copy when the update runs.
              </p>
            ) : null}
          </div>
        )}

        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={!d} loading={update.isPending} onClick={() => update.mutate()}>
            Update
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
