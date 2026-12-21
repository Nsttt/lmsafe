import { formatBytes, formatRate } from "@lmsafe/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Check, LogOut, Menu, Monitor, Moon, Sun } from "lucide-react";
import { type ReactNode, useState } from "react";
import { toast } from "sonner";
import { api, errorMessage } from "@/lib/api.ts";
import { type LiveStatus, useLiveStatus } from "@/lib/live.ts";
import { isActiveJob, jobsQuery, meQuery, storesQuery, summaryQuery } from "@/lib/queries.ts";
import { type ThemePreference, useTheme } from "@/lib/theme.ts";
import { cn } from "@/lib/utils.ts";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu.tsx";
import { Tooltip } from "./ui/misc.tsx";
import { Sheet, SheetContent } from "./ui/sheet.tsx";

const NAV = [
  { to: "/", label: "Overview" },
  { to: "/discover", label: "Discover" },
  { to: "/archives", label: "Archives" },
  { to: "/jobs", label: "Jobs" },
  { to: "/stores", label: "Stores" },
  { to: "/settings", label: "Settings" },
] as const;

/** The LMSafe mark: a carbon tile with the safe's yellow dial. */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 64 64" aria-hidden="true" className={cn("size-6 shrink-0", className)}>
      <rect width="64" height="64" rx="10" fill="#1b1b1b" />
      <circle cx="32" cy="32" r="13" fill="none" stroke="#e3b505" strokeWidth="5" />
      <rect x="29.5" y="10" width="5" height="9" rx="1" fill="#e3b505" />
    </svg>
  );
}

function Wordmark() {
  return (
    <Link to="/" className="flex shrink-0 items-center gap-2 rounded-md" aria-label="LMSafe home">
      <LogoMark />
      <span className="text-[19px] font-bold tracking-[-0.02em]">LMSafe</span>
    </Link>
  );
}

function NavLinks({ onNavigate, vertical }: { onNavigate?: () => void; vertical?: boolean }) {
  const { data: jobs } = useQuery(jobsQuery);
  const active = jobs?.filter(isActiveJob).length ?? 0;
  return (
    <nav aria-label="Main" className={cn("flex", vertical ? "flex-col gap-0.5" : "h-14")}>
      {NAV.map(({ to, label }) => (
        <Link
          key={to}
          to={to}
          onClick={onNavigate}
          activeOptions={{ exact: to === "/" }}
          className={cn(
            "flex items-center gap-2 text-sm font-semibold transition-colors",
            vertical
              ? "h-10 rounded-md px-3 text-muted-foreground hover:bg-muted hover:text-foreground data-[status=active]:bg-muted data-[status=active]:text-foreground"
              : "px-3 text-band-foreground/70 hover:text-band-foreground data-[status=active]:text-band-foreground data-[status=active]:shadow-[inset_0_-3px_0_var(--color-band-foreground)]",
          )}
        >
          {label}
          {to === "/jobs" && active > 0 ? (
            <span
              className={cn(
                "num grid h-[18px] min-w-[18px] place-items-center rounded-full px-1 text-[10.5px] font-semibold",
                vertical ? "bg-primary text-primary-foreground" : "bg-band-foreground text-band",
              )}
            >
              {active}
            </span>
          ) : null}
        </Link>
      ))}
    </nav>
  );
}

const LIVE_COPY: Record<LiveStatus, { dot: string; hint: string }> = {
  live: { dot: "bg-band-foreground", hint: "Live updates connected" },
  connecting: { dot: "bg-band-foreground/40 animate-pulse", hint: "Connecting to the server…" },
  offline: { dot: "bg-danger", hint: "Live updates lost, reconnecting" },
};

