import { type HubSort, type Job, SORT_LABELS } from "@hf-cloner/shared";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Compass, LoaderCircle, SlidersHorizontal } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EmptyState, ErrorState, Page, PageHeader } from "@/components/page.tsx";
import { Button } from "@/components/ui/button.tsx";
import { placeholders } from "@/components/ui/misc.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import { Sheet, SheetContent } from "@/components/ui/sheet.tsx";
import { ArchiveDialog } from "@/features/archive/archive-dialog.tsx";
import {
  FacetRail,
  type FacetValue,
  FilterChip,
  libraryLabel,
  taskLabel,
} from "@/features/discover/facets.tsx";
import { ModelCard, ModelCardSkeleton, modelParams } from "@/features/discover/model-card.tsx";
import { RepoSearchBox } from "@/features/discover/repo-search-box.tsx";
import { errorMessage } from "@/lib/api.ts";
import { setLastTask } from "@/lib/prefs.ts";
import { archivesQuery, hubModelsQuery, isActiveJob, jobsQuery } from "@/lib/queries.ts";

const HUB_SORTS = Object.keys(SORT_LABELS) as HubSort[];

interface DiscoverSearch {
  q?: string;
  task?: string;
  library?: string;
  sort?: HubSort;
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export const Route = createFileRoute("/_app/discover")({
  validateSearch: (s: Record<string, unknown>): DiscoverSearch => ({
    q: str(s.q),
    task: str(s.task),
    library: str(s.library),
    sort: HUB_SORTS.includes(s.sort as HubSort) ? (s.sort as HubSort) : undefined,
  }),
  component: Discover,
});

function useSentinel(onVisible: () => void, enabled: boolean) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) onVisible();
      },
      { rootMargin: "600px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [onVisible, enabled]);
  return ref;
}

