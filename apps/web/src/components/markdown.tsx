import type { ReactElement } from "react";
import Markdown, { type Components, defaultUrlTransform } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema, type Options as SanitizeSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/utils.ts";

/**
 * Model cards often carry raw HTML (centered logos, sized badges). Allow it
 * through rehype-raw, then sanitize with GitHub's defaults plus the few
 * presentational attributes cards rely on.
 */
const schema: SanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    img: [...(defaultSchema.attributes?.img ?? []), "width", "height", "align", "alt", "title"],
    p: [...(defaultSchema.attributes?.p ?? []), "align"],
    div: [...(defaultSchema.attributes?.div ?? []), "align"],
    h1: [...(defaultSchema.attributes?.h1 ?? []), "align"],
    h2: [...(defaultSchema.attributes?.h2 ?? []), "align"],
    h3: [...(defaultSchema.attributes?.h3 ?? []), "align"],
    td: [...(defaultSchema.attributes?.td ?? []), "align"],
    th: [...(defaultSchema.attributes?.th ?? []), "align"],
  },
};

function resolveUrl(url: string, base: string): string {
  const safe = defaultUrlTransform(url);
  if (!safe || safe.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(safe)) {
    return safe;
  }
  try {
    return new URL(safe, base.endsWith("/") ? base : `${base}/`).toString();
  } catch {
    return safe;
  }
}

const components: Components = {
  h1: ({ node: _n, className, ...p }) => (
    <h1
      className={cn("mt-8 mb-3 text-2xl font-semibold tracking-tight first:mt-0", className)}
      {...p}
    />
  ),
  h2: ({ node: _n, className, ...p }) => (
    <h2
      className={cn(
        "mt-8 mb-3 border-b border-border pb-1.5 text-xl font-semibold tracking-tight first:mt-0",
        className,
      )}
      {...p}
    />
  ),
  h3: ({ node: _n, className, ...p }) => (
    <h3 className={cn("mt-6 mb-2 text-base font-semibold", className)} {...p} />
  ),
  h4: ({ node: _n, className, ...p }) => (
    <h4 className={cn("mt-5 mb-2 text-sm font-semibold", className)} {...p} />
  ),
  p: ({ node: _n, className, ...p }) => (
    <p className={cn("my-3 leading-7 [&[align=center]]:text-center", className)} {...p} />
  ),
  a: ({ node: _n, className, href, ...p }) => {
    const external = href ? /^https?:/i.test(href) : false;
    return (
      <a
        href={href}
        className={cn(
          "font-medium text-primary underline decoration-primary/30 underline-offset-4 hover:decoration-primary",
          className,
        )}
        {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
        {...p}
      />
    );
  },
  ul: ({ node: _n, className, ...p }) => (
    <ul
      className={cn("my-3 list-disc space-y-1 pl-6 marker:text-muted-foreground", className)}
      {...p}
    />
  ),
  ol: ({ node: _n, className, ...p }) => (
    <ol
      className={cn("my-3 list-decimal space-y-1 pl-6 marker:text-muted-foreground", className)}
      {...p}
    />
  ),
  li: ({ node: _n, className, ...p }) => <li className={cn("leading-7", className)} {...p} />,
  blockquote: ({ node: _n, className, ...p }) => (
    <blockquote
      className={cn("my-4 border-l-2 border-primary/40 pl-4 text-muted-foreground", className)}
      {...p}
    />
  ),
  hr: () => <hr className="my-8 border-border" />,
  img: ({ node: _n, className, alt, ...p }) => (
    <img
      alt={alt ?? ""}
      loading="lazy"
      className={cn("inline-block h-auto max-w-full rounded-sm", className)}
      {...p}
    />
  ),
  pre: ({ node: _n, className, ...p }) => (
    <pre
      className={cn(
        "scrollbar-thin my-4 overflow-x-auto rounded-lg border border-border bg-surface-2 p-4 font-mono text-[12.5px] leading-relaxed [&_code]:bg-transparent [&_code]:p-0 [&_code]:text-[12.5px]",
        className,
      )}
      {...p}
    />
  ),
  code: ({ node: _n, className, ...p }) => (
    <code
      className={cn("rounded bg-muted px-1.5 py-0.5 font-mono text-[0.85em]", className)}
      {...p}
    />
  ),
  table: ({ node: _n, className, ...p }) => (
    <div className="scrollbar-thin my-4 overflow-x-auto rounded-lg border border-border">
      <table className={cn("w-full border-collapse text-sm", className)} {...p} />
    </div>
  ),
  thead: ({ node: _n, className, ...p }) => (
    <thead className={cn("bg-surface-2 text-left", className)} {...p} />
  ),
  th: ({ node: _n, className, ...p }) => (
    <th
      className={cn("border-b border-border px-3 py-2 font-semibold whitespace-nowrap", className)}
      {...p}
    />
  ),
  td: ({ node: _n, className, ...p }) => (
    <td className={cn("border-b border-border/60 px-3 py-2 align-top", className)} {...p} />
  ),
};

/** Render a model card's markdown as themed, sanitized prose. */
export function MarkdownCard({
  source,
  baseUrl,
  className,
}: {
  source: string;
  baseUrl: string;
  className?: string;
}): ReactElement {
  return (
    <div
      className={cn("min-w-0 text-[14.5px] text-foreground [overflow-wrap:anywhere]", className)}
    >
      <Markdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeRaw, [rehypeSanitize, schema]]}
        urlTransform={(url) => resolveUrl(url, baseUrl)}
        components={components}
      >
        {source}
      </Markdown>
    </div>
  );
}
