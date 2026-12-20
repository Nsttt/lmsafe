/**
 * The Discover catalogue: Hub models and datasets as two-line entries the way
 * huggingface.co lists them (avatar + id, then one meta line), on LMSafe's ruled
 * sheet. Repos already in the safe (or on their way) carry the IN SAFE readout.
 */
import {
  type Archive,
  formatBytes,
  formatCount,
  formatParams,
  formatRate,
  formatRelative,
  type HubDataset,
  type HubModel,
  type Job,
  modalityLabel,
  sizeCategoryLabel,
  taskLabel,
} from "@lmsafe/shared";
import { Link } from "@tanstack/react-router";
import { Download, Heart, Lock } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { AuthorAvatar } from "@/components/author-avatar.tsx";
import { Skeleton } from "@/components/ui/misc.tsx";
import { repoPage, repoParams } from "@/lib/repo-links.ts";
import { cn } from "@/lib/utils.ts";
import { modalityIcon, taskIcon } from "./facets.tsx";

/** Formats worth naming when the Hub has no parameter count for a model. */
const FORMATS: [RegExp, string][] = [
  [/gguf/i, "GGUF"],
  [/(^|[-_/])mlx([-_/]|$)|^mlx-community\//i, "MLX"],
  [/onnx/i, "ONNX"],
  [/gptq/i, "GPTQ"],
  [/(^|[-_])awq([-_]|$)/i, "AWQ"],
  [/exl2/i, "EXL2"],
  [/(^|[-_/])mlc([-_/]|$)|^mlc-ai\//i, "MLC"],
];

/** Parameter count, else the packaging format named by the library or the repo itself. */
export function sizeOrFormat(model: HubModel): string | null {
  const params = formatParams(model.parameters);
  if (params) return params;
  const haystack = `${model.libraryName ?? ""} ${model.id}`;
  return FORMATS.find(([re]) => re.test(haystack))?.[1] ?? null;
}

function Dot({ className }: { className?: string }) {
  return <i aria-hidden className={cn("size-[9px] shrink-0 rounded-full not-italic", className)} />;
}

/** Links inside a whole-row link sit above it so they stay clickable. */
function SafeLink({
  repoId,
  className,
  children,
}: {
  repoId: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <Link
      to="/archives/$"
      params={{ _splat: repoId }}
      className={cn(
        "relative z-10 font-semibold underline decoration-[1.5px] underline-offset-[3px] hover:decoration-current",
        className,
      )}
    >
      {children}
    </Link>
  );
}

const JOB_VERB = {
  download: "Fetching",
  verify: "Verifying",
  move: "Moving",
  pack: "Compacting",
  unpack: "Unpacking",
} as const;

/**
 * Where a model stands in the safe. Renders nothing for models you don't have:
 * the list stays as clean as the Hub's, and what you own stands out.
 */
export function InSafe({ repoId, archive, job }: { repoId: string; archive?: Archive; job?: Job }) {
  if (job?.status === "running") {
    return (
      <div className="flex min-w-0 items-center gap-2.5 text-info">
        <Dot className="bg-info" />
        <span className="truncate text-[12px] tracking-[-0.01em]">
          {job.type === "download" ? (
            <>
              <span className="num">{job.percent}%</span> ·{" "}
              <span className="num">{formatRate(job.rate)}</span>
            </>
          ) : (
            <>
              {JOB_VERB[job.type]} <span className="num">{job.percent}%</span>
            </>
          )}
        </span>
      </div>
    );
  }
  if (job) {
    const paused = job.status === "paused";
    return (
      <div className="flex items-center gap-2.5">
        <Dot className="border-[1.5px] border-dashed border-info" />
        <span className="font-semibold">{paused ? "Paused" : "Queued"}</span>
        {paused ? (
          <span className="num text-[11px] text-muted-foreground">{job.percent}%</span>
        ) : job.type !== "download" ? (
          <span className="text-[11.5px] text-muted-foreground">
            {job.type === "pack" ? "compact" : job.type}
          </span>
        ) : null}
      </div>
    );
  }
  if (!archive) return null;
  if (archive.badFiles.length > 0) {
    return (
      <div className="flex items-center gap-2.5">
        <Dot className="bg-danger" />
        <span className="font-semibold">In safe</span>
        <span className="text-muted-foreground">·</span>
        <SafeLink repoId={repoId} className="text-danger decoration-danger/35">
          <span className="num">{archive.badFiles.length}</span> failed
        </SafeLink>
      </div>
    );
  }
  if (archive.updateAvailable) {
    return (
      <div className="flex items-center gap-2.5">
        <Dot className="bg-warning" />
        <span className="font-semibold">In safe</span>
        <span className="text-muted-foreground">·</span>
        <SafeLink repoId={repoId} className="text-warning decoration-warning/35">
          update
        </SafeLink>
      </div>
    );
  }
  if (!archive.complete) {
    return (
      <div className="flex items-center gap-2.5">
        <Dot className="border-[1.5px] border-success" />
        <SafeLink repoId={repoId} className="decoration-border">
          Partial
        </SafeLink>
        <span className="num text-[11px] text-muted-foreground">
          {archive.nDownloaded}/{archive.nFiles}
        </span>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2.5">
      <Dot className="bg-success" />
      <SafeLink repoId={repoId} className="text-success no-underline hover:underline">
        In safe
      </SafeLink>
      <span className="text-muted-foreground">·</span>
      <span className="num text-[11px] tracking-[-0.02em]">{formatBytes(archive.sizeBytes)}</span>
    </div>
  );
}

/**
 * One entry on the meta line. Every item carries its own leading dot; the line is shifted left by
 * one dot plus its gap and clipped, so whichever item starts a wrapped line hides its dot instead
 * of leaving a stray separator at the end of the line above. The dot has empty alt text.
 */
function Meta({ className, ...props }: ComponentProps<"span">) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 before:w-4 before:text-center before:text-border before:content-['·'_/_'']",
        className,
      )}
      {...props}
    />
  );
}

