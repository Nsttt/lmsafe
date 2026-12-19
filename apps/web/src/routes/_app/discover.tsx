import { type HubSort, type Job, SORT_LABELS } from "@hf-cloner/shared";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { Compass, LoaderCircle, SlidersHorizontal } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { EmptyState, ErrorState } from "@/components/page.tsx";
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
  CatalogueRow,
  CatalogueRowSkeleton,
  CatalogueSheet,
  modelParams,
} from "@/features/discover/catalogue.tsx";
import {
  FacetRail,
  type FacetValue,
  FilterChip,
  libraryLabel,
  taskLabel,
} from "@/features/discover/facets.tsx";
import { RepoSearchBox } from "@/features/discover/repo-search-box.tsx";
import { errorMessage } from "@/lib/api.ts";
import { setLastTask } from "@/lib/prefs.ts";
import { archivesQuery, hubModelsQuery, isActiveJob, jobsQuery } from "@/lib/queries.ts";
import { cn } from "@/lib/utils.ts";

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

/** "60 shown · 2 in safe · 1 transferring": figures set as figures, words as words. */
function Tally({
  shown,
  inSafe,
  transferring,
}: {
  shown: number;
  inSafe: number;
  transferring: number;
}) {
  return (
    <>
      <span className="num">{shown}</span> shown
      {inSafe > 0 ? (
        <>
          {" · "}
          <b className="font-semibold text-success">
            <span className="num">{inSafe}</span> in safe
          </b>
        </>
      ) : null}
      {transferring > 0 ? (
        <>
          {" · "}
          <span className="text-info">
            <span className="num">{transferring}</span> transferring
          </span>
        </>
      ) : null}
    </>
  );
}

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

  const inSafe = models.filter((m) => archiveById.has(m.id)).length;
  const transferring = models.filter((m) => jobById.get(m.id)?.status === "running").length;
  const clearAll = () => setSearch({ q: undefined, task: undefined, library: undefined });

  return (
    <div className="lg:grid lg:grid-cols-[18.75rem_minmax(0,1fr)]">
      <aside className="hidden border-r border-border bg-surface lg:block" aria-label="Filters">
        <div className="scrollbar-thin sticky top-14 max-h-[calc(100dvh-3.5rem)] overflow-y-auto px-6 py-6">
          <FacetRail value={{ task, library }} onChange={onFacets} />
        </div>
      </aside>

      <div className="mx-auto grid w-full max-w-[1320px] min-w-0 content-start gap-4 px-4 py-6 sm:px-6 lg:py-7">
        <div className="flex flex-col gap-3 xl:flex-row xl:items-center">
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
            <h1 className="flex items-baseline gap-2.5 text-[26px] leading-none font-bold tracking-[-0.02em]">
              Models
              {models.length > 0 ? (
                <span className="text-[13px] font-normal tracking-normal text-muted-foreground">
                  <Tally shown={models.length} inSafe={inSafe} transferring={transferring} />
                </span>
              ) : null}
            </h1>
            {q ? <FilterChip label={`“${q}”`} onClear={() => setSearch({ q: undefined })} /> : null}
            {task ? (
              <FilterChip label={taskLabel(task)} onClear={() => setSearch({ task: undefined })} />
            ) : null}
            {library ? (
              <FilterChip
                label={libraryLabel(library)}
                onClear={() => setSearch({ library: undefined })}
              />
            ) : null}
            {activeFilters > 0 || q ? (
              <button
                type="button"
                onClick={clearAll}
                className={cn(
                  // With a single filter its own × does the same job, so phones drop this.
                  activeFilters + Number(Boolean(q)) < 2 && "max-sm:hidden",
                  "text-[12.5px] text-muted-foreground underline decoration-border underline-offset-[3px] hover:text-foreground hover:decoration-current",
                )}
              >
                Clear all
              </button>
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2 sm:flex-nowrap xl:ml-auto">
            <RepoSearchBox
              className="min-w-0 basis-full sm:basis-auto sm:flex-1 xl:w-80 xl:flex-none"
              initial={q ?? ""}
              live
              autoFocus={!q}
              onQuery={onQuery}
              onRepo={openRepo}
            />
            <Button
              variant="secondary"
              className="h-10 flex-1 sm:flex-none lg:hidden"
              onClick={() => setFiltersOpen(true)}
            >
              <SlidersHorizontal />
              Filters
              {activeFilters > 0 ? (
                <span className="num grid size-5 place-items-center rounded-full bg-band text-[11px] text-band-foreground">
                  {activeFilters}
                </span>
              ) : null}
            </Button>
            <Select value={sort} onValueChange={(v) => setSearch({ sort: v as HubSort })}>
              <SelectTrigger
                className="h-10 flex-1 font-semibold sm:w-44 sm:flex-none"
                aria-label="Sort"
              >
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

        {results.isPending ? (
          <CatalogueSheet>
            {placeholders(12).map((k) => (
              <CatalogueRowSkeleton key={k} />
            ))}
          </CatalogueSheet>
        ) : results.isError ? (
          <ErrorState error={errorMessage(results.error)} onRetry={() => results.refetch()} />
        ) : models.length === 0 ? (
          <EmptyState
            icon={Compass}
            title="No models match"
            description="Loosen the filters, or paste an exact repo id like owner/model-name."
            action={
              activeFilters > 0 || q ? (
                <Button size="sm" variant="secondary" onClick={clearAll}>
                  Clear filters
                </Button>
              ) : null
            }
          />
        ) : (
          <CatalogueSheet
            footer={
              <>
                <span>
                  <Tally shown={models.length} inSafe={inSafe} transferring={transferring} />
                </span>
                <div ref={sentinel} className="flex items-center">
                  {isFetchingNextPage ? (
                    <LoaderCircle className="size-4 animate-spin" aria-label="Loading more" />
                  ) : results.isFetchNextPageError ? (
                    <Button size="sm" variant="secondary" onClick={loadMore}>
                      Couldn't load more. Retry
                    </Button>
                  ) : hasNextPage ? (
                    <Button size="sm" variant="secondary" onClick={loadMore}>
                      Load more
                    </Button>
                  ) : (
                    <span>End of the catalogue</span>
                  )}
                </div>
              </>
            }
          >
            {models.map((m) => (
              <CatalogueRow
                key={m.id}
                model={m}
                archive={archiveById.get(m.id)}
                job={jobById.get(m.id)}
                onArchive={setArchiveRepo}
              />
            ))}
          </CatalogueSheet>
        )}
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
    </div>
  );
}
