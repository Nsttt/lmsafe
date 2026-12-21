import { type FileEntry, formatBytes } from "@lmsafe/shared";
import { Search } from "lucide-react";
import { useMemo, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge.tsx";
import { Input } from "@/components/ui/input.tsx";
import { Checkbox } from "@/components/ui/misc.tsx";
import { cn } from "@/lib/utils.ts";

export interface FilePickerProps {
  files: Array<FileEntry>;
  selected: ReadonlySet<string>;
  onChange: (next: Set<string>) => void;
  /** Return a reason to lock a row (it stays visible but can't be toggled). */
  lockReason?: (file: FileEntry) => string | null;
  /** Extra tag rendered after the path. */
  tag?: (file: FileEntry) => ReactNode;
  className?: string;
}

export function defaultLockReason(file: FileEntry): string | null {
  if (file.downloading) {
    return "downloading";
  }
  if (file.downloaded) {
    return "downloaded";
  }
  return null;
}

/**
 * A filterable checklist of repo files with select all/none and a running
 * total. Locked rows (already on disk, in flight) are shown but disabled.
 */
export function FilePicker({
  files,
  selected,
  onChange,
  lockReason = defaultLockReason,
  tag,
  className,
}: FilePickerProps) {
  const [filter, setFilter] = useState("");
  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? files.filter((f) => f.path.toLowerCase().includes(q)) : files;
  }, [files, filter]);

  const selectable = visible.filter((f) => !lockReason(f));
  const selectedVisible = selectable.filter((f) => selected.has(f.path)).length;
  const allState: boolean | "indeterminate" =
    selectable.length > 0 && selectedVisible === selectable.length
      ? true
      : selectedVisible > 0
        ? "indeterminate"
        : false;

  const setAll = (on: boolean) => {
    const next = new Set(selected);
    for (const f of selectable) {
      if (on) {
        next.add(f.path);
      } else {
        next.delete(f.path);
      }
    }
    onChange(next);
  };

  const toggle = (path: string, on: boolean) => {
    const next = new Set(selected);
    if (on) {
      next.add(path);
    } else {
      next.delete(path);
    }
    onChange(next);
  };

  return (
    <div className={cn("grid min-h-0 gap-2", className)}>
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder={`Filter ${files.length} files — e.g. .safetensors, q4_k_m`}
          className="pl-9"
          aria-label="Filter files"
        />
      </div>

      <div className="min-h-0 overflow-hidden rounded-md border border-border">
        <label className="flex items-center gap-3 border-b border-border bg-surface-2 px-3 py-2 text-xs font-medium text-muted-foreground">
          <Checkbox
            checked={allState}
            disabled={selectable.length === 0}
            onCheckedChange={(v) => setAll(v === true)}
            aria-label="Select all visible files"
          />
          <span className="flex-1">{filter ? `${visible.length} matching` : "All files"}</span>
          <span>Size</span>
        </label>
        <ul className="scrollbar-thin max-h-[min(22rem,45dvh)] overflow-y-auto">
          {visible.length === 0 ? (
            <li className="px-3 py-6 text-center text-sm text-muted-foreground">
              No files match “{filter}”.
            </li>
          ) : (
            visible.map((f) => {
              const lock = lockReason(f);
              const checked = lock ? f.downloaded || f.downloading : selected.has(f.path);
              return (
                <li key={f.path} className="border-b border-border/60 last:border-0">
                  <label
                    className={cn(
                      "flex items-center gap-3 px-3 py-1.5 text-sm transition-colors",
                      lock ? "opacity-60" : "hover:bg-muted/60",
                    )}
                  >
                    <Checkbox
                      checked={checked}
                      disabled={Boolean(lock)}
                      onCheckedChange={(v) => toggle(f.path, v === true)}
                    />
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="min-w-0 truncate font-mono text-[12.5px]" title={f.path}>
                        {f.path}
                      </span>
                      {lock === "downloaded" ? (
                        <Badge tone="success">on disk</Badge>
                      ) : lock === "downloading" ? (
                        <Badge tone="info">in flight</Badge>
                      ) : lock ? (
                        <Badge>{lock}</Badge>
                      ) : null}
                      {tag?.(f)}
                    </span>
                    <span className="num shrink-0 text-xs text-muted-foreground">
                      {formatBytes(f.size)}
                    </span>
                  </label>
                </li>
              );
            })
          )}
        </ul>
      </div>
    </div>
  );
}

export function selectionBytes(files: Array<FileEntry>, selected: ReadonlySet<string>): number {
  let sum = 0;
  for (const f of files) {
    if (selected.has(f.path)) {
      sum += f.size;
    }
  }
  return sum;
}