/**
 * One entry: avatar and id (plus the IN SAFE readout when tracked), then the meta
 * line. The whole entry opens the repo's page.
 */
function CatalogueEntry({
  repoId,
  gated,
  archive,
  job,
  children,
}: {
  repoId: string;
  gated: boolean;
  archive?: Archive;
  job?: Job;
  /** The meta line's items, each a `Meta`. */
  children: ReactNode;
}) {
  const { owner, name } = repoParams(repoId);
  const tracked = Boolean(archive || job);
  const running = job?.status === "running";

  return (
    <article className="relative border-b border-border transition-colors hover:bg-surface-2/70 has-[a:focus-visible]:bg-surface-2/70">
      <div className="px-4 py-3.5">
        <div className="grid min-w-0 gap-1.5">
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">
            <h3 className="flex min-w-[min(100%,16rem)] flex-1 items-center gap-2 text-[14.5px] leading-5 font-semibold">
              <AuthorAvatar author={owner} />
              <Link
                {...repoPage(repoId)}
                className="min-w-0 truncate outline-none after:absolute after:inset-0 focus-visible:underline focus-visible:decoration-[1.5px] focus-visible:underline-offset-[3px]"
              >
                <span className="font-normal text-muted-foreground">{owner}/</span>
                {name}
              </Link>
              {gated ? (
                <Lock
                  className="size-3.5 shrink-0 text-warning"
                  aria-label="Gated: needs an HF token with access"
                />
              ) : null}
            </h3>
            {tracked ? (
              <div className="shrink-0 text-[12.5px]">
                <InSafe repoId={repoId} archive={archive} job={job} />
              </div>
            ) : null}
          </div>

          <div className="overflow-hidden">
            <p className="-ml-5 flex flex-wrap items-center gap-y-0.5 text-[12.5px] text-muted-foreground">
              {children}
            </p>
          </div>
        </div>
      </div>
      {running ? (
        // A transfer draws itself along the entry's bottom rule.
        <span
          aria-hidden
          className="absolute inset-x-0 -bottom-px h-[2px] origin-left bg-info transition-transform duration-700 ease-out"
          style={{ transform: `scaleX(${(job?.percent ?? 0) / 100})` }}
        />
      ) : null}
    </article>
  );
}

