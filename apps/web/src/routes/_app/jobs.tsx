import type { Job } from "@lmsafe/shared";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { History, Inbox, Trash } from "lucide-react";
import { useMemo, useState } from "react";
import { EmptyState, ErrorState, Page, PageHeader, SectionTitle } from "@/components/page.tsx";
import { ConfirmDialog } from "@/components/ui/alert-dialog.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Skeleton } from "@/components/ui/misc.tsx";
import { FilterChips } from "@/components/ui/tabs.tsx";
import { BandwidthNotice } from "@/features/bandwidth/bandwidth-notice.tsx";
import { JobCard } from "@/features/jobs/job-card.tsx";
import { api, errorMessage } from "@/lib/api.ts";
import { useAction } from "@/lib/mutations.ts";
import { activeJobs, isFinishedJob, jobsQuery } from "@/lib/queries.ts";

export const Route = createFileRoute("/_app/jobs")({
  component: JobsPage,
});

type HistoryFilter = "all" | "done" | "error";

function JobsPage() {
  const jobs = useQuery(jobsQuery);
  const [filter, setFilter] = useState<HistoryFilter>("all");
  const [confirmClear, setConfirmClear] = useState(false);

  const clear = useAction(() => api.jobs.clearFinished(), {
    success: (r) => `Cleared ${r.removed} finished job${r.removed === 1 ? "" : "s"}`,
    failure: "Couldn't clear history",
    onSuccess: () => setConfirmClear(false),
  });

  const all = useMemo(() => jobs.data ?? [], [jobs.data]);
  const active = activeJobs(all);
  const finished = useMemo(
    () =>
      all
        .filter(isFinishedJob)
        .sort(
          (a, b) =>
            Date.parse(b.finishedAt ?? b.updatedAt) - Date.parse(a.finishedAt ?? a.updatedAt),
        ),
    [all],
  );
  const history = finished.filter((j: Job) =>
    filter === "all" ? true : filter === "done" ? j.status === "done" : j.status === "error",
  );
  const running = active.filter((j) => j.status === "running").length;

  return (
    <Page>
      <PageHeader
        title="Jobs"
        description="Downloads, moves and integrity checks. Transfers and verification run in separate lanes."
        actions={
          <Button
            variant="secondary"
            disabled={finished.length === 0}
            onClick={() => setConfirmClear(true)}
          >
            <Trash />
            Clear finished
          </Button>
        }
      />

      <BandwidthNotice />

      {jobs.isPending ? (
        <div className="grid gap-3">
          <Skeleton className="h-36" />
          <Skeleton className="h-36" />
        </div>
      ) : jobs.isError ? (
        <ErrorState error={errorMessage(jobs.error)} onRetry={() => jobs.refetch()} />
      ) : (
        <>
          <section className="grid gap-3">
            <SectionTitle>
              Queue{" "}
              <span className="num ml-1 font-normal text-muted-foreground">
                {active.length > 0 ? `${running} running · ${active.length - running} waiting` : ""}
              </span>
            </SectionTitle>
            {active.length === 0 ? (
              <EmptyState
                icon={Inbox}
                title="The queue is empty"
                description="Archive a model from Discover and its download shows up here."
              />
            ) : (
              <ol className="grid gap-3">
                {active.map((job, i) => (
                  <li key={job.id} className="relative">
                    {job.status === "queued" ? (
                      <span className="num absolute -left-6 top-5 hidden text-xs text-muted-foreground xl:block">
                        {i + 1}
                      </span>
                    ) : null}
                    <JobCard job={job} />
                  </li>
                ))}
              </ol>
            )}
          </section>

          <section className="grid gap-3">
            <SectionTitle
              action={
                <FilterChips
                  value={filter}
                  onChange={setFilter}
                  options={[
                    { value: "all", label: "All", count: finished.length },
                    {
                      value: "done",
                      label: "Done",
                      count: finished.filter((j) => j.status === "done").length,
                    },
                    {
                      value: "error",
                      label: "Failed",
                      count: finished.filter((j) => j.status === "error").length,
                    },
                  ]}
                />
              }
            >
              History
            </SectionTitle>
            {history.length === 0 ? (
              <EmptyState
                icon={History}
                title={finished.length === 0 ? "No finished jobs yet" : "Nothing in this view"}
              />
            ) : (
              <div className="grid gap-3 lg:grid-cols-2">
                {history.map((job) => (
                  <JobCard key={job.id} job={job} showFiles={false} />
                ))}
              </div>
            )}
          </section>
        </>
      )}

      <ConfirmDialog
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title="Clear finished jobs?"
        description="Done, failed, retried and cancelled jobs are removed from the history. Archives aren't affected."
        confirmLabel="Clear history"
        loading={clear.isPending}
        onConfirm={() => clear.mutate()}
      />
    </Page>
  );
}
