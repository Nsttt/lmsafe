import { type HubSort, type Job, SORT_LABELS } from "@lmsafe/shared";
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
import {
  CatalogueRowSkeleton,
  CatalogueSheet,
  DatasetRow,
  ModelRow,
} from "@/features/discover/catalogue.tsx";
import {
  DatasetFacetRail,
  FacetRail,
  FilterChip,
  formatLabel,
  libraryLabel,
  modalityLabel,
  sizeCategoryLabel,
  taskLabel,
} from "@/features/discover/facets.tsx";
import { RepoSearchBox } from "@/features/discover/repo-search-box.tsx";
import { errorMessage } from "@/lib/api.ts";
import { setLastTask } from "@/lib/prefs.ts";
import {
  archivesQuery,
  hubDatasetsQuery,
  hubModelsQuery,
  isActiveJob,
  jobsQuery,
} from "@/lib/queries.ts";
import { repoPage } from "@/lib/repo-links.ts";
import { cn } from "@/lib/utils.ts";

const HUB_SORTS = Object.keys(SORT_LABELS) as Array<HubSort>;

interface DiscoverSearch {
  /** Absent for models. */
  type?: "datasets";
  q?: string;
  task?: string;
  /** Models only. */
  library?: string;
  /** Datasets only. */
  modality?: string;
  format?: string;
  size?: string;
  sort?: HubSort;
}

/** Filters that belong to one kind; switching kind drops them. */
const KIND_FILTERS = {
  task: undefined,
  library: undefined,
  modality: undefined,
  format: undefined,
  size: undefined,
} satisfies Partial<DiscoverSearch>;

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

