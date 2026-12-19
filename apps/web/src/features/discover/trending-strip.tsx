import { type Job, taskLabel } from "@hf-cloner/shared";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowUpRight, Flame } from "lucide-react";
import { useMemo, useState } from "react";
import { ErrorState, SectionTitle } from "@/components/page.tsx";
import { Button } from "@/components/ui/button.tsx";
import { placeholders } from "@/components/ui/misc.tsx";
import { errorMessage } from "@/lib/api.ts";
import { getLastTask } from "@/lib/prefs.ts";
import { archivesQuery, hubModelsQuery, isActiveJob, jobsQuery } from "@/lib/queries.ts";
import { CatalogueRow, CatalogueRowSkeleton, CatalogueSheet } from "./catalogue.tsx";

/** Six trending models in the task the user last browsed (text generation by default). */
export function TrendingStrip({ onArchive }: { onArchive: (repoId: string) => void }) {
  const [task] = useState(() => getLastTask() ?? "text-generation");
  const results = useInfiniteQuery(hubModelsQuery({ task, sort: "trending", limit: 6 }));
  const archives = useQuery(archivesQuery);
  const jobs = useQuery(jobsQuery);

  const archiveById = useMemo(
    () => new Map((archives.data ?? []).map((a) => [a.repoId, a])),
    [archives.data],
  );
  const jobById = useMemo(() => {
    const m = new Map<string, Job>();
    for (const j of jobs.data ?? []) if (isActiveJob(j) && !m.has(j.repoId)) m.set(j.repoId, j);
    return m;
  }, [jobs.data]);

  const models = results.data?.pages[0]?.models.slice(0, 6) ?? [];

  return (
    <section className="grid gap-3">
      <SectionTitle
        action={
          <Button asChild variant="ghost" size="sm">
            <Link to="/discover" search={{ task, sort: "trending" }}>
              Browse <ArrowUpRight />
            </Link>
          </Button>
        }
      >
        <span className="inline-flex items-center gap-1.5">
          <Flame className="size-4 text-warning" />
          Trending in {taskLabel(task)}
        </span>
      </SectionTitle>
      {results.isPending ? (
        <CatalogueSheet>
          {placeholders(6).map((k) => (
            <CatalogueRowSkeleton key={k} />
          ))}
        </CatalogueSheet>
      ) : results.isError ? (
        <ErrorState error={errorMessage(results.error)} onRetry={() => results.refetch()} />
      ) : (
        <CatalogueSheet>
          {models.map((m) => (
            <CatalogueRow
              key={m.id}
              model={m}
              archive={archiveById.get(m.id)}
              job={jobById.get(m.id)}
              onArchive={onArchive}
            />
          ))}
        </CatalogueSheet>
      )}
    </section>
  );
}
