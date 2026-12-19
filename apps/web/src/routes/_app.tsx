import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { AppShell } from "@/components/app-shell.tsx";
import { useLiveEvents } from "@/lib/live.ts";
import { meQuery } from "@/lib/queries.ts";

/** Authenticated layout: gate on the session, then render the shell. */
export const Route = createFileRoute("/_app")({
  beforeLoad: async ({ context, location }) => {
    const me = await context.queryClient.ensureQueryData(meQuery);
    if (!me.authenticated) {
      throw redirect({ to: "/login", search: { redirect: location.href } });
    }
    // First run: the app needs a Hugging Face token before anything else.
    if (!me.setup.hfToken) {
      throw redirect({ to: "/setup", search: { redirect: location.href } });
    }
    return { me };
  },
  component: AppLayout,
});

function AppLayout() {
  useLiveEvents();
  return (
    <AppShell>
      <Outlet />
    </AppShell>
  );
}
