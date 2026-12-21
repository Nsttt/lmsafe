import type { QueryClient } from "@tanstack/react-query";
import { createRootRouteWithContext, Link, Outlet } from "@tanstack/react-router";
import { Toaster } from "sonner";
import { Button } from "@/components/ui/button.tsx";
import { TooltipProvider } from "@/components/ui/misc.tsx";
import { useTheme } from "@/lib/theme.ts";

export interface RouterContext {
  queryClient: QueryClient;
}

export const Route = createRootRouteWithContext<RouterContext>()({
  component: Root,
  notFoundComponent: NotFound,
});

function Root() {
  const { theme } = useTheme();
  return (
    <TooltipProvider delayDuration={300}>
      <Outlet />
      <Toaster
        theme={theme}
        position="bottom-right"
        closeButton
        toastOptions={{
          classNames: {
            toast:
              "!rounded-lg !border !border-border !bg-surface !text-foreground !shadow-pop !font-sans",
            description: "!text-muted-foreground",
          },
        }}
      />
    </TooltipProvider>
  );
}

function NotFound() {
  return (
    <div className="grid min-h-[60dvh] place-items-center px-4">
      <div className="grid justify-items-center gap-3 text-center">
        <p className="num text-sm text-muted-foreground">404</p>
        <h1 className="text-xl font-semibold tracking-tight">This page doesn’t exist</h1>
        <Button asChild variant="secondary">
          <Link to="/">Back to overview</Link>
        </Button>
      </div>
    </div>
  );
}
