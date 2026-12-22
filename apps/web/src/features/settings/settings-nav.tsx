import { formatLimit } from "@lmsafe/shared";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { TriangleExclamationPoint } from "lucide-react";
import type { ReactNode } from "react";
import { bandwidthQuery, notificationsQuery, settingsQuery, tokensQuery } from "@/lib/queries.ts";
import { cn } from "@/lib/utils.ts";
import { parseSection, SETTINGS_SECTIONS, type SettingsSection } from "./sections.ts";

/** What each section is set to now, so the rail answers most visits on its own. */
function useSectionStates(): Partial<Record<SettingsSection, ReactNode>> {
  const { data: bandwidth } = useQuery(bandwidthQuery);
  const { data: notifications } = useQuery(notificationsQuery);
  const { data: tokens } = useQuery(tokensQuery);
  const { data: settings } = useQuery(settingsQuery);
  const limit = bandwidth?.effective.limit;
  const clients = tokens?.tokens.length ?? 0;
  return {
    bandwidth:
      limit === undefined ? null : limit === "unlimited" ? (
        "No limit"
      ) : limit === "paused" ? (
        "Paused"
      ) : (
        <span className="num">{formatLimit(limit)}</span>
      ),
    notifications: notifications ? (notifications.enabled ? "On" : "Off") : null,
    mcp:
      clients > 0 ? (
        <>
          <span className="num">{clients}</span> {clients === 1 ? "client" : "clients"}
        </>
      ) : null,
    server: settings ? (
      settings.database.filesystem.warnings.length > 0 ? (
        <TriangleExclamationPoint
          className="size-3.5 text-warning"
          role="img"
          aria-label="Database needs attention"
        />
      ) : (
        <span className="num">v{settings.version}</span>
      )
    ) : null,
  };
}

/** Section links: a sticky rail from `lg`, wrapped chips above the content below it. */
export function SettingsNav({ active }: { active: SettingsSection }) {
  const states = useSectionStates();
  return (
    <nav
      aria-label="Settings sections"
      className="flex flex-wrap gap-1.5 lg:sticky lg:top-20 lg:flex-col lg:gap-0.5 lg:self-start"
    >
      {SETTINGS_SECTIONS.map(({ id, label }) => {
        const current = id === active;
        return (
          <Link
            key={id}
            to="/settings"
            search={{ section: parseSection(id) }}
            // The router never matches an absent `section`, so General is marked by hand.
            activeOptions={{ exact: true, explicitUndefined: true }}
            aria-current={current ? "page" : undefined}
            className={cn(
              "flex h-9 items-center justify-between gap-3 rounded-md border px-3 text-sm transition-colors lg:border-transparent",
              current
                ? "border-input bg-muted font-semibold text-foreground"
                : "border-border bg-surface font-medium text-muted-foreground hover:bg-muted hover:text-foreground lg:bg-transparent",
            )}
          >
            {label}
            <span className="hidden text-xs font-normal text-muted-foreground lg:inline">
              {states[id]}
            </span>
          </Link>
        );
      })}
    </nav>
  );
}
