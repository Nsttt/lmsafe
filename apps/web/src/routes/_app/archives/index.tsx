import { type Archive, formatRelative, type Job } from "@lmsafe/shared";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { Archive as ArchiveIcon, Funnel, RefreshCw, Search } from "lucide-react";
import { useMemo, useState } from "react";
import { RepoId, Sha } from "@/components/bits.tsx";
import { EmptyState, ErrorState, Page, PageHeader } from "@/components/page.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { placeholders, Skeleton } from "@/components/ui/misc.tsx";
import { FilterChips } from "@/components/ui/tabs.tsx";
import { ArchiveMenu } from "@/features/archives/archive-actions.tsx";
import { ArchiveBadges } from "@/features/archives/archive-badges.tsx";
import { ArchiveProgress } from "@/features/archives/archive-progress.tsx";
import { api, errorMessage } from "@/lib/api.ts";
import { useAction } from "@/lib/mutations.ts";
import { archivesQuery, isActiveJob, jobsQuery, qk } from "@/lib/queries.ts";

type Filter = "all" | "incomplete" | "updates" | "issues";

const MATCH: Record<Filter, (a: Archive) => boolean> = {
  all: () => true,
  incomplete: (a) => !a.complete,
  updates: (a) => a.updateAvailable,
  issues: (a) => a.badFiles.length > 0,
};

export const Route = createFileRoute("/_app/archives/")({
  component: ArchivesPage,
});

function DetailLink({ archive }: { archive: Archive }) {
  return (
    <Link
      to="/archives/$"
      params={{ _splat: archive.repoId }}
      className="min-w-0 rounded-sm hover:underline hover:decoration-muted-foreground/50 hover:underline-offset-4"
    >
      <RepoId repoId={archive.repoId} />
    </Link>
  );
}

function ArchivesPage() {
  const archives = useQuery(archivesQuery);
  const jobs = useQuery(jobsQuery);
  const [filter, setFilter] = useState<Filter>("all");
  const [text, setText] = useState("");

  const checkAll = useAction(() => api.archives.checkAll(), {
    success: (r) =>
      r.updates > 0
        ? `${r.updates} of ${r.checked} archives have updates`
        : `Checked ${r.checked} archives — all up to date`,
    failure: "Couldn't check for updates",
    invalidate: [qk.archives],
  });

  const jobByRepo = useMemo(() => {
    const m = new Map<string, Job>();
    for (const j of jobs.data ?? []) {
      if (isActiveJob(j) && !m.has(j.repoId)) {
        m.set(j.repoId, j);
      }
    }
    return m;
  }, [jobs.data]);

  const all = useMemo(() => archives.data ?? [], [archives.data]);
  const counts = useMemo(
    () => ({
      all: all.length,
      incomplete: all.filter(MATCH.incomplete).length,
      updates: all.filter(MATCH.updates).length,
      issues: all.filter(MATCH.issues).length,
    }),
    [all],
  );
  const shown = useMemo(() => {
    const q = text.trim().toLowerCase();
    return all
      .filter(MATCH[filter])
      .filter((a) => !q || a.repoId.toLowerCase().includes(q))
      .sort((a, b) => a.repoId.localeCompare(b.repoId));
  }, [all, filter, text]);

  return (
    <Page>
      <PageHeader
        title="Archives"
        description="Every model snapshot you keep, where it lives, and whether it's current."
        actions={
          <Button
            variant="secondary"
            loading={checkAll.isPending}
            disabled={all.length === 0}
            onClick={() => checkAll.mutate()}
          >
            {checkAll.isPending ? null : <RefreshCw />}
            Check all for updates
          </Button>
        }
      />

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <FilterChips
          value={filter}
          onChange={setFilter}
          options={[
            { value: "all", label: "All", count: counts.all },
            { value: "incomplete", label: "Incomplete", count: counts.incomplete },
            { value: "updates", label: "Updates", count: counts.updates },
            { value: "issues", label: "Issues", count: counts.issues },
          ]}
        />
        <div className="relative sm:w-64">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Filter by name"
            aria-label="Filter archives"
            className="pl-9"
          />
        </div>
      </div>

      {archives.isPending ? (
        <div className="grid gap-2">
          {placeholders(5).map((k) => (
            <Skeleton key={k} className="h-16" />
          ))}
        </div>
      ) : archives.isError ? (
        <ErrorState error={errorMessage(archives.error)} onRetry={() => archives.refetch()} />
      ) : all.length === 0 ? (
        <EmptyState
          icon={ArchiveIcon}
          title="No archives yet"
          description="Find a model on the Hub and archive it to one of your stores."
          action={
            <Button asChild size="sm">
              <Link to="/discover">Discover models and datasets</Link>
            </Button>
          }
        />
      ) : shown.length === 0 ? (
        <EmptyState
          icon={Funnel}
          title="Nothing matches this filter"
          action={
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                setFilter("all");
                setText("");
              }}
            >
              Clear filters
            </Button>
          }
        />
      ) : (
        <>
          {/* Wide screens: a table. */}
          <div className="hidden overflow-hidden rounded-lg border border-border bg-surface shadow-soft md:block">
            <table className="w-full table-fixed text-sm">
              <thead className="border-b border-border bg-surface-2 text-left text-xs text-muted-foreground">
                <tr>
                  <th className="w-[34%] px-4 py-2.5 font-medium">Model</th>
                  <th className="w-[14%] px-4 py-2.5 font-medium">Store</th>
                  <th className="w-[24%] px-4 py-2.5 font-medium">Size</th>
                  <th className="w-[10%] px-4 py-2.5 font-medium">Revision</th>
                  <th className="w-[12%] px-4 py-2.5 font-medium">Checked</th>
                  <th className="w-[6%] px-2 py-2.5" aria-label="Actions" />
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {shown.map((a) => (
                  <tr key={a.repoId} className="transition-colors hover:bg-muted/40">
                    <td className="px-4 py-3">
                      <div className="grid min-w-0 gap-1">
                        <DetailLink archive={a} />
                        <ArchiveBadges archive={a} />
                      </div>
                    </td>
                    <td className="truncate px-4 py-3 text-muted-foreground">
                      {a.storeName ?? "—"}
                    </td>
                    <td className="px-4 py-3">
                      <ArchiveProgress archive={a} job={jobByRepo.get(a.repoId)} />
                    </td>
                    <td className="px-4 py-3">
                      <Sha sha={a.sha} />
                    </td>
                    <td className="truncate px-4 py-3 text-xs text-muted-foreground">
                      {formatRelative(a.lastChecked)}
                    </td>
                    <td className="px-2 py-3 text-right">
                      <ArchiveMenu archive={a} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {/* Narrow screens: stacked cards. */}
          <ul className="grid gap-2 md:hidden">
            {shown.map((a) => (
              <li
                key={a.repoId}
                className="grid gap-3 rounded-lg border border-border bg-surface p-3.5 shadow-soft"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="grid min-w-0 gap-1.5">
                    <DetailLink archive={a} />
                    <ArchiveBadges archive={a} />
                  </div>
                  <ArchiveMenu archive={a} />
                </div>
                <ArchiveProgress archive={a} job={jobByRepo.get(a.repoId)} />
                <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span className="truncate">{a.storeName ?? "—"}</span>
                  <span className="flex items-center gap-2">
                    <Sha sha={a.sha} />· checked {formatRelative(a.lastChecked)}
                  </span>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
    </Page>
  );
}
