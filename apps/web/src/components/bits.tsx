import { bareRepoId, repoType, shortSha } from "@hf-cloner/shared";
import { Check, Copy, Database, ExternalLink } from "lucide-react";
import type * as React from "react";
import { useState } from "react";
import { toast } from "sonner";
import { cn, hubUrl } from "@/lib/utils.ts";
import { Tooltip } from "./ui/misc.tsx";

/**
 * A repo id rendered in mono, optionally linking to the Hub. Datasets show as
 * owner/name behind a small dataset mark rather than with their "datasets/" prefix.
 */
export function RepoId({
  repoId,
  link = false,
  className,
}: {
  repoId: string;
  link?: boolean;
  className?: string;
}) {
  const bare = bareRepoId(repoId);
  const slash = bare.indexOf("/");
  const owner = slash >= 0 ? bare.slice(0, slash + 1) : "";
  const name = slash >= 0 ? bare.slice(slash + 1) : bare;
  const id = (
    <span className={cn("min-w-0 truncate font-mono text-[13px]", className)} title={repoId}>
      <span className="text-muted-foreground">{owner}</span>
      <span className="font-medium text-foreground">{name}</span>
    </span>
  );
  const content =
    repoType(repoId) === "dataset" ? (
      <span className="inline-flex min-w-0 items-center gap-1.5">
        <Database
          className="size-3.5 shrink-0 text-muted-foreground"
          role="img"
          aria-label="Dataset"
        />
        {id}
      </span>
    ) : (
      id
    );
  if (!link) return content;
  return (
    <a
      href={hubUrl(repoId)}
      target="_blank"
      rel="noreferrer noopener"
      className="group inline-flex min-w-0 items-center gap-1 rounded-sm hover:underline hover:decoration-muted-foreground/50 hover:underline-offset-4"
    >
      {content}
      <ExternalLink className="size-3 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
    </a>
  );
}

export function Sha({ sha, className }: { sha: string | null | undefined; className?: string }) {
  if (!sha) return <span className="text-muted-foreground">—</span>;
  return (
    <Tooltip content={<span className="font-mono">{sha}</span>}>
      <span className={cn("num text-xs text-muted-foreground", className)}>{shortSha(sha)}</span>
    </Tooltip>
  );
}

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      aria-label={label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          toast.error("Clipboard unavailable");
        }
      }}
      className="grid size-8 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
    >
      {copied ? <Check className="size-4 text-success" /> : <Copy className="size-4" />}
    </button>
  );
}

/** Label/value pair used in detail grids. */
export function Stat({
  label,
  children,
  className,
}: {
  label: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("grid min-w-0 gap-1", className)}>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-sm">{children}</dd>
    </div>
  );
}
