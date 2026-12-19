import { ApiError } from "@hf-cloner/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, isRedirect, redirect, useNavigate } from "@tanstack/react-router";
import { KeyRound, Lock, TriangleExclamationPoint } from "lucide-react";
import { type FormEvent, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Field, Input } from "@/components/ui/input.tsx";
import { Separator, Skeleton } from "@/components/ui/misc.tsx";
import { api, errorMessage } from "@/lib/api.ts";
import { meQuery, qk } from "@/lib/queries.ts";

interface LoginSearch {
  redirect?: string;
  error?: string;
}

/** Only allow same-app relative paths as post-login targets. */
function safeRedirect(target: string | undefined): string {
  if (!target?.startsWith("/") || target.startsWith("//")) return "/";
  if (target.startsWith("/login")) return "/";
  return target;
}

export const Route = createFileRoute("/login")({
  validateSearch: (search: Record<string, unknown>): LoginSearch => ({
    redirect: typeof search.redirect === "string" ? search.redirect : undefined,
    error: typeof search.error === "string" ? search.error : undefined,
  }),
  beforeLoad: async ({ context, search }) => {
    try {
      const me = await context.queryClient.fetchQuery({ ...meQuery, staleTime: 0 });
      if (me.authenticated) throw redirect({ href: safeRedirect(search.redirect) });
    } catch (e) {
      // A redirect must propagate; a failed probe just shows the login page.
      if (isRedirect(e)) throw e;
    }
  },
  component: LoginPage,
});

function LoginPage() {
  const { redirect: target, error: oauthError } = Route.useSearch();
  const me = useQuery({ ...meQuery, retry: false });
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const auth = me.data?.auth;
  const returnTo = safeRedirect(target);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const next = await api.auth.login(password);
      queryClient.setQueryData(qk.me, next);
      await navigate({ href: returnTo, replace: true });
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setError(err.message || "Too many attempts. Wait a few minutes and try again.");
      } else if (err instanceof ApiError && err.status === 401) {
        setError("That password isn't right.");
      } else {
        setError(errorMessage(err));
      }
      setPassword("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative grid min-h-dvh place-items-center overflow-hidden px-4 py-10">
      <div
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-[28rem] bg-[radial-gradient(ellipse_60%_60%_at_50%_0%,color-mix(in_oklch,var(--color-primary)_18%,transparent),transparent)]"
      />
      <div className="relative w-full max-w-sm">
        <div className="mb-8 grid justify-items-center gap-4 text-center">
          <img src="/icon.svg" alt="" className="size-12 rounded-xl shadow-pop" />
          <div className="grid gap-1">
            <h1 className="text-xl font-semibold tracking-tight">Sign in to hf-cloner</h1>
            <p className="text-sm text-muted-foreground">
              Your self-hosted Hugging Face model archive
            </p>
          </div>
        </div>

        <div className="grid gap-5 rounded-xl border border-border bg-surface p-6 shadow-pop">
          {oauthError ? (
            <p
              role="alert"
              className="flex gap-2 rounded-md border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger-soft-foreground"
            >
              <TriangleExclamationPoint className="mt-0.5 size-4 shrink-0" />
              <span className="min-w-0 break-words">{oauthError}</span>
            </p>
          ) : null}

          {me.isPending ? (
            <div className="grid gap-3">
              <Skeleton className="h-10" />
              <Skeleton className="h-4 w-2/3" />
            </div>
          ) : me.isError ? (
            <p className="text-sm text-danger">Can't reach the server: {errorMessage(me.error)}</p>
          ) : !auth?.oidc && !auth?.local ? (
            <div className="grid gap-2 text-sm">
              <p className="font-medium">No login method is configured</p>
              <p className="text-muted-foreground">
                Set the <code className="num text-foreground">HFC_OIDC_*</code> environment
                variables to enable single sign-on, then restart the server.
              </p>
            </div>
          ) : (
            <>
              {auth.oidc ? (
                <Button asChild size="lg" className="w-full">
                  <a href={api.auth.oidcLoginUrl(returnTo)}>
                    <KeyRound />
                    Continue with {auth.oidcLabel}
                  </a>
                </Button>
              ) : null}

              {auth.oidc && auth.local ? (
                <div className="flex items-center gap-3 text-xs text-muted-foreground">
                  <Separator className="flex-1" />
                  or use the local password
                  <Separator className="flex-1" />
                </div>
              ) : null}

              {auth.local ? (
                <form onSubmit={submit} className="grid gap-4">
                  <Field label="Password" htmlFor="password" error={error}>
                    <div className="relative">
                      <Lock className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
                      <Input
                        id="password"
                        type="password"
                        autoComplete="current-password"
                        autoFocus={!auth.oidc}
                        required
                        value={password}
                        onChange={(e) => setPassword(e.target.value)}
                        className="h-10 pl-9"
                        aria-invalid={error ? true : undefined}
                      />
                    </div>
                  </Field>
                  <Button
                    type="submit"
                    size="lg"
                    variant={auth.oidc ? "secondary" : "default"}
                    loading={busy}
                    disabled={!password}
                  >
                    Sign in
                  </Button>
                </form>
              ) : null}
            </>
          )}
        </div>
        {me.data ? (
          <p className="num mt-6 text-center text-xs text-muted-foreground">v{me.data.version}</p>
        ) : null}
      </div>
    </div>
  );
}
