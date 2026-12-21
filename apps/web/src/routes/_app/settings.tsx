import {
  type ApiToken,
  type ApiTokenCreated,
  formatBytes,
  formatRelative,
  MAX_VRAM_BYTES,
  MIN_PASSWORD_LENGTH,
  NOTIFICATION_EVENTS,
  type NotificationEvent,
  type NotificationSettings,
  type NotificationTransport,
  type Settings,
} from "@lmsafe/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, useNavigate } from "@tanstack/react-router";
import {
  Bell,
  Download,
  KeyRound,
  MemoryStick,
  Plug,
  Plus,
  Send,
  ShieldCheck,
  Trash,
  UserRound,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import { CopyButton, Stat } from "@/components/bits.tsx";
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
import { Checkbox, Skeleton, Switch } from "@/components/ui/misc.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import { BandwidthCard } from "@/features/bandwidth/bandwidth-card.tsx";
import { api, errorMessage } from "@/lib/api.ts";
import { meQuery, notificationsQuery, qk, settingsQuery, tokensQuery } from "@/lib/queries.ts";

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
    } catch (error) {
      toast.error("Couldn't update the token", { description: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (token.trim()) {
      void save(token.trim());
    }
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

  if (settings.password === "none") {
    return null;
  }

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
    } catch (error_) {
      setError(errorMessage(error_));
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

/** A value in a monospace well with a copy button. */
function CopyField({ label, value }: { label: string; value: string }) {
  return (
    <div className="grid gap-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <div className="flex items-start gap-1 rounded-md bg-surface-2 py-1 pr-1 pl-3">
        <code className="num min-w-0 flex-1 py-1.5 text-[13px] [overflow-wrap:anywhere]">
          {value}
        </code>
        <CopyButton value={value} label={`Copy ${label.toLowerCase()}`} />
      </div>
    </div>
  );
}

/** The secret of a token that was just created: shown once, with ready-to-paste setup. */
function NewTokenNotice({ created, onDone }: { created: ApiTokenCreated; onDone: () => void }) {
  const origin = window.location.origin;
  const endpoint = `${origin}/mcp`;
  const command = `claude mcp add --transport http lmsafe ${endpoint} --header "Authorization: Bearer ${created.secret}"`;
  const mirrorCommand = `HF_ENDPOINT=${origin}/hf HF_TOKEN=${created.secret} hf download owner/model`;
  return (
    <div className="grid gap-3 rounded-lg border border-primary/30 bg-primary-soft/40 p-4">
      <p className="text-sm">
        <span className="font-medium">{created.token.name}</span> is ready. Copy the token now:
        LMSafe keeps only a hash of it and can’t show it again.
      </p>
      <CopyField label="Token" value={created.secret} />
      <CopyField label="Claude Code" value={command} />
      <CopyField label="Hub mirror" value={mirrorCommand} />
      <div>
        <Button variant="secondary" size="sm" onClick={onDone}>
          I’ve saved it
        </Button>
      </div>
    </div>
  );
}

function TokenRow({ token, onRevoke }: { token: ApiToken; onRevoke: () => void }) {
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
      <div className="grid min-w-0 flex-1 gap-0.5">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium">{token.name}</span>
          <Badge tone={token.readOnly ? "outline" : "accent"}>
            {token.readOnly ? "Read-only" : "Full access"}
          </Badge>
        </div>
        <span className="text-xs text-muted-foreground">
          {token.kind === "oauth" ? (
            <>App sign-in approved by {token.createdBy}</>
          ) : (
            <>
              Token <span className="num">{token.prefix}…</span> from {token.createdBy}
            </>
          )}{" "}
          · {formatRelative(token.createdAt)} ·{" "}
          {token.lastUsedAt ? `last used ${formatRelative(token.lastUsedAt)}` : "never used"}
        </span>
      </div>
      <Button variant="ghost" size="sm" onClick={onRevoke}>
        Revoke
      </Button>
    </li>
  );
}

/**
 * MCP access: the endpoint to give an MCP client (it signs in through OAuth),
 * tokens for scripts (shown once), and every connected app and token, revocable.
 */
function McpCard() {
  const queryClient = useQueryClient();
  const tokens = useQuery(tokensQuery);
  const [name, setName] = useState("");
  const [readOnly, setReadOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<ApiTokenCreated | null>(null);
  const [revoking, setRevoking] = useState<ApiToken | null>(null);
  const [revokeBusy, setRevokeBusy] = useState(false);
  const endpoint = `${window.location.origin}/mcp`;

  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) {
      return;
    }
    setBusy(true);
    try {
      const result = await api.tokens.create({ name: name.trim(), readOnly });
      setCreated(result);
      setName("");
      setReadOnly(false);
      await queryClient.invalidateQueries({ queryKey: qk.tokens });
    } catch (error) {
      toast.error("Couldn't create the token", { description: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const revoke = async () => {
    if (!revoking) {
      return;
    }
    setRevokeBusy(true);
    try {
      await api.tokens.revoke(revoking.id);
      if (created?.token.id === revoking.id) {
        setCreated(null);
      }
      toast.success(`Revoked ${revoking.name}`);
      setRevoking(null);
      await queryClient.invalidateQueries({ queryKey: qk.tokens });
    } catch (error) {
      toast.error("Couldn't revoke the token", { description: errorMessage(error) });
    } finally {
      setRevokeBusy(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="grid gap-1">
          <CardTitle className="flex items-center gap-2">
            <Plug className="size-4 text-muted-foreground" />
            MCP access
          </CardTitle>
          <CardDescription>
            Agents can do everything the web app does through LMSafe’s Model Context Protocol
            endpoint. Add it to Claude Code, Claude, Cursor or another MCP client: the client opens
            LMSafe in your browser, and you sign in and choose full or read-only access. Scripts
            that can’t sign in, and tools pulling from the read-only Hub mirror below, use a token
            instead.
          </CardDescription>
        </div>
      </CardHeader>
      <CardContent className="grid gap-4">
        <CopyField label="Endpoint" value={endpoint} />
        <CopyField
          label="Claude Code"
          value={`claude mcp add --transport http lmsafe ${endpoint}`}
        />
        {created ? <NewTokenNotice created={created} onDone={() => setCreated(null)} /> : null}
        <form onSubmit={create} className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
          <Field label="Token for a script" htmlFor="token-name">
            <Input
              id="token-name"
              autoComplete="off"
              placeholder="What will use it, e.g. nightly update check"
              maxLength={60}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Button type="submit" loading={busy} disabled={!name.trim()}>
            Create token
          </Button>
          <label className="flex items-center gap-2 text-sm text-muted-foreground sm:col-span-2">
            <Checkbox checked={readOnly} onCheckedChange={(v) => setReadOnly(v === true)} />
            Read-only
          </label>
        </form>
        {tokens.isPending ? (
          <Skeleton className="h-14" />
        ) : tokens.isError ? (
          <ErrorState error={errorMessage(tokens.error)} onRetry={() => tokens.refetch()} />
        ) : tokens.data.tokens.length > 0 ? (
          <div className="grid gap-1">
            <h3 className="text-xs text-muted-foreground">Connected apps and tokens</h3>
            <ul className="divide-y divide-border border-t border-border">
              {tokens.data.tokens.map((t) => (
                <TokenRow key={t.id} token={t} onRevoke={() => setRevoking(t)} />
              ))}
            </ul>
          </div>
        ) : null}
      </CardContent>
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => {
          if (!open) {
            setRevoking(null);
          }
        }}
        title={`Revoke ${revoking?.name ?? "this access"}?`}
        description={
          revoking?.kind === "oauth"
            ? "The app loses access to LMSafe immediately and has to sign in again to reconnect."
            : "Anything using this token loses access to LMSafe immediately. This can't be undone."
        }
        confirmLabel="Revoke"
        destructive
        loading={revokeBusy}
        onConfirm={() => void revoke()}
      />
    </Card>
  );
}

/** Read-only HF_ENDPOINT mirror serving only already-archived repositories. */
function HubMirrorCard() {
  const endpoint = `${window.location.origin}/hf`;
  const command = `HF_ENDPOINT=${endpoint} HF_TOKEN=<token> hf download owner/model`;
  return (
    <Card>
      <CardHeader>
        <div className="grid gap-1">
          <CardTitle className="flex items-center gap-2">
            <Download className="size-4 text-muted-foreground" />
            Hub mirror
          </CardTitle>
          <CardDescription>
            Serve already-archived models and datasets over HTTP to{" "}
            <code className="num text-foreground">huggingface_hub</code>,{" "}
            <code className="num text-foreground">hf download</code>, vLLM, mlx-lm and other clients
            that honor <code className="num text-foreground">HF_ENDPOINT</code>. Unarchived
            repositories return 404 and requests never proxy upstream. Authenticate with a Settings
            token created above; a read-only token is enough.
          </CardDescription>
        </div>
        <Badge tone="outline">Read-only</Badge>
      </CardHeader>
      <CardContent className="grid gap-4">
        <CopyField label="Endpoint" value={endpoint} />
        <CopyField label="Example" value={command} />
      </CardContent>
    </Card>
  );
}

const TRANSPORTS: Record<
  NotificationTransport,
  { label: string; placeholder: string; hint: string }
> = {
  webhook: {
    label: "Webhook (JSON)",
    placeholder: "https://example.com/hooks/lmsafe",
    hint: "LMSafe POSTs a JSON document describing the event. The format is in the docs.",
  },
  ntfy: {
    label: "ntfy",
    placeholder: "https://ntfy.sh/my-lmsafe-topic",
    hint: "The topic URL, on ntfy.sh or your own server. Use an Authorization header for access tokens.",
  },
  apprise: {
    label: "Apprise API",
    placeholder: "http://apprise:8000/notify/lmsafe",
    hint: "An Apprise API notify URL. Apprise forwards to Telegram, Discord, Matrix, email and many more.",
  },
};

const EVENT_COPY: Record<NotificationEvent, { label: string; hint: string }> = {
  updates_available: {
    label: "Updates available",
    hint: "A scheduled check found new upstream revisions. One message per check.",
  },
  download_finished: { label: "Download finished", hint: "A download completed." },
  job_failed: {
    label: "Job failed",
    hint: "A download, move or verification stopped with an error.",
  },
  verification_failed: {
    label: "Verification failed",
    hint: "Files still don't match their hashes after the automatic re-download.",
  },
};

interface HeaderRow {
  key: number;
  name: string;
  value: string;
  /** Masked value saved on the server; an empty `value` keeps it. */
  saved: string | null;
}

let headerKey = 0;
const rowsFrom = (n: NotificationSettings): Array<HeaderRow> =>
  n.headers.map((h) => ({ key: headerKey++, name: h.name, value: "", saved: h.preview }));

/**
 * Outgoing notifications: where to send them and which events. Secrets (the URL's path and
 * header values) come back masked; leaving those fields empty keeps what is saved.
 */
function NotificationsForm({ initial }: { initial: NotificationSettings }) {
  const queryClient = useQueryClient();
  const [enabled, setEnabled] = useState(initial.enabled);
  const [transport, setTransport] = useState(initial.transport);
  const [url, setUrl] = useState("");
  const [headers, setHeaders] = useState<Array<HeaderRow>>(() => rowsFrom(initial));
  const [events, setEvents] = useState<Array<NotificationEvent>>(initial.events);
  const [busy, setBusy] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const savedHeaders = initial.headers.map((h) => h.name).join("\n");
  const dirty =
    enabled !== initial.enabled ||
    transport !== initial.transport ||
    url.trim() !== "" ||
    headers.some((h) => h.value !== "" || h.saved === null) ||
    headers.map((h) => h.name).join("\n") !== savedHeaders ||
    events.join() !== initial.events.join();
  const meta = TRANSPORTS[transport];

  const setRow = (key: number, patch: Partial<HeaderRow>) =>
    setHeaders((rows) => rows.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const updated = await api.settings.notifications.update({
        enabled,
        transport,
        ...(url.trim() ? { url: url.trim() } : null),
        headers: headers
          .filter((h) => h.name.trim())
          .map((h) => ({
            name: h.name.trim(),
            ...(h.value !== "" || h.saved === null ? { value: h.value } : null),
          })),
        events,
      });
      queryClient.setQueryData(qk.notifications, updated);
      toast.success("Notification settings saved");
    } catch (error_) {
      setError(errorMessage(error_));
    } finally {
      setBusy(false);
    }
  };

  const test = async () => {
    setTesting(true);
    try {
      const r = await api.settings.notifications.test();
      toast.success("Test notification sent", {
        description: `The destination answered ${r.status}.`,
      });
    } catch (error_) {
      toast.error("Test notification failed", { description: errorMessage(error_) });
    } finally {
      setTesting(false);
    }
  };

  return (
    <form onSubmit={save} className="grid gap-5">
      <label className="flex items-center gap-3 text-sm">
        <Switch checked={enabled} onCheckedChange={setEnabled} />
        Send notifications
      </label>
      <div className="grid gap-4 sm:grid-cols-[12rem_1fr]">
        <Field label="Destination" htmlFor="notify-transport">
          <Select value={transport} onValueChange={(v) => setTransport(v as NotificationTransport)}>
            <SelectTrigger id="notify-transport">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(TRANSPORTS) as Array<NotificationTransport>).map((t) => (
                <SelectItem key={t} value={t}>
                  {TRANSPORTS[t].label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field
          label="URL"
          htmlFor="notify-url"
          hint={
            initial.url ? (
              <>
                Saved: <span className="num">{initial.url}</span>. Leave empty to keep it.{" "}
                {meta.hint}
              </>
            ) : (
              meta.hint
            )
          }
        >
          <Input
            id="notify-url"
            type="url"
            autoComplete="off"
            spellCheck={false}
            placeholder={initial.url ?? meta.placeholder}
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            className="font-mono"
          />
        </Field>
      </div>

      <div className="grid gap-2">
        <span className="text-sm font-medium">Headers</span>
        <p className="text-xs text-muted-foreground">
          Sent with every notification, e.g. <code className="num">Authorization</code> for a token.
          Saved values stay hidden; leave a value empty to keep it.
        </p>
        {headers.map((h) => (
          <div key={h.key} className="grid grid-cols-[1fr_1.5fr_auto] gap-2">
            <Input
              aria-label="Header name"
              autoComplete="off"
              spellCheck={false}
              placeholder="Authorization"
              value={h.name}
              onChange={(e) => setRow(h.key, { name: e.target.value })}
              className="font-mono"
            />
            <Input
              aria-label={`Value for ${h.name || "header"}`}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={h.saved ? `${h.saved} (saved)` : "Bearer …"}
              value={h.value}
              onChange={(e) => setRow(h.key, { value: e.target.value })}
              className="font-mono"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon"
              aria-label={`Remove ${h.name || "header"}`}
              onClick={() => setHeaders((rows) => rows.filter((r) => r.key !== h.key))}
            >
              <Trash />
            </Button>
          </div>
        ))}
        <div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={headers.length >= 20}
            onClick={() =>
              setHeaders((rows) => [
                ...rows,
                { key: headerKey++, name: "", value: "", saved: null },
              ])
            }
          >
            <Plus />
            Add header
          </Button>
        </div>
      </div>

      <fieldset className="grid gap-3">
        <legend className="mb-2 text-sm font-medium">Events</legend>
        {NOTIFICATION_EVENTS.map((ev) => (
          <label key={ev} className="flex items-start gap-3 text-sm">
            <Checkbox
              className="mt-0.5"
              checked={events.includes(ev)}
              onCheckedChange={(v) =>
                setEvents((cur) =>
                  v === true
                    ? NOTIFICATION_EVENTS.filter((e) => e === ev || cur.includes(e))
                    : cur.filter((e) => e !== ev),
                )
              }
            />
            <span className="grid gap-0.5">
              <span>{EVENT_COPY[ev].label}</span>
              <span className="text-xs text-muted-foreground">{EVENT_COPY[ev].hint}</span>
            </span>
          </label>
        ))}
      </fieldset>

      {error ? (
        <p className="text-sm text-danger" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" loading={busy} disabled={!dirty}>
          Save
        </Button>
        <Button
          type="button"
          variant="secondary"
          loading={testing}
          disabled={dirty || !initial.url}
          onClick={() => void test()}
        >
          {testing ? null : <Send />}
          Send test notification
        </Button>
        {dirty && initial.url ? (
          <span className="text-xs text-muted-foreground">Save first to test these settings.</span>
        ) : null}
      </div>
    </form>
  );
}

function NotificationsCard() {
  const notifications = useQuery(notificationsQuery);
  const data = notifications.data;
  return (
    <Card>
      <CardHeader>
        <div className="grid gap-1">
          <CardTitle className="flex items-center gap-2">
            <Bell className="size-4 text-muted-foreground" />
            Notifications
          </CardTitle>
          <CardDescription>
            Hear about new upstream revisions, finished downloads and failures without keeping
            LMSafe open. Messages never include your Hugging Face token or LMSafe credentials.
          </CardDescription>
        </div>
        {data ? (
          <Badge tone={data.enabled ? "success" : "neutral"}>{data.enabled ? "On" : "Off"}</Badge>
        ) : null}
      </CardHeader>
      <CardContent>
        {notifications.isPending ? (
          <Skeleton className="h-40" />
        ) : notifications.isError ? (
          <ErrorState
            error={errorMessage(notifications.error)}
            onRetry={() => notifications.refetch()}
          />
        ) : (
          // Re-mount on every save so the form starts from what the server stored.
          <NotificationsForm
            key={JSON.stringify(notifications.data)}
            initial={notifications.data}
          />
        )}
      </CardContent>
    </Card>
  );
}

const GiB = 1024 ** 3;

function GpuMemoryCard({ settings }: { settings: Settings }) {
  const queryClient = useQueryClient();
  const [value, setValue] = useState(
    settings.vramBytes ? String(Math.round((settings.vramBytes / GiB) * 10) / 10) : "",
  );
  const [busy, setBusy] = useState(false);
  const gb = Number(value);
  const bytes = Math.round(gb * GiB);
  const valid = value.trim() !== "" && Number.isFinite(gb) && gb > 0 && bytes <= MAX_VRAM_BYTES;

  const save = async (next: number | null) => {
    setBusy(true);
    try {
      const updated = await api.settings.setVram(next);
      queryClient.setQueryData(qk.settings, updated);
      if (next == null) {
        setValue("");
      }
      toast.success(next ? `GPU memory set to ${formatBytes(next)}` : "GPU memory cleared");
    } catch (error) {
      toast.error("Couldn't save the GPU memory", { description: errorMessage(error) });
    } finally {
      setBusy(false);
    }
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (valid) {
      void save(bytes);
    }
  };

  return (
    <Card>
      <CardHeader>
        <div className="grid gap-1">
          <CardTitle className="flex items-center gap-2">
            <MemoryStick className="size-4 text-muted-foreground" />
            GPU memory
          </CardTitle>
          <CardDescription>
            The memory your inference GPUs have between them. Model pages and the file picker mark
            which models and quant files should fit. The marks compare estimates, so leave some
            headroom. Saved on the server, so every browser and MCP client sees the same.
          </CardDescription>
        </div>
        {settings.vramBytes ? (
          <Badge tone="outline" className="num">
            {formatBytes(settings.vramBytes)}
          </Badge>
        ) : (
          <Badge>Not set</Badge>
        )}
      </CardHeader>
      <CardContent className="grid gap-3">
        <form onSubmit={submit} className="flex flex-col gap-3 sm:flex-row sm:items-end">
          <Field label="Available VRAM (GB)" htmlFor="vram" className="sm:w-48">
            <Input
              id="vram"
              type="number"
              inputMode="decimal"
              min={0.5}
              step={0.5}
              placeholder="24"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              className="num"
            />
          </Field>
          <Button type="submit" loading={busy && valid} disabled={!valid}>
            Save
          </Button>
          {settings.vramBytes ? (
            <Button type="button" variant="ghost" disabled={busy} onClick={() => void save(null)}>
              Clear
            </Button>
          ) : null}
        </form>
      </CardContent>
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
            Jobs, stores, sessions and tokens live here; the archives themselves are described by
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
          <NotificationsCard />
          <BandwidthCard />
          <GpuMemoryCard settings={settings.data} />
          <McpCard />
          <HubMirrorCard />
          <EngineCard settings={settings.data} />
          <DatabaseCard settings={settings.data} />
        </>
      )}
    </Page>
  );
}
