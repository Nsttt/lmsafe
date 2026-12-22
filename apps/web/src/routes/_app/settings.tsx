import type { Settings } from "@lmsafe/shared";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { ErrorState, Page, PageHeader } from "@/components/page.tsx";
import { Skeleton } from "@/components/ui/misc.tsx";
import { BandwidthCard } from "@/features/bandwidth/bandwidth-card.tsx";
import { AccountCard, PasswordCard } from "@/features/settings/account.tsx";
import { GpuMemoryCard, HfTokenCard } from "@/features/settings/general.tsx";
import { HubMirrorCard, McpCard } from "@/features/settings/mcp.tsx";
import { NotificationsCard } from "@/features/settings/notifications.tsx";
import {
  DEFAULT_SECTION,
  parseSection,
  SETTINGS_SECTIONS,
  type SettingsSection,
} from "@/features/settings/sections.ts";
import { DatabaseCard, EngineCard } from "@/features/settings/server.tsx";
import { SettingsNav } from "@/features/settings/settings-nav.tsx";
import { errorMessage } from "@/lib/api.ts";
import { settingsQuery } from "@/lib/queries.ts";

interface SettingsSearch {
  section?: SettingsSection;
}

export const Route = createFileRoute("/_app/settings")({
  validateSearch: (s): SettingsSearch => ({ section: parseSection(s.section) }),
  component: SettingsPage,
});

/** Cards that need the server's settings, with their loading and error states. */
function WithSettings({ children }: { children: (settings: Settings) => ReactNode }) {
  const settings = useQuery(settingsQuery);
  if (settings.isPending) {
    return <Skeleton className="h-56" />;
  }
  if (settings.isError) {
    return <ErrorState error={errorMessage(settings.error)} onRetry={() => settings.refetch()} />;
  }
  return children(settings.data);
}

const PANELS: Record<SettingsSection, ReactNode> = {
  general: (
    <WithSettings>
      {(settings) => (
        <>
          <HfTokenCard settings={settings} />
          <GpuMemoryCard settings={settings} />
        </>
      )}
    </WithSettings>
  ),
  bandwidth: <BandwidthCard />,
  notifications: <NotificationsCard />,
  mcp: (
    <>
      <McpCard />
      <HubMirrorCard />
    </>
  ),
  account: (
    <>
      <AccountCard />
      <WithSettings>{(settings) => <PasswordCard settings={settings} />}</WithSettings>
    </>
  ),
  server: (
    <WithSettings>
      {(settings) => (
        <>
          <EngineCard settings={settings} />
          <DatabaseCard settings={settings} />
        </>
      )}
    </WithSettings>
  ),
};

function SettingsPage() {
  const { section = DEFAULT_SECTION } = Route.useSearch();
  return (
    <Page className="max-w-5xl">
      <PageHeader title="Settings" />
      <div className="grid gap-6 lg:grid-cols-[13rem_minmax(0,1fr)] lg:gap-10">
        <SettingsNav active={section} />
        {/* Every panel stays mounted: switching sections keeps unsaved edits and one-time secrets. */}
        {SETTINGS_SECTIONS.map(({ id, label }) => (
          <section
            key={id}
            aria-label={label}
            hidden={id !== section}
            className="grid min-w-0 content-start gap-4"
          >
            {PANELS[id]}
          </section>
        ))}
      </div>
    </Page>
  );
}
