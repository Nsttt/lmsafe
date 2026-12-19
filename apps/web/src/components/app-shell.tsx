import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import {
  Archive,
  Compass,
  HardDrive,
  LayoutDashboard,
  ListChecks,
  LogOut,
  Menu,
  Monitor,
  Moon,
  Settings,
  Sun,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { api, errorMessage } from "@/lib/api.ts";
import { type LiveStatus, useLiveStatus } from "@/lib/live.ts";
import { isActiveJob, jobsQuery, meQuery } from "@/lib/queries.ts";
import { type ThemePreference, useTheme } from "@/lib/theme.ts";
import { cn } from "@/lib/utils.ts";
import { Tooltip } from "./ui/misc.tsx";
import { Sheet, SheetContent } from "./ui/sheet.tsx";

const NAV = [
  { to: "/", label: "Overview", icon: LayoutDashboard },
  { to: "/discover", label: "Discover", icon: Compass },
  { to: "/archives", label: "Archives", icon: Archive },
  { to: "/jobs", label: "Jobs", icon: ListChecks },
  { to: "/stores", label: "Stores", icon: HardDrive },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

function Wordmark() {
  return (
    <Link to="/" className="flex items-center gap-2.5 rounded-md">
      <img src="/icon.svg" alt="" className="size-7 rounded-[7px]" />
      <span className="text-[15px] font-semibold tracking-tight">hf-cloner</span>
    </Link>
  );
}

function NavLinks({ onNavigate }: { onNavigate?: () => void }) {
  const { data: jobs } = useQuery(jobsQuery);
  const active = jobs?.filter(isActiveJob).length ?? 0;
  return (
    <nav className="grid gap-0.5" aria-label="Main">
      {NAV.map(({ to, label, icon: Icon }) => (
        <Link
          key={to}
          to={to}
          onClick={onNavigate}
          activeOptions={{ exact: to === "/" }}
          className="group flex h-9 items-center gap-3 rounded-md px-2.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground data-[status=active]:bg-surface data-[status=active]:text-foreground data-[status=active]:shadow-soft dark:data-[status=active]:bg-muted"
        >
          <Icon className="size-4 shrink-0 transition-colors group-data-[status=active]:text-primary" />
          <span className="flex-1">{label}</span>
          {to === "/jobs" && active > 0 ? (
            <span className="num grid h-5 min-w-5 place-items-center rounded-full bg-primary px-1.5 text-[11px] font-semibold text-primary-foreground">
              {active}
            </span>
          ) : null}
        </Link>
      ))}
    </nav>
  );
}

const LIVE_COPY: Record<LiveStatus, { label: string; dot: string; hint: string }> = {
  live: { label: "Live", dot: "bg-success", hint: "Receiving live updates" },
  connecting: {
    label: "Connecting",
    dot: "bg-warning animate-pulse",
    hint: "Connecting to the server…",
  },
  offline: { label: "Offline", dot: "bg-danger", hint: "Live updates lost — reconnecting" },
};

function LiveIndicator() {
  const status = useLiveStatus();
  const copy = LIVE_COPY[status];
  return (
    <Tooltip content={copy.hint} side="top">
      <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
        <span className="relative flex size-2">
          {status === "live" ? (
            <span className="absolute inset-0 animate-ping rounded-full bg-success/50 [animation-duration:2.4s]" />
          ) : null}
          <span className={cn("relative size-2 rounded-full", copy.dot)} />
        </span>
        {copy.label}
      </span>
    </Tooltip>
  );
}

const THEMES: { value: ThemePreference; icon: typeof Sun; label: string }[] = [
  { value: "light", icon: Sun, label: "Light" },
  { value: "system", icon: Monitor, label: "System" },
  { value: "dark", icon: Moon, label: "Dark" },
];

function ThemeToggle() {
  const { theme, setTheme } = useTheme();
  return (
    <div
      className="inline-flex items-center rounded-md border border-border bg-surface p-0.5"
      role="radiogroup"
      aria-label="Theme"
    >
      {THEMES.map(({ value, icon: Icon, label }) => (
        <Tooltip key={value} content={label}>
          {/* biome-ignore lint/a11y/useSemanticElements: compact segmented control */}
          <button
            type="button"
            role="radio"
            aria-checked={theme === value}
            aria-label={label}
            onClick={() => setTheme(value)}
            className={cn(
              "grid size-6 place-items-center rounded-[5px] text-muted-foreground transition-colors hover:text-foreground",
              theme === value && "bg-muted text-foreground",
            )}
          >
            <Icon className="size-3.5" />
          </button>
        </Tooltip>
      ))}
    </div>
  );
}

function UserFooter() {
  const { data: me } = useQuery(meQuery);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const user = me?.user;

  const logout = async () => {
    setBusy(true);
    try {
      const { logoutUrl } = await api.auth.logout();
      queryClient.clear();
      if (logoutUrl) {
        window.location.assign(logoutUrl);
        return;
      }
      await navigate({ to: "/login" });
    } catch (e) {
      toast.error("Couldn't sign out", { description: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  const initial = (user?.name || user?.email || "?").trim().charAt(0).toUpperCase();

  return (
    <div className="flex items-center gap-2.5 rounded-lg border border-border bg-surface p-2 shadow-soft">
      <div className="grid size-8 shrink-0 place-items-center rounded-full bg-primary-soft text-sm font-semibold text-primary-soft-foreground">
        {initial}
      </div>
      <div className="min-w-0 flex-1">
        <p className="flex items-center gap-1.5 text-[13px] font-medium leading-tight">
          <span className="truncate">{user?.name ?? "Signed in"}</span>
          {user ? (
            <span className="shrink-0 rounded-sm bg-muted px-1 py-px text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
              {user.method === "oidc" ? "SSO" : "Local"}
            </span>
          ) : null}
        </p>
        <p className="truncate text-xs leading-tight text-muted-foreground">
          {user?.email ?? (user?.method === "local" ? "Break-glass password" : "\u00a0")}
        </p>
      </div>
      <Tooltip
        content={user?.method === "oidc" ? "Sign out (also ends the SSO session)" : "Sign out"}
      >
        <button
          type="button"
          aria-label="Sign out"
          disabled={busy}
          onClick={logout}
          className="grid size-8 shrink-0 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
        >
          <LogOut className="size-4" />
        </button>
      </Tooltip>
    </div>
  );
}

function SidebarBody({ onNavigate }: { onNavigate?: () => void }) {
  return (
    <div className="flex h-full flex-col gap-6 p-4">
      <div className="flex h-8 items-center px-1">
        <Wordmark />
      </div>
      <NavLinks onNavigate={onNavigate} />
      <div className="mt-auto grid gap-3">
        <div className="flex items-center justify-between px-1">
          <LiveIndicator />
          <ThemeToggle />
        </div>
        <UserFooter />
      </div>
    </div>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="min-h-dvh lg:grid lg:grid-cols-[15.5rem_1fr]">
      <aside className="sticky top-0 hidden h-dvh border-r border-border bg-sidebar lg:block">
        <SidebarBody />
      </aside>

      <header className="sticky top-0 z-40 flex h-14 items-center justify-between gap-3 border-b border-border bg-background/85 px-4 backdrop-blur-md lg:hidden">
        <Wordmark />
        <div className="flex items-center gap-3">
          <LiveIndicator />
          <button
            type="button"
            aria-label="Open menu"
            onClick={() => setOpen(true)}
            className="grid size-9 place-items-center rounded-md border border-border bg-surface text-foreground"
          >
            <Menu className="size-4" />
          </button>
        </div>
      </header>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="left" title="Navigation">
          <SidebarBody onNavigate={() => setOpen(false)} />
        </SheetContent>
      </Sheet>

      <main className="min-w-0">{children}</main>
    </div>
  );
}
