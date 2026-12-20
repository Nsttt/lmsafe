import type { Job, JobStatus } from "@lmsafe/shared";
import {
  ArrowRightLeft,
  Download,
  FilePlus,
  type LucideIcon,
  PackageOpen,
  RefreshCw,
  ShieldCheck,
  Shrink,
  Wrench,
} from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import { cn } from "@/lib/utils.ts";

export function jobKind(job: Pick<Job, "type" | "reason">): { label: string; icon: LucideIcon } {
  if (job.type === "move") return { label: "Move", icon: ArrowRightLeft };
  if (job.type === "verify") return { label: "Verify", icon: ShieldCheck };
  if (job.type === "pack") return { label: "Compact", icon: Shrink };
  if (job.type === "unpack") return { label: "Unpack", icon: PackageOpen };
  switch (job.reason) {
    case "update":
      return { label: "Update", icon: RefreshCw };
    case "repair":
      return { label: "Repair", icon: Wrench };
    case "add-files":
      return { label: "Add files", icon: FilePlus };
    default:
      return { label: "Download", icon: Download };
  }
}

const STATUS: Record<
  JobStatus,
  { label: string; tone: "accent" | "neutral" | "warning" | "danger" | "success" | "outline" }
> = {
  running: { label: "Running", tone: "accent" },
  queued: { label: "Queued", tone: "neutral" },
  paused: { label: "Paused", tone: "warning" },
  done: { label: "Done", tone: "success" },
  error: { label: "Failed", tone: "danger" },
  retried: { label: "Retried", tone: "outline" },
  cancelled: { label: "Cancelled", tone: "outline" },
};

export function StatusPill({ status, className }: { status: JobStatus; className?: string }) {
  const s = STATUS[status];
  return (
    <Badge tone={s.tone} className={className}>
      <span
        className={cn("size-1.5 rounded-full bg-current", status === "running" && "animate-pulse")}
        aria-hidden
      />
      {s.label}
    </Badge>
  );
}

export function progressTone(
  status: JobStatus,
): "accent" | "warning" | "danger" | "success" | "muted" {
  switch (status) {
    case "running":
      return "accent";
    case "paused":
      return "warning";
    case "error":
      return "danger";
    case "done":
      return "success";
    default:
      return "muted";
  }
}

/** Wall-clock run time of a finished job, in seconds. */
export function jobDuration(job: Job): number | null {
  if (!job.startedAt) return null;
  const end = job.finishedAt ? Date.parse(job.finishedAt) : Date.now();
  const start = Date.parse(job.startedAt);
  if (Number.isNaN(start) || Number.isNaN(end)) return null;
  return Math.max(0, (end - start) / 1000);
}
