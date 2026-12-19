import {
  formatBytes,
  formatCount,
  formatParams,
  formatRelative,
  type HubModelDetail,
  taskLabel,
} from "@hf-cloner/shared";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  BookOpen,
  ChevronRight,
  Download,
  ExternalLink,
  Files,
  GitFork,
  Heart,
  Lock,
  Scale,
} from "lucide-react";
import { useState } from "react";
import { AuthorAvatar } from "@/components/author-avatar.tsx";
import { MarkdownCard } from "@/components/markdown.tsx";
import { EmptyState, ErrorState, Page } from "@/components/page.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Skeleton } from "@/components/ui/misc.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.tsx";
import { ArchiveDialog } from "@/features/archive/archive-dialog.tsx";
import { UpdateDialog } from "@/features/archives/update-dialog.tsx";
import { modelParams } from "@/features/discover/catalogue.tsx";
import { taskIcon } from "@/features/discover/facets.tsx";
import { ArchivePanel } from "@/features/models/archive-panel.tsx";
import { ModelFiles } from "@/features/models/model-files.tsx";
import { errorMessage } from "@/lib/api.ts";
import { archivesQuery, hubModelQuery, isActiveJob, jobsQuery } from "@/lib/queries.ts";

export const Route = createFileRoute("/_app/models/$owner/$name")({
  component: ModelPage,
});

function ModelPage() {
  const { owner, name } = Route.useParams();
  const repoId = `${owner}/${name}`;
  const detail = useQuery(hubModelQuery(repoId));
  const archives = useQuery(archivesQuery);
  const jobs = useQuery(jobsQuery);
  const [archiveFiles, setArchiveFiles] = useState<string[] | "all" | null>(null);
  const [updateOpen, setUpdateOpen] = useState(false);

  const archive = archives.data?.find((a) => a.repoId === repoId);
  const job = jobs.data?.find((j) => j.repoId === repoId && isActiveJob(j));

  const breadcrumb = (
    <nav
      className="flex min-w-0 items-center gap-1 text-sm text-muted-foreground"
      aria-label="Breadcrumb"
    >
      <Link to="/discover" className="hover:text-foreground">
        Discover
      </Link>
      <ChevronRight className="size-3.5 shrink-0" />
      <Link to="/discover" search={{ q: owner }} className="truncate hover:text-foreground">
        {owner}
      </Link>
    </nav>
  );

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
  return (
    <Page className="max-w-7xl">
      {breadcrumb}
      <ModelHeader
        detail={d}
        onArchive={() => setArchiveFiles("all")}
        archived={Boolean(archive || job)}
      />

      <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_18rem]">
        <Tabs defaultValue="card" className="grid min-w-0 content-start gap-4">
          <TabsList className="w-fit">
            <TabsTrigger value="card">
              <BookOpen className="size-3.5" />
              Model card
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
                title="No model card"
                description="The authors haven't published a README for this model."
              />
            )}
          </TabsContent>
          <TabsContent value="files">
            <ModelFiles detail={d} onArchive={(paths) => setArchiveFiles(paths ?? "all")} />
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
          <SidePanel detail={d} />
        </aside>
      </div>

      {archiveFiles ? (
        <ArchiveDialog
          repoId={repoId}
          open
          initialSelection={archiveFiles === "all" ? undefined : archiveFiles}
          onOpenChange={(o) => {
            if (!o) setArchiveFiles(null);
          }}
        />
      ) : null}
      {updateOpen ? <UpdateDialog repoId={repoId} open onOpenChange={setUpdateOpen} /> : null}
    </Page>
  );
}

function ModelHeader({
  detail: d,
  onArchive,
  archived,
}: {
  detail: HubModelDetail;
  onArchive: () => void;
  archived: boolean;
}) {
  const { owner, name } = modelParams(d.id);
  const TaskIcon = taskIcon(d.pipelineTag);
  const params = formatParams(d.parameters);
  return (
    <header className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
      <div className="grid min-w-0 gap-3">
        <h1 className="flex min-w-0 items-center gap-3 text-xl tracking-tight [overflow-wrap:anywhere] sm:text-2xl">
          <AuthorAvatar author={owner} className="size-7 rounded-[5px] sm:size-8" />
          <span className="min-w-0">
            <span className="text-muted-foreground">{owner}/</span>
            <span className="font-semibold">{name}</span>
          </span>
        </h1>
        <div className="flex flex-wrap items-center gap-1.5">
          {d.pipelineTag ? (
            <Badge>
              <TaskIcon />
              {taskLabel(d.pipelineTag)}
            </Badge>
          ) : null}
          {d.libraryName ? <Badge tone="outline">{d.libraryName}</Badge> : null}
          {params ? (
            <Badge tone="outline" className="num">
              {params} params
            </Badge>
          ) : null}
          {d.license ? (
            <Badge tone="outline">
              <Scale />
              {d.license}
            </Badge>
          ) : null}
          {d.gated ? (
            <Badge tone="warning">
              <Lock /> gated
            </Badge>
          ) : null}
        </div>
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
        {archived ? null : (
          <Button onClick={onArchive}>
            <Download />
            Add to safe
          </Button>
        )}
      </div>
    </header>
  );
}

function SidePanel({ detail: d }: { detail: HubModelDetail }) {
  const tags = d.tags.filter((t) => !t.includes(":") && t !== d.pipelineTag && t !== d.libraryName);
  return (
    <>
      {d.baseModels.length > 0 ? (
        <section className="grid gap-2 rounded-lg border border-border bg-surface p-4 shadow-soft">
          <h2 className="flex items-center gap-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            <GitFork className="size-3.5" />
            Base model{d.baseModels.length === 1 ? "" : "s"}
          </h2>
          <ul className="grid gap-1">
            {d.baseModels.map((b) => {
              const p = modelParams(b);
              return (
                <li key={b} className="min-w-0">
                  {p.name ? (
                    <Link
                      to="/models/$owner/$name"
                      params={p}
                      className="block truncate font-mono text-[13px] text-primary hover:underline"
                    >
                      {b}
                    </Link>
                  ) : (
                    <span className="block truncate font-mono text-[13px]">{b}</span>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      {tags.length > 0 ? (
        <section className="grid gap-2 rounded-lg border border-border bg-surface p-4 shadow-soft">
          <h2 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            Tags
          </h2>
          <div className="flex flex-wrap gap-1">
            {tags.slice(0, 30).map((t) => (
              <Badge key={t} tone="outline">
                {t}
              </Badge>
            ))}
          </div>
        </section>
      ) : null}
      <p className="num truncate px-1 text-xs text-muted-foreground" title={d.sha}>
        revision {d.sha.slice(0, 12)}
      </p>
    </>
  );
}
