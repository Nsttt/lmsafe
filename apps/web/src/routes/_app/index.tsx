import { type Archive, formatBytes, formatRate, formatRelative } from "@lmsafe/shared";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  Activity,
  Archive as ArchiveIcon,
  ArrowUpRight,
  Database,
  Gauge,
  Inbox,
  RefreshCw,
} from "lucide-react";
import { useCallback, type ReactNode } from "react";
import { RepoId } from "@/components/bits.tsx";
import { EmptyState, Page, SectionTitle } from "@/components/page.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Progress, placeholders, Skeleton } from "@/components/ui/misc.tsx";
import { describeEffective, hasLimits } from "@/features/bandwidth/describe.ts";
import { RepoSearchBox } from "@/features/discover/repo-search-box.tsx";
import { TrendingStrip } from "@/features/discover/trending-strip.tsx";
import { JobCard } from "@/features/jobs/job-card.tsx";
import {
  activeJobs,
  archivesQuery,
  bandwidthQuery,
  jobsQuery,
  summaryQuery,
} from "@/lib/queries.ts";
import { repoPage } from "@/lib/repo-links.ts";
import { cn, pct } from "@/lib/utils.ts";

export const Route = createFileRoute("/_app/")({
  component: Overview,
});

function StatTile({
  icon: Icon,
  label,
  value,
  sub,
  accent = false,
}: {
  icon: typeof Activity;
  label: string;
  value: ReactNode;
  sub?: ReactNode;
  accent?: boolean;
}) {
  return (
    <div className="grid gap-3 rounded-lg border border-border bg-surface p-4 shadow-soft">
      <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
        {label}
        <Icon className={cn("size-4", accent && "text-primary")} />
      </div>
      <div className="num text-2xl font-semibold tracking-tight">{value}</div>
      {sub ? <div className="text-xs text-muted-foreground">{sub}</div> : null}
    </div>
  );
}

function ArchiveLine({ archive }: { archive: Archive }) {
  return (
    <Link
      to="/archives/$"
      params={{ _splat: archive.repoId }}
      className="grid gap-1.5 px-4 py-3 transition-colors hover:bg-muted/50"
    >
      <div className="flex items-center justify-between gap-3">
        <RepoId repoId={archive.repoId} />
        <span className="num shrink-0 text-xs text-muted-foreground">
          {formatBytes(archive.sizeBytes)}
        </span>
      </div>
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        {archive.complete ? (
          <span>archived {formatRelative(archive.archivedAt)}</span>
        ) : (
          <>
            <Progress value={pct(archive.sizeBytes, archive.totalBytes)} className="h-1 max-w-32" />
            <span className="num">
              {archive.nDownloaded}/{archive.nFiles} files
            </span>
          </>
        )}
        {archive.updateAvailable ? <Badge tone="warning">update</Badge> : null}
        {archive.badFiles.length > 0 ? (
          <Badge tone="danger">{archive.badFiles.length} bad</Badge>
        ) : null}
      </div>
    </Link>
  );
}

