import type { HubDatasetsQuery, HubModelsQuery, Job, JobStatus, Summary } from "@lmsafe/shared";
import { infiniteQueryOptions, type QueryClient, queryOptions } from "@tanstack/react-query";
import { api } from "./api.ts";

/** Every query key the app uses, in one place. */
export const qk = {
  me: ["me"] as const,
  summary: ["summary"] as const,
  archives: ["archives"] as const,
  archiveStatus: (repoId: string) => ["archives", "status", repoId] as const,
  diff: (repoId: string) => ["archives", "diff", repoId] as const,
  files: (repoId: string) => ["files", repoId] as const,
  jobs: ["jobs"] as const,
  stores: ["stores"] as const,
  settings: ["settings"] as const,
  notifications: ["settings", "notifications"] as const,
  bandwidth: ["bandwidth"] as const,
  tokens: ["tokens"] as const,
  hubModels: (query: HubModelsQuery) => ["hub", "models", query] as const,
  hubModel: (repoId: string) => ["hub", "model", repoId] as const,
  hubDatasets: (query: HubDatasetsQuery) => ["hub", "datasets", query] as const,
  hubDataset: (repoId: string) => ["hub", "dataset", repoId] as const,
};

export const meQuery = queryOptions({
  queryKey: qk.me,
  queryFn: () => api.auth.me(),
  staleTime: 60_000,
});

export const summaryQuery = queryOptions({
  queryKey: qk.summary,
  queryFn: () => api.summary(),
  staleTime: 10_000,
});

export const archivesQuery = queryOptions({
  queryKey: qk.archives,
  queryFn: async () => (await api.archives.list()).archives,
  staleTime: 15_000,
});

export const jobsQuery = queryOptions({
  queryKey: qk.jobs,
  queryFn: async () => (await api.jobs.list("all")).jobs,
  // The SSE stream keeps this fresh; poll slowly as a fallback when it's down.
  staleTime: 5000,
});

export const storesQuery = queryOptions({
  queryKey: qk.stores,
  queryFn: async () => (await api.stores.list()).stores,
  staleTime: 15_000,
});

export const tokensQuery = queryOptions({
  queryKey: qk.tokens,
  queryFn: () => api.tokens.list(),
});

export const settingsQuery = queryOptions({
  queryKey: qk.settings,
  queryFn: () => api.settings.get(),
  staleTime: 30_000,
});

export const notificationsQuery = queryOptions({
  queryKey: qk.notifications,
  queryFn: () => api.settings.notifications.get(),
  staleTime: 30_000,
});

export const bandwidthQuery = queryOptions({
  queryKey: qk.bandwidth,
  queryFn: () => api.bandwidth.get(),
  // The server announces every change (saves and window boundaries) over SSE.
  staleTime: 60_000,
});

export const filesQuery = (repoId: string) =>
  queryOptions({
    queryKey: qk.files(repoId),
    queryFn: () => api.files(repoId),
    staleTime: 10_000,
  });

export const diffQuery = (repoId: string) =>
  queryOptions({
    queryKey: qk.diff(repoId),
    queryFn: () => api.archives.diff(repoId),
    staleTime: 0,
    gcTime: 0,
  });

/** Paginated Hub browse/search; pages chain through `nextCursor`. */
export const hubModelsQuery = (query: Omit<HubModelsQuery, "cursor">) =>
  infiniteQueryOptions({
    queryKey: qk.hubModels(query),
    queryFn: ({ pageParam }) => api.hub.models({ ...query, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    staleTime: 60_000,
  });

export const hubModelQuery = (repoId: string) =>
  queryOptions({
    queryKey: qk.hubModel(repoId),
    queryFn: () => api.hub.model(repoId),
    staleTime: 5 * 60_000,
  });

/** Paginated dataset browse/search; same paging as models. */
export const hubDatasetsQuery = (query: Omit<HubDatasetsQuery, "cursor">) =>
  infiniteQueryOptions({
    queryKey: qk.hubDatasets(query),
    queryFn: ({ pageParam }) => api.hub.datasets({ ...query, cursor: pageParam }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    staleTime: 60_000,
  });

/** `repoId` is "datasets/owner/name". */
export const hubDatasetQuery = (repoId: string) =>
  queryOptions({
    queryKey: qk.hubDataset(repoId),
    queryFn: () => api.hub.dataset(repoId),
    staleTime: 5 * 60_000,
  });

// Local copies of the status groups: importing runtime values from the shared
// schemas module would pull all of zod into the browser bundle.
const ACTIVE_STATUSES: ReadonlySet<JobStatus> = new Set(["queued", "running", "paused"]);
const FINISHED_STATUSES: ReadonlySet<JobStatus> = new Set([
  "done",
  "error",
  "retried",
  "cancelled",
]);

export function isActiveJob(job: Job): boolean {
  return ACTIVE_STATUSES.has(job.status);
}

export function isFinishedJob(job: Job): boolean {
  return FINISHED_STATUSES.has(job.status);
}

const STATUS_ORDER = new Map<JobStatus, number>([
  ["running", 0],
  ["queued", 1],
  ["paused", 2],
]);

/** Active jobs in queue order: running, then queued (server order), then paused. */
export function activeJobs(jobs: ReadonlyArray<Job>): Array<Job> {
  // The sort is stable, so jobs of the same status keep the server's order.
  return jobs
    .filter(isActiveJob)
    .toSorted((a, b) => (STATUS_ORDER.get(a.status) ?? 9) - (STATUS_ORDER.get(b.status) ?? 9));
}

/** Apply a live jobs snapshot: replace the jobs list and patch the summary counters. */
export function applyJobsSnapshot(queryClient: QueryClient, jobs: Array<Job>): void {
  queryClient.setQueryData(qk.jobs, jobs);
  queryClient.setQueryData<Summary>(qk.summary, (prev) => {
    if (!prev) {
      return prev;
    }
    const running = jobs.filter((j) => j.status === "running");
    return {
      ...prev,
      activeJobs: jobs.filter(isActiveJob).length,
      runningJobs: running.length,
      rate: running.reduce((sum, j) => sum + j.rate, 0),
    };
  });
}