function Discover() {
  const search = Route.useSearch();
  const { q, task, library } = search;
  const sort: HubSort = search.sort ?? "trending";
  const navigate = useNavigate({ from: Route.fullPath });
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [archiveRepo, setArchiveRepo] = useState<string | null>(null);

  const results = useInfiniteQuery(hubModelsQuery({ q, task, library, sort, limit: 30 }));
  const archives = useQuery(archivesQuery);
  const jobs = useQuery(jobsQuery);

  useEffect(() => {
    if (task) setLastTask(task);
  }, [task]);

  const archiveById = useMemo(
    () => new Map((archives.data ?? []).map((a) => [a.repoId, a])),
    [archives.data],
  );
  const jobById = useMemo(() => {
    const m = new Map<string, Job>();
    for (const j of jobs.data ?? []) if (isActiveJob(j) && !m.has(j.repoId)) m.set(j.repoId, j);
    return m;
  }, [jobs.data]);

  const setSearch = useCallback(
    (patch: Partial<DiscoverSearch>) =>
      void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true }),
    [navigate],
  );
  const onQuery = useCallback(
    (next: string) => {
      if ((next || undefined) !== q) setSearch({ q: next || undefined });
    },
    [q, setSearch],
  );
  const openRepo = useCallback(
    (repoId: string) => void navigate({ to: "/models/$owner/$name", params: modelParams(repoId) }),
    [navigate],
  );
  const onFacets = (next: FacetValue) => {
    setSearch({ task: next.task, library: next.library });
    setFiltersOpen(false);
  };

  const { fetchNextPage, hasNextPage, isFetchingNextPage } = results;
  const loadMore = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) void fetchNextPage();
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);
  const sentinel = useSentinel(loadMore, Boolean(hasNextPage));

  const models = results.data?.pages.flatMap((p) => p.models) ?? [];
  const activeFilters = Number(Boolean(task)) + Number(Boolean(library));

  return (
    <Page className="max-w-7xl">
      <PageHeader
        title="Discover"
        description="Browse the Hugging Face Hub and archive any model to your own storage."
      />

      <div className="grid gap-6 lg:grid-cols-[15rem_1fr]">
        <aside className="hidden lg:block">
          <div className="scrollbar-thin sticky top-6 max-h-[calc(100dvh-3rem)] overflow-y-auto pr-2">
            <FacetRail value={{ task, library }} onChange={onFacets} />
          </div>
        </aside>

        <div className="grid min-w-0 content-start gap-4">
          <div className="flex flex-col gap-2 sm:flex-row">
            <RepoSearchBox
              className="flex-1"
              initial={q ?? ""}
              live
              autoFocus={!q}
              onQuery={onQuery}
              onRepo={openRepo}
            />
            <div className="flex gap-2">
              <Button
                variant="secondary"
                className="h-10 lg:hidden"
                onClick={() => setFiltersOpen(true)}
              >
                <SlidersHorizontal />
                Filters
                {activeFilters > 0 ? (
                  <span className="num grid size-5 place-items-center rounded-full bg-primary text-[11px] text-primary-foreground">
                    {activeFilters}
                  </span>
                ) : null}
              </Button>
              <Select value={sort} onValueChange={(v) => setSearch({ sort: v as HubSort })}>
                <SelectTrigger className="h-10 w-full sm:w-48" aria-label="Sort">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  {HUB_SORTS.map((s) => (
                    <SelectItem key={s} value={s}>
                      {SORT_LABELS[s]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          {activeFilters > 0 || q ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {q ? (
                <FilterChip label={`“${q}”`} onClear={() => setSearch({ q: undefined })} />
              ) : null}
              {task ? (
                <FilterChip
                  label={taskLabel(task)}
                  onClear={() => setSearch({ task: undefined })}
                />
              ) : null}
              {library ? (
                <FilterChip
                  label={libraryLabel(library)}
                  onClear={() => setSearch({ library: undefined })}
                />
              ) : null}
              <button
                type="button"
                onClick={() => setSearch({ q: undefined, task: undefined, library: undefined })}
                className="ml-1 text-xs text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
              >
                Clear all
              </button>
            </div>
          ) : null}

          {results.isPending ? (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {placeholders(9).map((k) => (
                <ModelCardSkeleton key={k} />
              ))}
            </div>
          ) : results.isError ? (
            <ErrorState error={errorMessage(results.error)} onRetry={() => results.refetch()} />
          ) : models.length === 0 ? (
            <EmptyState
              icon={Compass}
              title="No models match"
              description="Loosen the filters, or paste an exact repo id like owner/model-name."
              action={
                activeFilters > 0 || q ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => setSearch({ q: undefined, task: undefined, library: undefined })}
                  >
                    Clear filters
                  </Button>
                ) : null
              }
            />
          ) : (
            <>
              <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                {models.map((m) => (
                  <ModelCard
                    key={m.id}
                    model={m}
                    archive={archiveById.get(m.id)}
                    job={jobById.get(m.id)}
                    onArchive={setArchiveRepo}
                  />
                ))}
              </div>
              <div ref={sentinel} className="flex justify-center py-4">
                {isFetchingNextPage ? (
                  <LoaderCircle className="size-5 animate-spin text-muted-foreground" />
                ) : results.isFetchNextPageError ? (
                  <Button size="sm" variant="secondary" onClick={loadMore}>
                    Couldn't load more — retry
                  </Button>
                ) : hasNextPage ? (
                  <Button size="sm" variant="ghost" onClick={loadMore}>
                    Load more
                  </Button>
                ) : (
                  <span className="text-xs text-muted-foreground">That's everything.</span>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      <Sheet open={filtersOpen} onOpenChange={setFiltersOpen}>
        <SheetContent side="right" title="Filters" className="w-80">
          <div className="scrollbar-thin overflow-y-auto p-5 pt-12">
            <FacetRail value={{ task, library }} onChange={onFacets} />
          </div>
        </SheetContent>
      </Sheet>

      {archiveRepo ? (
        <ArchiveDialog
          repoId={archiveRepo}
          open
          onOpenChange={(o) => {
            if (!o) setArchiveRepo(null);
          }}
        />
      ) : null}
    </Page>
  );
}
