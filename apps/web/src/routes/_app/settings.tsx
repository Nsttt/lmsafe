import { MIN_PASSWORD_LENGTH, type Settings } from "@lmsafe/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { KeyRound, ShieldCheck, UserRound } from "lucide-react";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import { Stat } from "@/components/bits.tsx";
import { FilesystemInfo } from "@/components/filesystem.tsx";
import { ErrorState, Page, PageHeader } from "@/components/page.tsx";
import { ConfirmDialog } from "@/components/ui/alert-dialog.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card.tsx";
import { Field, Input } from "@/components/ui/input.tsx";
import { Skeleton } from "@/components/ui/misc.tsx";
import { api, errorMessage } from "@/lib/api.ts";
import { meQuery, qk, settingsQuery } from "@/lib/queries.ts";

export const Route = createFileRoute("/_app/settings")({
  component: SettingsPage,
});

const SOURCE_COPY: Record<Settings["hfToken"]["source"], string> = {
  ui: "Set here",
  env: "From HF_TOKEN",
  none: "Not set",
};

function HfTokenCard({ settings }: { settings: Settings }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const hf = settings.hfToken;

  const save = async (next: string | null) => {
    setBusy(true);
    try {
      const updated = await api.settings.setHfToken(next);
      queryClient.setQueryData(qk.settings, updated);
      setToken("");
      setConfirmClear(false);
      const me = await queryClient.fetchQuery({ ...meQuery, staleTime: 0 });
      if (!me.setup.hfToken) {
        await navigate({ to: "/setup", search: { redirect: "/settings" } });
        return;
      }
      toast.success(
        next
          ? updated.hfToken.user
            ? `Token saved — authenticated as ${updated.hfToken.user}`
            : "Token saved"
          : "Token cleared",
      );
    } catch (e) {
      toast.error("Couldn't update the token", { description: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (token.trim()) void save(token.trim());
  };

  return (
    <Card>
      <CardHeader>
        <div className="grid gap-1">
          <CardTitle className="flex items-center gap-2">
            <KeyRound className="size-4 text-muted-foreground" />
            Hugging Face token
          </CardTitle>
          <CardDescription>
            LMSafe browses and downloads through this token, and it unlocks gated and private
            models. A token saved here takes precedence over the{" "}
            <code className="num text-foreground">HF_TOKEN</code> environment variable. New tokens
            are checked with the Hub before they are saved.
          </CardDescription>
        </div>
        <Badge tone={hf.source === "none" ? "neutral" : "success"}>{SOURCE_COPY[hf.source]}</Badge>
      </CardHeader>
      <CardContent className="grid gap-4">
        {hf.source !== "none" ? (
          <dl className="grid grid-cols-2 gap-4 rounded-md bg-surface-2 p-3">
            <Stat label="Token">
              <span className="num text-[13px]">{hf.preview ?? "—"}</span>
            </Stat>
            <Stat label="Account">
              {hf.user ?? <span className="text-muted-foreground">unknown</span>}
            </Stat>
          </dl>
        ) : null}
        <form onSubmit={submit} className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
          <Field label={hf.source === "ui" ? "Replace token" : "Token"} htmlFor="hf-token">
            <Input
              id="hf-token"
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="hf_…"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              className="font-mono"
            />
          </Field>
          <Button type="submit" loading={busy && Boolean(token)} disabled={!token.trim()}>
            Save token
          </Button>
        </form>
        {hf.source === "ui" ? (
          <div>
            <Button variant="ghost" size="sm" onClick={() => setConfirmClear(true)}>
              Clear saved token
            </Button>
          </div>
        ) : null}
      </CardContent>
      <ConfirmDialog
        open={confirmClear}
        onOpenChange={setConfirmClear}
        title="Clear the saved token?"
        description="Unless HF_TOKEN is set in the server environment, LMSafe will ask for a token again before you can browse or archive."
        confirmLabel="Clear token"
        destructive
        loading={busy}
        onConfirm={() => void save(null)}
      />
    </Card>
  );
}

function AccountCard() {
  const { data: me } = useQuery(meQuery);
  const user = me?.user;
  return (
    <Card>
      <CardHeader>
        <div className="grid gap-1">
          <CardTitle className="flex items-center gap-2">
            <UserRound className="size-4 text-muted-foreground" />
            Signed in
          </CardTitle>
          <CardDescription>
            {user?.method === "oidc"
              ? "Your identity and password are managed by your identity provider."
              : "You're signed in with the admin password."}
          </CardDescription>
        </div>
        {user ? (
          <Badge tone={user.method === "oidc" ? "accent" : "outline"}>
            <ShieldCheck />
            {user.method === "oidc" ? (me?.auth.oidcLabel ?? "SSO") : "Password"}
          </Badge>
        ) : null}
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <Stat label="Name">{user?.name ?? "—"}</Stat>
          <Stat label="Email">{user?.email ?? "—"}</Stat>
          <Stat label="Subject">
            <span className="num text-[13px]">{user?.id ?? "—"}</span>
          </Stat>
        </dl>
      </CardContent>
    </Card>
  );
}

/** Change the admin password created on first run; explain one set in the environment. */
function PasswordCard({ settings }: { settings: Settings }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (settings.password === "none") return null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (next !== confirm) {
      setError("The new passwords don't match.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api.settings.changePassword(current, next);
      toast.success("Password changed");
      setCurrent("");
      setNext("");
      setConfirm("");
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="grid gap-1">
          <CardTitle className="flex items-center gap-2">
            <KeyRound className="size-4 text-muted-foreground" />
            Admin password
          </CardTitle>
          <CardDescription>
            {settings.password === "env" ? (
              <>
                Set by <code className="num text-foreground">LMSAFE_PASSWORD</code> on the server.
                Change it there and restart LMSafe.
              </>
            ) : (
              "Created on first run. Forgot it? Setting LMSAFE_PASSWORD on the server replaces it."
            )}
          </CardDescription>
        </div>
      </CardHeader>
      {settings.password === "stored" ? (
        <CardContent>
          <form onSubmit={submit} className="grid gap-4 sm:max-w-md">
            <Field label="Current password" htmlFor="current-password">
              <Input
                id="current-password"
                type="password"
                autoComplete="current-password"
                required
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
              />
            </Field>
            <Field
              label="New password"
              htmlFor="next-password"
              hint={`At least ${MIN_PASSWORD_LENGTH} characters.`}
            >
              <Input
                id="next-password"
                type="password"
                autoComplete="new-password"
                required
                minLength={MIN_PASSWORD_LENGTH}
                value={next}
                onChange={(e) => setNext(e.target.value)}
              />
            </Field>
            <Field label="Repeat the new password" htmlFor="confirm-new-password" error={error}>
              <Input
                id="confirm-new-password"
                type="password"
                autoComplete="new-password"
                required
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                aria-invalid={error ? true : undefined}
              />
            </Field>
            <div>
              <Button
                type="submit"
                loading={busy}
                disabled={!current || next.length < MIN_PASSWORD_LENGTH || !confirm}
              >
                Change password
              </Button>
            </div>
          </form>
        </CardContent>
      ) : null}
    </Card>
  );
}

function EngineCard({ settings }: { settings: Settings }) {
  const e = settings.engine;
  return (
    <Card>
      <CardHeader>
        <div className="grid gap-1">
          <CardTitle>Engine</CardTitle>
          <CardDescription>Set with environment variables on the server.</CardDescription>
        </div>
        <Badge tone="outline" className="num">
          v{settings.version}
        </Badge>
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          <Stat label="Parallel transfers">
            <span className="num">{e.maxActive}</span>
          </Stat>
          <Stat label="Parallel verifications">
            <span className="num">{e.maxVerify}</span>
          </Stat>
          <Stat label="Connections per transfer">
            <span className="num">{e.connections}</span>
          </Stat>
          <Stat label="Update checks">
            <span className="num">
              {e.updateCheckHours > 0 ? `every ${e.updateCheckHours}h` : "disabled"}
            </span>
          </Stat>
          <Stat label="Hub endpoint" className="col-span-2">
            <span className="num text-[13px]">{e.hfEndpoint}</span>
          </Stat>
        </dl>
      </CardContent>
    </Card>
  );
}

function DatabaseCard({ settings }: { settings: Settings }) {
  const d = settings.database;
  return (
    <Card>
      <CardHeader>
        <div className="grid gap-1">
          <CardTitle>Database</CardTitle>
          <CardDescription>
            Jobs, stores, sessions and the token live here; the archives themselves are described by
            the .lmsafe.json beside each one, so a store rescan can rebuild the catalog.
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent className="grid gap-4">
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-3">
          <Stat label="Path" className="col-span-2 sm:col-span-3">
            <span className="num text-[13px] [overflow-wrap:anywhere]">{d.path}</span>
          </Stat>
          <Stat label="Journal">
            {d.journal === "wal" ? "Write-ahead log" : "Rollback journal"}
          </Stat>
          <Stat label="Locking">
            {d.exclusive ? "Exclusive to this server" : "Shared (local disk)"}
          </Stat>
        </dl>
        <FilesystemInfo fs={d.filesystem} />
      </CardContent>
    </Card>
  );
}

function SettingsPage() {
  const settings = useQuery(settingsQuery);
  return (
    <Page className="max-w-4xl">
      <PageHeader title="Settings" description="Credentials and how the archiver runs." />
      <AccountCard />
      {settings.isPending ? (
        <>
          <Skeleton className="h-56" />
          <Skeleton className="h-40" />
        </>
      ) : settings.isError ? (
        <ErrorState error={errorMessage(settings.error)} onRetry={() => settings.refetch()} />
      ) : (
        <>
          <HfTokenCard settings={settings.data} />
          <PasswordCard settings={settings.data} />
          <EngineCard settings={settings.data} />
          <DatabaseCard settings={settings.data} />
        </>
      )}
    </Page>
  );
}
