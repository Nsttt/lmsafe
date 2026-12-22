import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Gauge, PauseCircle } from "lucide-react";
import { bandwidthQuery } from "@/lib/queries.ts";
import { cn } from "@/lib/utils.ts";
import { describeEffective, describeWindow, hasLimits } from "./describe.ts";

/**
 * The bandwidth limit in force, for the Jobs page. Hidden when nothing is
 * configured; prominent while the schedule has downloads paused.
 */
export function BandwidthNotice({ className }: { className?: string }) {
  const { data } = useQuery(bandwidthQuery);
  if (!data || !hasLimits(data)) {
    return null;
  }
  const paused = data.effective.limit === "paused";
  const inForce =
    data.effective.window !== null ? data.schedule.windows[data.effective.window] : null;
  const Icon = paused ? PauseCircle : Gauge;
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border px-3 py-2 text-sm",
        paused
          ? "border-transparent bg-warning-soft text-warning-soft-foreground"
          : "border-border bg-surface text-muted-foreground",
        className,
      )}
      aria-live="polite"
    >
      <Icon className="size-4 shrink-0" />
      <span className={cn(paused ? "font-medium" : "text-foreground")}>
        {describeEffective(data)}
      </span>
      {inForce ? <span className="num text-xs opacity-80">{describeWindow(inForce)}</span> : null}
      {paused ? (
        <span className="text-xs">Running downloads keep their place and continue after.</span>
      ) : null}
      <Link
        to="/settings"
        search={{ section: "bandwidth" }}
        className="ml-auto text-xs font-medium text-primary underline-offset-4 hover:underline"
      >
        Schedule
      </Link>
    </div>
  );
}
