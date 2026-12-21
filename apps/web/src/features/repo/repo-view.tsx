/**
 * The page for one Hub repo, model or dataset: its card and files on the left,
 * our side of the story (archive state, Add to safe) on the right. The model
 * and dataset routes supply the badges and side panels that differ.
 */
import { formatBytes, formatCount, formatRelative, repoType } from "@lmsafe/shared";
import type { UseQueryResult } from "@tanstack/react-query";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { BookOpen, ChevronRight, Download, ExternalLink, Files, Heart } from "lucide-react";
import { type ReactNode, useState } from "react";
import { AuthorAvatar } from "@/components/author-avatar.tsx";
import { MarkdownCard } from "@/components/markdown.tsx";
import { EmptyState, ErrorState, Page } from "@/components/page.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Skeleton } from "@/components/ui/misc.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.tsx";
import { ArchiveDialog } from "@/features/archive/archive-dialog.tsx";
import { UpdateDialog } from "@/features/archives/update-dialog.tsx";
import { ArchivePanel } from "@/features/models/archive-panel.tsx";
import { ModelFiles } from "@/features/models/model-files.tsx";
import { errorMessage } from "@/lib/api.ts";
import { archivesQuery, isActiveJob, jobsQuery } from "@/lib/queries.ts";
import { repoParams } from "@/lib/repo-links.ts";

/** What every repo detail carries, whichever kind it is. */
export interface RepoDetail {
  id: string;
  sha: string;
  downloads: number;
  likes: number;
  lastModified: string | null;
  totalBytes: number;
  files: Array<{ path: string; size: number; lfs: boolean }>;
  card: string | null;
  cardBaseUrl: string;
  hubUrl: string;
}

