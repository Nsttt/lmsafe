import { type Archive, formatBytes, shortSha } from "@lmsafe/shared";
import { RefreshCw, Trash } from "lucide-react";
import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/alert-dialog.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Progress } from "@/components/ui/misc.tsx";
import { api } from "@/lib/api.ts";
import { useAction } from "@/lib/mutations.ts";
import { qk } from "@/lib/queries.ts";
import { pct } from "@/lib/utils.ts";

/**
 * An update that hasn't been committed. The archive keeps serving its current
 * commit until every new file is in. `stopped` means no job holds it (it
 * failed, or the catalog was rebuilt), so it can be resumed or discarded here;
 * a paused job is resumed or cancelled from its own card.
 */
export function PendingUpdateCallout({ archive, stopped }: { archive: Archive; stopped: boolean }) {
  const pending = archive.pendingUpdate;
  const [confirm, setConfirm] = useState(false);
  const resume = useAction(
    () => api.archives.update(archive.repoId, archive.fullSnapshot ? "all" : "changed"),
    { success: "Update resumed", failure: "Couldn't resume the update", invalidate: [qk.archives] },
  );
  const discard = useAction(() => api.archives.discardUpdate(archive.repoId), {
    success: "Update discarded",
    failure: "Couldn't discard the update",
    invalidate: [qk.archives, qk.stores],
    onSuccess: () => setConfirm(false),
  });
  if (!pending) {
    return null;
  }

  const committing = pending.state === "committing";
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-info/30 bg-info-soft p-4 text-info-soft-foreground sm:flex-row sm:items-center sm:justify-between">
      <div className="grid min-w-0 flex-1 gap-2">
        <div className="flex gap-3">
          <RefreshCw className="mt-0.5 size-5 shrink-0" />
          <div className="grid gap-1 text-sm">
            <p className="font-medium">
              {committing ? "Switching" : "Updating"} to{" "}
              <span className="num">{shortSha(pending.sha)}</span>
              {stopped && !committing ? " (stopped)" : ""}
            </p>
            <p className="opacity-80">
              {committing
                ? "The new files are being swapped in. This always runs to the end, even across a restart."
                : `${formatBytes(pending.stagedBytes)} of ${formatBytes(pending.totalBytes)} downloaded ` +
                  `(${pending.nFiles} file${pending.nFiles === 1 ? "" : "s"}` +
                  (pending.nRemoved ? `, ${pending.nRemoved} removed upstream` : "") +
                  `). The archive stays at ${shortSha(archive.sha)} until everything is in, then switches over at once.`}
            </p>
          </div>
        </div>
        {committing ? null : (
          <Progress
            value={pct(pending.stagedBytes, pending.totalBytes)}
            label="Update downloaded"
          />
        )}
      </div>
      {stopped && !committing ? (
        <div className="flex shrink-0 gap-2">
          <Button loading={resume.isPending} onClick={() => resume.mutate()}>
            {resume.isPending ? null : <RefreshCw />}
            Resume
          </Button>
          <Button variant="secondary" onClick={() => setConfirm(true)}>
            <Trash />
            Discard
          </Button>
        </div>
      ) : null}
      <ConfirmDialog
        open={confirm}
        onOpenChange={setConfirm}
        title="Discard this update?"
        description={`The ${formatBytes(pending.stagedBytes)} downloaded for ${shortSha(pending.sha)} are deleted. The archive stays at ${shortSha(archive.sha)}, unchanged.`}
        confirmLabel="Discard update"
        destructive
        loading={discard.isPending}
        onConfirm={() => discard.mutate()}
      />
    </div>
  );
}
