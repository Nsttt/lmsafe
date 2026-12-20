import { type Archive, formatBytes } from "@lmsafe/shared";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  ArrowRightLeft,
  Ellipsis,
  FolderOpen,
  PackageOpen,
  RefreshCw,
  ShieldCheck,
  Shrink,
  Trash,
  Wrench,
} from "lucide-react";
import { useState } from "react";
import { ConfirmDialog } from "@/components/ui/alert-dialog.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.tsx";
import { api } from "@/lib/api.ts";
import { useAction } from "@/lib/mutations.ts";
import { qk } from "@/lib/queries.ts";
import { MoveDialog } from "./move-dialog.tsx";
import { UpdateDialog } from "./update-dialog.tsx";

type Dialog = "update" | "move" | "delete" | "pack" | "unpack" | null;

/** Hooks for every per-archive operation, shared by the menu and the detail page. */
export function useArchiveOps(archive: Archive) {
  const id = archive.repoId;
  const check = useAction(() => api.archives.check(id), {
    success: (r) => (r.updateAvailable ? "Update available" : "Already up to date"),
    failure: "Couldn't check for updates",
    invalidate: [qk.archives],
  });
  const verify = useAction(() => api.archives.verify(id), {
    success: "Verification queued",
    failure: "Couldn't start verification",
  });
  const repair = useAction(() => api.archives.repair(id), {
    success: "Re-downloading bad files",
    failure: "Couldn't start repair",
    invalidate: [qk.archives],
  });
  const pack = useAction(() => api.archives.pack(id), {
    success: "Compacting queued",
    failure: "Couldn't start compacting",
    invalidate: [qk.archives],
  });
  const unpack = useAction(() => api.archives.unpack(id), {
    success: "Unpacking queued",
    failure: "Couldn't start unpacking",
    invalidate: [qk.archives],
  });
  return { check, verify, repair, pack, unpack };
}

export function ArchiveMenu({
  archive,
  showManage = true,
}: {
  archive: Archive;
  showManage?: boolean;
}) {
  const [dialog, setDialog] = useState<Dialog>(null);
  const navigate = useNavigate();
  const { check, verify, repair, pack, unpack } = useArchiveOps(archive);
  const remove = useAction(() => api.archives.remove(archive.repoId), {
    success: `Deleted ${archive.repoId}`,
    failure: "Couldn't delete",
    invalidate: [qk.archives, qk.stores],
    onSuccess: () => {
      setDialog(null);
      void navigate({ to: "/archives" });
    },
  });

  const close = (open: boolean) => {
    if (!open) setDialog(null);
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${archive.repoId}`}>
            <Ellipsis />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          <DropdownMenuItem disabled={check.isPending} onSelect={() => check.mutate()}>
            <RefreshCw />
            Check for update
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setDialog("update")}>
            <RefreshCw />
            {archive.updateAvailable ? "Update…" : "Compare with Hub…"}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={verify.isPending} onSelect={() => verify.mutate()}>
            <ShieldCheck />
            Verify integrity
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={archive.badFiles.length === 0 || repair.isPending}
            onSelect={() => repair.mutate()}
          >
            <Wrench />
            Repair bad files
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setDialog("move")}>
            <ArrowRightLeft />
            Move to store…
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setDialog("pack")}>
            <Shrink />
            Compact…
          </DropdownMenuItem>
          {archive.nPacked > 0 ? (
            <DropdownMenuItem onSelect={() => setDialog("unpack")}>
              <PackageOpen />
              Unpack…
            </DropdownMenuItem>
          ) : null}
          {showManage ? (
            <DropdownMenuItem asChild>
              <Link to="/archives/$" params={{ _splat: archive.repoId }}>
                <FolderOpen />
                Manage files
              </Link>
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem destructive onSelect={() => setDialog("delete")}>
            <Trash />
            Delete archive
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {dialog === "update" ? (
        <UpdateDialog repoId={archive.repoId} open onOpenChange={close} />
      ) : null}
      {dialog === "move" ? <MoveDialog archive={archive} open onOpenChange={close} /> : null}
      <ConfirmDialog
        open={dialog === "pack"}
        onOpenChange={close}
        title={`Compact ${archive.repoId}?`}
        description="Large files are packed without losing a byte: weights are compressed, and tensors that several files share are stored once. Packed files stay in the archive and verify as before, but they are no longer plain files on disk until you unpack them."
        confirmLabel="Compact"
        loading={pack.isPending}
        onConfirm={() => pack.mutate(undefined, { onSettled: () => setDialog(null) })}
      />
      <ConfirmDialog
        open={dialog === "unpack"}
        onOpenChange={close}
        title={`Unpack ${archive.repoId}?`}
        description={`Its ${archive.nPacked} packed file${archive.nPacked === 1 ? " is" : "s are"} restored to the original files, checked against their hashes. The archive grows from ${formatBytes(archive.diskBytes)} back to ${formatBytes(archive.sizeBytes)}.`}
        confirmLabel="Unpack"
        loading={unpack.isPending}
        onConfirm={() => unpack.mutate(undefined, { onSettled: () => setDialog(null) })}
      />
      <ConfirmDialog
        open={dialog === "delete"}
        onOpenChange={close}
        title={`Delete ${archive.repoId}?`}
        description="All of its files are removed from disk. This can't be undone."
        confirmLabel="Delete archive"
        destructive
        loading={remove.isPending}
        onConfirm={() => remove.mutate()}
      />
    </>
  );
}
