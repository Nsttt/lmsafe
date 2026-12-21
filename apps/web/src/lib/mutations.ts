import { type QueryKey, useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { errorMessage } from "./api.ts";
import { qk } from "./queries.ts";

interface ActionOptions<TVars, TData> {
  /** Toast shown on success; omit for silent success. */
  success?: string | ((data: TData, vars: TVars) => string);
  /** Toast title prefix on failure, e.g. "Couldn't pause job". */
  failure?: string;
  /** Query keys to invalidate after success. Jobs + summary are always refreshed. */
  invalidate?: Array<QueryKey>;
  onSuccess?: (data: TData, vars: TVars) => void;
}

/**
 * A mutation wired to the app's conventions: a toast for every outcome
 * (errors show the server's message) and the right queries refreshed.
 */
export function useAction<TVars = void, TData = unknown>(
  fn: (vars: TVars) => Promise<TData>,
  options: ActionOptions<TVars, TData> = {},
) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: (data, vars) => {
      const msg =
        typeof options.success === "function" ? options.success(data, vars) : options.success;
      if (msg) {
        toast.success(msg);
      }
      for (const key of [qk.jobs, qk.summary, ...(options.invalidate ?? [])]) {
        void queryClient.invalidateQueries({ queryKey: key });
      }
      options.onSuccess?.(data, vars);
    },
    onError: (error) => {
      if (options.failure) {
        toast.error(options.failure, { description: errorMessage(error) });
      } else {
        toast.error(errorMessage(error));
      }
    },
  });
}
