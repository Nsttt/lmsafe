/**
 * The Discover catalogue sheet: Hub models as ruled spec lines, each ending in
 * the IN SAFE readout that says whether the model is already on your disks.
 */
import {
  type Archive,
  formatBytes,
  formatCount,
  formatParams,
  formatRate,
  formatRelative,
  type HubModel,
  type Job,
  taskLabel,
} from "@hf-cloner/shared";
import { Link } from "@tanstack/react-router";
import { Download, Lock } from "lucide-react";
import type { ReactNode } from "react";
import { Skeleton } from "@/components/ui/misc.tsx";
import { cn } from "@/lib/utils.ts";

export function modelParams(repoId: string): { owner: string; name: string } {
  const i = repoId.indexOf("/");
  return i < 0
    ? { owner: repoId, name: "" }
    : { owner: repoId.slice(0, i), name: repoId.slice(i + 1) };
}

/* Column template shared by heads and rows (cells at least 32rem wide):
   task | params | updated | downloads | likes | in safe */
const COLS = "@lg:grid-cols-[6.25rem_2.75rem_4.75rem_3.5rem_3rem_minmax(8rem,1fr)]";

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
export function sizeOrFormat(model: HubModel): string {
  const params = formatParams(model.parameters);
  if (params) return params;
  const haystack = `${model.libraryName ?? ""} ${model.id}`;
  return FORMATS.find(([re]) => re.test(haystack))?.[1] ?? "—";
}

function Dot({ className }: { className?: string }) {
  return <i aria-hidden className={cn("size-[9px] shrink-0 rounded-full not-italic", className)} />;
}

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
        "font-semibold underline decoration-[1.5px] underline-offset-[3px] hover:decoration-current",
        className,
      )}
    >
      {children}
    </Link>
  );
}

const JOB_VERB = { download: "Fetching", verify: "Verifying", move: "Moving" } as const;

