import { formatBytes, type HubModelDetail } from "@lmsafe/shared";
import { Download, Search } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import { Button } from "@/components/ui/button.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Checkbox } from "@/components/ui/misc.tsx";
import { cn } from "@/lib/utils.ts";

/** The repo's files at this revision (model or dataset); pick some to archive just those. */
export function ModelFiles({
  detail,
  onArchive,
  tag,
}: {
  detail: Pick<HubModelDetail, "files" | "totalBytes">;
  onArchive: (paths?: Array<string>) => void;
  /** Extra tags after the path, e.g. a GGUF quant label. */
  tag?: (path: string) => ReactNode;
}) {
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return [...detail.files]
      .sort((a, b) => a.path.localeCompare(b.path))
      .filter((f) => !q || f.path.toLowerCase().includes(q));
  }, [detail.files, filter]);

  const pickedBytes = detail.files.reduce((s, f) => s + (picked.has(f.path) ? f.size : 0), 0);
  const toggle = (path: string, on: boolean) => {
    const next = new Set(picked);
    if (on) {
      next.add(path);
    } else {
      next.delete(path);
    }
    setPicked(next);
  };

  return (
    <div className="grid gap-3">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <p className="num text-sm text-muted-foreground">
          {detail.files.length} files ·{" "}
          <span className="text-foreground">{formatBytes(detail.totalBytes)}</span>
        </p>
        <div className="flex gap-2">
          {picked.size > 0 ? (
            <Button size="sm" onClick={() => onArchive([...picked])}>
              <Download />
              Archive {picked.size} ({formatBytes(pickedBytes)})
            </Button>
          ) : (
            <Button size="sm" variant="secondary" onClick={() => onArchive()}>
              <Download />
              Archive all files
            </Button>
          )}
        </div>
      </div>
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Filter files"
          aria-label="Filter files"
          className="pl-9"
        />
      </div>
      <ul className="divide-y divide-border/70 overflow-hidden rounded-lg border border-border">
        {visible.map((f) => (
          <li key={f.path}>
            <label
              className={cn(
                "flex items-center gap-3 px-3 py-2 text-sm transition-colors hover:bg-muted/50",
                picked.has(f.path) && "bg-primary-soft/40",
              )}
            >
              <Checkbox
                checked={picked.has(f.path)}
                onCheckedChange={(v) => toggle(f.path, v === true)}
              />
              <span className="min-w-0 flex-1 truncate font-mono text-[12.5px]" title={f.path}>
                {f.path}
              </span>
              {tag?.(f.path)}
              {f.lfs ? (
                <span className="rounded-sm border border-border px-1 text-[10px] font-semibold tracking-wide text-muted-foreground">
                  LFS
                </span>
              ) : null}
              <span className="num w-20 shrink-0 text-right text-xs text-muted-foreground">
                {formatBytes(f.size)}
              </span>
            </label>
          </li>
        ))}
        {visible.length === 0 ? (
          <li className="px-3 py-6 text-center text-sm text-muted-foreground">No files match.</li>
        ) : null}
      </ul>
    </div>
  );
}
