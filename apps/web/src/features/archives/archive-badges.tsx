import { type Archive, shortSha } from "@lmsafe/shared";
import { CircleCheck, RefreshCw, TriangleExclamationPoint } from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import { Tooltip } from "@/components/ui/misc.tsx";

export function ArchiveBadges({ archive }: { archive: Archive }) {
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      {archive.pendingUpdate ? (
        <Tooltip
          content={`Moving to ${shortSha(archive.pendingUpdate.sha)}. Files stay at ${shortSha(archive.sha)} until the update is complete.`}
        >
          <Badge tone="info">
            <RefreshCw /> updating
          </Badge>
        </Tooltip>
      ) : archive.updateAvailable ? (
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
