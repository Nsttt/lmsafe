import { ApiError, MIN_PASSWORD_LENGTH } from "@lmsafe/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, isRedirect, redirect, useNavigate } from "@tanstack/react-router";
import { KeyRound, Lock, TriangleExclamationPoint } from "lucide-react";
import { type FormEvent, useState } from "react";
import { AuthFrame } from "@/components/auth-frame.tsx";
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
  if (!target?.startsWith("/") || target.startsWith("//")) {
    return "/";
  }
  if (target.startsWith("/login")) {
    return "/";
  }
  return target;
}

export const Route = createFileRoute("/login")({
  validateSearch: (search): LoginSearch => ({
    redirect: typeof search.redirect === "string" ? search.redirect : undefined,
    error: typeof search.error === "string" ? search.error : undefined,
  }),
  beforeLoad: async ({ context, search }) => {
    try {
      const me = await context.queryClient.fetchQuery({ ...meQuery, staleTime: 0 });
      if (me.authenticated) {
        throw redirect({ href: safeRedirect(search.redirect) });
      }
    } catch (error) {
      // A redirect must propagate; a failed probe just shows the login page.
      if (isRedirect(error)) {
        throw error;
      }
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

  const [confirm, setConfirm] = useState("");

  const createPassword = async (e: FormEvent) => {
    e.preventDefault();
    if (password !== confirm) {
      setError("The two passwords don't match.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const next = await api.auth.setupPassword(password);
      queryClient.setQueryData(qk.me, next);
      await navigate({ href: returnTo, replace: true });
    } catch (error_) {
      if (error_ instanceof ApiError && error_.status === 409) {
        // Someone (or another tab) finished setup first: show the normal sign-in.
        await me.refetch();
        setError("Sign-in was set up in the meantime. Sign in with that password.");
      } else {
        setError(errorMessage(error_));
      }
    } finally {
      setBusy(false);
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const next = await api.auth.login(password);
      queryClient.setQueryData(qk.me, next);
      await navigate({ href: returnTo, replace: true });
    } catch (error_) {
      if (error_ instanceof ApiError && error_.status === 429) {
        setError(error_.message || "Too many attempts. Wait a few minutes and try again.");
      } else if (error_ instanceof ApiError && error_.status === 401) {
        setError("That password isn't right.");
      } else {
        setError(errorMessage(error_));
      }
      setPassword("");
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthFrame
      title={auth?.passwordSetup ? "Create the admin password" : "Sign in"}
      lede={
        auth?.passwordSetup
          ? "LMSafe has no sign-in yet. Choose the password you'll use to sign in."
          : "Your self-hosted safe for Hugging Face models and datasets."
      }
      footer={me.data ? <span className="num">v{me.data.version}</span> : null}
    >
      {oauthError ? (
        <p
          role="alert"
          className="flex gap-2 rounded-[4px] border border-danger/30 bg-danger-soft px-3 py-2 text-sm text-danger-soft-foreground"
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
        <p className="text-sm text-danger">Can’t reach the server: {errorMessage(me.error)}</p>
      ) : auth?.passwordSetup ? (
        <form onSubmit={createPassword} className="grid gap-4">
          <Field
            label="Password"
            htmlFor="new-password"
            hint={`At least ${MIN_PASSWORD_LENGTH} characters.`}
          >
            <Input
              id="new-password"
              type="password"
              autoComplete="new-password"
              autoFocus
              required
              minLength={MIN_PASSWORD_LENGTH}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="h-11"
            />
          </Field>
          <Field label="Repeat it" htmlFor="confirm-password" error={error}>
            <Input
              id="confirm-password"
              type="password"
              autoComplete="new-password"
              required
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              className="h-11"
              aria-invalid={error ? true : undefined}
            />
          </Field>
          <Button
            type="submit"
            size="lg"
            loading={busy}
            disabled={password.length < MIN_PASSWORD_LENGTH || !confirm}
          >
            Create password and continue
          </Button>
          <p className="text-xs text-muted-foreground">
            Until this is done, anyone who can open this page can claim LMSafe. Forgot it later? Set{" "}
            <code className="num text-foreground">LMSAFE_PASSWORD</code> on the server to replace
            it.
          </p>
        </form>
      ) : !auth?.oidc && !auth?.password ? (
        <div className="grid gap-2 text-sm">
          <p className="font-semibold">Sign-in isn’t configured on the server</p>
          <p className="text-muted-foreground">
            This LMSafe was set up before, but no sign-in method is configured now. Set{" "}
            <code className="num text-foreground">LMSAFE_PASSWORD</code> (or the OpenID Connect
            settings) on the server and restart it.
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

          {auth.oidc && auth.password ? (
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <Separator className="flex-1" />
              or use the admin password
              <Separator className="flex-1" />
            </div>
          ) : null}

          {auth.password ? (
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
                    className="h-11 pl-9"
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
    </AuthFrame>
  );
}
