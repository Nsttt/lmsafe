import { isValidRepoId, repoIdFromHubPath } from "@hf-cloner/shared";
import { Search } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { Input } from "@/components/ui/input.tsx";
import { cn } from "@/lib/utils.ts";

/**
 * If the text is a huggingface.co model URL or an explicit "owner/name" id,
 * return the repo id; otherwise null (treat it as a search query).
 */
export function parseRepoInput(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  if (
    /^https?:\/\//i.test(text) ||
    text.startsWith("huggingface.co/") ||
    text.startsWith("hf.co/")
  ) {
    try {
      const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
      if (!/(^|\.)(huggingface\.co|hf\.co)$/i.test(url.hostname)) return null;
      return repoIdFromHubPath(url.pathname);
    } catch {
      return null;
    }
  }
  return text.includes("/") && !/\s/.test(text) && isValidRepoId(text) ? text : null;
}

/** Search box that accepts a free-text query, a repo id, or a pasted Hub URL. */
export function RepoSearchBox({
  initial = "",
  onQuery,
  onRepo,
  live = false,
  autoFocus = false,
  size = "md",
  className,
}: {
  initial?: string;
  onQuery: (q: string) => void;
  /** Called on submit when the input is a repo id or Hub URL. */
  onRepo?: (repoId: string) => void;
  /** Debounce and emit queries while typing. */
  live?: boolean;
  autoFocus?: boolean;
  size?: "md" | "lg";
  className?: string;
}) {
  const [value, setValue] = useState(initial);

  useEffect(() => setValue(initial), [initial]);

  useEffect(() => {
    if (!live) return;
    const t = setTimeout(() => {
      if (!parseRepoInput(value)) onQuery(value.trim());
    }, 300);
    return () => clearTimeout(t);
  }, [value, live, onQuery]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const repo = parseRepoInput(value);
    if (repo && onRepo) onRepo(repo);
    else onQuery(value.trim());
  };

  const repo = parseRepoInput(value);

  return (
    <form onSubmit={submit} className={cn("relative", className)}>
      <Search
        className={cn(
          "pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-muted-foreground",
          size === "lg" ? "size-5" : "size-4",
        )}
      />
      <Input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        autoFocus={autoFocus}
        placeholder="Search models, or paste a repo id / huggingface.co link"
        aria-label="Search the Hugging Face Hub"
        className={cn(
          size === "lg" ? "h-12 pl-11 text-[15px]" : "h-10 pl-10",
          repo && onRepo ? "pr-40 sm:pr-60" : "pr-20",
        )}
      />
      <span className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2">
        {repo && onRepo ? (
          <span className="block max-w-36 truncate sm:max-w-56 rounded-md bg-primary-soft px-2 py-1 text-xs font-medium text-primary-soft-foreground">
            ↵ Open {repo}
          </span>
        ) : (
          <kbd className="num hidden rounded border border-border bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground sm:inline">
            Enter
          </kbd>
        )}
      </span>
    </form>
  );
}