/** Where a model stands in the safe: in a job, archived (and how well), or absent. */
export function InSafe({
  repoId,
  archive,
  job,
  onArchive,
}: {
  repoId: string;
  archive?: Archive;
  job?: Job;
  onArchive: (repoId: string) => void;
}) {
  if (job?.status === "running") {
    return (
      <div className="flex min-w-0 items-start gap-2.5 text-info">
        <Dot className="mt-[3px] bg-info" />
        <div className="grid min-w-0 flex-1 gap-1.5">
          <span className="block h-[3px] w-full max-w-28 overflow-hidden rounded-full bg-info-soft">
            <span
              className="block h-full bg-info transition-[width] duration-700 ease-out"
              style={{ width: `${job.percent}%` }}
            />
          </span>
          <span className="num truncate text-[11px] tracking-[-0.02em]">
            {job.type === "download"
              ? `${job.percent}% · ${formatRate(job.rate)}`
              : `${JOB_VERB[job.type]} ${job.percent}%`}
          </span>
        </div>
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
          <span className="text-[11.5px] text-muted-foreground">{job.type}</span>
        ) : null}
      </div>
    );
  }
  if (archive) {
    if (archive.badFiles.length > 0) {
      return (
        <div className="flex items-center gap-2.5">
          <Dot className="bg-danger" />
          <span className="font-semibold">In safe</span>
          <span className="text-muted-foreground">·</span>
          <SafeLink repoId={repoId} className="text-danger decoration-danger/35">
            {archive.badFiles.length} failed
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
  return (
    <div className="flex items-center gap-2.5">
      <Dot className="border-[1.5px] border-muted-foreground" />
      <button
        type="button"
        onClick={() => onArchive(repoId)}
        aria-label={`Add ${repoId} to the safe`}
        className="font-semibold underline decoration-border decoration-[1.5px] underline-offset-[3px] transition-colors hover:decoration-current"
      >
        Add to safe
      </button>
    </div>
  );
}

function ColumnHeads({ className }: { className?: string }) {
  const head = "label-caps text-muted-foreground";
  return (
    <div
      className={cn(
        "hidden h-9 items-end gap-x-2.5 border-b border-foreground px-4 pb-2 @lg:grid",
        COLS,
        className,
      )}
    >
      <span className={head}>Task</span>
      <span className={head}>Params</span>
      <span className={head}>Updated</span>
      <span className={cn(head, "text-right")}>Downloads</span>
      <span className={cn(head, "text-right")}>Likes</span>
      <span className={cn(head, "pl-3")}>In safe</span>
    </div>
  );
}

export function CatalogueRow({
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
  const params = sizeOrFormat(model);
  const meta = "truncate text-[12.5px] text-muted-foreground";
  const num = "num text-[11.5px] tracking-[-0.02em] text-foreground";
  return (
    <div className="@container border-b border-border">
      <article
        className={cn(
          "grid gap-x-2.5 gap-y-1.5 px-4 py-3.5 transition-colors hover:bg-surface-2/70",
          "grid-cols-1 @sm:grid-cols-[minmax(0,1fr)_auto]",
          COLS,
          "@lg:grid-rows-[auto_auto]",
        )}
      >
        <h3 className="col-start-1 min-w-0 truncate text-[14.5px] leading-5 font-semibold @lg:col-end-6">
          <Link
            to="/models/$owner/$name"
            params={{ owner, name }}
            className="rounded-sm hover:underline hover:decoration-[1.5px] hover:underline-offset-[3px]"
          >
            <span className="font-normal text-muted-foreground">{owner}/</span>
            {name}
          </Link>
          {model.gated ? (
            <Lock
              className="ml-1.5 inline size-3.5 -translate-y-px text-warning"
              aria-label="Gated: needs an HF token with access"
            />
          ) : null}
        </h3>

        {/* Narrow cells: one meta line. Wide cells: aligned spec columns. */}
        <p className={cn(meta, "col-start-1 @lg:hidden")}>
          {model.pipelineTag ? `${taskLabel(model.pipelineTag)} · ` : ""}
          <span className="num">{params}</span> · {formatRelative(model.lastModified)} ·{" "}
          <span className="inline-flex items-center gap-1 align-[-1px]" title="Downloads">
            <Download className="size-3" aria-hidden />
            <span className="num">{formatCount(model.downloads)}</span>
            <span className="sr-only">downloads</span>
          </span>
        </p>
        <span className={cn(meta, "hidden @lg:row-start-2 @lg:block")}>
          {model.pipelineTag ? taskLabel(model.pipelineTag) : "—"}
        </span>
        <span className={cn(num, "hidden truncate @lg:row-start-2 @lg:block")}>{params}</span>
        <span className={cn(meta, "hidden @lg:row-start-2 @lg:block")}>
          {formatRelative(model.lastModified)}
        </span>
        <span className={cn(num, "hidden text-right @lg:row-start-2 @lg:block")}>
          {formatCount(model.downloads)}
        </span>
        <span className={cn(num, "hidden text-right @lg:row-start-2 @lg:block")}>
          {formatCount(model.likes)}
        </span>

        <div className="col-start-1 mt-1 flex items-center text-[12.5px] @sm:col-start-2 @sm:row-span-2 @sm:row-start-1 @sm:mt-0 @lg:col-start-6 @lg:pl-3">
          <InSafe repoId={model.id} archive={archive} job={job} onArchive={onArchive} />
        </div>
      </article>
    </div>
  );
}

export function CatalogueRowSkeleton() {
  return (
    <div className="grid gap-2.5 border-b border-border px-4 py-4">
      <Skeleton className="h-4 w-2/3 rounded-sm" />
      <Skeleton className="h-3 w-1/2 rounded-sm" />
    </div>
  );
}

/** Two ruled columns at desktop widths, one below; rows fill left to right. */
export function CatalogueSheet({ children, footer }: { children: ReactNode; footer?: ReactNode }) {
  return (
    <section className="border border-border border-t-2 border-t-foreground bg-surface">
      {/* Running heads: the column labels stay under the masthead while the list scrolls. */}
      <div className="sticky top-14 z-10 grid bg-surface xl:grid-cols-2">
        <div className="@container">
          <ColumnHeads />
        </div>
        <div className="@container hidden border-l border-border xl:block">
          <ColumnHeads />
        </div>
      </div>
      <div className="grid">
        <div className="grid xl:grid-cols-2 xl:[&>*:nth-child(even)]:border-l xl:[&>*:nth-child(even)]:border-border">
          {children}
        </div>
      </div>
      {footer ? (
        <footer className="flex min-h-12 flex-wrap items-center justify-between gap-3 border-t border-foreground px-4 py-2.5 text-[12.5px] text-muted-foreground">
          {footer}
        </footer>
      ) : null}
    </section>
  );
}
