import { useQueryClient } from "@tanstack/react-query";
import { createFileRoute, isRedirect, redirect, useNavigate } from "@tanstack/react-router";
import { ArrowRight, ExternalLink, Eye, EyeOff } from "lucide-react";
import { type FormEvent, useState } from "react";
import { AuthFrame } from "@/components/auth-frame.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Field, Input } from "@/components/ui/input.tsx";
import { api, errorMessage } from "@/lib/api.ts";
import { meQuery, qk } from "@/lib/queries.ts";

interface SetupSearch {
  redirect?: string;
}

/** Only same-app paths; never back into setup or login. */
function safeRedirect(target: string | undefined): string {
  if (!target?.startsWith("/") || target.startsWith("//")) {
    return "/discover";
  }
  if (target.startsWith("/setup") || target.startsWith("/login")) {
    return "/discover";
  }
  return target;
}

const TOKENS_URL = "https://huggingface.co/settings/tokens";

export const Route = createFileRoute("/setup")({
  validateSearch: (search): SetupSearch => ({
    redirect: typeof search.redirect === "string" ? search.redirect : undefined,
  }),
  beforeLoad: async ({ context, search, location }) => {
    try {
      const me = await context.queryClient.fetchQuery({ ...meQuery, staleTime: 0 });
      if (!me.authenticated) {
        throw redirect({ to: "/login", search: { redirect: location.href } });
      }
      // Already set up (from an earlier run or HF_TOKEN): nothing to ask.
      if (me.setup.hfToken) {
        throw redirect({ href: safeRedirect(search.redirect) });
      }
    } catch (error) {
      if (isRedirect(error)) {
        throw error;
      }
    }
  },
  component: SetupPage,
});

function SetupPage() {
  const { redirect: target } = Route.useSearch();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [token, setToken] = useState("");
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [account, setAccount] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const value = token.trim();
    if (!value) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const settings = await api.settings.setHfToken(value);
      queryClient.setQueryData(qk.settings, settings);
      // Refetch now: the app gate reads this before letting the user in.
      await queryClient.fetchQuery({ ...meQuery, staleTime: 0 });
      setToken("");
      setAccount(settings.hfToken.user ?? "your account");
    } catch (error_) {
      setError(errorMessage(error_));
    } finally {
      setBusy(false);
    }
  };

  const proceed = () => void navigate({ href: safeRedirect(target), replace: true });

  if (account) {
    return (
      <AuthFrame
        title="Connected"
        lede="The token is saved on this server. LMSafe won't ask for it again."
      >
        <p className="flex items-center gap-2.5 text-[14px]">
          <i aria-hidden className="size-[9px] shrink-0 rounded-full bg-success not-italic" />
          Signed in to Hugging Face as <b className="font-semibold">{account}</b>
        </p>
        <Button size="lg" onClick={proceed} autoFocus>
          Start browsing
          <ArrowRight />
        </Button>
      </AuthFrame>
    );
  }

  return (
    <AuthFrame
      title="Connect Hugging Face"
      lede="LMSafe browses and downloads models through your Hugging Face account. Add an access token once and it is saved on this server."
      footer={
        <>
          You can replace or remove it later in Settings. Administrators can instead set{" "}
          <code className="num text-foreground">HF_TOKEN</code> in the server environment.
        </>
      }
    >
      <ol className="grid gap-2 text-[13.5px] leading-snug">
        <li className="flex gap-2.5">
          <span className="num w-4 shrink-0 text-muted-foreground">1</span>
          <span>
            Open{" "}
            <a
              href={TOKENS_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 font-semibold underline decoration-border decoration-[1.5px] underline-offset-[3px] hover:decoration-current"
            >
              your Hugging Face token settings
              <ExternalLink className="size-3.5" aria-hidden />
            </a>
          </span>
        </li>
        <li className="flex gap-2.5">
          <span className="num w-4 shrink-0 text-muted-foreground">2</span>
          <span>
            Create a token with <b className="font-semibold">Read</b> access. Gated models also need
            their terms accepted on the Hub.
          </span>
        </li>
        <li className="flex gap-2.5">
          <span className="num w-4 shrink-0 text-muted-foreground">3</span>
          <span>Paste it below. LMSafe checks it with the Hub before saving.</span>
        </li>
      </ol>

      <form onSubmit={submit} className="grid gap-4">
        <Field label="Access token" htmlFor="hf-token" error={error}>
          <div className="relative">
            <Input
              id="hf-token"
              type={visible ? "text" : "password"}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              autoFocus
              required
              placeholder="hf_…"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              aria-invalid={error ? true : undefined}
              className="h-11 pr-11 font-mono"
            />
            <button
              type="button"
              onClick={() => setVisible((v) => !v)}
              aria-label={visible ? "Hide token" : "Show token"}
              aria-pressed={visible}
              className="absolute top-1/2 right-1.5 grid size-8 -translate-y-1/2 place-items-center rounded-[3px] text-muted-foreground hover:bg-muted hover:text-foreground"
            >
              {visible ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
            </button>
          </div>
        </Field>
        <Button type="submit" size="lg" loading={busy} disabled={!token.trim()}>
          {busy ? "Checking with the Hub…" : "Verify and save"}
        </Button>
      </form>
    </AuthFrame>
  );
}
