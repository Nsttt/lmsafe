import {
  formatBytes,
  type Store,
  type StoreImportResult,
  type UntrackedRepo,
} from "@lmsafe/shared";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import {
  Ellipsis,
  FolderSearch,
  HardDrive,
  LoaderCircle,
  Plus,
  Star,
  Trash,
  TriangleExclamationPoint,
} from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { CopyButton } from "@/components/bits.tsx";
import { FilesystemInfo } from "@/components/filesystem.tsx";
import { EmptyState, ErrorState, Page, PageHeader } from "@/components/page.tsx";
import { ConfirmDialog } from "@/components/ui/alert-dialog.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.tsx";
import { Skeleton } from "@/components/ui/misc.tsx";
import { AddStoreDialog } from "@/features/stores/add-store-dialog.tsx";
import { UntrackedFoldersPanel } from "@/features/stores/untracked-folders-panel.tsx";
import { api, errorMessage } from "@/lib/api.ts";
import { useAction } from "@/lib/mutations.ts";
import { qk, storesQuery } from "@/lib/queries.ts";
import { cn, pct } from "@/lib/utils.ts";

export const Route = createFileRoute("/_app/stores")({
  component: StoresPage,
});

/** Disk bar: this store's archives vs other data on the volume vs free. */
function DiskBar({ store }: { store: Store }) {
  if (store.diskBytes == null || store.freeBytes == null) {
    return <p className="text-xs text-muted-foreground">Disk usage unavailable</p>;
  }
  const disk = store.diskBytes;
  const used = disk - store.freeBytes;
  const mine = Math.min(store.usedBytes, used);
  const usedPct = pct(used, disk);
  const tight = store.freeBytes / disk < 0.1;
  return (
    <div className="grid gap-1.5">
      <div
        className="relative h-2 overflow-hidden rounded-full bg-muted"
        role="img"
        aria-label={`${formatBytes(store.freeBytes)} free of ${formatBytes(disk)}`}
      >
        <div
          className="absolute inset-y-0 left-0 bg-muted-foreground/30 transition-[width] duration-700"
          style={{ width: `${usedPct}%` }}
        />
        <div
          className={cn(
            "absolute inset-y-0 left-0 transition-[width] duration-700",
            tight ? "bg-danger" : "bg-primary",
          )}
          style={{ width: `${pct(mine, disk)}%` }}
        />
      </div>
      <div className="num flex flex-wrap justify-between gap-x-3 text-xs text-muted-foreground">
        <span>
          <span
            className={cn(
              "mr-1.5 inline-block size-2 rounded-full",
              tight ? "bg-danger" : "bg-primary",
            )}
          />
          {formatBytes(store.usedBytes)} archived
        </span>
        <span className={cn(tight && "font-medium text-danger")}>
          {formatBytes(store.freeBytes)} free of {formatBytes(disk)}
        </span>
      </div>
    </div>
  );
}

function scanToastMessage(storeName: string, r: StoreImportResult): string {
  const archives = `${r.imported} archive${r.imported === 1 ? "" : "s"}`;
  const folders = `${r.untracked.length} untracked folder${r.untracked.length === 1 ? "" : "s"}`;
  if (r.imported > 0 && r.untracked.length > 0) {
    return `Imported ${archives} and found ${folders} in ${storeName}`;
  }
  if (r.imported > 0) {
    return `Imported ${archives} from ${storeName}`;
  }
  if (r.untracked.length > 0) {
    return `Found ${folders} in ${storeName}`;
  }
  return `No new archives found in ${storeName}`;
}

