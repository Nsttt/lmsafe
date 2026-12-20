import { type Archive, formatBytes } from "@lmsafe/shared";
import { CircleCheck, Package, RefreshCw, TriangleExclamationPoint } from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import { Tooltip } from "@/components/ui/misc.tsx";

export function ArchiveBadges({ archive }: { archive: Archive }) {
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      {archive.updateAvailable ? (
        <Badge tone="warning">
          <RefreshCw /> update
        </Badge>
      ) : null}
      {archive.badFiles.length > 0 ? (
        <Tooltip
          content={
            <span>
              Failed verification:{" "}
              <span className="font-mono">{archive.badFiles.slice(0, 3).join(", ")}</span>
              {archive.badFiles.length > 3 ? ` +${archive.badFiles.length - 3} more` : ""}
            </span>
          }
        >
          <Badge tone="danger">
            <TriangleExclamationPoint /> {archive.badFiles.length} bad
          </Badge>
        </Tooltip>
      ) : null}
      {!archive.complete ? <Badge tone="warning">partial</Badge> : null}
      {archive.nPacked > 0 ? (
        <Tooltip content={packedSummary(archive)}>
          <Badge>
            <Package /> packed
          </Badge>
        </Tooltip>
      ) : null}
      {archive.complete && archive.verifiedAt && archive.badFiles.length === 0 ? (
        <Tooltip content="All files passed hash verification">
          <Badge tone="success">
            <CircleCheck /> verified
          </Badge>
        </Tooltip>
      ) : null}
    </span>
  );
}

/** "3 files packed: 28.1 GB on disk instead of 37.0 GB". */
export function packedSummary(archive: Archive): string {
  const files = `${archive.nPacked} file${archive.nPacked === 1 ? "" : "s"} packed`;
  return `${files}: ${formatBytes(archive.diskBytes)} on disk instead of ${formatBytes(archive.sizeBytes)}. Unpack to get plain files back.`;
}
