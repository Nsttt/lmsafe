import type { INVALIDATE_KEYS, InvalidateEvent, JobsEvent } from "@lmsafe/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useSyncExternalStore } from "react";
import { applyJobsSnapshot, qk } from "./queries.ts";

export type LiveStatus = "connecting" | "live" | "offline";

let status: LiveStatus = "connecting";
const listeners = new Set<() => void>();

function setStatus(next: LiveStatus): void {
  if (next === status) {
    return;
  }
  status = next;
  for (const l of listeners) {
    l();
  }
}

export function useLiveStatus(): LiveStatus {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => status,
  );
}

const KEY_MAP: Record<(typeof INVALIDATE_KEYS)[number], ReadonlyArray<ReadonlyArray<string>>> = {
  archives: [qk.archives, qk.summary, ["files"]],
  stores: [qk.stores, qk.summary],
  settings: [qk.settings],
  bandwidth: [qk.bandwidth],
};

function parse<T>(data: string): T | null {
  try {
    return JSON.parse(data) as T;
  } catch {
    return null;
  }
}

/**
 * Subscribe to `/api/events` for the lifetime of the authenticated shell.
 * Job snapshots are written straight into the query cache; `invalidate`
 * events refetch the named resources. Reconnects with capped backoff.
 */
export function useLiveEvents(): void {
  const queryClient = useQueryClient();

  useEffect(() => {
    let source: EventSource | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let disposed = false;

    const connect = () => {
      if (disposed) {
        return;
      }
      setStatus("connecting");
      source = new EventSource("/api/events", { withCredentials: true });

      source.onopen = () => {
        attempt = 0;
        setStatus("live");
        // Catch up on anything missed while disconnected.
        void queryClient.invalidateQueries({ queryKey: qk.archives });
        void queryClient.invalidateQueries({ queryKey: qk.summary });
        void queryClient.invalidateQueries({ queryKey: qk.bandwidth });
      };

      source.addEventListener("jobs", (e) => {
        const body = parse<JobsEvent>((e as MessageEvent<string>).data);
        if (body?.jobs) {
          applyJobsSnapshot(queryClient, body.jobs);
        }
      });

      source.addEventListener("invalidate", (e) => {
        const body = parse<InvalidateEvent>((e as MessageEvent<string>).data);
        for (const key of body?.keys ?? []) {
          for (const qkey of KEY_MAP[key] ?? []) {
            void queryClient.invalidateQueries({ queryKey: qkey });
          }
        }
      });

      source.onerror = () => {
        source?.close();
        source = null;
        setStatus("offline");
        const delay = Math.min(30_000, 1000 * 2 ** attempt) + Math.random() * 500;
        attempt++;
        timer = setTimeout(connect, delay);
        // A dropped stream may mean the session expired; a cheap probe lets the
        // global 401 handler send us to the login page.
        void queryClient.invalidateQueries({ queryKey: qk.me });
      };
    };

    connect();
    return () => {
      disposed = true;
      clearTimeout(timer);
      source?.close();
    };
  }, [queryClient]);
}
