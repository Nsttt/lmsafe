import { MIN_PASSWORD_LENGTH, type Settings } from "@lmsafe/shared";
import { useQuery } from "@tanstack/react-query";
import { ShieldCheck } from "lucide-react";
import { type FormEvent, useState } from "react";
import { toast } from "sonner";
import { Stat } from "@/components/bits.tsx";
import { Badge } from "@/components/ui/badge.tsx";
import { Button } from "@/components/ui/button.tsx";
import { Field, Input } from "@/components/ui/input.tsx";
import { api, errorMessage } from "@/lib/api.ts";
import { meQuery } from "@/lib/queries.ts";
import { SettingsCard } from "./settings-card.tsx";

export function AccountCard() {
  const { data: me } = useQuery(meQuery);
  const user = me?.user;
  return (
    <SettingsCard
      title="Signed in"
      description={
        user?.method === "oidc"
          ? "Your identity and password are managed by your identity provider."
          : "You're signed in with the admin password."
      }
      badge={
        user ? (
          <Badge tone={user.method === "oidc" ? "accent" : "outline"}>
            <ShieldCheck />
            {user.method === "oidc" ? (me?.auth.oidcLabel ?? "SSO") : "Password"}
          </Badge>
        ) : null
      }
    >
      <div>
        <dl className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <Stat label="Name">{user?.name ?? "—"}</Stat>
          <Stat label="Email">{user?.email ?? "—"}</Stat>
          <Stat label="Subject">
            <span className="num text-[13px]">{user?.id ?? "—"}</span>
          </Stat>
        </dl>
      </div>
    </SettingsCard>
  );
}

/** Change the admin password created on first run; explain one set in the environment. */
export function PasswordCard({ settings }: { settings: Settings }) {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (settings.password === "none") {
    return null;
  }

  const close = () => {
    setOpen(false);
    setCurrent("");
    setNext("");
    setConfirm("");
    setError(null);
  };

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
      close();
    } catch (error_) {
      setError(errorMessage(error_));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsCard
      title="Admin password"
      description={
        settings.password === "env" ? (
          <>
            Set by <code className="num text-foreground">LMSAFE_PASSWORD</code> on the server.
            Change it there and restart LMSafe.
          </>
        ) : (
          "Created on first run. Forgot it? Setting LMSAFE_PASSWORD on the server replaces it."
        )
      }
      badge={
        settings.password === "stored" && !open ? (
          <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
            Change password
          </Button>
        ) : null
      }
    >
      {settings.password === "stored" && open ? (
        <form onSubmit={submit} className="grid gap-4 sm:max-w-md">
          <Field label="Current password" htmlFor="current-password">
            <Input
              autoFocus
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
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              loading={busy}
              disabled={!current || next.length < MIN_PASSWORD_LENGTH || !confirm}
            >
              Change password
            </Button>
            <Button type="button" variant="ghost" disabled={busy} onClick={close}>
              Cancel
            </Button>
          </div>
        </form>
      ) : null}
    </SettingsCard>
  );
}
