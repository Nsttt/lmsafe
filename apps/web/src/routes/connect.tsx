import { useQuery } from "@tanstack/react-query";
import { createFileRoute, isRedirect, redirect } from "@tanstack/react-router";
import { TriangleExclamationPoint } from "lucide-react";
import { useState } from "react";
import { AuthFrame } from "@/components/auth-frame.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Skeleton } from "@/components/ui/misc.tsx";
import { api, errorMessage } from "@/lib/api.ts";
import { meQuery } from "@/lib/queries.ts";
import { cn } from "@/lib/utils.ts";

interface ConnectSearch {
  request?: string;
  error?: string;
}

/**
 * The consent screen of MCP sign-in: an app (Claude Code, an IDE, …) sent the
 * user here through /oauth/authorize. Only a signed-in user can let it in.
 */
export const Route = createFileRoute("/connect")({
  validateSearch: (search): ConnectSearch => ({
    request: typeof search.request === "string" ? search.request : undefined,
    error: typeof search.error === "string" ? search.error : undefined,
  }),
  beforeLoad: async ({ context, search, location }) => {
    if (search.error) {
      return;
    }
    try {
      const me = await context.queryClient.fetchQuery({ ...meQuery, staleTime: 0 });
      if (!me.authenticated) {
        throw redirect({ to: "/login", search: { redirect: location.href } });
      }
    } catch (error) {
      if (isRedirect(error)) {
        throw error;
      }
    }
  },
  component: ConnectPage,
});

function Problem({ children }: { children: React.ReactNode }) {
  return (
    <p
      role="alert"
      className="flex gap-2 rounded-[4px] border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger-soft-foreground"
    >
      <TriangleExclamationPoint className="mt-0.5 size-4 shrink-0" />
      <span className="min-w-0 break-words">{children}</span>
    </p>
  );
}

function AccessOption({
  checked,
  onSelect,
  title,
  detail,
}: {
  checked: boolean;
  onSelect: () => void;
  title: string;
  detail: string;
}) {
  return (
    <label
      className={cn(
        "flex cursor-pointer items-start gap-3 rounded-md border p-3 transition-colors",
        checked ? "border-primary bg-primary-soft/40" : "border-border hover:bg-muted",
      )}
    >
      <input
        type="radio"
        name="access"
        checked={checked}
        onChange={onSelect}
        className="mt-[3px] shrink-0 accent-primary"
      />
      <span className="grid gap-0.5">
        <span className="text-sm font-medium">{title}</span>
        <span className="text-[13px] text-muted-foreground">{detail}</span>
      </span>
    </label>
  );
}

function ConnectPage() {
  const { request: id, error } = Route.useSearch();
  const me = useQuery({ ...meQuery, retry: false });
  const request = useQuery({
    queryKey: ["oauth-request", id],
    queryFn: () => api.oauth.request(id ?? ""),
    enabled: Boolean(id) && !error,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const [readOnly, setReadOnly] = useState(false);
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [leaving, setLeaving] = useState(false);

  if (error || !id) {
    return (
      <AuthFrame
        title="Can't connect this app"
        lede="The app's sign-in request to LMSafe isn't valid."
      >
        <Problem>{error ?? "No sign-in request was given."}</Problem>
        <p className="text-sm text-muted-foreground">
          Start the connection again from the app. If it keeps failing, remove LMSafe from the app’s
          MCP servers and add it again.
        </p>
      </AuthFrame>
    );
  }

  const decide = async (approve: boolean) => {
    setBusy(approve ? "approve" : "deny");
    setFailure(null);
    try {
      const { redirectTo } = await api.oauth.decide(id, {
        approve,
        readOnly: readOnly || Boolean(request.data?.readOnlyRequested),
      });
      setLeaving(true);
      window.location.assign(redirectTo);
    } catch (error_) {
      setFailure(errorMessage(error_));
      setBusy(null);
    }
  };

  const data = request.data;
  return (
    <AuthFrame
      title={data ? `Connect ${data.clientName}?` : "Connect an app"}
      lede="An app wants to use LMSafe through the Model Context Protocol."
      footer={
        me.data?.user ? (
          <span>
            Signed in as <span className="text-foreground">{me.data.user.name}</span>. You can
            revoke access any time in Settings → MCP access.
          </span>
        ) : null
      }
    >
      {request.isPending ? (
        <div className="grid gap-3">
          <Skeleton className="h-16" />
          <Skeleton className="h-24" />
        </div>
      ) : request.isError ? (
        <>
          <Problem>{errorMessage(request.error)}</Problem>
          <p className="text-sm text-muted-foreground">
            Sign-in requests last 10 minutes and work once.
          </p>
        </>
      ) : leaving ? (
        <p className="text-sm text-muted-foreground">
          Returning to {data?.clientName}… You can close this tab once it has taken over.
        </p>
      ) : data ? (
        <>
          <dl className="grid gap-3 rounded-md bg-surface-2 p-3 text-sm">
            <div className="grid gap-0.5">
              <dt className="text-xs text-muted-foreground">App</dt>
              <dd>
                {data.clientName}
                {data.clientUri ? (
                  <span className="text-muted-foreground"> · {new URL(data.clientUri).host}</span>
                ) : null}
              </dd>
            </div>
            <div className="grid gap-0.5">
              <dt className="text-xs text-muted-foreground">Approval goes to</dt>
              <dd className="num text-[13px] [overflow-wrap:anywhere]">{data.redirectTarget}</dd>
            </div>
          </dl>
          <p className="text-[13px] text-muted-foreground">
            Apps name themselves, so only continue if you just started this from an app you trust
            and the address above is where you expect it to go back to.
          </p>
          <fieldset className="grid gap-2">
            <legend className="mb-2 text-sm font-medium">Access</legend>
            {data.readOnlyRequested ? null : (
              <AccessOption
                checked={!readOnly}
                onSelect={() => setReadOnly(false)}
                title="Full access"
                detail="Browse the Hub and archives, download, update, verify, move and delete."
              />
            )}
            <AccessOption
              checked={readOnly || data.readOnlyRequested}
              onSelect={() => setReadOnly(true)}
              title="Read-only"
              detail="Browse the Hub, archives, stores and jobs. Can't download, change or delete anything."
            />
          </fieldset>
          {failure ? <Problem>{failure}</Problem> : null}
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() => void decide(true)}
              loading={busy === "approve"}
              disabled={busy !== null}
            >
              Allow access
            </Button>
            <Button
              variant="secondary"
              onClick={() => void decide(false)}
              loading={busy === "deny"}
              disabled={busy !== null}
            >
              Deny
            </Button>
          </div>
        </>
      ) : null}
    </AuthFrame>
  );
}