function Overview() {
  const navigate = useNavigate();
  const summary = useQuery(summaryQuery);
  const jobs = useQuery(jobsQuery);
  const archives = useQuery(archivesQuery);
  const bandwidth = useQuery(bandwidthQuery).data;

  const onQuery = useCallback(
    (q: string) => void navigate({ to: "/discover", search: q ? { q } : {} }),
    [navigate],
  );
  const openRepo = useCallback((repoId: string) => void navigate(repoPage(repoId)), [navigate]);

  const active = activeJobs(jobs.data ?? []);
  const recent = [...(archives.data ?? [])]
    .sort((a, b) => Date.parse(b.archivedAt) - Date.parse(a.archivedAt))
    .slice(0, 6);
  const updates = (archives.data ?? []).filter((a) => a.updateAvailable);
  const s = summary.data;

  return (
    <Page>
      <section className="grid gap-5 pt-2">
        <div className="grid gap-1">
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Overview</h1>
          <p className="text-sm text-muted-foreground">
            Mirror models and datasets from the Hugging Face Hub to your own disks and keep them
            current.
          </p>
        </div>
        <RepoSearchBox size="lg" onQuery={onQuery} onRepo={openRepo} />
      </section>

      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4" aria-label="Summary">
        {s ? (
          <>
            <StatTile
              icon={ArchiveIcon}
              label="In the safe"
              value={s.archives}
              sub={`${s.completeArchives} complete`}
            />
            <StatTile
              icon={Database}
              label="Stored"
              value={formatBytes(s.storedBytes)}
              sub="across all stores"
            />
            <StatTile
              icon={Activity}
              label="Active jobs"
              value={s.activeJobs}
              sub={`${s.runningJobs} running`}
              accent={s.runningJobs > 0}
            />
            <StatTile
              icon={Gauge}
              label="Throughput"
              value={s.rate > 0 ? formatRate(s.rate) : "Idle"}
              sub={
                bandwidth && hasLimits(bandwidth) ? (
                  <Link
                    to="/settings"
                    search={{ section: "bandwidth" }}
                    className="hover:text-foreground"
                  >
                    {describeEffective(bandwidth)}
                  </Link>
                ) : s.updatesAvailable > 0 ? (
                  `${s.updatesAvailable} update${s.updatesAvailable === 1 ? "" : "s"} available`
                ) : (
                  "Everything up to date"
                )
              }
              accent={s.rate > 0}
            />
          </>
        ) : (
          placeholders(4).map((k) => <Skeleton key={k} className="h-[6.5rem]" />)
        )}
      </section>

      <TrendingStrip />

      <section className="grid gap-3">
        <SectionTitle
          action={
            active.length > 0 ? (
              <Button asChild variant="ghost" size="sm">
                <Link to="/jobs">
                  All jobs <ArrowUpRight />
                </Link>
              </Button>
            ) : null
          }
        >
          Active jobs
        </SectionTitle>
        {jobs.isPending ? (
          <Skeleton className="h-32" />
        ) : active.length === 0 ? (
          <EmptyState
            icon={Inbox}
            title="Nothing in flight"
            description="Downloads, moves and integrity checks show up here with live progress."
          />
        ) : (
          <div className="grid gap-3 xl:grid-cols-2">
            {active.slice(0, 4).map((job) => (
              <JobCard key={job.id} job={job} />
            ))}
          </div>
        )}
      </section>

      <div className="grid gap-6 lg:grid-cols-2">
        <section className="grid content-start gap-3">
          <SectionTitle
            action={
              <Button asChild variant="ghost" size="sm">
                <Link to="/archives">
                  Archives <ArrowUpRight />
                </Link>
              </Button>
            }
          >
            Recently archived
          </SectionTitle>
          {archives.isPending ? (
            <Skeleton className="h-48" />
          ) : recent.length === 0 ? (
            <EmptyState
              icon={ArchiveIcon}
              title="Nothing archived yet"
              description="Search the Hub above, or paste a model or dataset link, to make your first snapshot."
              action={
                <Button asChild size="sm">
                  <Link to="/discover">Browse the Hub</Link>
                </Button>
              }
            />
          ) : (
            <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface shadow-soft">
              {recent.map((a) => (
                <ArchiveLine key={a.repoId} archive={a} />
              ))}
            </div>
          )}
        </section>

        <section className="grid content-start gap-3">
          <SectionTitle>Updates available</SectionTitle>
          {archives.isPending ? (
            <Skeleton className="h-48" />
          ) : updates.length === 0 ? (
            <EmptyState
              icon={RefreshCw}
              title="All caught up"
              description="Archives are checked against the Hub on a schedule. New upstream revisions appear here."
            />
          ) : (
            <div className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-surface shadow-soft">
              {updates.map((a) => (
                <ArchiveLine key={a.repoId} archive={a} />
              ))}
            </div>
          )}
        </section>
      </div>
    </Page>
  );
}
