import {
  type Archive,
  formatCount,
  formatParams,
  formatRelative,
  type HubModel,
  type Job,
  taskLabel,
} from "@hf-cloner/shared";
import { Link } from "@tanstack/react-router";
import { Check, Download, Heart, Lock } from "lucide-react";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Progress, Skeleton, Tooltip } from "@/components/ui/misc.tsx";
import { cn } from "@/lib/utils.ts";
import { taskIcon } from "./facets.tsx";

export function modelParams(repoId: string): { owner: string; name: string } {
  const i = repoId.indexOf("/");
  return i < 0
    ? { owner: repoId, name: "" }
    : { owner: repoId.slice(0, i), name: repoId.slice(i + 1) };
}

/** Where a model stands in our archive: in-flight job, archived, or nothing. */
function ArchiveState({ archive, job }: { archive?: Archive; job?: Job }) {
  if (job) {
    return (
      <div className="grid w-24 gap-1">
        <span className="num text-right text-[11px] text-primary">
          {job.status === "running" ? `${Math.floor(job.percent)}%` : job.status}
        </span>
        <Progress value={job.percent} className="h-1" />
      </div>
    );
  }
  if (archive) {
    return (
      <Badge tone={archive.complete ? "success" : "warning"}>
        <Check />
        {archive.complete ? "Archived" : `${archive.nDownloaded}/${archive.nFiles} files`}
      </Badge>
    );
  }
  return null;
}

/** A Hub model in the Discover grid. The whole card links to the model page. */
export function ModelCard({
  model,
  archive,
  job,
  onArchive,
}: {
  model: HubModel;
  archive?: Archive;
  job?: Job;
  onArchive: (repoId: string) => void;
}) {
  const { owner, name } = modelParams(model.id);
  const TaskIcon = taskIcon(model.pipelineTag);
  const params = formatParams(model.parameters);
  const tracked = Boolean(archive || job);

  return (
    <article className="group relative flex flex-col gap-3 rounded-lg border border-border bg-surface p-4 shadow-soft transition-[border-color,box-shadow] hover:border-input hover:shadow-pop">
      <div className="flex items-start justify-between gap-3">
        <Link
          to="/models/$owner/$name"
          params={{ owner, name }}
          className="min-w-0 font-mono text-[13px] after:absolute after:inset-0 after:rounded-lg"
        >
          <span className="block truncate text-muted-foreground">{owner}/</span>
          <span className="block truncate font-semibold text-foreground">{name}</span>
        </Link>
        <div className="relative z-10 shrink-0">
          {tracked ? (
            <ArchiveState archive={archive} job={job} />
          ) : (
            <Tooltip content="Archive this model">
              <Button
                size="icon-sm"
                variant="secondary"
                aria-label={`Archive ${model.id}`}
                onClick={() => onArchive(model.id)}
                className="opacity-80 group-hover:opacity-100"
              >
                <Download />
              </Button>
            </Tooltip>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {model.pipelineTag ? (
          <Badge tone="neutral">
            <TaskIcon />
            {taskLabel(model.pipelineTag)}
          </Badge>
        ) : null}
        {params ? (
          <Badge tone="outline" className="num">
            {params}
          </Badge>
        ) : null}
        {model.libraryName ? <Badge tone="outline">{model.libraryName}</Badge> : null}
        {model.gated ? (
          <Badge tone="warning">
            <Lock /> gated
          </Badge>
        ) : null}
      </div>

      <div className="mt-auto flex items-center gap-3 text-xs text-muted-foreground">
        <span className="num inline-flex items-center gap-1" title={`${model.downloads} downloads`}>
          <Download className="size-3" />
          {formatCount(model.downloads)}
        </span>
        <span className="num inline-flex items-center gap-1" title={`${model.likes} likes`}>
          <Heart className="size-3" />
          {formatCount(model.likes)}
        </span>
        {model.lastModified ? (
          <span className="ml-auto truncate">{formatRelative(model.lastModified)}</span>
        ) : null}
      </div>
    </article>
  );
}

export function ModelCardSkeleton({ className }: { className?: string }) {
  return (
    <div className={cn("grid gap-3 rounded-lg border border-border bg-surface p-4", className)}>
      <Skeleton className="h-3 w-1/3" />
      <Skeleton className="h-4 w-2/3" />
      <div className="flex gap-1.5">
        <Skeleton className="h-5 w-24 rounded-full" />
        <Skeleton className="h-5 w-12 rounded-full" />
      </div>
      <Skeleton className="h-3 w-1/2" />
    </div>
  );
}
