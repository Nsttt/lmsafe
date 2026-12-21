import {
  bareRepoId,
  isValidRepoId,
  type RepoType,
  repoIdFromHubPath,
  toRepoId,
} from "@lmsafe/shared";
import { Search } from "lucide-react";
import { type FormEvent, useEffect, useState } from "react";
import { Input } from "@/components/ui/input.tsx";
import { cn } from "@/lib/utils.ts";

/**
 * If the text is a huggingface.co model or dataset URL, or an explicit
 * "owner/name" id, return the repo id; otherwise null (treat it as a search
 * query). A bare "owner/name" is read as `type`; a URL says its own kind.
 */
export function parseRepoInput(raw: string, type: RepoType = "model"): string | null {
  const text = raw.trim();
  if (!text) {
    return null;
  }
  if (
    /^https?:\/\//i.test(text) ||
    text.startsWith("huggingface.co/") ||
    text.startsWith("hf.co/")
  ) {
    try {
      const url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
      if (!/(^|\.)(huggingface\.co|hf\.co)$/i.test(url.hostname)) {
        return null;
      }
      return repoIdFromHubPath(url.pathname);
    } catch {
      return null;
    }
  }
  if (!text.includes("/") || /\s/.test(text)) {
    return null;
  }
  const id = text.startsWith("datasets/") ? text : toRepoId(type, text);
  return isValidRepoId(id) && bareRepoId(id).includes("/") ? id : null;
}

/** Search box that accepts a free-text query, a repo id, or a pasted Hub URL. */
export function RepoSearchBox({
  initial = "",
  onQuery,
  onRepo,
  live = false,
  autoFocus = false,
  type = "model",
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
  /** What a bare "owner/name" names, and what the placeholder offers to search. */
  type?: RepoType;
  size?: "md" | "lg";
  className?: string;
}) {
  const [value, setValue] = useState(initial);
  // Reset the text when the caller's initial value changes (e.g. navigating to another query).
  const [lastInitial, setLastInitial] = useState(initial);
  if (initial !== lastInitial) {
    setLastInitial(initial);
    setValue(initial);
  }

  useEffect(() => {
    if (!live) {
      return;
    }
    const t = setTimeout(() => {
      if (!parseRepoInput(value, type)) {
        onQuery(value.trim());
      }
    }, 300);
    return () => clearTimeout(t);
  }, [value, live, onQuery, type]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    const repo = parseRepoInput(value, type);
    if (repo && onRepo) {
      onRepo(repo);
    } else {
      onQuery(value.trim());
    }
  };

  const repo = parseRepoInput(value, type);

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
        placeholder={`Search ${type === "dataset" ? "datasets" : "models"} or paste owner/name`}
        aria-label="Search the Hugging Face Hub"
        className={cn(
          size === "lg" ? "h-12 pl-11 text-[15px]" : "h-10 pl-10",
          repo && onRepo ? "pr-40 sm:pr-60" : "pr-20",
        )}
      />
      <span className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2">
        {repo && onRepo ? (
          <span className="block max-w-36 truncate sm:max-w-56 rounded-md bg-primary-soft px-2 py-1 text-xs font-medium text-primary-soft-foreground">
            ↵ Open {bareRepoId(repo)}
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
