import { useState } from "react";
import { api } from "@/lib/api.ts";
import { cn } from "@/lib/utils.ts";

/**
 * An author's Hugging Face avatar (organisation logo or user picture), as the
 * Hub shows next to each model. Falls back to an initial tile when there is none.
 */
export function AuthorAvatar({ author, className }: { author: string; className?: string }) {
  const [failed, setFailed] = useState(false);
  const box = cn("size-4 shrink-0 rounded-[3px]", className);
  if (failed || !author) {
    return (
      <span
        aria-hidden
        className={cn(
          box,
          "grid place-items-center bg-muted text-[11px] leading-none font-bold text-muted-foreground uppercase",
        )}
      >
        {author.charAt(0)}
      </span>
    );
  }
  return (
    <img
      src={api.hub.avatarUrl(author)}
      alt=""
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
      className={cn(box, "bg-muted object-cover")}
    />
  );
}