export const Route = createFileRoute("/_app/discover")({
  validateSearch: (s): DiscoverSearch => ({
    type: s.type === "datasets" ? "datasets" : undefined,
    q: str(s.q),
    task: str(s.task),
    library: str(s.library),
    modality: str(s.modality),
    format: str(s.format),
    size: str(s.size),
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
    if (!el || !enabled) {
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          onVisible();
        }
      },
      { rootMargin: "600px 0px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [onVisible, enabled]);
  return ref;
}

const kindTab = (on: boolean) =>
  cn(
    "rounded-[3px] outline-offset-4 transition-colors",
    on ? "text-foreground" : "text-muted-foreground/55 hover:text-muted-foreground",
  );

/** "Models  Datasets": the catalogue heading doubles as the switch between the two. */
function KindSwitch({
  datasets,
  onChange,
}: {
  datasets: boolean;
  onChange: (datasets: boolean) => void;
}) {
  return (
    <span className="flex items-baseline gap-4">
      <button
        type="button"
        aria-pressed={!datasets}
        className={kindTab(!datasets)}
        onClick={() => onChange(false)}
      >
        Models
      </button>
      <button
        type="button"
        aria-pressed={datasets}
        className={kindTab(datasets)}
        onClick={() => onChange(true)}
      >
        Datasets
      </button>
    </span>
  );
}

function Discover() {
  const search = Route.useSearch();
  const { q, task, library, modality, format, size } = search;
  const datasets = search.type === "datasets";
  const noun = datasets ? "datasets" : "models";
  const sort: HubSort = search.sort ?? "trending";
  const navigate = useNavigate({ from: Route.fullPath });
  const [filtersOpen, setFiltersOpen] = useState(false);

  const modelResults = useInfiniteQuery({
    ...hubModelsQuery({ q, task, library, sort, limit: 30 }),
    enabled: !datasets,
  });
  const datasetResults = useInfiniteQuery({
    ...hubDatasetsQuery({ q, task, modality, format, size, sort, limit: 30 }),
    enabled: datasets,
  });
  const archives = useQuery(archivesQuery);
  const jobs = useQuery(jobsQuery);

  useEffect(() => {
    if (task && !datasets) {
      setLastTask(task);
    }
  }, [task, datasets]);

  const archiveById = useMemo(
    () => new Map((archives.data ?? []).map((a) => [a.repoId, a])),
    [archives.data],
  );
  const jobById = useMemo(() => {
    const m = new Map<string, Job>();
    for (const j of jobs.data ?? []) {
      if (isActiveJob(j) && !m.has(j.repoId)) {
        m.set(j.repoId, j);
      }
    }
    return m;
  }, [jobs.data]);

  const setSearch = useCallback(
    (patch: Partial<DiscoverSearch>) =>
      void navigate({ search: (prev) => ({ ...prev, ...patch }), replace: true }),
    [navigate],
  );
  const onQuery = useCallback(
    (next: string) => {
      if ((next || undefined) !== q) {
        setSearch({ q: next || undefined });
      }
    },
    [q, setSearch],
  );
  const openRepo = useCallback((repoId: string) => void navigate(repoPage(repoId)), [navigate]);
  const setKind = (toDatasets: boolean) => {
    if (toDatasets !== datasets) {
      setSearch({ ...KIND_FILTERS, type: toDatasets ? "datasets" : undefined });
    }
  };
  const setFacets = (patch: Partial<DiscoverSearch>) => {
    setSearch(patch);
    setFiltersOpen(false);
  };

  const results = datasets ? datasetResults : modelResults;
  const { fetchNextPage, hasNextPage, isFetchingNextPage } = results;
  const loadMore = useCallback(() => {
    if (hasNextPage && !isFetchingNextPage) {
      void fetchNextPage();
    }
  }, [fetchNextPage, hasNextPage, isFetchingNextPage]);
  const sentinel = useSentinel(loadMore, Boolean(hasNextPage));

  const ids = datasets
    ? (datasetResults.data?.pages.flatMap((p) => p.datasets.map((d) => d.id)) ?? [])
    : (modelResults.data?.pages.flatMap((p) => p.models.map((m) => m.id)) ?? []);
  const chips: Array<{ label: string; clear: Partial<DiscoverSearch> }> = [];
  if (task) {
    chips.push({ label: taskLabel(task), clear: { task: undefined } });
  }
  if (!datasets && library) {
    chips.push({ label: libraryLabel(library), clear: { library: undefined } });
  }
  if (datasets && modality) {
    chips.push({ label: modalityLabel(modality), clear: { modality: undefined } });
  }
  if (datasets && size) {
    chips.push({ label: sizeCategoryLabel(size), clear: { size: undefined } });
  }
  if (datasets && format) {
    chips.push({ label: formatLabel(format), clear: { format: undefined } });
  }
  const activeFilters = chips.length;

  const inSafe = ids.filter((id) => archiveById.has(id)).length;
  const transferring = ids.filter((id) => jobById.get(id)?.status === "running").length;
  const clearAll = () => setSearch({ ...KIND_FILTERS, q: undefined });

  const rail = datasets ? (
    <DatasetFacetRail value={{ task, modality, format, size }} onChange={setFacets} />
  ) : (
    <FacetRail value={{ task, library }} onChange={setFacets} />
  );

  return (
    <div className="lg:grid lg:grid-cols-[18.75rem_minmax(0,1fr)]">
      <aside className="hidden border-r border-border bg-surface lg:block" aria-label="Filters">
        <div className="scrollbar-thin sticky top-14 max-h-[calc(100dvh-3.5rem)] overflow-y-auto px-6 py-6">
          {rail}
        </div>
      </aside>

      <div className="mx-auto grid w-full max-w-[1320px] min-w-0 content-start gap-4 px-4 py-6 sm:px-6 lg:py-7">
        <div className="flex flex-col gap-3 xl:flex-row xl:items-center">
          <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
            <h1 className="flex flex-wrap items-baseline gap-x-2.5 gap-y-1 text-[26px] leading-none font-bold tracking-[-0.02em]">
              <KindSwitch datasets={datasets} onChange={setKind} />
              {ids.length > 0 ? (
                <span className="text-[13px] font-normal tracking-normal text-muted-foreground">
                  <Tally shown={ids.length} inSafe={inSafe} transferring={transferring} />
                </span>
              ) : null}
            </h1>
            {q ? <FilterChip label={`“${q}”`} onClear={() => setSearch({ q: undefined })} /> : null}
            {chips.map((c) => (
              <FilterChip key={c.label} label={c.label} onClear={() => setSearch(c.clear)} />
            ))}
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
              type={datasets ? "dataset" : "model"}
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
        ) : ids.length === 0 ? (
          <EmptyState
            icon={Compass}
            title={`No ${noun} match`}
            description={`Loosen the filters, or paste an exact repo id like owner/${datasets ? "dataset" : "model"}-name.`}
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
                  <Tally shown={ids.length} inSafe={inSafe} transferring={transferring} />
                </span>
                <div ref={sentinel} className="flex items-center">
                  {isFetchingNextPage ? (
                    <LoaderCircle className="size-4 animate-spin" aria-label="Loading more" />
                  ) : results.isFetchNextPageError ? (
                    <Button size="sm" variant="secondary" onClick={loadMore}>
                      Couldn’t load more. Retry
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
            {datasets
              ? datasetResults.data?.pages
                  .flatMap((p) => p.datasets)
                  .map((d) => (
                    <DatasetRow
                      key={d.id}
                      dataset={d}
                      archive={archiveById.get(d.id)}
                      job={jobById.get(d.id)}
                    />
                  ))
              : modelResults.data?.pages
                  .flatMap((p) => p.models)
                  .map((m) => (
                    <ModelRow
                      key={m.id}
                      model={m}
                      archive={archiveById.get(m.id)}
                      job={jobById.get(m.id)}
                    />
                  ))}
          </CatalogueSheet>
        )}
      </div>

      <Sheet open={filtersOpen} onOpenChange={setFiltersOpen}>
        <SheetContent side="right" title="Filters" className="w-80">
          <div className="scrollbar-thin overflow-y-auto p-5 pt-12">{rail}</div>
        </SheetContent>
      </Sheet>
    </div>
  );
}