/** Updated, downloads and likes: the tail every entry shares. */
function Popularity({
  lastModified,
  downloads,
  likes,
}: {
  lastModified: string | null;
  downloads: number;
  likes: number;
}) {
  return (
    <>
      <Meta>Updated {formatRelative(lastModified)}</Meta>
      <Meta title={`${downloads} downloads`}>
        <Download className="size-3.5" aria-hidden />
        <span className="num text-[11.5px]">{formatCount(downloads)}</span>
        <span className="sr-only">downloads</span>
      </Meta>
      <Meta title={`${likes} likes`}>
        <Heart className="size-3.5" aria-hidden />
        <span className="num text-[11.5px]">{formatCount(likes)}</span>
        <span className="sr-only">likes</span>
      </Meta>
    </>
  );
}

/** A model: task · parameters (or format) · updated · downloads · likes. */
export function ModelRow({
  model,
  archive,
  job,
}: {
  model: HubModel;
  archive?: Archive;
  job?: Job;
}) {
  const size = sizeOrFormat(model);
  const TaskIcon = taskIcon(model.pipelineTag);
  return (
    <CatalogueEntry repoId={model.id} gated={model.gated} archive={archive} job={job}>
      {model.pipelineTag ? (
        <Meta>
          <TaskIcon className="size-3.5" aria-hidden />
          {taskLabel(model.pipelineTag)}
        </Meta>
      ) : null}
      {size ? (
        <Meta>
          <span className="num text-[11.5px] text-foreground">{size}</span>
        </Meta>
      ) : null}
      <Popularity
        lastModified={model.lastModified}
        downloads={model.downloads}
        likes={model.likes}
      />
    </CatalogueEntry>
  );
}

/** A dataset: task or modality · rows · size on disk · updated · downloads · likes. */
export function DatasetRow({
  dataset,
  archive,
  job,
}: {
  dataset: HubDataset;
  archive?: Archive;
  job?: Job;
}) {
  const KindIcon = modalityIcon(dataset.modalities[0]);
  const kind = dataset.tasks[0]
    ? taskLabel(dataset.tasks[0])
    : dataset.modalities.map(modalityLabel).join(", ") || null;
  return (
    <CatalogueEntry repoId={dataset.id} gated={dataset.gated} archive={archive} job={job}>
      {kind ? (
        <Meta>
          <KindIcon className="size-3.5" aria-hidden />
          {kind}
        </Meta>
      ) : null}
      {dataset.sizeCategory ? <Meta>{sizeCategoryLabel(dataset.sizeCategory)}</Meta> : null}
      {dataset.sizeBytes ? (
        <Meta>
          <span className="num text-[11.5px] text-foreground">
            {formatBytes(dataset.sizeBytes)}
          </span>
        </Meta>
      ) : null}
      <Popularity
        lastModified={dataset.lastModified}
        downloads={dataset.downloads}
        likes={dataset.likes}
      />
    </CatalogueEntry>
  );
}

export function CatalogueRowSkeleton() {
  return (
    <div className="grid gap-2.5 border-b border-border px-4 py-4">
      <div className="flex items-center gap-2">
        <Skeleton className="size-4 rounded-[3px]" />
        <Skeleton className="h-4 w-2/3 rounded-sm" />
      </div>
      <Skeleton className="h-3 w-1/2 rounded-sm" />
    </div>
  );
}

/** Two ruled columns at desktop widths, one below; entries fill left to right. */
export function CatalogueSheet({ children, footer }: { children: ReactNode; footer?: ReactNode }) {
  return (
    <section className="border border-border border-t-2 border-t-foreground bg-surface">
      <div className="grid xl:grid-cols-2 xl:[&>*:nth-child(even)]:border-l xl:[&>*:nth-child(even)]:border-border">
        {children}
      </div>
      {footer ? (
        <footer className="flex min-h-12 flex-wrap items-center justify-between gap-3 border-t border-foreground px-4 py-2.5 text-[12.5px] text-muted-foreground">
          {footer}
        </footer>
      ) : null}
    </section>
  );
}
