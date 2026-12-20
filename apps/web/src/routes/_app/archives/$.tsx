import { type Archive, formatBytes, formatRelative, repoType } from "@lmsafe/shared";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import {
  BookOpen,
  ChevronRight,
  Download,
  ExternalLink,
  PackageCheck,
  RefreshCw,
  ShieldCheck,
  TriangleExclamationPoint,
  Wrench,
} from "lucide-react";
import { useState } from "react";
import { CopyButton, RepoId, Sha, Stat } from "@/components/bits.tsx";
import { EmptyState, ErrorState, Page } from "@/components/page.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Card, CardContent } from "@/components/ui/card.tsx";
import { Progress, Skeleton } from "@/components/ui/misc.tsx";
import { ArchiveDialog } from "@/features/archive/archive-dialog.tsx";
import { ArchiveMenu, useArchiveOps } from "@/features/archives/archive-actions.tsx";
import { ArchiveBadges } from "@/features/archives/archive-badges.tsx";
import { ManageFiles } from "@/features/archives/manage-files.tsx";
import { UpdateDialog } from "@/features/archives/update-dialog.tsx";
import { JobCard } from "@/features/jobs/job-card.tsx";
import { errorMessage } from "@/lib/api.ts";
import { archivesQuery, isActiveJob, jobsQuery } from "@/lib/queries.ts";
import { repoNoun, repoPage, repoParams } from "@/lib/repo-links.ts";
import { hubUrl, pct } from "@/lib/utils.ts";

export const Route = createFileRoute("/_app/archives/$")({
  component: ArchiveDetail,
});

function ArchiveDetail() {
  const { _splat: repoId = "" } = Route.useParams();
  const archives = useQuery(archivesQuery);
  const jobs = useQuery(jobsQuery);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [updateOpen, setUpdateOpen] = useState(false);

  const archive = archives.data?.find((a) => a.repoId === repoId);
  const repoJobs = (jobs.data ?? []).filter((j) => j.repoId === repoId && isActiveJob(j));

  const breadcrumb = (
    <nav className="flex items-center gap-1 text-sm text-muted-foreground" aria-label="Breadcrumb">
      <Link to="/archives" className="hover:text-foreground">
        Archives
      </Link>
      <ChevronRight className="size-3.5" />
      <span className="truncate text-foreground">{repoId}</span>
    </nav>
  );

  if (archives.isPending) {
    return (
      <Page>
        {breadcrumb}
        <Skeleton className="h-28" />
        <Skeleton className="h-80" />
      </Page>
    );
  }
  if (archives.isError) {
    return (
      <Page>
        {breadcrumb}
        <ErrorState error={errorMessage(archives.error)} onRetry={() => archives.refetch()} />
      </Page>
    );
  }
  if (!archive) {
    return (
      <Page>
        {breadcrumb}
        <EmptyState
          icon={PackageCheck}
          title={`${repoId} isn't archived`}
          description="Archive it to pick a store and the files you want."
          action={
            <Button size="sm" onClick={() => setArchiveOpen(true)}>
              <Download />
              Archive this model
            </Button>
          }
        />
        {archiveOpen ? <ArchiveDialog repoId={repoId} open onOpenChange={setArchiveOpen} /> : null}
      </Page>
    );
  }

  return (
    <Page>
      {breadcrumb}
      <DetailHeader archive={archive} onUpdate={() => setUpdateOpen(true)} />

      {archive.badFiles.length > 0 ? <BadFilesCallout archive={archive} /> : null}

      {repoJobs.length > 0 ? (
        <section className="grid gap-3 lg:grid-cols-2">
          {repoJobs.map((j) => (
            <JobCard key={j.id} job={j} />
          ))}
        </section>
      ) : null}

      <Card>
        <CardContent>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3 lg:grid-cols-4">
            <Stat label="Store">{archive.storeName ?? "—"}</Stat>
            <Stat label="Revision">
              <span className="num text-[13px]">{archive.revision}</span>
            </Stat>
            <Stat label="Commit">
              <Sha sha={archive.sha} className="text-[13px] text-foreground" />
            </Stat>
            <Stat label="Hub head">
              <Sha sha={archive.remoteSha} className="text-[13px] text-foreground" />
            </Stat>
            <Stat label="Downloaded">
              <span className="num text-[13px]">
                {formatBytes(archive.sizeBytes)} / {formatBytes(archive.totalBytes)}
              </span>
            </Stat>
            <Stat label="On disk">
              <span className="num text-[13px]">
                {formatBytes(archive.diskBytes)}
                {archive.nPacked > 0 && archive.sizeBytes > 0
                  ? ` · ${Math.round(100 - (100 * archive.diskBytes) / archive.sizeBytes)}% saved`
                  : ""}
              </span>
            </Stat>
            <Stat label="Files">
              <span className="num text-[13px]">
                {archive.nDownloaded} / {archive.nFiles}
                {archive.fullSnapshot ? " · full snapshot" : " · partial selection"}
              </span>
            </Stat>
            <Stat label="Archived">{formatRelative(archive.archivedAt)}</Stat>
            <Stat label="Last checked">{formatRelative(archive.lastChecked)}</Stat>
            <Stat label="Verified">{formatRelative(archive.verifiedAt)}</Stat>
            {repoType(archive.repoId) === "model" ? (
              <>
                <Stat label="Task">{archive.pipelineTag ?? "—"}</Stat>
                <Stat label="Library">{archive.libraryName ?? "—"}</Stat>
              </>
            ) : null}
            <div className="col-span-2 grid min-w-0 gap-1 sm:col-span-3 lg:col-span-4">
              <dt className="text-xs text-muted-foreground">Path</dt>
              <dd className="flex min-w-0 items-center gap-1">
                <code className="min-w-0 truncate rounded bg-muted px-2 py-1 font-mono text-xs">
                  {archive.path}
                </code>
                <CopyButton value={archive.path} label="Copy path" />
              </dd>
            </div>
          </dl>
          <Progress
            value={pct(archive.sizeBytes, archive.totalBytes)}
            tone={archive.complete ? "success" : "warning"}
            className="mt-5"
            label="Archive completeness"
          />
        </CardContent>
      </Card>

      <ManageFiles archive={archive} />

      {updateOpen ? (
        <UpdateDialog repoId={archive.repoId} open onOpenChange={setUpdateOpen} />
      ) : null}
    </Page>
  );
}

