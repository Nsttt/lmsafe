import { formatBytes, MAX_VRAM_BYTES, type Settings } from "@lmsafe/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import { Stat } from "@/components/bits.tsx";
import { ConfirmDialog } from "@/components/ui/alert-dialog.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Field, Input } from "@/components/ui/input.tsx";
import { api, errorMessage } from "@/lib/api.ts";
import { meQuery, qk } from "@/lib/queries.ts";
import { SettingsCard } from "./settings-card.tsx";

const SOURCE_COPY: Record<Settings["hfToken"]["source"], string> = {
  ui: "Set here",
  env: "From HF_TOKEN",
  none: "Not set",
};

export function HfTokenCard({ settings }: { settings: Settings }) {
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
    <SettingsCard
      title="Hugging Face token"
      description={
        <>
          LMSafe browses and downloads with this token, and it unlocks gated and private models. One
          saved here wins over the <code className="num text-foreground">HF_TOKEN</code> environment
          variable, and is checked with the Hub first.
        </>
      }
      badge={
        <Badge tone={hf.source === "none" ? "neutral" : "success"}>{SOURCE_COPY[hf.source]}</Badge>
      }
    >
      <div className="grid gap-4">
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
      </div>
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
    </SettingsCard>
  );
}

const GiB = 1024 ** 3;

export function GpuMemoryCard({ settings }: { settings: Settings }) {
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
    <SettingsCard
      title="GPU memory"
      description={
        "What your inference GPUs have between them. Model pages and the file picker use it to mark which files should fit. Those marks are estimates, so leave some headroom."
      }
      badge={
        settings.vramBytes ? (
          <Badge tone="outline" className="num">
            {formatBytes(settings.vramBytes)}
          </Badge>
        ) : (
          <Badge>Not set</Badge>
        )
      }
    >
      <div className="grid gap-3">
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
      </div>
    </SettingsCard>
  );
}
