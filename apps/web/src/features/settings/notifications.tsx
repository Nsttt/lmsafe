import {
  NOTIFICATION_EVENTS,
  type NotificationEvent,
  type NotificationSettings,
  type NotificationTransport,
} from "@lmsafe/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Send, Trash } from "lucide-react";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import { ErrorState } from "@/components/page.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Field, Input } from "@/components/ui/input.tsx";
import { Checkbox, Skeleton, Switch } from "@/components/ui/misc.tsx";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.tsx";
import { api, errorMessage } from "@/lib/api.ts";
import { notificationsQuery, qk } from "@/lib/queries.ts";
import { SettingsCard } from "./settings-card.tsx";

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
      <div className="grid items-start gap-4 sm:grid-cols-[12rem_1fr]">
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

      <fieldset className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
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

export function NotificationsCard() {
  const notifications = useQuery(notificationsQuery);
  const data = notifications.data;
  return (
    <SettingsCard
      title="Notifications"
      description={
        "Hear about new revisions, finished downloads and failures without keeping LMSafe open. Messages never include your Hugging Face token or LMSafe credentials."
      }
      badge={
        data ? (
          <Badge tone={data.enabled ? "success" : "neutral"}>{data.enabled ? "On" : "Off"}</Badge>
        ) : null
      }
    >
      <div>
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
      </div>
    </SettingsCard>
  );
}