function StoreCard({ store }: { store: Store }) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [untracked, setUntracked] = useState<Array<UntrackedRepo>>([]);
  const [scanKey, setScanKey] = useState(0);
  const [adopting, setAdopting] = useState(false);
  const importScan = useAction(() => api.stores.importScan(store.id), {
    failure: "Couldn't scan store",
    invalidate: [qk.stores, qk.archives],
    onSuccess: (r) => {
      setUntracked(r.untracked);
      setScanKey((k) => k + 1);
      if (r.untrackedTimedOut) {
        const archives = `${r.imported} archive${r.imported === 1 ? "" : "s"}`;
        toast.warning(
          r.imported > 0
            ? `Imported ${archives} from ${store.name}, but scanning for untracked folders timed out`
            : `Scanning ${store.name} for untracked folders timed out`,
          {
            description:
              "Tracked archives were rescanned, but the store was too large or slow to finish listing untracked folders.",
          },
        );
      } else {
        toast.success(scanToastMessage(store.name, r));
      }
    },
  });
  const makeDefault = useAction(() => api.stores.makeDefault(store.id), {
    success: `${store.name} is now the default store`,
    failure: "Couldn't change the default",
    invalidate: [qk.stores],
  });
  const remove = useAction(() => api.stores.remove(store.id), {
    success: `Removed store ${store.name}`,
    failure: "Couldn't remove store",
    invalidate: [qk.stores],
    onSuccess: () => setConfirmDelete(false),
  });

  const deleteBlocked = store.isDefault
    ? "The default store can't be removed"
    : store.nModels > 0
      ? "Move or delete its archives first"
      : null;

  return (
    <article className="grid gap-4 rounded-lg border border-border bg-surface p-5 shadow-soft">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="grid size-9 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground">
            <HardDrive className="size-4.5" />
          </div>
          <div className="grid min-w-0 gap-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="truncate font-semibold tracking-tight">{store.name}</h2>
              {store.isDefault ? (
                <Badge tone="accent">
                  <Star /> default
                </Badge>
              ) : null}
              <span role="status" aria-live="polite" className="contents">
                {importScan.isPending ? (
                  <Badge tone="outline">
                    <LoaderCircle className="animate-spin" aria-hidden /> scanning
                  </Badge>
                ) : null}
              </span>
              {!store.reachable ? (
                <Badge tone="danger">
                  <TriangleExclamationPoint /> not responding
                </Badge>
              ) : !store.writable ? (
                <Badge tone="danger">
                  <TriangleExclamationPoint /> not writable
                </Badge>
              ) : null}
            </div>
            <div className="flex min-w-0 items-center gap-0.5">
              <code
                className="min-w-0 truncate font-mono text-xs text-muted-foreground"
                title={store.path}
              >
                {store.path}
              </code>
              <CopyButton value={store.path} label="Copy path" />
            </div>
          </div>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${store.name}`}>
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem
              disabled={importScan.isPending || adopting}
              onSelect={() => importScan.mutate()}
            >
              <FolderSearch />
              Rescan for archives
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={store.isDefault || makeDefault.isPending}
              onSelect={() => makeDefault.mutate()}
            >
              <Star />
              Make default
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              destructive
              disabled={deleteBlocked !== null}
              onSelect={() => setConfirmDelete(true)}
            >
              <Trash />
              Remove store
            </DropdownMenuItem>
            {deleteBlocked ? (
              <p className="px-2 pb-1.5 text-[11px] text-muted-foreground">{deleteBlocked}</p>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <dl className="grid grid-cols-2 gap-3">
        <div className="grid gap-0.5">
          <dt className="text-xs text-muted-foreground">Archives</dt>
          <dd className="num text-lg font-semibold">{store.nModels}</dd>
        </div>
        <div className="grid gap-0.5">
          <dt className="text-xs text-muted-foreground">Archived data</dt>
          <dd className="num text-lg font-semibold">{formatBytes(store.usedBytes)}</dd>
        </div>
      </dl>

      <DiskBar store={store} />

      {store.reachable ? (
        <FilesystemInfo fs={store.filesystem} />
      ) : (
        <p className="text-xs text-danger">
          The path didn’t answer within a few seconds. If it’s a network share, check that it is
          mounted and the NAS is reachable. New downloads into this store are refused until it
          answers.
        </p>
      )}

      {untracked.length > 0 ? (
        <UntrackedFoldersPanel
          key={scanKey}
          storeId={store.id}
          storeName={store.name}
          writable={store.reachable && store.writable}
          folders={untracked}
          onChange={setUntracked}
          onPendingChange={setAdopting}
        />
      ) : null}

      <ConfirmDialog
        open={confirmDelete}
        onOpenChange={setConfirmDelete}
        title={`Remove store “${store.name}”?`}
        description="LMSafe forgets the store. Nothing is deleted from disk."
        confirmLabel="Remove store"
        destructive
        loading={remove.isPending}
        onConfirm={() => remove.mutate()}
      />
    </article>
  );
}

function StoresPage() {
  const stores = useQuery(storesQuery);
  const [adding, setAdding] = useState(false);

  return (
    <Page>
      <PageHeader
        title="Stores"
        description="Directories that hold archived models and datasets. Each archive carries its own metadata, so a store can be rescanned to rebuild the catalog."
        actions={
          <Button onClick={() => setAdding(true)}>
            <Plus />
            Add store
          </Button>
        }
      />
      {stores.isPending ? (
        <div className="grid gap-4 md:grid-cols-2">
          <Skeleton className="h-52" />
          <Skeleton className="h-52" />
        </div>
      ) : stores.isError ? (
        <ErrorState error={errorMessage(stores.error)} onRetry={() => stores.refetch()} />
      ) : stores.data.length === 0 ? (
        <EmptyState
          icon={HardDrive}
          title="No stores"
          description="Add a directory to start archiving."
          action={
            <Button size="sm" onClick={() => setAdding(true)}>
              Add store
            </Button>
          }
        />
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {stores.data.map((s) => (
            <StoreCard key={s.id} store={s} />
          ))}
        </div>
      )}
      <AddStoreDialog open={adding} onOpenChange={setAdding} />
    </Page>
  );
}