function DetailHeader({ archive, onUpdate }: { archive: Archive; onUpdate: () => void }) {
  const { check, verify } = useArchiveOps(archive);
  return (
    <header className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
      <div className="grid min-w-0 gap-2">
        <h1 className="flex min-w-0 items-center gap-2 text-xl tracking-tight sm:text-2xl">
          <RepoId repoId={archive.repoId} className="text-xl sm:text-2xl" />
          <a
            href={hubUrl(archive.repoId)}
            target="_blank"
            rel="noreferrer noopener"
            className="shrink-0 rounded-md p-1 text-muted-foreground hover:bg-muted hover:text-foreground"
            aria-label="Open on Hugging Face"
          >
            <ExternalLink className="size-4" />
          </a>
        </h1>
        <div className="flex flex-wrap items-center gap-3">
          <ArchiveBadges archive={archive} />
          {repoParams(archive.repoId).name ? (
            <Link
              {...repoPage(archive.repoId)}
              className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
            >
              <BookOpen className="size-3.5" />
              {repoNoun(archive.repoId)} card
            </Link>
          ) : null}
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {archive.updateAvailable ? (
          <Button onClick={onUpdate}>
            <RefreshCw />
            Update…
          </Button>
        ) : (
          <Button variant="secondary" loading={check.isPending} onClick={() => check.mutate()}>
            {check.isPending ? null : <RefreshCw />}
            Check for update
          </Button>
        )}
        <Button variant="secondary" loading={verify.isPending} onClick={() => verify.mutate()}>
          {verify.isPending ? null : <ShieldCheck />}
          Verify
        </Button>
        <ArchiveMenu archive={archive} showManage={false} />
      </div>
    </header>
  );
}

function BadFilesCallout({ archive }: { archive: Archive }) {
  const { repair } = useArchiveOps(archive);
  return (
    <div className="flex flex-col gap-3 rounded-lg border border-danger/30 bg-danger-soft p-4 text-danger-soft-foreground sm:flex-row sm:items-center sm:justify-between">
      <div className="flex gap-3">
        <TriangleExclamationPoint className="mt-0.5 size-5 shrink-0" />
        <div className="grid gap-1 text-sm">
          <p className="font-medium">
            {archive.badFiles.length} file{archive.badFiles.length === 1 ? "" : "s"} failed
            integrity verification
          </p>
          <p className="min-w-0 truncate font-mono text-xs opacity-80">
            {archive.badFiles.slice(0, 4).join(", ")}
            {archive.badFiles.length > 4 ? ` +${archive.badFiles.length - 4} more` : ""}
          </p>
        </div>
      </div>
      <Button variant="destructive" loading={repair.isPending} onClick={() => repair.mutate()}>
        {repair.isPending ? null : <Wrench />}
        Re-download bad files
      </Button>
    </div>
  );
}
