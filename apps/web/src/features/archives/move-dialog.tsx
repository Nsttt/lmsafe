import { type Archive, formatBytes } from "@hf-cloner/shared";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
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
import { api } from "@/lib/api.ts";
import { useAction } from "@/lib/mutations.ts";
import { qk, storesQuery } from "@/lib/queries.ts";
import { StoreSelect } from "../stores/store-select.tsx";

export function MoveDialog({
  archive,
  open,
  onOpenChange,
}: {
  archive: Archive;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const stores = useQuery({ ...storesQuery, enabled: open });
  const [target, setTarget] = useState<string | undefined>(undefined);
  const others = stores.data?.filter((s) => s.id !== archive.storeId) ?? [];
  const store = others.find((s) => s.id === target);
  const tooBig = store?.freeBytes != null && archive.sizeBytes > store.freeBytes;

  const move = useAction(() => api.archives.move(archive.repoId, target ?? ""), {
    success: `Moving ${archive.repoId} to ${store?.name ?? "store"}`,
    failure: "Couldn't start the move",
    invalidate: [qk.archives, qk.stores],
    onSuccess: () => onOpenChange(false),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Move to another store</DialogTitle>
          <DialogDescription>
            {formatBytes(archive.sizeBytes)} currently in{" "}
            <span className="font-medium text-foreground">{archive.storeName ?? "its store"}</span>.
            The copy is resumable and the source is removed once it completes.
          </DialogDescription>
        </DialogHeader>
        {others.length === 0 && stores.isSuccess ? (
          <p className="rounded-md bg-muted px-3 py-2 text-sm text-muted-foreground">
            There are no other stores yet. Add one on the Stores page.
          </p>
        ) : (
          <div className="grid gap-2">
            <Label htmlFor="move-target">Destination</Label>
            <StoreSelect
              id="move-target"
              stores={stores.data ?? []}
              exclude={archive.storeId}
              value={target}
              onChange={setTarget}
            />
            {store ? (
              <p className="truncate font-mono text-xs text-muted-foreground">{store.path}</p>
            ) : null}
            {tooBig ? (
              <p className="text-xs text-danger">That store doesn't have enough free space.</p>
            ) : null}
          </div>
        )}
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button disabled={!target} loading={move.isPending} onClick={() => move.mutate()}>
            Move
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
