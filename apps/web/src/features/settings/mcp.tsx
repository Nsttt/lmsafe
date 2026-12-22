import { type ApiToken, type ApiTokenCreated, formatRelative } from "@lmsafe/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import { CopyButton } from "@/components/bits.tsx";
import { ErrorState } from "@/components/page.tsx";
import { ConfirmDialog } from "@/components/ui/alert-dialog.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Field, Input } from "@/components/ui/input.tsx";
import { Checkbox, Skeleton } from "@/components/ui/misc.tsx";
import { api, errorMessage } from "@/lib/api.ts";
import { qk, tokensQuery } from "@/lib/queries.ts";
import { SettingsCard } from "./settings-card.tsx";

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
export function McpCard() {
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
    <SettingsCard
      title="MCP access"
      description={
        "Agents can do everything the web app does. Add the endpoint to Claude Code, Claude, Cursor or another MCP client: it opens LMSafe in your browser, where you sign in and choose full or read-only access."
      }
    >
      <div className="grid gap-4">
        <CopyField label="Endpoint" value={endpoint} />
        <CopyField
          label="Claude Code"
          value={`claude mcp add --transport http lmsafe ${endpoint}`}
        />
        {created ? <NewTokenNotice created={created} onDone={() => setCreated(null)} /> : null}
        <form onSubmit={create} className="grid gap-3 sm:grid-cols-[1fr_auto]">
          <Field
            label="Token for a script"
            hint="For scripts that can’t sign in, and for the Hub mirror below."
            htmlFor="token-name"
          >
            <Input
              id="token-name"
              autoComplete="off"
              placeholder="What will use it, e.g. nightly update check"
              maxLength={60}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </Field>
          <Button
            type="submit"
            loading={busy}
            disabled={!name.trim()}
            className="self-start sm:mt-[1.375rem]"
          >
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
      </div>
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
    </SettingsCard>
  );
}

/** Read-only HF_ENDPOINT mirror serving only already-archived repositories. */
export function HubMirrorCard() {
  const endpoint = `${window.location.origin}/hf`;
  const command = `HF_ENDPOINT=${endpoint} HF_TOKEN=<token> hf download owner/model`;
  return (
    <SettingsCard
      title="Hub mirror"
      description={
        <>
          Serves your archived models and datasets to{" "}
          <code className="num text-foreground">huggingface_hub</code>,{" "}
          <code className="num text-foreground">hf download</code>, vLLM, mlx-lm and other clients
          that honor <code className="num text-foreground">HF_ENDPOINT</code>. Anything not archived
          returns 404; nothing is fetched upstream. Sign in with a token from above; read-only is
          enough.
        </>
      }
      badge={<Badge tone="outline">Read-only</Badge>}
    >
      <div className="grid gap-4">
        <CopyField label="Endpoint" value={endpoint} />
        <CopyField label="Example" value={command} />
      </div>
    </SettingsCard>
  );
}
