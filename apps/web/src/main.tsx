import "@fontsource-variable/archivo/wdth.css";
import "@fontsource-variable/azeret-mono";
import "./styles.css";
import { ApiError, HF_TOKEN_REQUIRED } from "@lmsafe/shared";
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter, RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { isUnauthorized } from "./lib/api.ts";
import { qk } from "./lib/queries.ts";
import { routeTree } from "./routeTree.gen.ts";

function onAuthError(error: unknown): void {
  const { pathname, search } = window.location;
  // The Hugging Face token went away (cleared or never set): back to setup.
  if (error instanceof ApiError && error.code === HF_TOKEN_REQUIRED) {
    if (pathname === "/setup") {
      return;
    }
    queryClient.removeQueries({ queryKey: qk.me });
    void router.navigate({ to: "/setup", search: { redirect: pathname + search } });
    return;
  }
  if (!isUnauthorized(error)) {
    return;
  }
  if (pathname === "/login") {
    return;
  }
  queryClient.removeQueries({ queryKey: qk.me });
  void router.navigate({ to: "/login", search: { redirect: pathname + search } });
}

const queryClient: QueryClient = new QueryClient({
  queryCache: new QueryCache({ onError: onAuthError }),
  mutationCache: new MutationCache({ onError: onAuthError }),
  defaultOptions: {
    queries: {
      retry: (count, error) =>
        !isUnauthorized(error) &&
        !(error instanceof ApiError && error.code === HF_TOKEN_REQUIRED) &&
        count < 2,
      refetchOnWindowFocus: true,
    },
  },
});

const router = createRouter({
  routeTree,
  context: { queryClient },
  defaultPreload: "intent",
  defaultPreloadStaleTime: 0,
  scrollRestoration: true,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}

const root = document.getElementById("root");
if (!root) {
  throw new Error("#root missing");
}

createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