export function RepoView<D extends RepoDetail>({
  repoId,
  detail,
  badges,
  side,
  fileTag,
}: {
  /** Our repo id: "owner/name" or "datasets/owner/name". */
  repoId: string;
  detail: UseQueryResult<D>;
  /** Badges under the title (task, license, gated…). */
  badges: (d: D) => ReactNode;
  /** Panels under the archive panel. */
  side: (d: D) => ReactNode;
  /** Extra tag on a file row in the Files tab (GGUF quant and memory estimate). */
  fileTag?: (path: string) => ReactNode;
}) {
  const archives = useQuery(archivesQuery);
  const jobs = useQuery(jobsQuery);
  const [archiveFiles, setArchiveFiles] = useState<Array<string> | "all" | null>(null);
  const [updateOpen, setUpdateOpen] = useState(false);

  const archive = archives.data?.find((a) => a.repoId === repoId);
  const job = jobs.data?.find((j) => j.repoId === repoId && isActiveJob(j));
  const dataset = repoType(repoId) === "dataset";
  const noun = dataset ? "dataset" : "model";
  const breadcrumb = <RepoBreadcrumb repoId={repoId} />;

  if (detail.isPending) {
    return (
      <Page className="max-w-7xl">
        {breadcrumb}
        <div className="grid gap-3">
          <Skeleton className="h-8 w-2/3 max-w-md" />
          <Skeleton className="h-5 w-1/2 max-w-sm" />
        </div>
        <div className="grid gap-6 lg:grid-cols-[1fr_18rem]">
          <Skeleton className="h-96" />
          <Skeleton className="h-48" />
        </div>
      </Page>
    );
  }
  if (detail.isError) {
    return (
      <Page className="max-w-7xl">
        {breadcrumb}
        <ErrorState error={errorMessage(detail.error)} onRetry={() => detail.refetch()} />
      </Page>
    );
  }

  const d = detail.data;
  const { owner, name } = repoParams(d.id);
  const tracked = Boolean(archive || job);
  return (
    <Page className="max-w-7xl">
      {breadcrumb}
      <header className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
        <div className="grid min-w-0 gap-3">
          <h1 className="flex min-w-0 items-center gap-3 text-xl tracking-tight [overflow-wrap:anywhere] sm:text-2xl">
            <AuthorAvatar author={owner} className="size-7 rounded-[5px] sm:size-8" />
            <span className="min-w-0">
              <span className="text-muted-foreground">{owner}/</span>
              <span className="font-semibold">{name}</span>
            </span>
          </h1>
          <div className="flex flex-wrap items-center gap-1.5">{badges(d)}</div>
          <div className="num flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-muted-foreground">
            <span className="inline-flex items-center gap-1.5">
              <Download className="size-3.5" />
              {formatCount(d.downloads)} downloads
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Heart className="size-3.5" />
              {formatCount(d.likes)} likes
            </span>
            {d.lastModified ? <span>updated {formatRelative(d.lastModified)}</span> : null}
            <span>{formatBytes(d.totalBytes)}</span>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button asChild variant="secondary">
            <a href={d.hubUrl} target="_blank" rel="noopener noreferrer">
              <ExternalLink />
              View on Hugging Face
            </a>
          </Button>
          {tracked ? null : (
            <Button onClick={() => setArchiveFiles("all")}>
              <Download />
              Add to safe
            </Button>
          )}
        </div>
      </header>

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <Tabs defaultValue="card" className="grid min-w-0 content-start gap-4">
          <TabsList className="w-fit">
            <TabsTrigger value="card">
              <BookOpen className="size-3.5" />
              {dataset ? "Dataset card" : "Model card"}
            </TabsTrigger>
            <TabsTrigger value="files">
              <Files className="size-3.5" />
              Files
              <span className="num text-[11px] text-muted-foreground">{d.files.length}</span>
            </TabsTrigger>
          </TabsList>
          <TabsContent value="card" className="min-w-0">
            {d.card ? (
              <article className="rounded-lg border border-border bg-surface p-5 shadow-soft sm:p-8">
                <MarkdownCard source={d.card} baseUrl={d.cardBaseUrl} />
              </article>
            ) : (
              <EmptyState
                icon={BookOpen}
                title={dataset ? "No dataset card" : "No model card"}
                description={`The authors haven't published a README for this ${noun}.`}
              />
            )}
          </TabsContent>
          <TabsContent value="files">
            <ModelFiles
              detail={d}
              tag={fileTag}
              onArchive={(paths) => setArchiveFiles(paths ?? "all")}
            />
          </TabsContent>
        </Tabs>

        <aside className="grid content-start gap-4 lg:sticky lg:top-6 lg:self-start">
          <ArchivePanel
            repoId={repoId}
            totalBytes={d.totalBytes}
            archive={archive}
            job={job}
            onArchive={() => setArchiveFiles("all")}
            onUpdate={() => setUpdateOpen(true)}
          />
          {side(d)}
          <p className="num truncate px-1 text-xs text-muted-foreground" title={d.sha}>
            revision {d.sha.slice(0, 12)}
          </p>
        </aside>
      </div>

      {archiveFiles ? (
        <ArchiveDialog
          repoId={repoId}
          open
          initialSelection={archiveFiles === "all" ? undefined : archiveFiles}
          onOpenChange={(o) => {
            if (!o) {
              setArchiveFiles(null);
            }
          }}
        />
      ) : null}
      {updateOpen ? <UpdateDialog repoId={repoId} open onOpenChange={setUpdateOpen} /> : null}
    </Page>
  );
}

/** Discover › owner, landing back on the right catalogue. */
function RepoBreadcrumb({ repoId }: { repoId: string }) {
  const { owner } = repoParams(repoId);
  const type = repoType(repoId) === "dataset" ? ("datasets" as const) : undefined;
  return (
    <nav
      className="flex min-w-0 items-center gap-1 text-sm text-muted-foreground"
      aria-label="Breadcrumb"
    >
      <Link to="/discover" search={{ type }} className="hover:text-foreground">
        Discover
      </Link>
      <ChevronRight className="size-3.5 shrink-0" />
      <Link to="/discover" search={{ type, q: owner }} className="truncate hover:text-foreground">
        {owner}
      </Link>
    </nav>
  );
}

/** A titled side panel: base models, tags, formats. */
export function SideSection({
  title,
  icon,
  action,
  children,
}: {
  title: string;
  icon?: ReactNode;
  /** A small control at the end of the heading row. */
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="grid gap-2 rounded-lg border border-border bg-surface p-4 shadow-soft">
      <div className="flex items-center gap-1.5">
        <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          {icon}
          {title}
        </h2>
        {action}
      </div>
      {children}
    </section>
  );
}
