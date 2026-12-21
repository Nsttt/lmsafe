import type { Filesystem } from "@lmsafe/shared";
import { HardDrive, type LucideIcon, Plug, Server, TriangleExclamationPoint } from "lucide-react";
import { cn } from "@/lib/utils.ts";

/** "NFS share", "SMB share", "FUSE mount (rclone)", "Local disk". */
export function filesystemLabel(fs: Filesystem): string {
  const type = fs.type ?? "";
  if (fs.kind === "local") {
    return type ? `Local disk · ${type}` : "Local disk";
  }
  if (fs.kind === "fuse") {
    const name = type.replace(/^fuse\.?/, "");
    return name ? `FUSE mount · ${name}` : "FUSE mount";
  }
  if (fs.kind === "network") {
    if (type.startsWith("nfs")) {
      return `NFS share · ${type}`;
    }
    if (/^(cifs|smb)/.test(type)) {
      return `SMB share · ${type}`;
    }
    if (["virtiofs", "fakeowner", "osxfs", "grpcfuse"].includes(type)) {
      return `VM or Docker Desktop share · ${type}`;
    }
    return `Network share · ${type}`;
  }
  return "Filesystem not detected";
}

const ICONS: Record<Filesystem["kind"], LucideIcon> = {
  local: HardDrive,
  network: Server,
  fuse: Plug,
  unknown: HardDrive,
};

/** Where something lives: filesystem kind and source, then any warnings about the mount. */
export function FilesystemInfo({ fs, className }: { fs: Filesystem; className?: string }) {
  const Icon = ICONS[fs.kind];
  return (
    <div className={cn("grid gap-2", className)}>
      <p className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
        <Icon className="size-3.5 shrink-0" aria-hidden />
        <span>{filesystemLabel(fs)}</span>
        {fs.source ? (
          <code className="min-w-0 truncate font-mono" title={fs.source}>
            {fs.source}
          </code>
        ) : null}
      </p>
      {fs.warnings.length > 0 ? (
        <ul className="grid gap-1.5">
          {fs.warnings.map((w) => (
            <li
              key={w}
              className="flex gap-2 rounded-md border border-warning/30 bg-warning-soft px-3 py-2 text-xs text-warning-soft-foreground"
            >
              <TriangleExclamationPoint className="mt-px size-3.5 shrink-0" aria-hidden />
              <span>{w}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