/** Transfer state and room left in the default store, straight from the server. */
function MastheadStatus() {
  const live = useLiveStatus();
  const { data: summary } = useQuery(summaryQuery);
  const { data: stores } = useQuery(storesQuery);
  const store = stores?.find((s) => s.isDefault);
  const running = summary?.runningJobs ?? 0;
  const copy = LIVE_COPY[live];
  return (
    <Tooltip content={copy.hint}>
      <span className="hidden items-center gap-2 text-[12.5px] text-band-foreground md:inline-flex">
        <span className={cn("size-2 rounded-full", copy.dot)} />
        <span>
          {running > 0 ? (
            <>
              <span className="num">{running}</span> transferring ·{" "}
              <span className="num">{formatRate(summary?.rate ?? 0)}</span>
            </>
          ) : live === "offline" ? (
            "Offline"
          ) : (
            "Idle"
          )}
          {store?.freeBytes != null ? (
            <>
              {" · "}
              <span className="num">{formatBytes(store.freeBytes)}</span> free
            </>
          ) : null}
        </span>
      </span>
    </Tooltip>
  );
}

const THEMES: Array<{ value: ThemePreference; icon: typeof Sun; label: string }> = [
  { value: "light", icon: Sun, label: "Light" },
  { value: "system", icon: Monitor, label: "System" },
  { value: "dark", icon: Moon, label: "Dark" },
];

function UserMenu() {
  const { data: me } = useQuery(meQuery);
  const { theme, setTheme } = useTheme();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const user = me?.user;
  const initial = (user?.name || user?.email || "?").trim().charAt(0).toUpperCase();

  const logout = async () => {
    try {
      const { logoutUrl } = await api.auth.logout();
      queryClient.clear();
      if (logoutUrl) {
        window.location.assign(logoutUrl);
        return;
      }
      await navigate({ to: "/login" });
    } catch (error) {
      toast.error("Couldn't sign out", { description: errorMessage(error) });
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        className="flex h-8 items-center gap-2 rounded-full border border-band-foreground py-0 pr-1 pl-1 text-[13px] sm:pr-3 font-semibold text-band-foreground transition-colors hover:bg-band-foreground/10"
        aria-label="Account and theme"
      >
        <span className="grid size-6 place-items-center rounded-full bg-band-foreground text-[11px] font-bold text-band">
          {initial}
        </span>
        <span className="hidden max-w-32 truncate sm:inline">{user?.name ?? "Account"}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuLabel>
          <span className="block truncate text-sm font-semibold text-foreground">
            {user?.name ?? "Signed in"}
          </span>
          <span className="block truncate text-xs font-normal text-muted-foreground">
            {user?.email ?? (user?.method === "local" ? "Break-glass password" : "Single sign-on")}
          </span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="label-caps text-muted-foreground">Theme</DropdownMenuLabel>
        {THEMES.map(({ value, icon: Icon, label }) => (
          <DropdownMenuItem key={value} onSelect={() => setTheme(value)}>
            <Icon />
            <span className="flex-1">{label}</span>
            {theme === value ? <Check className="text-foreground" /> : null}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void logout()}>
          <LogOut />
          {user?.method === "oidc" ? "Sign out of SSO" : "Sign out"}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function AppShell({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="min-h-dvh">
      <header className="sticky top-0 z-40 border-b border-band-foreground bg-band text-band-foreground">
        <div className="mx-auto flex h-14 max-w-[1600px] items-center gap-4 px-4 sm:px-6">
          <button
            type="button"
            aria-label="Open menu"
            onClick={() => setOpen(true)}
            className="-ml-1.5 grid size-9 place-items-center rounded-md hover:bg-band-foreground/10 lg:hidden"
          >
            <Menu className="size-5" />
          </button>
          <Wordmark />
          <div className="ml-4 hidden lg:block">
            <NavLinks />
          </div>
          <div className="ml-auto flex items-center gap-4">
            <MastheadStatus />
            <UserMenu />
          </div>
        </div>
      </header>

      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="left" title="Navigation" className="w-72">
          <div className="grid gap-6 p-4">
            <div className="flex h-8 items-center px-1">
              <Wordmark />
            </div>
            <NavLinks vertical onNavigate={() => setOpen(false)} />
          </div>
        </SheetContent>
      </Sheet>

      <main className="min-w-0">{children}</main>
    </div>
  );
}
